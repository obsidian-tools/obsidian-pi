/*
 * The panel's agent: a pi-durable Harness in its own Node process, driven by the plugin over JSONL on stdio
 * (src/protocol.ts). Conversations, model turns and tool calls are committed to SQLite before anything is shown, so a
 * run that Obsidian quit or crashed in the middle of picks up where it stopped when the panel starts again.
 *
 * stdout carries only protocol records; everything else goes to stderr.
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth";
import {
	type AgentChange,
	type Conversation,
	type ConversationId,
	type ConversationView,
	type ConversationWatch,
	createRegistry,
	defineDoc,
	defineExtension,
	type EntryRecord,
	Harness,
	hook,
	LiveDoc,
	type SubmissionDraft,
	ToolTask,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import {
	OBSIDIAN_USER_ENTRY,
	type HostCommand,
	type HostConfig,
	type HostEvent,
	type HostState,
	AUTO_FAST_MODEL,
	type ModelCheck,
	type ModelStatus,
	type OneshotResult,
	type Snapshot,
	type WireEntry,
	type WireLive,
	type WireModel,
} from "../protocol";
import { McpManager } from "./mcp";
import { automaticFastModel, loadModels, piDir, readPiSettings } from "./models";
import { createVaultExtension } from "./prompt";

// Libraries may log; keep stdout for the protocol.
for (const level of ["log", "info", "warn", "debug"] as const) console[level] = (...args: unknown[]) => console.error(...args);

const ctx: Context = BACKGROUND_CONTEXT;
const config: HostConfig = JSON.parse(process.argv[2] ?? "{}");
if (!config.vault || !config.storagePath) {
	console.error("usage: host.js '<HostConfig JSON>'");
	process.exit(2);
}

function send(event: HostEvent) {
	process.stdout.write(`${JSON.stringify(event)}\n`);
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// ---- models and auth ------------------------------------------------------

// Bundle the OAuth flows (token refresh) instead of loading them from pi-ai's own files, which aren't shipped.
registerLazyOAuthFlows();
// pi's ModelRuntime plus the providers your pi extensions register (pi-sub-anthropic, …).
const loaded = await loadModels();
const models = loaded.models;
if (loaded.extensionProviders.length) console.error(`[models] extension providers: ${loaded.extensionProviders.join(", ")}`);
for (const p of loaded.problems) console.error(`[models] ${p}`);

function wireModel(provider: string, id: string): WireModel {
	const m = models.getModel(provider, id);
	return { provider, id, name: m?.name, reasoning: m?.reasoning };
}

/** The agent new conversations start with: the plugin's setting, else pi's defaults, else the first usable model. */
async function defaultAgent(): Promise<AgentChange> {
	const pi = readPiSettings();
	const thinkingLevel = (config.thinkingLevel || pi.defaultThinkingLevel || "medium") as AgentChange["thinkingLevel"];
	const candidates: Array<[string, string]> = [];
	const slash = config.model?.indexOf("/") ?? -1;
	if (config.model && slash > 0) candidates.push([config.model.slice(0, slash), config.model.slice(slash + 1)]);
	if (pi.defaultProvider && pi.defaultModel) candidates.push([pi.defaultProvider, pi.defaultModel]);
	for (const [provider, modelId] of candidates) {
		if (models.getModel(provider, modelId)) return { model: { provider, modelId }, thinkingLevel };
	}
	const first = (await models.getAvailable())[0];
	return first ? { model: { provider: first.provider, modelId: first.id }, thinkingLevel } : { thinkingLevel };
}

// ---- harness --------------------------------------------------------------

/** Which conversation the panel shows, kept in the session so it survives restarts. */
const Current = defineDoc<{ conversationId: number | null }>({
	kind: "obsidian.current",
	version: 1,
	scope: "session",
	initial: () => ({ conversationId: null }),
	checkpointWhen: () => true,
});

