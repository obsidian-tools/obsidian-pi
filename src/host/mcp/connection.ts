/*
 * One configured MCP server: its connection, its tools, and why it isn't connected. Reconnects lazily when a call finds
 * the connection gone. Adapted from the pi CLI's MCP runtime.
 */
import {
	McpAuthRequiredError,
	McpClient,
	McpHttpError,
	McpSessionExpiredError,
	type McpTransport,
	StdioTransport,
	StreamableHttpTransport,
	type Tool,
} from "@earendil-works/pi-mcp";
import { type McpAuthProvider, McpOAuthAuthorizationRequiredError, type McpOAuthSettings, type OAuthChallenge } from "@earendil-works/pi-mcp/oauth";
import { basename, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expandHome, type McpServerEntry, resolveConfigValue, resolveRecord } from "./config";
import { createMcpAuthProvider, type McpCredentialStore } from "./oauth";

const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2_000;
/** Delays between attempts to connect to an HTTP server that failed with a transient error. */
const CONNECT_RETRY_DELAYS_MS = [250, 1_000];

export type ConnectionState = "connecting" | "connected" | "needs-auth" | "failed" | "disconnected" | "closed";

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isTransientError(err: unknown): boolean {
	if (err instanceof McpHttpError) return err.status === 408 || err.status === 429 || (err.status >= 500 && err.status !== 501);
	return err instanceof TypeError;
}

function tail(text: string): string {
	return text.length > STDERR_TAIL_CHARS ? text.slice(-STDERR_TAIL_CHARS) : text;
}

export interface ConnectionOptions {
	entry: McpServerEntry;
	/** The vault: stdio servers start in it (relative `cwd`s resolve against it), and it is the client's root. */
	cwd: string;
	credentials: McpCredentialStore;
	clientVersion: string;
	/** The tool list changed (connected, or the server announced a change). */
	onTools(connection: McpConnection): void;
	/** State or error changed. */
	onChange(connection: McpConnection): void;
}

export class McpConnection {
	readonly entry: McpServerEntry;
	state: ConnectionState = "connecting";
	error: string | undefined;
	tools: Tool[] = [];
	/** Server instructions from `initialize`. */
	instructions: string | undefined;
	/** The last OAuth challenge; sign-in uses its resource metadata URL and scope. */
	challenge: OAuthChallenge | undefined;
	readonly authProvider: McpAuthProvider | undefined;

	private client: McpClient | undefined;
	private opening: Promise<McpClient> | undefined;
	private shutdown = new AbortController();
	private stderrTail: string | undefined;

	constructor(private options: ConnectionOptions) {
		this.entry = options.entry;
		const url = this.oauthUrl;
		this.authProvider = url
			? createMcpAuthProvider({
					serverUrl: url,
					store: options.credentials.forServer(this.entry.name, url),
					settings: () => this.oauthSettings(),
					onChallenge: (challenge) => {
						this.challenge = challenge;
					},
				})
			: undefined;
	}

	get name(): string {
		return this.entry.name;
	}

	get closed(): boolean {
		return this.shutdown.signal.aborted;
	}

