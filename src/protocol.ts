/*
 * JSONL protocol between the Obsidian plugin and its pi-durable host process (src/host).
 *
 * The plugin sends commands with an `id`; the host answers each with a `response` record and, independently, streams
 * events describing the current conversation: a full `snapshot` on attach, then appended `entries` and changes to the
 * conversation's live state (streamed partial answer, running tools, run status).
 */

/** Entry kind the panel places user input as, so the transcript keeps the typed text apart from the attached context. */
export const OBSIDIAN_USER_ENTRY = "obsidian.user";

export interface ObsidianUserData {
	/** What the user typed. */
	body: string;
	/** The workspace/linked-notes context block sent ahead of it, if any. */
	context?: string;
}

/** A transcript entry as the host forwards it (pi-durable's EntryRecord, JSON). */
export interface WireEntry {
	id: number;
	kind: string;
	model?: any[];
	data?: any;
	head?: number;
}

export interface WireModel {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
	/** The provider's readable name (get_models only). */
	providerName?: string;
}

export interface HostState {
	conversationId: number;
	model?: WireModel;
	thinkingLevel?: string;
	isStreaming: boolean;
	/** Where the durable session is stored. */
	storagePath: string;
}

/** pi-durable's LiveState (`docs["pi.live"]`), loosely typed. */
export interface WireLive {
	run?: { taskId: number; inputs: number[]; turns: number };
	generation?: {
		attempt: number;
		message?: any;
		retry?: { at: number; error: string };
		deferred?: { pollAt: number };
	};
	tools?: Array<{ callId: string; name: string; status: string; output?: string; entry?: number }>;
	compactions?: Array<{ taskId: number; trigger: string; attempt: number; retry?: { at: number; error: string } }>;
	compactionFailure?: { taskId: number; trigger: string; error: string };
	runFailure?: { taskId: number; reason: string; detail?: string };
}

export interface Snapshot {
	state: HostState;
	/** The newest entries of the current conversation, oldest first. */
	entries: WireEntry[];
	live: WireLive;
	/** Older entries exist that aren't included. */
	truncated: boolean;
}

/** One configured MCP server, as the panel shows it. */
export interface WireMcpServer {
	name: string;
	transport: "stdio" | "http";
	state: "disabled" | "connecting" | "connected" | "needs-auth" | "signing-in" | "failed" | "disconnected" | "closed";
	/** Why it's disabled: `enabled: false` in mcp.json, or the plugin settings. */
	disabledBy?: "config" | "settings";
	error?: string;
	/** Tools the model can reach. */
	tools: number;
	exposure: string;
	description?: string;
	/** The mcp.json that defines it. */
	source: string;
	/** Signs in with OAuth. */
	oauth: boolean;
}

export interface McpStatus {
	servers: WireMcpServer[];
	/** Invalid configuration entries. */
	errors: string[];
}

export type HostCommand =
	| { type: "get_snapshot" }
	| { type: "get_state" }
	| { type: "get_models" }
	| { type: "set_model"; provider: string; modelId: string }
	| { type: "set_thinking"; level: string }
	| { type: "prompt"; content: string; data: ObsidianUserData; steer?: boolean }
	| { type: "continue" }
	| { type: "abort" }
	| { type: "new_session" }
	| { type: "get_mcp" }
	/** Answers with `{ authorizationUrl? }`: the page to open, or nothing when stored tokens were enough. */
	| { type: "mcp_sign_in"; server: string }
	| { type: "mcp_reconnect"; server: string }
	/**
	 * A one-shot, tool-less model call outside the conversation (selection actions). `model` is "provider/modelId"; when
	 * it's empty or unusable, the panel's model answers instead. Answers with a OneshotResult.
	 */
	| { type: "oneshot"; model?: string; system: string; prompt: string; maxTokens?: number }
	/** Whether `model` ("provider/modelId") would answer a oneshot, or what falls back. Answers with a ModelCheck. */
	| { type: "check_model"; model: string }
	/** Whether "provider/modelId" is usable: known to pi-ai and its provider has auth. Answers with a ModelStatus. */
	| { type: "model_status"; model: string };

export interface ModelStatus {
	/** The model, if pi-ai knows it. */
	model?: WireModel;
	/** Why it can't be used (bad form, unknown model, no login); absent when it can. */
	problem?: string;
}

/** Which model a oneshot uses. */
export interface ModelCheck {
	/** The model that will answer, if any. */
	model?: WireModel;
	/** Why the requested model isn't used (the panel's model answers instead). */
	fallbackReason?: string;
	/** The model was picked automatically (fast model "auto"). */
	automatic?: boolean;
}

/** Fast model setting meaning "the newest Haiku you can use, preferring the panel's provider, then pi-sub-anthropic". */
export const AUTO_FAST_MODEL = "auto";

export interface OneshotResult extends ModelCheck {
	text: string;
}

export type HostEvent =
	/** The panel's conversation changed (startup, new session): render this instead of what's shown. */
	| ({ type: "snapshot" } & Snapshot)
	| { type: "entries"; entries: WireEntry[] }
	| { type: "live"; live: WireLive }
	| { type: "state"; state: HostState }
	/** A model-issued tool call is about to run (for note history). */
	| { type: "tool_start"; toolCallId: string; toolName: string; args: Record<string, unknown> }
	| { type: "tool_end"; toolCallId: string; isError: boolean }
	/** A failure the harness reported without failing a call: a faulted task, a throwing hook, ... */
	| { type: "report"; kind: string; message: string }
	/** The MCP servers' status changed. */
	| { type: "mcp"; status: McpStatus }
	| { type: "response"; id: string; success: boolean; data?: unknown; error?: string };

/** Startup configuration, passed to the host as a JSON argument. */
export interface HostConfig {
	vault: string;
	/** SQLite file for the durable session. */
	storagePath: string;
	/** "provider/modelId"; empty = pi's defaultProvider/defaultModel. */
	model?: string;
	thinkingLevel?: string;
	/** Start a fresh conversation instead of reopening the last one. */
	newSession?: boolean;
	/** MCP servers from mcp.json not to connect. */
	disabledMcpServers?: string[];
}