/** Tell the plugin when a model-issued tool call runs, so its file changes land in note history under Pi's name. */
const HistoryHooks = defineExtension({
	name: "obsidian-history",
	hooks: [
		hook(ToolTask, {
			beforeTool: (call) => {
				if (!call.parent) send({ type: "tool_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
				return undefined;
			},
			afterTool: (call, result) => {
				if (!call.parent) send({ type: "tool_end", toolCallId: call.id, isError: !!result.isError });
				return undefined;
			},
		}),
	],
});

const registry = createRegistry();
registry.install(CodingTools);
registry.install(createVaultExtension(config.vault));
registry.install(HistoryHooks);

// MCP servers from pi's mcp.json; their tools appear as they connect.
const mcp = new McpManager({
	agentDir: piDir,
	vault: config.vault,
	registry,
	disabled: config.disabledMcpServers ?? [],
	clientVersion: "0.1.0",
	context: ctx,
	onStatus: (status) => send({ type: "mcp", status }),
});
mcp.start();

mkdirSync(dirname(config.storagePath), { recursive: true });
const storage = await openNodeSqliteStorage(config.storagePath);
const harness = await Harness.open(
	storage,
	{
		models,
		registry,
		env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? config.vault }),
		onReport: (report) => {
			console.error(`[report] ${report.kind}`, report.error);
			send({ type: "report", kind: report.kind, message: errorText(report.error) });
		},
	},
	ctx,
);

void harness.closed.then((end) => {
	if (end.kind === "failed") {
		console.error("Session failed:", end.error);
		process.exit(1);
	}
});

// ---- the current conversation ----------------------------------------------

let current!: Conversation;
let watch: ConversationWatch | null = null;
let lastEntryId = 0;
let lastLive = "";
let lastAgent = "";
/** The newest view the panel was sent, for a panel that (re)attaches. */
let lastView: ConversationView | null = null;

function wireEntry(e: EntryRecord): WireEntry {
	return { id: Number(e.id), kind: e.kind, model: e.model as any[] | undefined, data: e.data, head: e.head === undefined ? undefined : Number(e.head) };
}

async function stateOf(live: WireLive | undefined): Promise<HostState> {
	const agent = await current.agent(ctx);
	return {
		conversationId: Number(current.id),
		model: agent.model ? wireModel(agent.model.provider, agent.model.modelId) : undefined,
		thinkingLevel: agent.thinkingLevel,
		isStreaming: !!live?.run,
		storagePath: config.storagePath,
	};
}

async function snapshotOf(view: ConversationView): Promise<Snapshot> {
	const live = (view.docs["pi.live"] ?? {}) as WireLive;
	return { state: await stateOf(live), entries: view.entries.map(wireEntry), live, truncated: view.before !== undefined };
}

async function onView(view: ConversationView) {
	lastView = view;
	const entries = view.entries.filter((e) => Number(e.id) > lastEntryId);
	if (entries.length) {
		lastEntryId = Number(entries[entries.length - 1].id);
		send({ type: "entries", entries: entries.map(wireEntry) });
	}
	const live = (view.docs["pi.live"] ?? {}) as WireLive;
	const liveJson = JSON.stringify(live);
	const agentJson = JSON.stringify(view.docs["pi.agent"] ?? {});
	const runChanged = !!JSON.parse(lastLive || "{}").run !== !!live.run;
	if (liveJson !== lastLive) {
		lastLive = liveJson;
		send({ type: "live", live });
	}
	if (agentJson !== lastAgent || runChanged) {
		lastAgent = agentJson;
		send({ type: "state", state: await stateOf(live) });
	}
}

/** Show `conversation` in the panel: send its recent transcript, then follow it. */
async function attach(conversation: Conversation) {
	const previous = watch;
	watch = null;
	await previous?.stop().catch(() => {});
	current = conversation;
	const w = await conversation.watch(ctx, { min: 200, max: 400 });
	watch = w;
	const view = w.value;
	lastView = view;
	lastEntryId = Number(view.entries[view.entries.length - 1]?.id ?? 0);
	lastLive = JSON.stringify(view.docs["pi.live"] ?? {});
	lastAgent = JSON.stringify(view.docs["pi.agent"] ?? {});
	send({ type: "snapshot", ...(await snapshotOf(view)) });
	w.start(async (call) => {
		if (watch !== w || call.kind !== "value") return;
		await onView(call.value);
	});
}

async function newConversation(agent: AgentChange): Promise<Conversation> {
	const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
	await harness.commit(async (tx) => {
		(await tx.doc(Current)).conversationId = Number(conversation.id);
	}, ctx);
	return conversation;
}

async function openCurrent(): Promise<Conversation> {
	if (!config.newSession) {
		const id = (await harness.snapshot(Current, ctx))?.conversationId;
		const existing = id == null ? undefined : await harness.conversation(id as ConversationId, ctx);
		if (existing) return existing;
	}
	return newConversation(await defaultAgent());
}

