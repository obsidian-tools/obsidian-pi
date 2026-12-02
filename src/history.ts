import { Annotation } from "@codemirror/state";
import type { App } from "obsidian";
import { homedir } from "os";
import { isAbsolute, relative, resolve, sep } from "path";
import { splitContext } from "./context";
import { OBSIDIAN_USER_ENTRY, type ObsidianUserData, type WireEntry } from "./protocol";
import type { PiEvent } from "./rpc";

/*
 * Optional integration with the Automerge History plugin: Pi's file edits are
 * recorded in note history under Pi's own author, along with the prompt that
 * caused them. If that plugin isn't installed this does nothing.
 *
 * These types mirror automerge-history's src/api.ts.
 */
interface HistoryEditMeta {
	label?: string;
	context?: string;
}
interface HistoryEdit {
	end(meta?: HistoryEditMeta): Promise<void>;
}
interface HistoryAuthor {
	readonly id: string;
	beginEdit(paths: string[] | null, meta?: HistoryEditMeta): HistoryEdit;
	/** A CodeMirror annotation crediting an editor transaction to this author. Newer versions only. */
	editorAnnotation?(meta?: HistoryEditMeta): unknown;
}
interface AutomergeHistoryApi {
	readonly apiVersion: 1;
	registerAuthor(info: { key: string; name: string; kind?: "human" | "agent" | "tool" }): HistoryAuthor;
}

/** Tools whose target file is known from their arguments. */
const FILE_TOOLS = new Set(["write", "edit"]);
/** Tools that may change any file; whatever changes while they run is attributed to Pi. */
const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** What the user typed, for a user-message entry; null for other entries. */
function userPrompt(entry: WireEntry): string | null {
	if (entry.kind === OBSIDIAN_USER_ENTRY) return String((entry.data as ObsidianUserData | undefined)?.body ?? "");
	if (entry.kind === "pi.user") return splitContext(textOf(entry.model?.[0]?.content)).body;
	return null;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c: { type?: string; text?: string }) => (c?.type === "text" ? c.text : ""))
		.filter(Boolean)
		.join("\n");
}

export function summarize(prompt: string, max = 160): string {
	const oneLine = prompt.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export class PiHistoryBridge {
	private app: App;
	private vaultPath: () => string;
	private cached: { api: AutomergeHistoryApi; author: HistoryAuthor } | null = null;
	private edits = new Map<string, HistoryEdit>();
	private prompt = "";

	constructor(app: App, vaultPath: () => string) {
		this.app = app;
		this.vaultPath = vaultPath;
	}

	private author(): HistoryAuthor | null {
		// SAFETY: app.plugins is undocumented but stable; every access is optional-chained and the API is version-checked.
		const plugins = (this.app as unknown as { plugins?: { getPlugin?(id: string): { api?: AutomergeHistoryApi } | null } }).plugins;
		const api = plugins?.getPlugin?.("automerge-history")?.api;
		if (!api || api.apiVersion !== 1) return null;
		if (this.cached?.api !== api) this.cached = { api, author: api.registerAuthor({ key: "pi", name: "Pi", kind: "agent" }) };
		return this.cached.author;
	}

	/** Vault-relative path for a path Pi used, or null if it's outside the vault. */
	private toVaultPath(p: unknown): string | null {
		if (typeof p !== "string" || !p.trim()) return null;
		let path = p.trim().replace(/^@/, "");
		if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1);
		const root = this.vaultPath();
		const rel = relative(root, isAbsolute(path) ? path : resolve(root, path));
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
		return rel.split(sep).join("/");
	}

	handle(e: PiEvent) {
		switch (e.type) {
			case "snapshot":
			case "entries":
				// The newest user message is the prompt the following edits answer.
				for (const entry of e.entries) {
					const prompt = userPrompt(entry);
					if (prompt !== null) this.prompt = summarize(prompt);
				}
				break;
			case "tool_start": {
				// A call can pass its checks more than once (after a restart); record it once.
				if (this.edits.has(e.toolCallId)) return;
				let paths: string[] | null;
				if (FILE_TOOLS.has(e.toolName)) {
					const p = this.toVaultPath(e.args?.path ?? e.args?.file_path);
					if (!p) return;
					paths = [p];
				} else if (SHELL_TOOLS.has(e.toolName)) {
					paths = null;
				} else return;
				const author = this.author();
				if (!author) return;
				this.edits.set(e.toolCallId, author.beginEdit(paths, { label: e.toolName, context: this.prompt || undefined }));
				break;
			}
			case "tool_end": {
				const edit = this.edits.get(e.toolCallId);
				if (!edit) return;
				this.edits.delete(e.toolCallId);
				void edit.end().catch((err) => console.warn("[pi-agent] couldn't record edit in history", err));
				break;
			}
		}
	}

	/**
	 * For an edit Pi makes in the editor (applying a selection action, inserting a completion): annotations to add to
	 * the CodeMirror transaction so history records it as Pi's, with `meta` as its label and context. Empty if
	 * Automerge History isn't installed, enabled or new enough, in which case the edit is recorded as the user's.
	 */
	editorAnnotations(meta: HistoryEditMeta): Annotation<unknown>[] {
		try {
			const credit = this.author()?.editorAnnotation?.(meta);
			// Both plugins share Obsidian's @codemirror/state, so a real annotation passes this check.
			return credit instanceof Annotation ? [credit as Annotation<unknown>] : [];
		} catch (err) {
			console.warn("[pi-agent] couldn't credit an editor edit in history", err);
			return [];
		}
	}

	/** The host went away mid-tool: close out whatever was in flight. */
	endAll() {
		for (const edit of this.edits.values()) void edit.end().catch(() => {});
		this.edits.clear();
	}
}
