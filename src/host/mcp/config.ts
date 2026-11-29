/*
 * MCP server configuration, read the way the pi CLI reads it: `~/.pi/agent/mcp.json`, then the vault's
 * `.pi/mcp.json` if the vault is trusted in `~/.pi/agent/trust.json`. Both use the `mcpServers` shape other MCP
 * clients share. A vault entry replaces a global entry with the same name; a vault entry without `command`, `url` or
 * `type` only overrides `enabled`, `exposure` and `toolExposure` of the global one.
 */
import { isMcpServerOverride, mcpNamespace, type McpHttpServerConfig, type McpStdioServerConfig, validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** How a server's tools reach the model. */
export type McpExposure = "direct" | "deferred" | "codemode" | "hidden";
const EXPOSURES: readonly McpExposure[] = ["direct", "deferred", "codemode", "hidden"];
const EXPOSURE_ALIASES: Record<string, McpExposure> = { "codemode-deferred": "codemode" };
const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"];

interface PiFields {
	exposure?: McpExposure;
	toolExposure?: Record<string, McpExposure>;
	auth?: { provider: string };
}
export type McpServerEntryConfig = (McpStdioServerConfig & PiFields) | (McpHttpServerConfig & PiFields);

export interface McpServerEntry {
	name: string;
	kind: "stdio" | "http";
	config: McpServerEntryConfig;
	/** The file that defines it. */
	source: string;
}

export interface McpConfig {
	servers: McpServerEntry[];
	errors: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate one entry: pi-mcp's shared fields, then pi's `exposure`/`toolExposure`. Returns the entry or an error. */
function validate(name: string, raw: unknown): { kind: "stdio" | "http"; config: McpServerEntryConfig } | string {
	let value = raw;
	if (isRecord(raw)) {
		const copy: Record<string, unknown> = { ...raw };
		if (typeof copy.exposure === "string") copy.exposure = EXPOSURE_ALIASES[copy.exposure] ?? copy.exposure;
		if (isRecord(copy.toolExposure)) {
			copy.toolExposure = Object.fromEntries(
				Object.entries(copy.toolExposure).map(([tool, exposure]) => [tool, typeof exposure === "string" ? (EXPOSURE_ALIASES[exposure] ?? exposure) : exposure]),
			);
		}
		value = copy;
	}
	const result = validateMcpServerConfig(name, value, {
		checkMetadataDocumentCallback: (callbackUrl) =>
			isClientMetadataDocumentCallback(callbackUrl) ? undefined : 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback',
	});
	if (result.kind === "invalid") return result.error;
	const config = result.config as McpServerEntryConfig;
	const list = EXPOSURES.map((e) => `"${e}"`).join(", ");
	if (config.exposure !== undefined && !EXPOSURES.includes(config.exposure)) return `server "${name}": exposure must be one of ${list}`;
	if (config.toolExposure !== undefined) {
		if (!isRecord(config.toolExposure)) return `server "${name}": toolExposure must map tool names to exposures`;
		for (const [tool, exposure] of Object.entries(config.toolExposure)) {
			if (!EXPOSURES.includes(exposure)) return `server "${name}": toolExposure "${tool}" must be one of ${list}`;
		}
	}
	return { kind: result.kind, config };
}

function readConfigFile(path: string, scope: "global" | "vault", servers: Map<string, McpServerEntry>, errors: string[]) {
	if (!existsSync(path)) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
	} catch (err) {
		errors.push(`${path}: ${(err as Error).message}`);
		return;
	}
	if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
		errors.push(`${path}: expected an object with an "mcpServers" object`);
		return;
	}
	for (const [name, value] of Object.entries((parsed.mcpServers ?? {}) as Record<string, unknown>)) {
		if (scope === "vault" && isRecord(value) && isMcpServerOverride(value)) {
			const base = servers.get(name);
			const extra = Object.keys(value).filter((key) => !OVERRIDE_KEYS.includes(key));
			if (!base) errors.push(`${path}: server "${name}" needs "command" or "url", or a global server to override`);
			else if (extra.length) errors.push(`${path}: server "${name}": an override can only set ${OVERRIDE_KEYS.join(", ")}`);
			else {
				const result = validate(name, { ...base.config, ...value });
				if (typeof result === "string") errors.push(`${path}: ${result}`);
				else servers.set(name, { ...base, config: result.config, source: path });
			}
			continue;
		}
		const result = validate(name, value);
		if (typeof result === "string") {
			errors.push(`${path}: ${result}`);
			continue;
		}
		// Names that differ only in `-` and `_` would share tool names.
		const clash = [...servers.keys()].find((other) => other !== name && mcpNamespace(other) === mcpNamespace(name));
		if (clash) {
			errors.push(`${path}: server "${name}" conflicts with "${clash}"`);
			continue;
		}
		if (scope === "vault" && result.config.auth) {
			errors.push(`${path}: server "${name}": auth is only allowed in the global mcp.json`);
			continue;
		}
		servers.set(name, { name, kind: result.kind, config: result.config, source: path });
	}
}