// ---- one-shot calls (selection actions) -------------------------------------------

/**
 * The model a oneshot uses: `requested` ("provider/modelId") if it exists and its provider has a login, else the panel's
 * model, with the reason.
 */
async function modelStatus(spec: string): Promise<ModelStatus> {
	const want = spec.trim();
	const slash = want.indexOf("/");
	const provider = slash > 0 ? want.slice(0, slash) : "";
	const id = slash > 0 ? want.slice(slash + 1) : "";
	if (!provider || !id) return { problem: `"${want}" isn't in provider/model form` };
	if (!models.getModel(provider, id)) {
		const known = models.getProvider(provider);
		return { problem: known ? `${known.name} has no model "${id}"` : `Unknown provider "${provider}" (pi extensions' providers aren't loaded here)` };
	}
	const model = wireModel(provider, id);
	if (!(await models.checkAuth(provider).catch(() => undefined))) return { model, problem: `No login or API key for ${models.getProvider(provider)?.name ?? provider} (run pi /login)` };
	return { model };
}

/**
 * The model a oneshot uses: `requested` ("provider/modelId") if it exists and its provider has auth, else the panel's
 * model, with the reason. Empty means "same as the panel" and isn't a fallback.
 */
async function oneshotModel(requested: string | undefined): Promise<ModelCheck> {
	let fallbackReason: string | undefined;
	if (requested?.trim() === AUTO_FAST_MODEL) {
		const panel = (await current.agent(ctx)).model;
		const auto = await automaticFastModel(models, panel?.provider);
		if (auto) return { model: wireModel(auto.provider, auto.id), automatic: true };
		fallbackReason = "No Haiku model is available for your logins";
	} else if (requested?.trim()) {
		const status = await modelStatus(requested);
		if (!status.problem) return { model: status.model };
		fallbackReason = status.problem;
	}
	const agent = await current.agent(ctx);
	return { model: agent.model ? wireModel(agent.model.provider, agent.model.modelId) : undefined, fallbackReason };
}

/** The first line of a provider error, without the request details and stack pi-ai appends. */
function shortError(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.split(/; details=|\n/)[0];
}

async function oneshot(cmd: Extract<HostCommand, { type: "oneshot" }>): Promise<OneshotResult> {
	const check = await oneshotModel(cmd.model);
	if (!check.model) throw new Error(`${check.fallbackReason ?? "No model"}, and the panel has no model either`);
	try {
		return { ...check, text: await oneshotCall(check.model, cmd) };
	} catch (err) {
		// The fast model looked usable but failed (an expired login, say): the panel's model gets one try.
		const panel = (await current.agent(ctx)).model;
		const same = !panel || (panel.provider === check.model.provider && panel.modelId === check.model.id);
		if (check.fallbackReason || same) throw new Error(shortError(err));
		const fallback: ModelCheck = { model: wireModel(panel.provider, panel.modelId), fallbackReason: `${check.model.provider}/${check.model.id} failed: ${shortError(err)}` };
		try {
			return { ...fallback, text: await oneshotCall(fallback.model!, cmd) };
		} catch (err2) {
			throw new Error(`${fallback.fallbackReason}; the panel's model failed too: ${shortError(err2)}`);
		}
	}
}

async function oneshotCall(wire: WireModel, cmd: Extract<HostCommand, { type: "oneshot" }>): Promise<string> {
	const model = models.getModel(wire.provider, wire.id);
	if (!model) throw new Error(`Unknown model ${wire.provider}/${wire.id}`);
	const signal = AbortSignal.timeout(120_000);
	const reply = await models.completeSimple(
		model,
		{ systemPrompt: cmd.system, messages: [{ role: "user", content: cmd.prompt, timestamp: Date.now() }] },
		{ maxTokens: cmd.maxTokens ?? 4096, signal },
	);
	if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? `The model stopped (${reply.stopReason})`);
	const text = reply.content
		.map((c) => (c.type === "text" ? c.text : ""))
		.join("")
		.trim();
	if (!text) throw new Error("The model returned nothing");
	return text;
}

async function isBusy(): Promise<boolean> {
	return !!(await harness.snapshot(LiveDoc, current.id, ctx))?.run;
}

// ---- commands ---------------------------------------------------------------

