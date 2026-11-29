import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import lockfile from "proper-lockfile";

/**
 * pi-ai credential store over pi's own `~/.pi/agent/auth.json`, so the panel uses the logins (API keys, OAuth) you
 * already set up with `pi /login`. Writes (OAuth refreshes) take the same `proper-lockfile` lock the pi CLI takes, so a
 * token rotated by one is never clobbered by the other.
 */
export class AuthJsonStore implements CredentialStore {
	constructor(private path: string) {}

	private load(): Record<string, Credential> {
		try {
			const text = readFileSync(this.path, "utf8").replace(/^\uFEFF/, "");
			const parsed = JSON.parse(text);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw new Error(`Couldn't read ${this.path}: ${(err as Error).message}`);
		}
	}

	private async withLock<T>(fn: (data: Record<string, Credential>) => Promise<{ result: T; next?: Record<string, Credential> }>, options?: AuthOperationOptions): Promise<T> {
		options?.signal?.throwIfAborted();
		if (!existsSync(this.path)) {
			mkdirSync(dirname(this.path), { recursive: true });
			writeFileSync(this.path, "{}", { mode: 0o600 });
		}
		const release = await lockfile.lock(this.path, { stale: 30_000, retries: { retries: 20, minTimeout: 20, maxTimeout: 1000 } });
		try {
			const { result, next } = await fn(this.load());
			if (next) writeFileSync(this.path, JSON.stringify(next, null, 2), { mode: 0o600 });
			return result;
		} finally {
			await release().catch(() => {});
		}
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const credential = this.load()[providerId];
		if (credential?.type !== "api_key" || !credential.key) return credential;
		return { ...credential, key: resolveKey(credential.key, credential.env) };
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		options?.signal?.throwIfAborted();
		return Object.entries(this.load()).map(([providerId, c]) => ({ providerId, type: c.type }));
	}

	modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions): Promise<Credential | undefined> {
		return this.withLock(async (data) => {
			const next = await fn(data[providerId]);
			if (next === undefined) return { result: data[providerId] };
			return { result: next, next: { ...data, [providerId]: next } };
		}, options);
	}

	delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		return this.withLock(async (data) => {
			const { [providerId]: _removed, ...rest } = data;
			return { result: undefined, next: rest };
		}, options);
	}
}

const commandCache = new Map<string, string | undefined>();

/**
 * pi's auth.json key syntax: `!command` runs a shell command and uses its output; `$VAR` / `${VAR}` expand environment
 * variables (the credential's own `env` first); anything else is the key itself.
 */
function resolveKey(config: string, env?: Record<string, string>): string | undefined {
	if (config.startsWith("!")) {
		if (!commandCache.has(config)) {
			let out: string | undefined;
			try {
				out = execSync(config.slice(1), { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
			} catch {
				out = undefined;
			}
			commandCache.set(config, out);
		}
		return commandCache.get(config);
	}
	const lookup = (name: string) => env?.[name] || process.env[name] || "";
	const value = config.replace(/\$(\$|!)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, escaped, braced, bare) =>
		escaped ?? lookup(braced ?? bare),
	);
	return value || undefined;
}
