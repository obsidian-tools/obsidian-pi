/*
 * MCP servers for the panel's agent. Each configured server becomes one pi-durable extension (`mcp:<server>`) whose
 * tools are the server's, named `mcp__<server>__<tool>` like the pi CLI names them. The extension is installed at once,
 * without tools, and installed again (replacing itself in place) whenever the server's tool list changes, so tools
 * appear as servers connect.
 *
 * Exposure follows the pi CLI's config: `direct` tools are offered to the model; `deferred` tools are found with
 * `tool_search` and offered once loaded; `codemode` tools (the default) are treated as `deferred`, since the panel has
 * no code mode; `hidden` tools are left out.
 */
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type Extension, type Registry, section, type ToolRegistration } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
	type CallToolResult,
	createMcpToolName,
	limitMcpContent,
	mcpNamespace,
	mcpServerSummary,
	normalizeMcpInputSchema,
	type Tool,
	toLlmContent,
} from "@earendil-works/pi-mcp";
import { McpSignInCancelledError } from "@earendil-works/pi-mcp/oauth";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpStatus, WireMcpServer } from "../../protocol";
import { loadMcpConfig, type McpServerEntry, toolExposure } from "./config";
import { McpConnection } from "./connection";
import { McpCredentialStore, signInMcpServer } from "./oauth";

/** How long startup and the first prompt wait for servers to connect. */
const READY_TIMEOUT_MS = 10_000;