async function handle(cmd: HostCommand): Promise<unknown> {
	switch (cmd.type) {
		case "get_snapshot":
			if (!lastView) throw new Error("Not attached yet");
			return snapshotOf(lastView);
		case "get_state":
			return stateOf((await harness.snapshot(LiveDoc, current.id, ctx)) as WireLive | undefined);
		case "get_models":
			return (await models.getAvailable()).map((m) => ({ provider: m.provider, id: m.id, name: m.name, reasoning: m.reasoning, providerName: models.getProvider(m.provider)?.name }));
		case "set_model":
			if (!models.getModel(cmd.provider, cmd.modelId)) throw new Error(`Unknown model ${cmd.provider}/${cmd.modelId}`);
			await current.configure({ model: { provider: cmd.provider, modelId: cmd.modelId } }, ctx);
			return null;
		case "set_thinking":
			await current.configure({ thinkingLevel: cmd.level as AgentChange["thinkingLevel"] }, ctx);
			return null;
		case "prompt": {
			// The first prompt waits briefly for MCP servers, so their tools are there.
			await mcp.whenReady();
			await mcp.refreshSignIns();
			const busy = await isBusy();
			const data: Record<string, string> = { body: cmd.data.body };
			if (cmd.data.context) data.context = cmd.data.context;
			const draft: SubmissionDraft = {
				type: "input",
				content: cmd.content,
				whenBusy: cmd.steer ? "steer" : "followUp",
				entry: { kind: OBSIDIAN_USER_ENTRY, data },
			};
			await current.submit(draft, ctx);
			return { disposition: busy ? (cmd.steer ? "steered" : "queued") : "started" };
		}
		case "continue":
			await current.submit({ type: "continue" }, ctx);
			return null;
		case "abort":
			await current.abort(ctx);
			return null;
		case "new_session": {
			// Don't leave a run going where nobody can see it.
			if (await isBusy()) await current.abort(ctx);
			const agent = await current.agent(ctx);
			await attach(await newConversation({ model: agent.model ?? null, thinkingLevel: agent.thinkingLevel }));
			return null;
		}
		case "get_mcp":
			return mcp.status();
		case "mcp_sign_in":
			return mcp.signIn(cmd.server);
		case "mcp_reconnect":
			await mcp.reconnect(cmd.server);
			return null;
		case "oneshot":
			return oneshot(cmd);
		case "check_model":
			return oneshotModel(cmd.model);
		case "model_status":
			return modelStatus(cmd.model);
	}
}

// Commands run one at a time, in order (a prompt sent right after "new session" goes to the new conversation), except
// reads, which answer at once.
let queue: Promise<unknown> = Promise.resolve();
function dispatch(id: string, cmd: HostCommand) {
	const run = async () => {
		try {
			send({ type: "response", id, success: true, data: await handle(cmd) });
		} catch (err) {
			send({ type: "response", id, success: false, error: errorText(err) });
		}
	};
	if (
		cmd.type === "get_snapshot" ||
		cmd.type === "get_state" ||
		cmd.type === "get_models" ||
		cmd.type === "get_mcp" ||
		cmd.type === "mcp_sign_in" ||
		cmd.type === "mcp_reconnect" ||
		// Outside the conversation, so they don't wait behind it (and several can run at once).
		cmd.type === "oneshot" ||
		cmd.type === "check_model" ||
		cmd.type === "model_status"
	)
		void run();
	else queue = queue.then(run);
}

// ---- lifecycle --------------------------------------------------------------

let closing = false;
async function shutdown(code = 0) {
	if (closing) return;
	closing = true;
	// Everything is committed as it happens, so a slow close can be cut short safely.
	setTimeout(() => process.exit(code), 2500).unref();
	try {
		await watch?.stop();
		await Promise.all([harness.close(ctx), mcp.close()]);
	} catch (err) {
		console.error("close failed:", err);
	}
	process.exit(code);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

await attach(await openCurrent());
// Continue any run the last process left unfinished, once MCP servers had a moment to connect, so a resumed run finds
// their tools. Commands that change the conversation wait for it; reads answer at once.
queue = mcp.whenReady().then(() => harness.resume());

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (!line.trim()) return;
	let msg: { id?: string } & HostCommand;
	try {
		msg = JSON.parse(line);
	} catch {
		console.error("unparseable command", line);
		return;
	}
	dispatch(msg.id ?? "", msg);
});
// The plugin closing stdin asks for an orderly shutdown.
rl.on("close", () => void shutdown());