/** Whether pi's project trust (`trust.json`, nearest entry from `dir` upwards) covers `dir`. */
function isTrusted(agentDir: string, dir: string): boolean {
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"));
	} catch {
		return false;
	}
	if (!isRecord(data)) return false;
	for (let current = resolve(dir); ; current = dirname(current)) {
		if (typeof data[current] === "boolean") return data[current] as boolean;
		if (dirname(current) === current) return false;
	}
}

export function loadMcpConfig(agentDir: string, vault: string): McpConfig {
	const servers = new Map<string, McpServerEntry>();
	const errors: string[] = [];
	readConfigFile(join(agentDir, "mcp.json"), "global", servers, errors);
	if (isTrusted(agentDir, vault)) readConfigFile(join(vault, ".pi", "mcp.json"), "vault", servers, errors);
	return { servers: [...servers.values()], errors };
}

function patternRegExp(pattern: string): RegExp {
	return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

/** A tool's exposure: an exact `toolExposure` entry, else the first matching pattern, else the server's (default codemode). */
export function toolExposure(config: McpServerEntryConfig, tool: string): McpExposure {
	const overrides = config.toolExposure ?? {};
	if (overrides[tool] !== undefined) return overrides[tool];
	for (const [pattern, exposure] of Object.entries(overrides)) {
		if (pattern.includes("*") && patternRegExp(pattern).test(tool)) return exposure;
	}
	return config.exposure ?? "codemode";
}

/**
 * pi's Client ID Metadata Documents list `/callback` on localhost and 127.0.0.1, on any port. Without `callbackUrl`, such
 * a URI is used.
 */
export function isClientMetadataDocumentCallback(callbackUrl: string | undefined): boolean {
	if (callbackUrl === undefined) return true;
	const url = new URL(callbackUrl);
	return url.hostname !== "[::1]" && url.pathname === "/callback";
}

// ---- config values ----------------------------------------------------------

const commandCache = new Map<string, string | undefined>();

/**
 * pi's config value syntax: `!command` (the whole value) runs a shell command and uses its output; `$VAR` and `${VAR}`
 * expand environment variables; `$$` and `$!` escape `$` and `!`. Throws when a variable is unset or the command fails.
 */
export function resolveConfigValue(value: string, what: string): string {
	if (value.startsWith("!")) {
		if (!commandCache.has(value)) {
			let out: string | undefined;
			try {
				out = execSync(value.slice(1), { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
			} catch {
				out = undefined;
			}
			commandCache.set(value, out);
		}
		const out = commandCache.get(value);
		if (out === undefined) throw new Error(`${what}: the command \`${value.slice(1)}\` failed or printed nothing`);
		return out;
	}
	const missing: string[] = [];
	const resolved = value.replace(/\$(\$|!)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, escaped, braced, bare) => {
		if (escaped) return escaped;
		const name = braced ?? bare;
		const env = process.env[name];
		if (!env) missing.push(name);
		return env ?? "";
	});
	if (missing.length) throw new Error(`${what}: ${missing.map((n) => `$${n}`).join(", ")} ${missing.length > 1 ? "are" : "is"} not set`);
	return resolved;
}

export function resolveRecord(values: Record<string, string> | undefined, what: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(values ?? {})) out[key] = resolveConfigValue(value, `${what} "${key}"`);
	return out;
}

/** `~` and `~/…` name the home directory, as in a shell. */
export function expandHome(value: string): string {
	if (value === "~") return homedir();
	return value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
}
