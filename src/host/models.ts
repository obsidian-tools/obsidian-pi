/*
 * The host's model catalog: pi's own ModelRuntime (built-in providers, ~/.pi/agent/models.json overrides, auth.json
 * logins), plus the providers your pi extensions register, so `pi-sub-anthropic/...` and other extension providers
 * work in the panel exactly as they do in the pi CLI.
 *
 * Extensions load with pi's own loader (`discoverAndLoadExtensions`): the auto-discovered ~/.pi/agent/extensions and
 * the `extensions` paths in ~/.pi/agent/settings.json. Only their provider registrations are used here; their tools,
 * commands and event handlers never run, since the panel's agent is pi-durable, not a pi CLI session. `packages`
 * (npm:/git: entries) aren't resolved. A broken or missing extension only loses its providers.
 */
import type { Models } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AuthJsonStore } from "./auth";

export const piDir = join(homedir(), ".pi", "agent");

export interface PiSettings {
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: string;
	extensions?: string[];
}

export function readPiSettings(): PiSettings {
	try {
		return JSON.parse(readFileSync(join(piDir, "settings.json"), "utf8"));
	} catch {
		return {};
	}
}

export interface LoadedModels {
	models: Models;
	/** Providers registered by extensions, e.g. ["pi-sub-anthropic"]. */
	extensionProviders: string[];
	/** Extensions that failed to load or register, for the log. */
	problems: string[];
}

export async function loadModels(): Promise<LoadedModels> {
	const runtime = await ModelRuntime.create({
		credentials: new AuthJsonStore(join(piDir, "auth.json")),
		modelsPath: join(piDir, "models.json"),
	});
	const extensionProviders: string[] = [];
	const problems: string[] = [];
	try {
		// cwd = the agent dir, so no vault-local .pi/extensions load (the CLI only loads those for trusted projects).
		const result = await withTimeout(discoverAndLoadExtensions(readPiSettings().extensions ?? [], piDir, piDir), 15_000);
		for (const e of result.errors) problems.push(`${e.path}: ${e.error.split("\n")[0]}`);
		for (const { name, config, extensionPath } of result.runtime.pendingProviderRegistrations) {
			try {
				runtime.registerProvider(name, config);
				extensionProviders.push(name);
			} catch (err) {
				problems.push(`${extensionPath}: provider ${name}: ${(err as Error).message}`);
			}
		}
	} catch (err) {
		problems.push(`extensions: ${(err as Error).message}`);
	}
	return { models: runtime, extensionProviders, problems };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
		p.then(
			(v) => (clearTimeout(t), resolve(v)),
			(e) => (clearTimeout(t), reject(e)),
		);
	});
}

/** Providers tried, in order, for the automatic fast model after the panel model's own provider. */
const FAST_PROVIDER_PREFERENCE = ["pi-sub-anthropic", "anthropic"];

/**
 * The automatic fast model: the newest usable Haiku, preferring the panel model's provider (so it rides the same
 * login), then pi-sub-anthropic, then anthropic. Undefined when no Haiku is usable.
 */
export async function automaticFastModel(models: Models, panelProvider: string | undefined): Promise<{ provider: string; id: string } | undefined> {
	const available = (await models.getAvailable()).filter((m) => /haiku/i.test(m.id) && !/latest/i.test(m.id));
	const order = [...new Set([panelProvider, ...FAST_PROVIDER_PREFERENCE].filter((p): p is string => !!p))];
	for (const provider of order) {
		const best = available
			.filter((m) => m.provider === provider)
			.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))[0];
		if (best) return { provider: best.provider, id: best.id };
	}
	return undefined;
}
