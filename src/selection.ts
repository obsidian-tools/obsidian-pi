/*
 * Selection actions in the editor: select text, pick an action (the editor's "Pi" menu, a command per action, or the
 * "Run selection action…" picker), and the fast model rewrites the passage in a one-shot, tool-less call on the host.
 *
 * Each run is tracked in the editor's own state, so its range follows edits made while it loads. The passage gets a
 * badge at its end; the results open in a popover anchored to it. Dismissing the popover (Esc, clicking elsewhere)
 * keeps the run and its badge; clicking the badge reopens it. Picking an option replaces the passage in one editor
 * transaction, so a single undo reverts it.
 */
import { isolateHistory } from "@codemirror/commands";
import { Prec, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap, showTooltip, type Tooltip, WidgetType } from "@codemirror/view";
import { type Editor, type MarkdownFileInfo, type MarkdownView, type Menu, type MenuItem, Notice, SuggestModal, setIcon } from "obsidian";
import { actionSlug, buildActionRequest, describeApply, formatOutput, parseActionResults, type SelectionAction } from "./actions";
import type PiAgentPlugin from "./main";
import type { OneshotResult } from "./protocol";

interface Run {
	id: number;
	from: number;
	to: number;
	/** The passage as it was when the action started. */
	original: string;
	action: string;
	status: "loading" | "ready" | "error";
	options: string[];
	error?: string;
	/** The model that answered, and why it isn't the fast model, if it isn't. */
	model?: string;
	fallbackReason?: string;
}

interface RunsState {
	runs: readonly Run[];
	/** The run whose popover is showing. */
	open: number | null;
}

const addRun = StateEffect.define<Run>();
const updateRun = StateEffect.define<{ id: number } & Partial<Run>>();
const removeRun = StateEffect.define<number>();
const setOpen = StateEffect.define<number | null>();

let nextRunId = 1;

class BadgeWidget extends WidgetType {
	constructor(
		readonly run: Run,
		readonly onClick: (view: EditorView, id: number) => void,
	) {
		super();
	}
	eq(other: BadgeWidget) {
		return other.run.id === this.run.id && other.run.status === this.run.status && other.run.options.length === this.run.options.length;
	}
	toDOM(view: EditorView) {
		const el = document.createElement("span");
		el.className = `pi-action-badge is-${this.run.status}`;
		const label = this.run.status === "loading" ? `${this.run.action}: running…` : this.run.status === "error" ? `${this.run.action} failed` : `${this.run.action}: ${count(this.run.options.length)}`;
		el.setAttribute("aria-label", label);
		el.setAttribute("role", "button");
		setIcon(el, this.run.status === "loading" ? "loader" : this.run.status === "error" ? "alert-triangle" : "sparkles");
		if (this.run.status === "ready" && this.run.options.length > 1) el.createSpan({ text: String(this.run.options.length) });
		el.addEventListener("mousedown", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.onClick(view, this.run.id);
		});
		return el;
	}
	ignoreEvent() {
		return true;
	}
}

function count(n: number) {
	return `${n} option${n === 1 ? "" : "s"}`;
}

/** Everything selection actions need from the plugin, wired up in main.ts. */
export class SelectionActions {
	private field: StateField<RunsState>;
	readonly extension: Extension;
	private commandIds: string[] = [];

