import type { App } from "obsidian";
import { homedir } from "os";
import { isAbsolute, relative, resolve, sep } from "path";
import { splitContext } from "./context";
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
}
interface AutomergeHistoryApi {
	readonly apiVersion: 1;
	registerAuthor(info: { key: string; name: string; kind?: "human" | "agent" | "tool" }): HistoryAuthor;
}

/** Tools whose target file is known from their arguments. */
const FILE_TOOLS = new Set(["write", "edit"]);
/** Tools that may change any file; whatever changes while they run is attributed to Pi. */
const SHELL_TOOLS = new Set(["bash", "powershell"]);

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c: { type?: string; text?: string }) => (c?.type === "text" ? c.text : ""))
		.filter(Boolean)
		.join("\n");
}

function summarize(prompt: string, max = 160): string {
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
			case "message_end":
				if (e.message?.role === "user") this.prompt = summarize(splitContext(textOf(e.message.content)).body);
				break;
			case "tool_execution_start": {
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
			case "tool_execution_end": {
				const edit = this.edits.get(e.toolCallId);
				if (!edit) return;
				this.edits.delete(e.toolCallId);
				void edit.end().catch((err) => console.warn("[pi-agent] couldn't record edit in history", err));
				break;
			}
		}
	}

	/** Pi went away mid-tool: close out whatever was in flight. */
	endAll() {
		for (const edit of this.edits.values()) void edit.end().catch(() => {});
		this.edits.clear();
	}
}