	get timeoutMs(): number {
		return (this.entry.config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
	}

	/** The server URL when the server signs in with OAuth: HTTP without an `Authorization` header. */
	get oauthUrl(): string | undefined {
		const { config } = this.entry;
		if (!("url" in config) || config.auth) return undefined;
		const hasAuthorization = Object.keys(config.headers ?? {}).some((h) => h.toLowerCase() === "authorization");
		return hasAuthorization ? undefined : config.url;
	}

	oauthSettings(): McpOAuthSettings {
		const oauth = "url" in this.entry.config ? this.entry.config.oauth : undefined;
		if (!oauth) return {};
		return {
			clientId: oauth.clientId,
			clientSecret: oauth.clientSecret === undefined ? undefined : resolveConfigValue(oauth.clientSecret, `MCP server "${this.name}" oauth.clientSecret`),
			callbackPort: oauth.callbackPort,
			callbackUrl: oauth.callbackUrl,
			scope: oauth.scope,
			clientName: oauth.clientName,
			clientRegistration: oauth.clientRegistration,
			authServerMetadataUrl: oauth.authServerMetadataUrl ? new URL(oauth.authServerMetadataUrl) : undefined,
		};
	}

	getClient(): Promise<McpClient> {
		if (this.closed) return Promise.reject(new Error(`MCP server "${this.name}" is shut down`));
		if (this.client?.connectionState === "connected") return Promise.resolve(this.client);
		this.opening ??= this.open().finally(() => {
			this.opening = undefined;
		});
		return this.opening;
	}

	/** Call a tool, reconnecting first when needed. Not retried after a transient error: it may have run. */
	async callTool(name: string, args: Record<string, unknown>, options: Parameters<McpClient["callTool"]>[2]) {
		for (let attempt = 1; ; attempt++) {
			const client = await this.getClient();
			try {
				return await client.callTool(name, args, options);
			} catch (err) {
				if (err instanceof McpSessionExpiredError && attempt === 1) {
					// The server forgot the session (restart, deploy) and did not run the call: retry on a new one.
					if (this.client === client) this.client = undefined;
					continue;
				}
				if (!this.needsSignIn(err)) throw err;
				await this.dropClient(client);
				this.markNeedsAuth();
				throw new Error(this.signInRequiredMessage());
			}
		}
	}

	/** Connect again, for example after signing in. */
	async reconnect(): Promise<void> {
		await this.opening?.catch(() => undefined);
		if (this.client) await this.dropClient(this.client);
		await this.getClient();
	}

	signInRequiredMessage(): string {
		return `MCP server "${this.name}" requires sign-in. Sign in from the MCP servers menu in the Pi panel, or run \`pi mcp login ${this.name}\`.`;
	}

	private needsSignIn(err: unknown): boolean {
		return err instanceof McpOAuthAuthorizationRequiredError || (this.authProvider !== undefined && err instanceof McpAuthRequiredError);
	}

	private markNeedsAuth() {
		this.state = "needs-auth";
		this.error = undefined;
		this.options.onChange(this);
	}

	private async dropClient(client: McpClient) {
		if (this.client === client) this.client = undefined;
		await client.close().catch(() => undefined);
	}

	private createTransport(): McpTransport {
		const { entry } = this;
		const { config } = entry;
		if ("url" in config) {
			if (config.auth) throw new Error(`"auth": { "provider" } isn't supported in the Obsidian panel; use OAuth or an Authorization header`);
			return new StreamableHttpTransport({
				url: config.url,
				headers: resolveRecord(config.headers, `MCP server "${entry.name}" header`),
				authProvider: this.authProvider,
			});
		}
		return new StdioTransport({
			command: expandHome(config.command),
			args: config.args?.map(expandHome),
			cwd: resolve(this.options.cwd, expandHome(config.cwd ?? ".")),
			env: resolveRecord(config.env, `MCP server "${entry.name}" env`),
			stderr: "pipe",
		});
	}

	private async open(): Promise<McpClient> {
		this.state = "connecting";
		this.options.onChange(this);
		const retries = this.entry.kind === "http" ? CONNECT_RETRY_DELAYS_MS : [];
		for (let attempt = 0; ; attempt++) {
			this.stderrTail = undefined;
			try {
				return await this.connectOnce();
			} catch (err) {
				const delay = retries[attempt];
				if (this.closed || delay === undefined || !isTransientError(err)) throw this.connectFailed(err);
				await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
				if (this.closed) throw this.connectFailed(err);
			}
		}
	}

	private async connectOnce(): Promise<McpClient> {
		const cwd = this.options.cwd;
		const client = new McpClient({
			name: "pi-obsidian",
			version: this.options.clientVersion,
			requestTimeoutMs: this.timeoutMs,
			roots: [{ uri: pathToFileURL(cwd).href, name: basename(cwd) }],
		});
		let closing: Promise<void> | undefined;
		const closeClient = () => (closing ??= client.close().catch(() => undefined));
		this.shutdown.signal.addEventListener("abort", closeClient, { once: true });
		let transport: McpTransport | undefined;
		try {
			transport = this.createTransport();
			await client.connect(transport);
			client.onNotification("notifications/tools/list_changed", () => void this.refreshTools(client));
			const stdio = transport instanceof StdioTransport ? transport : undefined;
			client.onClose(() => this.handleClientClose(client, stdio));
			// Servers without the tools capability (prompts or resources only) don't answer tools/list.
			const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
			if (this.closed) throw new Error("shut down while connecting");
			if (client.connectionState !== "connected") throw new Error("connection closed during setup");
			this.client = client;
			this.tools = tools;
			this.instructions = client.instructions?.trim() || undefined;
			this.state = "connected";
			this.error = undefined;
			this.options.onTools(this);
			this.options.onChange(this);
			return client;
		} catch (err) {
			await closeClient();
			if (transport instanceof StdioTransport) this.stderrTail = tail(transport.stderr.trim()) || undefined;
			throw err;
		} finally {
			this.shutdown.signal.removeEventListener("abort", closeClient);
		}
	}

	private connectFailed(err: unknown): Error {
		if (this.needsSignIn(err) && !this.closed) {
			this.markNeedsAuth();
			return new Error(this.signInRequiredMessage());
		}
		this.state = this.closed ? "closed" : "failed";
		this.error = this.stderrTail ? `${errorMessage(err)}\n${this.stderrTail}` : errorMessage(err);
		this.options.onChange(this);
		return new Error(`MCP server "${this.name}" failed to connect: ${this.error}`);
	}

	/** The transport dropped. The next call reconnects; until then the status says why. */
	private handleClientClose(client: McpClient, stdio: StdioTransport | undefined) {
		if (this.client !== client || this.closed) return;
		this.client = undefined;
		this.state = "disconnected";
		const stderr = stdio ? tail(stdio.stderr.trim()) : undefined;
		this.error = stderr ? `Connection closed\n${stderr}` : "Connection closed";
		this.options.onChange(this);
	}

	private async refreshTools(client: McpClient) {
		try {
			const tools = await client.listTools();
			if (this.client !== client || this.closed) return;
			this.tools = tools;
			this.options.onTools(this);
		} catch (err) {
			this.error = `Failed to refresh tools: ${errorMessage(err)}`;
		}
		this.options.onChange(this);
	}

	/** Resolves once no transport is open, and no token refresh is still being saved. */
	async close(): Promise<void> {
		this.shutdown.abort();
		this.state = "closed";
		const client = this.client;
		this.client = undefined;
		await Promise.all([client?.close().catch(() => undefined), this.opening?.catch(() => undefined)]);
		// A refresh the server already answered may have rotated the refresh token; exiting before it's saved loses the grant.
		await this.authProvider?.settled();
	}
}
