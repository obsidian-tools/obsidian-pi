import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { App, Component, MarkdownView, View, WorkspaceLeaf, debounce } from "obsidian";
import type { LinkedNote } from "./links";

export const VIEW_TYPE_PI = "pi-agent-view";

const inactiveMark = Decoration.mark({ class: "pi-inactive-selection" });

/**
 * Keep the editor selection visible after focus moves to the Pi input.
 * CodeMirror keeps the selection in its state; Obsidian just stops drawing it.
 */
export const inactiveSelection = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;
		constructor(view: EditorView) {
			this.decorations = this.build(view);
		}
		update(u: ViewUpdate) {
			if (u.focusChanged || u.selectionSet || u.docChanged || u.viewportChanged) this.decorations = this.build(u.view);
		}
		build(view: EditorView): DecorationSet {
			if (view.hasFocus) return Decoration.none;
			const b = new RangeSetBuilder<Decoration>();
			for (const r of view.state.selection.ranges) if (!r.empty) b.add(r.from, r.to, inactiveMark);
			return b.finish();
		}
	},
	{ decorations: (v) => v.decorations },
);

/** Name of the CSS custom highlight used for reading-mode / non-editor selections. */
const HIGHLIGHT = "pi-selection";

export interface WorkspaceContext {
	viewType: string;
	title: string;
	path?: string;
	mode?: "source" | "preview";
	selection?: { text: string; fromLine?: number; toLine?: number };
}

/**
 * Tracks the pane the user was last working in. Focusing the Pi panel makes
 * *it* the active leaf, so we remember the most recent non-Pi leaf instead.
 */
export class ContextTracker extends Component {
	private lastLeaf: WorkspaceLeaf | null = null;
	/** DOM selection in views without an editor (reading mode, PDF, canvas text). */
	private domSelection: { leaf: WorkspaceLeaf; text: string; range: Range } | null = null;
	private listeners = new Set<() => void>();

	constructor(private app: App) {
		super();
	}

	onload() {
		const ws = this.app.workspace;
		this.remember(ws.getMostRecentLeaf());
		this.registerEvent(ws.on("active-leaf-change", (leaf) => this.remember(leaf)));
		this.registerEvent(ws.on("layout-change", () => this.changed()));
		this.registerEvent(ws.on("file-open", () => this.changed()));

		// Capture immediately (the selection may move to the Pi input a moment
		// later), but debounce the UI refresh.
		const notify = debounce(() => this.changed(), 100, true);
		this.registerDomEvent(document, "selectionchange", () => {
			if (this.captureDomSelection()) notify();
		});
		this.register(() => this.setDomSelection(null));
	}

	private setDomSelection(next: { leaf: WorkspaceLeaf; text: string; range: Range } | null) {
		this.domSelection = next;
		// Re-draw the saved range so it stays visible once the browser moves the
		// real selection into the Pi input.
		const highlights = (CSS as any).highlights as Map<string, unknown> | undefined;
		const HighlightCtor = (window as any).Highlight;
		if (!highlights || !HighlightCtor) return;
		if (next) highlights.set(HIGHLIGHT, new HighlightCtor(next.range));
		else highlights.delete(HIGHLIGHT);
	}

