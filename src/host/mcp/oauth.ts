/*
 * OAuth for remote MCP servers, sharing the pi CLI's credentials: `~/.pi/agent/mcp-auth.json`, keyed by server name and
 * URL, written under the same file lock, with the same per-server refresh lock. A server signed in with
 * `pi mcp login <server>` works in the panel and the other way round, and a token one of them rotates is never lost to
 * the other. The panel identifies itself as pi (pi's Client ID Metadata Documents on pi.dev), so a client one
 * registered is the other's too.
 */
import { oauthErrorHtml, oauthSuccessHtml } from "@earendil-works/pi-ai/utils/oauth-page";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import {
	completeMcpSignIn,
	createMcpAuthProvider as createAuthProvider,
	listenForLoopbackSignIn,
	type McpAuthProvider,
	type McpClientMetadataDocuments,
	type McpOAuthServerStore,
	type McpOAuthSettings,
	type McpOAuthState,
	McpRefreshLockBusyError,
	type OAuthChallenge,
	startMcpSignIn,
	waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { isClientMetadataDocumentCallback } from "./config";

/** A refresh lock its holder stopped renewing (the process was killed) is taken over after this. */
const REFRESH_LOCK_STALE_MS = 20_000;
/** How long to wait for another process's refresh: longer than a stale lock lives. */
const REFRESH_LOCK_WAIT_MS = 25_000;
const REFRESH_LOCK_RETRY_MS = 100;

type States = Record<string, McpOAuthState>;

function parseStates(content: string | undefined): States {
	if (!content?.trim()) return {};
	const parsed = JSON.parse(content);
	return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
}

/** Keys of a server's state: by name and URL, and the legacy key by URL alone that older pi versions wrote. */
function storeKeys(name: string, serverUrl: string) {
	const legacyKey = String(new URL(serverUrl));
	return { key: `${mcpNamespace(name)}|${legacyKey}`, legacyKey };
}

export class McpCredentialStore {
	private path: string;

	constructor(private agentDir: string) {
		this.path = join(agentDir, "mcp-auth.json");
	}

	/** Read-modify-write under the file lock the pi CLI takes (proper-lockfile on the file itself). */
	private withFileLock<T>(fn: (current: string | undefined) => { result: T; next?: string }): T {
		mkdirSync(this.agentDir, { recursive: true, mode: 0o700 });
		if (!existsSync(this.path)) writeFileSync(this.path, "{}", { mode: 0o600 });
		let release: (() => void) | undefined;
		for (let attempt = 1; ; attempt++) {
			try {
				release = lockfile.lockSync(this.path);
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if ((code !== "ELOCKED" && code !== "EBUSY") || attempt === 10) throw err;
				const until = Date.now() + 20;
				while (Date.now() < until) {
					// Synchronous wait, as the CLI does.
				}
			}
		}
		try {
			const { result, next } = fn(existsSync(this.path) ? readFileSync(this.path, "utf8") : undefined);
			if (next !== undefined) writeFileSync(this.path, next, { mode: 0o600 });
			return result;
		} finally {
			release();
		}
	}

	forServer(name: string, serverUrl: string): McpOAuthServerStore {
		const { key, legacyKey } = storeKeys(name, serverUrl);
		return {
			// The first server to load legacy state takes it over.
			load: () =>
				this.withFileLock((current) => {
					const states = parseStates(current);
					if (states[key] || !states[legacyKey]) return { result: states[key] };
					states[key] = states[legacyKey];
					delete states[legacyKey];
					return { result: states[key], next: `${JSON.stringify(states, null, 2)}\n` };
				}),
			save: (state) =>
				this.withFileLock((current) => {
					const states = parseStates(current);
					states[key] = state;
					return { result: undefined, next: `${JSON.stringify(states, null, 2)}\n` };
				}),
			withRefreshLock: (fn) => this.withRefreshLock(key, fn),
		};
	}

	/** The stored access token of a server, to notice a sign-in another process (the pi CLI) did. Doesn't take the lock. */
	accessToken(name: string, serverUrl: string): string | undefined {
		const { key, legacyKey } = storeKeys(name, serverUrl);
		try {
			const states = parseStates(readFileSync(this.path, "utf8"));
			return (states[key] ?? states[legacyKey])?.tokens?.access_token;
		} catch {
			return undefined;
		}
	}

	/** A lock file per server, shared with the CLI. Throws `McpRefreshLockBusyError` when another process keeps it. */
	private async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
		mkdirSync(this.agentDir, { recursive: true, mode: 0o700 });
		const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
		const release = await lockfile
			.lock(join(this.agentDir, `mcp-auth-refresh-${hash}`), {
				realpath: false,
				stale: REFRESH_LOCK_STALE_MS,
				retries: { retries: REFRESH_LOCK_WAIT_MS / REFRESH_LOCK_RETRY_MS, factor: 1, minTimeout: REFRESH_LOCK_RETRY_MS, maxTimeout: REFRESH_LOCK_RETRY_MS },
				onCompromised: () => {},
			})
			.catch((err) => {
				if ((err as NodeJS.ErrnoException).code === "ELOCKED") throw new McpRefreshLockBusyError();
				throw err;
			});
		try {
			return await fn();
		} finally {
			await release().catch(() => undefined);
		}
	}
}

const PI_CLIENT_METADATA_DOCUMENTS: McpClientMetadataDocuments = {
	baseUrl: "https://pi.dev/oauth",
	listsRedirectUrl: isClientMetadataDocumentCallback,
};
const PI_CLIENT = { clientName: "pi", clientMetadataDocuments: PI_CLIENT_METADATA_DOCUMENTS };

export function createMcpAuthProvider(options: {
	serverUrl: string;
	store: McpOAuthServerStore;
	settings: () => McpOAuthSettings;
	onChallenge: (challenge: OAuthChallenge) => void;
}): McpAuthProvider {
	return createAuthProvider({ ...options, ...PI_CLIENT });
}

function renderCallbackPage(page: { ok: true } | { ok: false; message: string; details?: string }) {
	return page.ok ? oauthSuccessHtml("Signed in to the MCP server. You may now close this page.") : oauthErrorHtml(page.message, page.details);
}

/**
 * Sign in to an MCP server: refresh the stored tokens when possible, otherwise the browser authorization code flow on
 * a loopback callback. `onAuthorizationUrl` gets the page to open; the returned promise settles once the sign-in
 * completes, fails, or `signal` aborts it.
 */
export async function signInMcpServer(options: {
	serverUrl: string;
	store: McpOAuthServerStore;
	settings: McpOAuthSettings;
	challenge?: OAuthChallenge;
	signal?: AbortSignal;
	onAuthorizationUrl: (url: string) => void;
}): Promise<void> {
	const { serverUrl, store, settings, challenge, signal } = options;
	const { callback, redirectUrl } = await listenForLoopbackSignIn({
		serverUrl,
		store,
		settings,
		clientMetadataDocuments: PI_CLIENT_METADATA_DOCUMENTS,
		renderPage: renderCallbackPage,
	});
	try {
		const signIn = { serverUrl, store, settings, redirectUrl, challenge, signal, ...PI_CLIENT };
		const authorization = await startMcpSignIn(signIn);
		if (authorization.kind === "authorized") return;
		options.onAuthorizationUrl(authorization.authorizationUrl);
		const response = await waitForLoopbackSignIn({ callback, authorization, signal });
		await completeMcpSignIn({ ...signIn, authorization, response });
	} finally {
		await callback.close();
	}
}
