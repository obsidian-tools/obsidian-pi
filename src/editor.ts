/**
 * Obsidian's own markdown editor, embedded as the Pi prompt input.
 *
 * Obsidian doesn't export its editor class, so we borrow it from a throwaway
 * markdown embed (the technique used by Kanban and others). In return we get
 * the real thing: `[[` link and plugin suggesters (e.g. the Mentions plugin's
 * `@` menu), live
 * preview, editor hotkeys and commands, and vim mode.
 *
 * Everything here touches undocumented internals (checked against Obsidian
 * 1.15). If they change, `createPromptEditor` throws and the view falls back
 * to a plain textarea.
 */
import { Prec } from "@codemirror/state";
import { EditorView, keymap, placeholder as cmPlaceholder } from "@codemirror/view";
import type { App, Component, Editor, TFile } from "obsidian";

export interface PromptEditorOptions {
	placeholder?: string;
	/** Enter with no suggestion popup open. Return true if handled. */
	onSubmit: () => boolean;
	/** Escape with no suggestion popup open. Return true if handled. */
	onEscape?: () => boolean;
}

/** What the view needs from the prompt input, whichever implementation backs it. */
export interface PromptInput {
	readonly el: HTMLElement;
	get value(): string;
	set value(text: string);
	focus(): void;
}

/** The parts of Obsidian's internal markdown editor we rely on. */
interface InternalEditor extends Component {
	app: App;
	owner: unknown;
	editor: Editor;
	editorEl: HTMLElement;
	containerEl: HTMLElement;
	cm: EditorView;
	parseFrontmatter: boolean;
	editorSuggest: { isShowingSuggestion(): boolean; close(): void };
	set(text: string, clear: boolean): void;
	buildLocalExtensions(): unknown[];
	destroy(): void;
}
type InternalEditorCtor = new (app: App, container: HTMLElement, owner: unknown) => InternalEditor;

interface EmbedRegistry {
	embedByExtension: Record<
		string,
		(ctx: { app: App; containerEl: HTMLElement; state?: unknown }, file: TFile | null, subpath: string) => {
			editable: boolean;
			editMode?: object;
			showEditor(): void;
			load(): void;
			unload(): void;
		}
	>;
}

let editorClass: InternalEditorCtor | null = null;

/** Grab the markdown editor class: the parent of a markdown embed's edit mode. */
function resolveEditorClass(app: App): InternalEditorCtor {
	if (editorClass) return editorClass;
	// SAFETY: `embedRegistry` is internal; every step is checked and failure throws (caller falls back).
	const registry = (app as unknown as { embedRegistry?: EmbedRegistry }).embedRegistry;
	const makeEmbed = registry?.embedByExtension?.md;
	if (!makeEmbed) throw new Error("Obsidian markdown embed not found");
	const embed = makeEmbed({ app, containerEl: document.createElement("div") }, null, "");
	try {
		embed.load();
		embed.editable = true;
		embed.showEditor();
		const editMode = embed.editMode;
		if (!editMode) throw new Error("Obsidian markdown embed has no editor");
		const ctor = Object.getPrototypeOf(Object.getPrototypeOf(editMode))?.constructor;
		if (typeof ctor !== "function" || typeof ctor.prototype.buildLocalExtensions !== "function") {
			throw new Error("Unexpected Obsidian editor shape");
		}
		editorClass = ctor as InternalEditorCtor;
		return editorClass;
	} finally {
		embed.unload();
	}
}

/**
 * Create the prompt editor inside `container`. The returned component must be
 * added as a child of the view so it's unloaded with it.
 */
export function createPromptEditor(app: App, container: HTMLElement, opts: PromptEditorOptions): PromptInput & Component {
	const Base = resolveEditorClass(app);

	class PromptEditor extends Base implements PromptInput {
		constructor() {
			// The owner normally is a MarkdownView; stub the bits the editor calls.
			const owner = {
				app,
				file: null,
				editMode: null as unknown,
				editor: null as Editor | null,
				getMode: () => "source",
				syncScroll: () => {},
				onMarkdownScroll: () => {},
				onMarkdownFold: () => {},
			};
			super(app, container, owner);
			owner.editMode = this;
			owner.editor = this.editor;
			// No properties widget when the prompt starts with `---`.
			this.parseFrontmatter = false;
			this.set("", false);
			this.editorEl.addClass("pi-input");
		}

		get el() {
			return this.editorEl;
		}

		get value() {
			return this.cm.state.doc.toString();
		}

		set value(text: string) {
			const { cm } = this;
			cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: text }, selection: { anchor: text.length } });
		}

		focus() {
			this.cm.focus();
		}

		buildLocalExtensions() {
			const extensions = super.buildLocalExtensions();
			const suggesting = () => this.editorSuggest.isShowingSuggestion();
			extensions.push(
				Prec.highest(
					keymap.of([
						// Let an open suggestion popup (links, @ mentions) take Enter/Escape first.
						{ key: "Enter", run: () => !suggesting() && opts.onSubmit() },
						{ key: "Escape", run: () => !suggesting() && (opts.onEscape?.() ?? false) },
					]),
				),
			);
			if (opts.placeholder) extensions.push(cmPlaceholder(opts.placeholder));
			return extensions;
		}

		onunload() {
			super.onunload();
			// SAFETY: `activeEditor` is internal; only clear it if it still points at us.
			const ws = app.workspace as unknown as { activeEditor: unknown };
			if (ws.activeEditor === this.owner) ws.activeEditor = null;
			this.destroy();
			this.editorEl.remove();
		}
	}

	return new PromptEditor();
}

/** Plain textarea fallback, for when the internal editor can't be created. */
export function createTextareaInput(container: HTMLElement, opts: PromptEditorOptions): PromptInput {
	const el = container.createEl("textarea", { cls: "pi-input pi-input-plain", attr: { rows: "3" } });
	if (opts.placeholder) el.placeholder = opts.placeholder;
	el.addEventListener("keydown", (e) => {
		if (e.isComposing) return;
		if ((e.key === "Enter" && !e.shiftKey && opts.onSubmit()) || (e.key === "Escape" && opts.onEscape?.())) {
			e.preventDefault();
		}
	});
	return {
		el,
		get value() {
			return el.value;
		},
		set value(text: string) {
			el.value = text;
		},
		focus: () => el.focus(),
	};
}
