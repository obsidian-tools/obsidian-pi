/*
 * The panel's view of MCP servers: a picker that shows each server's state and acts on it (sign in, reconnect,
 * enable), and the sign-in itself, which the host runs and the browser finishes.
 */
import { App, Notice, SuggestModal } from "obsidian";
import type PiAgentPlugin from "./main";
import type { McpStatus, WireMcpServer } from "./protocol";

const STATE_LABEL: Record<WireMcpServer["state"], string> = {
	disabled: "Disabled",
	connecting: "Connecting…",
	connected: "Connected",
	"needs-auth": "Needs sign-in",
	"signing-in": "Signing in…",
	failed: "Failed",
	disconnected: "Disconnected",
	closed: "Stopped",
};

/** Servers that need the user: sign-in, or a connection that failed. */
export function needsAttention(server: WireMcpServer): boolean {
	return server.state === "needs-auth" || server.state === "failed";
}

export function summarize(status: McpStatus | null): string {
	if (!status?.servers.length) return "No MCP servers. Add them to ~/.pi/agent/mcp.json";
	const counts = new Map<string, number>();
	for (const s of status.servers) counts.set(STATE_LABEL[s.state], (counts.get(STATE_LABEL[s.state]) ?? 0) + 1);
	return `MCP servers: ${[...counts].map(([label, n]) => `${n} ${label.toLowerCase().replace("…", "")}`).join(", ")}`;
}

/** Run the server's sign-in; the host answers with the page to open, and reconnects once the browser is done. */
export async function signIn(plugin: PiAgentPlugin, server: string) {
	try {
		await plugin.ensureRunning();
		const res = await plugin.rpc.send<{ authorizationUrl?: string }>({ type: "mcp_sign_in", server });
		if (res?.authorizationUrl) {
			// pi-lens-ignore: no-open-redirect
			window.open(signInPage(res.authorizationUrl), "_blank");
			new Notice(`Pi: finish signing in to ${server} in your browser.`);
		} else new Notice(`Pi: signed in to ${server}.`);
	} catch (err) {
		new Notice(`Pi: couldn't sign in to ${server}: ${(err as Error).message}`);
	}
}

/**
 * The authorization server's sign-in page, as the host discovered it from the MCP server's metadata. OAuth requires it
 * to be https, or http on loopback for local servers (pi-mcp refuses other endpoints too); anything else is refused
 * rather than handed to the OS.
 */
function signInPage(authorizationUrl: string): string {
	const url = new URL(authorizationUrl);
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
		throw new Error(`refusing to open a sign-in page that isn't https (${url.origin})`);
	}
	return url.href;
}

async function reconnect(plugin: PiAgentPlugin, server: string) {
	try {
		await plugin.rpc.send({ type: "mcp_reconnect", server });
		new Notice(`Pi: reconnected to ${server}.`);
	} catch (err) {
		new Notice(`Pi: ${(err as Error).message}`);
	}
}

/** What choosing a server does, by its state. */
function actionOf(server: WireMcpServer): string | null {
	if (server.state === "disabled") return server.disabledBy === "settings" ? "Enable" : `Disabled in ${server.source}`;
	if (server.state === "needs-auth") return "Sign in";
	if (server.state === "signing-in") return "Sign in again";
	if (server.state === "connecting") return null;
	return "Reconnect";
}

export class McpModal extends SuggestModal<WireMcpServer> {
	constructor(app: App, private plugin: PiAgentPlugin, private status: McpStatus) {
		super(app);
		this.setPlaceholder(this.status.servers.length ? "MCP servers — pick one to sign in, reconnect or enable" : summarize(status));
		this.emptyStateText = summarize(status);
	}

	getSuggestions(query: string) {
		const q = query.toLowerCase();
		return this.status.servers.filter((s) => `${s.name} ${s.description ?? ""}`.toLowerCase().includes(q));
	}

	renderSuggestion(s: WireMcpServer, el: HTMLElement) {
		el.addClass("pi-mcp-item");
		const top = el.createDiv("pi-mcp-row");
		top.createSpan({ cls: "pi-mcp-name", text: s.name });
		top.createSpan({ cls: `pi-mcp-state pi-mcp-${s.state}`, text: STATE_LABEL[s.state] });
		if (s.state === "connected") top.createSpan({ cls: "pi-muted", text: `${s.tools} tool${s.tools === 1 ? "" : "s"}` });
		const action = actionOf(s);
		if (action) top.createSpan({ cls: "pi-mcp-action", text: action });
		if (s.description) el.createEl("small", { cls: "pi-muted pi-mcp-desc", text: s.description });
		if (s.error) el.createEl("small", { cls: "pi-mcp-error", text: s.error.split("\n")[0] });
	}

	async onChooseSuggestion(s: WireMcpServer) {
		switch (s.state) {
			case "disabled":
				if (s.disabledBy !== "settings") {
					new Notice(`Pi: ${s.name} has "enabled": false in ${s.source}.`);
					return;
				}
				await this.plugin.setMcpServerEnabled(s.name, true);
				return;
			case "needs-auth":
			case "signing-in":
				await signIn(this.plugin, s.name);
				return;
			case "connecting":
				return;
			default:
				await reconnect(this.plugin, s.name);
		}
	}
}