	onChange(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private changed() {
		for (const fn of this.listeners) fn();
	}

	private remember(leaf: WorkspaceLeaf | null) {
		if (!leaf || leaf.view.getViewType() === VIEW_TYPE_PI) return;
		if (leaf !== this.lastLeaf) this.setDomSelection(null);
		this.lastLeaf = leaf;
		this.changed();
	}

	/** Returns true when the change is outside the Pi panel and worth a refresh. */
	private captureDomSelection(): boolean {
		const sel = window.getSelection();
		const node = sel?.anchorNode;
		const el = node instanceof Element ? node : node?.parentElement;
		if (!sel || !el) return false;
		// Ignore selection changes inside the Pi panel (e.g. focusing the input).
		if (el.closest(`.workspace-leaf-content[data-type="${VIEW_TYPE_PI}"]`)) return false;

		// Editors keep their selection in CodeMirror state (see inactiveSelection).
		const leaf = this.leafContaining(el);
		if (leaf && !(leaf.view instanceof MarkdownView && leaf.view.getMode() === "source")) {
			const text = sel.toString();
			this.setDomSelection(text.trim() && sel.rangeCount ? { leaf, text, range: sel.getRangeAt(0).cloneRange() } : null);
		}
		return true;
	}

	private leafContaining(el: Element): WorkspaceLeaf | null {
		let found: WorkspaceLeaf | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!found && leaf.view.containerEl.contains(el)) found = leaf;
		});
		return found;
	}

	/** The pane the user is working in, if it's still open. */
	currentLeaf(): WorkspaceLeaf | null {
		const leaf = this.lastLeaf;
		if (!leaf) return null;
		let open = false;
		this.app.workspace.iterateAllLeaves((l) => {
			if (l === leaf) open = true;
		});
		return open ? leaf : null;
	}

	get(): WorkspaceContext | null {
		const leaf = this.currentLeaf();
		if (!leaf) return null;
		const view: View = leaf.view;
		const file = (view as any).file as { path: string } | undefined;
		const ctx: WorkspaceContext = {
			viewType: view.getViewType(),
			title: view.getDisplayText(),
			path: file?.path,
		};

		if (view instanceof MarkdownView) {
			ctx.mode = view.getMode();
			if (ctx.mode === "source") {
				const editor = view.editor;
				const text = editor.getSelection();
				if (text.trim()) {
					const sels = editor.listSelections();
					const lines = sels.flatMap((s) => [s.anchor.line, s.head.line]);
					ctx.selection = { text, fromLine: Math.min(...lines) + 1, toLine: Math.max(...lines) + 1 };
				}
				return ctx;
			}
		}
		if (this.domSelection?.leaf === leaf) ctx.selection = { text: this.domSelection.text };
		return ctx;
	}
}

const OPEN = "<obsidian_context>";
const CLOSE = "</obsidian_context>";

/**
 * The context block sent ahead of a message: the user's `[[links]]` resolved
 * to paths, and the active pane/selection. The selection stays last, since
 * selectionKeyFromBlock() reads it from the end.
 */
export function formatContext(ctx: WorkspaceContext | null, links: LinkedNote[] = []): string {
	const lines = [OPEN, "The user is working in Obsidian; paths are relative to the vault root (your cwd)."];
	if (links.length) {
		lines.push("Notes the user linked with [[wikilinks]] in their message:");
		for (const l of links) {
			const where = l.path ?? "(no such note yet)";
			lines.push(`- [[${l.target}]] → ${l.date ? `daily note for ${l.date}, ${where}` : where}`);
		}
	}
	if (ctx) {
		const where = ctx.path ? `${ctx.path}` : ctx.title;
		const mode = ctx.mode ? `, ${ctx.mode === "source" ? "editing" : "reading"} mode` : "";
		lines.push(`Active pane: ${where} (${ctx.viewType}${mode})`);
	}
	if (ctx?.selection) {
		const range = ctx.selection.fromLine
			? ctx.selection.fromLine === ctx.selection.toLine
				? ` (line ${ctx.selection.fromLine})`
				: ` (lines ${ctx.selection.fromLine}-${ctx.selection.toLine})`
			: "";
		const fence = ctx.selection.text.includes("```") ? "````" : "```";
		lines.push(`Selected text${range}:`, fence, ctx.selection.text, fence);
	}
	lines.push(CLOSE);
	return lines.join("\n");
}

/** Split a sent message back into its context block and what the user typed. */
export function splitContext(message: string): { context: string | null; body: string } {
	if (!message.startsWith(OPEN)) return { context: null, body: message };
	const end = message.indexOf(CLOSE);
	if (end === -1) return { context: null, body: message };
	return { context: message.slice(0, end + CLOSE.length), body: message.slice(end + CLOSE.length).trimStart() };
}

/** Identity of a highlight, used to send each one only once per thread. */
export function selectionKey(ctx: WorkspaceContext): string | null {
	return ctx.selection ? `${ctx.path ?? ctx.title}\n${ctx.selection.text}` : null;
}

/** Recover selectionKey() from a context block that was already sent. */
export function selectionKeyFromBlock(block: string): string | null {
	const pane = /^Active pane: (.*) \([^()]*\)$/m.exec(block)?.[1];
	const sel = /Selected text[^\n]*:\n(`{3,})\n([\s\S]*)\n\1\n<\/obsidian_context>$/.exec(block);
	return pane && sel ? `${pane}\n${sel[2]}` : null;
}

/** Short label for the composer chip / sent-message badge. */
export function describeContext(ctx: WorkspaceContext): string {
	const name = ctx.path?.split("/").pop() ?? ctx.title;
	if (!ctx.selection) return name;
	const n = ctx.selection.text.split("\n").length;
	return `${name} · ${n} line${n === 1 ? "" : "s"} selected`;
}