	constructor(private plugin: PiAgentPlugin) {
		const field = StateField.define<RunsState>({
			create: () => ({ runs: [], open: null }),
			update: (value, tr) => {
				let { runs, open } = value;
				if (tr.docChanged) {
					runs = runs
						.map((r) => ({ ...r, from: tr.changes.mapPos(r.from, 1), to: tr.changes.mapPos(r.to, -1) }))
						// Drop runs whose passage was deleted outright.
						.filter((r) => r.to > r.from);
				}
				for (const e of tr.effects) {
					if (e.is(addRun)) runs = [...runs, e.value];
					else if (e.is(updateRun)) runs = runs.map((r) => (r.id === e.value.id ? { ...r, ...e.value } : r));
					else if (e.is(removeRun)) runs = runs.filter((r) => r.id !== e.value);
					else if (e.is(setOpen)) open = e.value;
				}
				// Clicking elsewhere in the note dismisses the popover (the run stays).
				if (open !== null && tr.isUserEvent("select.pointer") && !tr.effects.some((e) => e.is(setOpen))) open = null;
				if (open !== null && !runs.some((r) => r.id === open)) open = null;
				return runs === value.runs && open === value.open ? value : { runs, open };
			},
			provide: (f) => [
				EditorView.decorations.from(f, (value) => this.decorations(value)),
				showTooltip.compute([f], (state) => this.tooltip(state)),
			],
		});
		this.field = field;
		this.extension = [
			field,
			Prec.highest(
				keymap.of([
					{
						key: "Escape",
						run: (view) => {
							if (view.state.field(field, false)?.open == null) return false;
							view.dispatch({ effects: setOpen.of(null) });
							return true;
						},
					},
				]),
			),
		];
	}

	// ---- commands and menus -----------------------------------------------------------

	/** (Re)register one command per action, so each can get a hotkey. Called whenever the store changes. */
	registerCommands() {
		for (const id of this.commandIds) (this.plugin as { removeCommand?: (id: string) => void }).removeCommand?.(id);
		this.commandIds = [];
		for (const action of this.plugin.actions.actions) {
			const id = `action-${actionSlug(action.name)}`;
			this.plugin.addCommand({
				id,
				name: `Run "${action.name}" on selection`,
				editorCheckCallback: (checking, editor, ctx) => {
					if (!editor.somethingSelected()) return false;
					if (!checking) void this.run(action.name, editor, ctx);
					return true;
				},
			});
			this.commandIds.push(id);
		}
	}

	/** The "Pi" entry in the editor's context menu, when text is selected. */
	onEditorMenu(menu: Menu, editor: Editor, ctx: MarkdownView | MarkdownFileInfo) {
		if (!editor.somethingSelected()) return;
		// The menu is built synchronously, so a change found now shows next time it opens.
		void this.plugin.actions.check("outside");
		const actions = this.plugin.actions.actions;
		const add = (target: Menu) => {
			for (const action of actions) {
				target.addItem((item) => item.setTitle(action.name).setIcon(action.output.kind === "alternatives" ? "list" : "wand-2").onClick(() => void this.run(action.name, editor, ctx)));
			}
			target.addItem((item) =>
				item
					.setTitle("Edit actions…")
					.setIcon("settings")
					.onClick(() => this.plugin.openSettings()),
			);
		};
		menu.addItem((item) => {
			item.setTitle("Pi").setIcon("bot").setSection("selection");
			// SAFETY: setSubmenu is undocumented (Obsidian ≥ 1.4); without it the actions go in the main menu.
			const submenu = (item as MenuItem & { setSubmenu?: () => Menu }).setSubmenu?.();
			if (submenu) add(submenu);
			else {
				item.setIsLabel(true);
				add(menu);
			}
		});
	}

	/** Pick an action for the selection from a fuzzy list. */
	async pick(editor: Editor, ctx: MarkdownView | MarkdownFileInfo) {
		await this.plugin.actions.check("outside");
		new ActionModal(this.plugin, (action) => void this.run(action.name, editor, ctx)).open();
	}

	// ---- running ----------------------------------------------------------------------

	async run(name: string, editor: Editor, _ctx?: MarkdownView | MarkdownFileInfo) {
		// SAFETY: Editor.cm is undocumented but stable: the CodeMirror 6 view behind a markdown editor.
		const view = (editor as Editor & { cm?: EditorView }).cm;
		if (!(view instanceof EditorView)) {
			new Notice("Pi: selection actions need the markdown editor.");
			return;
		}
		const sel = view.state.selection.main;
		if (sel.empty) {
			new Notice("Pi: select some text first.");
			return;
		}
		const action = this.plugin.actions.actions.find((a) => a.name === name);
		if (!action) {
			new Notice(`Pi: there's no "${name}" action any more.`);
			return;
		}
		const run: Run = { id: nextRunId++, from: sel.from, to: sel.to, original: view.state.sliceDoc(sel.from, sel.to), action: action.name, status: "loading", options: [] };
		view.dispatch({ effects: [addRun.of(run), setOpen.of(run.id)] });
		await this.execute(view, run.id, action, this.notePath(view));
	}