let outputDir: string | undefined;
/** Save the full text of a result too long for the model where its `read` tool can get it. */
async function saveOutput(data: string | Uint8Array, extension: string): Promise<string> {
	outputDir ??= mkdtempSync(join(tmpdir(), "pi-mcp-"));
	const path = join(outputDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${extension}`);
	writeFileSync(path, data);
	return path;
}

function textOf(content: Array<{ type: string; text?: string }>): string {
	return content
		.filter((b) => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

function stateOf(disabledBy: Server["disabledBy"], signIn: AbortController | undefined, connection: McpConnection | undefined): WireMcpServer["state"] {
	if (disabledBy) return "disabled";
	if (signIn) return "signing-in";
	return connection?.state ?? "closed";
}

/** Whether some of the server's tools may be found with `tool_search` rather than offered directly. */
function hasDeferredTools(entry: McpServerEntry): boolean {
	const { exposure = "codemode", toolExposure: overrides = {} } = entry.config;
	if (exposure !== "direct" && exposure !== "hidden") return true;
	return Object.values(overrides).some((e) => e === "deferred" || e === "codemode");
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export interface McpManagerOptions {
	agentDir: string;
	vault: string;
	registry: Registry;
	/** Servers the plugin settings turn off. */
	disabled: readonly string[];
	clientVersion: string;
	context: Context;
	/** The servers' status changed. */
	onStatus(status: McpStatus): void;
}

interface Server {
	entry: McpServerEntry;
	/** Turned off in mcp.json (`enabled: false`) or in the plugin settings. */
	disabledBy?: "config" | "settings";
	connection?: McpConnection;
	/** A sign-in in progress. */
	signIn?: AbortController;
	signInError?: string;
	/** The stored access token last tried while the server needed sign-in, so it isn't retried before every prompt. */
	rejectedToken?: string;
}

export class McpManager {
	private servers = new Map<string, Server>();
	private errors: string[] = [];
	/** Tool name → the server and tool it calls, across servers, so names stay unique. */
	private toolNames = new Map<string, string>();
	private ready: Promise<void> = Promise.resolve();
	private statusQueued = false;
	private toolSearch = createToolSearchExtension();
	private credentials: McpCredentialStore;

	constructor(private options: McpManagerOptions) {
		this.credentials = new McpCredentialStore(options.agentDir);
	}

	/** Read the configuration, install the servers' extensions, and start connecting. */
	start() {
		const { agentDir, vault, registry, disabled } = this.options;
		const config = loadMcpConfig(agentDir, vault);
		this.errors = config.errors;
		for (const error of config.errors) console.error(`[mcp] ${error}`);
		const connects: Promise<unknown>[] = [];
		let anyDeferred = false;
		for (const entry of config.servers) {
			const server: Server = { entry };
			this.servers.set(entry.name, server);
			if (entry.config.enabled === false) server.disabledBy = "config";
			else if (disabled.includes(entry.name)) server.disabledBy = "settings";
			if (server.disabledBy) continue;
			if (hasDeferredTools(entry)) anyDeferred = true;
			server.connection = new McpConnection({
				entry,
				cwd: vault,
				credentials: this.credentials,
				clientVersion: this.options.clientVersion,
				onTools: (c) => this.install(server, c),
				onChange: () => this.queueStatus(),
			});
			this.install(server, server.connection);
			connects.push(server.connection.getClient().catch((err) => console.error(`[mcp] ${errorText(err)}`)));
		}
		if (anyDeferred) registry.install(this.toolSearch);
		registry.install(this.promptExtension());
		this.ready = Promise.race([Promise.allSettled(connects).then(() => undefined), new Promise<void>((r) => setTimeout(r, READY_TIMEOUT_MS).unref())]);
		this.queueStatus();
	}

	/** Resolves once every server has connected or failed, or after a few seconds. */
	whenReady(): Promise<void> {
		return this.ready;
	}

	/**
	 * Before a prompt: reconnect servers waiting for sign-in whose stored tokens changed since, because the user signed
	 * in elsewhere (`pi mcp login`, another vault's panel). Waits a few seconds at most.
	 */
	async refreshSignIns(): Promise<void> {
		const reconnects: Promise<unknown>[] = [];
		for (const server of this.servers.values()) {
			const { connection } = server;
			const url = connection?.oauthUrl;
			if (!connection || !url || connection.state !== "needs-auth" || server.signIn) continue;
			const token = this.credentials.accessToken(server.entry.name, url);
			if (!token || token === server.rejectedToken) continue;
			server.rejectedToken = token;
			reconnects.push(connection.reconnect().catch(() => undefined));
		}
		if (!reconnects.length) return;
		await Promise.race([Promise.allSettled(reconnects), new Promise((r) => setTimeout(r, READY_TIMEOUT_MS).unref())]);
	}

	status(): McpStatus {
		const servers: WireMcpServer[] = [...this.servers.values()].map(({ entry, disabledBy, connection, signIn, signInError }) => ({
			name: entry.name,
			transport: entry.kind,
			state: stateOf(disabledBy, signIn, connection),
			disabledBy,
			error: signInError ?? connection?.error,
			tools: connection ? connection.tools.filter((t) => toolExposure(entry.config, t.name) !== "hidden").length : 0,
			exposure: entry.config.exposure ?? "codemode",
			description: mcpServerSummary(entry.config.description, connection?.instructions) || undefined,
			source: entry.source,
			oauth: !!connection?.oauthUrl,
		}));
		return { servers, errors: this.errors };
	}

	private queueStatus() {
		if (this.statusQueued) return;
		this.statusQueued = true;
		queueMicrotask(() => {
			this.statusQueued = false;
			this.options.onStatus(this.status());
		});
	}

	private server(name: string): Server & { connection: McpConnection } {
		const server = this.servers.get(name);
		if (!server) throw new Error(`No MCP server named "${name}"`);
		if (!server.connection) throw new Error(`MCP server "${name}" is disabled`);
		return server as Server & { connection: McpConnection };
	}

	async reconnect(name: string): Promise<void> {
		await this.server(name).connection.reconnect();
	}

	/**
	 * Sign in to a server. Resolves with the page to open in the browser once the flow needs it, or with nothing when
	 * stored tokens were enough. The sign-in finishes in the background, then the server reconnects.
	 */
	signIn(name: string): Promise<{ authorizationUrl?: string }> {
		const server = this.server(name);
		const { connection } = server;
		const serverUrl = connection.oauthUrl;
		if (!serverUrl) throw new Error(`MCP server "${name}" doesn't sign in with OAuth`);
		server.signIn?.abort();
		const abort = new AbortController();
		server.signIn = abort;
		server.signInError = undefined;
		this.queueStatus();
		return new Promise((resolve, reject) => {
			let announced = false;
			signInMcpServer({
				serverUrl,
				store: this.credentials.forServer(name, serverUrl),
				settings: connection.oauthSettings(),
				challenge: connection.challenge,
				signal: abort.signal,
				onAuthorizationUrl: (url) => {
					announced = true;
					resolve({ authorizationUrl: url });
				},
			})
				.then(async () => {
					if (server.signIn === abort) server.signIn = undefined;
					if (!announced) resolve({});
					await connection.reconnect().catch(() => undefined);
				})
				.catch((err) => {
					if (server.signIn !== abort) return;
					server.signIn = undefined;
					if (!(err instanceof McpSignInCancelledError)) server.signInError = `Sign-in failed: ${errorText(err)}`;
					if (!announced) reject(err);
				})
				.finally(() => this.queueStatus());
		});
	}

	/** Disconnect every server, waiting for token refreshes to be saved. */
	async close(): Promise<void> {
		for (const server of this.servers.values()) server.signIn?.abort();
		await Promise.all([...this.servers.values()].map((s) => s.connection?.close()));
	}

	// ---- extensions -------------------------------------------------------------

	private install(server: Server, connection: McpConnection) {
		const { entry } = server;
		for (const [toolName, owner] of this.toolNames) if (owner.startsWith(`${entry.name}/`)) this.toolNames.delete(toolName);
		const tools: ToolRegistration[] = [];
		for (const tool of connection.tools) {
			const exposure = toolExposure(entry.config, tool.name);
			if (exposure === "hidden") continue;
			const owner = `${entry.name}/${tool.name}`;
			const name = createMcpToolName(entry.name, tool.name, (candidate) => {
				const taken = this.toolNames.get(candidate);
				return taken !== undefined && taken !== owner;
			});
			this.toolNames.set(name, owner);
			tools.push(this.toolOf(connection, tool, name, exposure !== "direct"));
		}
		const description = mcpServerSummary(entry.config.description, connection.instructions) || `MCP server ${entry.name}`;
		this.options.registry.install(
			defineExtension({
				name: `mcp:${entry.name}`,
				namespace: { name: mcpNamespace(entry.name), description, instructions: connection.instructions },
				tools,
			}),
		);
	}

	private toolOf(connection: McpConnection, tool: Tool, name: string, deferred: boolean): ToolRegistration {
		const server = connection.name;
		const title = tool.title ?? tool.annotations?.title;
		return defineTool({
			name,
			description: tool.description?.trim() || title || `MCP tool ${tool.name} from server ${server}`,
			parameters: normalizeMcpInputSchema(tool.inputSchema),
			...(deferred ? { deferred: true as const } : {}),
			execute: async (args, api, context) => {
				const result: CallToolResult = await connection.callTool(tool.name, (args ?? {}) as Record<string, unknown>, {
					signal: context.abortSignal,
					timeoutMs: connection.timeoutMs,
					onProgress: (progress) => {
						const total = progress.total === undefined ? "" : `/${progress.total}`;
						api.output(`${progress.message ?? `Progress ${progress.progress}${total}`}\n`);
					},
				});
				const converted = toLlmContent(result);
				if (result.isError && textOf(converted) === "") converted.push({ type: "text", text: `MCP tool ${server}/${tool.name} returned an error` });
				const { content, fullOutputPath } = await limitMcpContent(converted, saveOutput);
				return {
					output: content,
					details: { server, tool: tool.name, ...(fullOutputPath ? { fullOutputPath } : {}) },
					...(result.isError ? { isError: true } : {}),
				};
			},
		});
	}

	/** Tells the model which servers' tools it finds with `tool_search`. */
	private promptExtension(): Extension {
		return defineExtension({
			name: "mcp:servers",
			sections: [
				section("mcp_servers", () => {
					const lines: string[] = [];
					// From the configuration, not the connections, so the section stays put as servers connect.
					for (const { entry, connection } of this.servers.values()) {
						if (!connection || !hasDeferredTools(entry)) continue;
						const summary = mcpServerSummary(entry.config.description, connection.instructions);
						lines.push(`- ${entry.name}${summary ? `: ${summary}` : ""}`);
					}
					if (!lines.length) return undefined;
					return `MCP servers whose tools you load with tool_search (search by server name or task; tools are named mcp__<server>__<tool>):\n${lines.join("\n")}`;
				}),
			],
		});
	}
}