	private notePath(view: EditorView): string | undefined {
		// The leaf whose editor this is.
		let path: string | undefined;
		this.plugin.app.workspace.iterateAllLeaves((leaf) => {
			const v = leaf.view as { editor?: { cm?: EditorView }; file?: { path: string } };
			if (!path && v.editor?.cm === view) path = v.file?.path;
		});
		return path;
	}

	private runOf(view: EditorView, id: number): Run | undefined {
		return view.state.field(this.field, false)?.runs.find((r) => r.id === id);
	}

	private async execute(view: EditorView, id: number, action: SelectionAction, notePath: string | undefined) {
		const run = this.runOf(view, id);
		if (!run) return;
		const doc = view.state.doc;
		const req = buildActionRequest(action, { selection: run.original, before: doc.sliceString(0, run.from), after: doc.sliceString(run.to), notePath });
		const n = action.output.kind === "alternatives" ? action.output.count : 1;
		const maxTokens = Math.min(16000, 1024 + Math.ceil(run.original.length / 2) * n);
		let patch: Partial<Run>;
		try {
			await this.plugin.ensureRunning();
			const res = await this.plugin.rpc.send<OneshotResult>({ type: "oneshot", model: this.plugin.settings.fastModel, system: req.system, prompt: req.prompt, maxTokens });
			this.plugin.fastModelCheck = { model: res.model, fallbackReason: res.fallbackReason };
			const options = parseActionResults(res.text, action, run.original);
			const model = res.model ? `${res.model.provider}/${res.model.id}` : undefined;
			patch = options.length ? { status: "ready", options, model, fallbackReason: res.fallbackReason } : { status: "error", error: "The model returned nothing usable", model };
		} catch (err) {
			patch = { status: "error", error: (err as Error).message };
		}
		if (!view.dom.isConnected) {
			if (patch.status === "error") new Notice(`Pi: "${action.name}" failed: ${patch.error}`);
			else new Notice(`Pi: "${action.name}" finished, but its note was closed.`);
			return;
		}
		if (!this.runOf(view, id)) return; // discarded, or its passage deleted, meanwhile
		view.dispatch({ effects: updateRun.of({ id, ...patch }) });
	}

	private retry(view: EditorView, id: number) {
		const run = this.runOf(view, id);
		const action = run && this.plugin.actions.actions.find((a) => a.name === run.action);
		if (!run || !action) {
			new Notice(`Pi: there's no "${run?.action}" action any more.`);
			return;
		}
		// Rewrite the passage as it is now.
		const original = view.state.sliceDoc(run.from, run.to);
		view.dispatch({ effects: updateRun.of({ id, original, status: "loading", options: [], error: undefined }) });
		void this.execute(view, id, action, this.notePath(view));
	}

	private apply(view: EditorView, id: number, text: string) {
		const run = this.runOf(view, id);
		if (!run) return;
		// Credit the edit to Pi in Automerge History (if installed): "Pi · <action>", with what changed as context.
		const history = this.plugin.history.editorAnnotations({ label: run.action, context: describeApply(run.original, text) });
		view.dispatch({
			changes: { from: run.from, to: run.to, insert: text },
			selection: { anchor: run.from, head: run.from + text.length },
			effects: [removeRun.of(id)],
			// Its own undo step: never merged with typing just before or after it.
			annotations: [...history, isolateHistory.of("full")],
			userEvent: "input.pi-action",
			scrollIntoView: true,
		});
		view.focus();
	}

	// ---- rendering --------------------------------------------------------------------

	private decorations(value: RunsState): DecorationSet {
		const ranges = [];
		for (const r of [...value.runs].sort((a, b) => a.from - b.from || a.to - b.to)) {
			ranges.push(Decoration.mark({ class: `pi-action-range is-${r.status}` }).range(r.from, r.to));
			ranges.push(Decoration.widget({ widget: new BadgeWidget(r, (view, id) => view.dispatch({ effects: setOpen.of(id) })), side: 1 }).range(r.to));
		}
		return Decoration.set(ranges, true);
	}

	private tooltip(state: EditorState): Tooltip | null {
		const value = state.field(this.field, false);
		const run = value?.open != null ? value.runs.find((r) => r.id === value.open) : undefined;
		if (!run) return null;
		return { pos: run.from, end: run.to, above: false, create: (view) => ({ dom: this.popover(view, run) }) };
	}

	private popover(view: EditorView, run: Run): HTMLElement {
		const dom = createDiv({ cls: "pi-action-popover" });
		// Keep the editor's selection and focus while clicking around in here.
		dom.addEventListener("mousedown", (e) => {
			if (!(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
		});
		const head = dom.createDiv("pi-action-head");
		head.createSpan({ cls: "pi-action-title", text: run.action });
		const status = run.status === "loading" ? "Running…" : run.status === "error" ? "Failed" : run.options.length > 1 ? `${count(run.options.length)}, pick one` : "";
		if (status) head.createSpan({ cls: "pi-muted", text: status });
		const close = head.createEl("button", { cls: "clickable-icon pi-action-close", attr: { "aria-label": "Close (keeps the result)" } });
		setIcon(close, "x");
		close.addEventListener("click", () => view.dispatch({ effects: setOpen.of(null) }));

		if (run.status === "loading") dom.createDiv({ cls: "pi-action-loading", text: "You can close this and keep writing; the badge shows when it's done." });
		if (run.status === "error") dom.createDiv({ cls: "pi-action-error", text: run.error ?? "Failed" });

		const current = view.state.sliceDoc(run.from, run.to);
		if (run.status === "ready") {
			if (current !== run.original) dom.createDiv({ cls: "pi-action-warning", text: "The passage changed since this ran. Picking an option replaces it as it is now." });
			const list = dom.createDiv("pi-action-options");
			run.options.forEach((option, i) => {
				const b = list.createEl("button", { cls: "pi-action-option", attr: { "aria-label": run.options.length > 1 ? `Replace with option ${i + 1}` : "Replace the passage" } });
				b.createDiv({ cls: "pi-action-option-text", text: option.trim() });
				b.addEventListener("click", () => this.apply(view, run.id, option));
			});
		}

		const foot = dom.createDiv("pi-action-foot");
		if (run.model) {
			const model = foot.createSpan({ cls: "pi-muted pi-action-model", text: run.model });
			if (run.fallbackReason) {
				model.addClass("is-fallback");
				model.setAttribute("aria-label", `Fast model unavailable: ${run.fallbackReason}. Used the panel's model.`);
			}
		}
		foot.createSpan({ cls: "pi-spacer" });
		if (run.status !== "loading") {
			const retry = foot.createEl("button", { text: "Retry" });
			retry.addEventListener("click", () => this.retry(view, run.id));
		}
		const discard = foot.createEl("button", { text: "Discard" });
		discard.addEventListener("click", () => {
			view.dispatch({ effects: removeRun.of(run.id) });
			view.focus();
		});
		return dom;
	}
}

class ActionModal extends SuggestModal<SelectionAction> {
	constructor(
		private plugin: PiAgentPlugin,
		private onPick: (action: SelectionAction) => void,
	) {
		super(plugin.app);
		this.setPlaceholder("Run a Pi action on the selection");
		this.emptyStateText = "No matching action. Add one in Pi Agent's settings.";
	}

	getSuggestions(query: string) {
		const q = query.toLowerCase();
		return this.plugin.actions.actions.filter((a) => `${a.name} ${a.prompt}`.toLowerCase().includes(q));
	}

	renderSuggestion(a: SelectionAction, el: HTMLElement) {
		const row = el.createDiv("pi-mcp-row");
		row.createSpan({ cls: "pi-mcp-name", text: a.name });
		if (a.output.kind !== "replace") row.createSpan({ cls: "pi-muted", text: formatOutput(a.output) });
		el.createEl("small", { cls: "pi-muted pi-mcp-desc", text: a.prompt.split("\n")[0] });
	}

	onChooseSuggestion(a: SelectionAction) {
		this.onPick(a);
	}
}
