import { App, Component, ItemView, Keymap, MarkdownRenderer, Modal, Notice, Setting, SuggestModal, WorkspaceLeaf, setIcon } from "obsidian";
import { createPromptEditor, createTextareaInput, type PromptEditorOptions, type PromptInput } from "./editor";
import { renderWithLinks, resolveLinks } from "./links";
import type PiAgentPlugin from "./main";
import type { PiEvent, PiModel, PiState } from "./rpc";
import { VIEW_TYPE_PI, type WorkspaceContext, describeContext, formatContext, selectionKey, selectionKeyFromBlock, splitContext } from "./context";

export { VIEW_TYPE_PI };

const RESULT_LIMIT = 6000;

type Block =
	| { kind: "text"; text: string; el: HTMLElement; comp: Component | null; dirty: boolean }
	| { kind: "thinking"; text: string; el: HTMLElement; body: HTMLElement }
	| { kind: "tool"; el: HTMLElement };

interface ToolEl {
	root: HTMLDetailsElement;
	summary: HTMLElement;
	args: HTMLElement;
	result: HTMLElement;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c: any) => (c?.type === "text" ? c.text : c?.type === "image" ? "[image]" : ""))
		.filter(Boolean)
		.join("\n");
}

function argSummary(args: Record<string, any> | undefined): string {
	if (!args) return "";
	for (const k of ["command", "path", "file_path", "pattern", "query", "url"]) {
		if (typeof args[k] === "string") return args[k];
	}
	const first = Object.values(args).find((v) => typeof v === "string");
	return typeof first === "string" ? first : "";
}

/** Pi extensions style terminal output with ANSI escapes; drop them for the DOM. */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
function stripAnsi(s: string): string {
	return s.replace(ANSI_RE, "");
}

function truncate(s: string, n = RESULT_LIMIT): string {
	return s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more chars)` : s;
}

export class PiView extends ItemView {
	private plugin: PiAgentPlugin;
	private messagesEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private input!: PromptInput;
	private stopBtn!: HTMLButtonElement;
	private modelBtn!: HTMLButtonElement;
	private contextEl!: HTMLElement;
	/** True until the current thread has a user message. */
	private threadEmpty = false;
	/** User dismissed the context chip for the next message. */
	private skipContext = false;
	/** The highlight most recently sent (or dismissed) in this thread. */
	private lastSentSelection: string | null = null;

	private state: PiState = { isStreaming: false };
	private blocks = new Map<number, Block>();
	private currentAssistant: HTMLElement | null = null;
	private tools = new Map<string, ToolEl>();
	private renderQueued = false;
	/** Follow new output while the user is at the bottom of the conversation. */
	private pinned = true;
	private lastScrollTop = 0;
	private scrollQueued = false;
	private extStatus = new Map<string, string>();
	private transient = "";
	private unsubs: Array<() => void> = [];

	constructor(leaf: WorkspaceLeaf, plugin: PiAgentPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType() {
		return VIEW_TYPE_PI;
	}
	getDisplayText() {
		return "Pi";
	}
	getIcon() {
		return "bot";
	}

	async onOpen() {
		const root = this.contentEl;
		root.empty();
		root.addClass("pi-agent");

		const header = root.createDiv("pi-header");
		this.modelBtn = header.createEl("button", { cls: "pi-model clickable-icon", text: "…" });
		this.modelBtn.onclick = () => this.pickModel();
		header.createDiv("pi-spacer");
		const newBtn = header.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "New session" } });
		setIcon(newBtn, "square-pen");
		newBtn.onclick = () => this.newSession();
		const restartBtn = header.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Restart pi" } });
		setIcon(restartBtn, "rotate-ccw");
		restartBtn.onclick = () => this.restart();

		this.messagesEl = root.createDiv("pi-messages");
		this.registerDomEvent(this.messagesEl, "scroll", () => this.onScroll());
		this.registerLinkHandlers(this.messagesEl);
		// Markdown renders asynchronously and tool output arrives in pieces, so
		// follow any content change rather than only the places we append.
		const mo = new MutationObserver(() => this.followOutput());
		mo.observe(this.messagesEl, { childList: true, subtree: true, characterData: true });
		this.register(() => mo.disconnect());
		const sizeObserver = new ResizeObserver(() => this.followOutput());
		sizeObserver.observe(this.messagesEl);
		this.register(() => sizeObserver.disconnect());

		const composer = root.createDiv("pi-composer");
		this.contextEl = composer.createDiv("pi-context");
		// Obsidian's own markdown editor: `[[` links, `@` mentions (via the Mentions plugin), live preview and
		// editor hotkeys. Enter sends; Shift+Enter adds a newline.
		const inputOpts: PromptEditorOptions = {
			placeholder: `Ask Pi…  [[ to link a note${mentionsEnabled(this.app) ? ", @ to mention" : ""}`,
			onSubmit: () => {
				void this.submit();
				return true;
			},
			onEscape: () => {
				if (!this.state.isStreaming) return false;
				void this.abort();
				return true;
			},
		};
		try {
			this.input = this.addChild(createPromptEditor(this.app, composer, inputOpts));
		} catch (err) {
			console.error("Pi: couldn't embed Obsidian's editor; using a plain textarea", err);
			this.input = createTextareaInput(composer, inputOpts);
		}
		const footer = composer.createDiv("pi-footer");
		this.statusEl = footer.createDiv("pi-status");
		this.stopBtn = footer.createEl("button", { text: "Stop", cls: "mod-warning" });
		this.stopBtn.onclick = () => this.abort();

		this.unsubs.push(
			this.plugin.rpc.onEvent((e) => this.handleEvent(e)),
			this.plugin.rpc.onExit((msg) => {
				this.setStreaming(false);
				this.appendNotice(msg, "error");
			}),
		);

		// Obsidian's floating status bar overlaps the bottom of the right sidebar;
		// reserve room so it doesn't cover the composer buttons.
		this.registerEvent(this.app.workspace.on("resize", () => this.updateBottomInset()));
		const ro = new ResizeObserver(() => this.updateBottomInset());
		ro.observe(this.contentEl);
		const statusBar = document.body.querySelector(".status-bar");
		if (statusBar) ro.observe(statusBar);
		this.register(() => ro.disconnect());
		this.updateBottomInset();

		this.unsubs.push(this.plugin.context.onChange(() => this.updateContextChip()));
		this.registerEvent(this.app.workspace.on("pi-agent:settings-changed" as any, () => this.updateContextChip()));

		await this.connect();
	}

	/**
	 * Context to attach to the next message: the full pane context for a new
	 * thread (or every message, if configured), and afterwards only when the
	 * user has highlighted something not yet sent in this thread.
	 */
	private pendingContext(): WorkspaceContext | null {
		const mode = this.plugin.settings.contextMode;
		if (mode === "off") return null;
		const ctx = this.plugin.context.get();
		if (!ctx) return null;
		if (mode === "every-message" || this.threadEmpty) return ctx;
		const key = selectionKey(ctx);
		return key && key !== this.lastSentSelection ? ctx : null;
	}

	private setThreadEmpty(empty: boolean) {
		this.threadEmpty = empty;
		if (empty) this.lastSentSelection = null;
		this.skipContext = false;
		this.updateContextChip();
	}

	private updateContextChip() {
		const el = this.contextEl;
		if (!el) return;
		el.empty();
		const ctx = this.pendingContext();
		el.toggleClass("is-hidden", !ctx);
		if (!ctx) return;
		el.toggleClass("is-skipped", this.skipContext);
		const icon = el.createSpan("pi-context-icon");
		setIcon(icon, ctx.selection ? "text-select" : "file-text");
		el.createSpan({ cls: "pi-context-label", text: describeContext(ctx) });
		el.setAttr("aria-label", this.skipContext ? "Context won't be sent — click to include" : "Sent as context — click to exclude");
		const toggle = el.createSpan("pi-context-toggle");
		setIcon(toggle, this.skipContext ? "plus" : "x");
		el.onclick = () => {
			this.skipContext = !this.skipContext;
			this.updateContextChip();
		};
	}

	private updateBottomInset() {
		const sb = document.body.querySelector<HTMLElement>(".status-bar");
		let inset = 0;
		if (sb && sb.offsetParent !== null) {
			const a = sb.getBoundingClientRect();
			const b = this.contentEl.getBoundingClientRect();
			const overlapsX = a.left < b.right && a.right > b.left;
			if (overlapsX && a.top < b.bottom && a.bottom > b.top) inset = b.bottom - a.top;
		}
		this.contentEl.style.setProperty("--pi-bottom-inset", `${Math.max(0, Math.ceil(inset))}px`);
	}

	async onClose() {
		this.unsubs.forEach((u) => u());
		this.unsubs = [];
	}

	// ---- lifecycle -------------------------------------------------------

	private async connect() {
		this.updateStatus();
		try {
			await this.plugin.ensureRunning();
			await this.refreshState();
			const { messages } = await this.plugin.rpc.send<{ messages: any[] }>("get_messages");
			this.messagesEl.empty();
			this.tools.clear();
			this.lastSentSelection = null;
			for (const m of messages) this.renderMessage(m);
			if (!messages.length) this.renderEmpty();
			this.setThreadEmpty(!messages.some((m) => m.role === "user"));
			this.scrollToBottom(true);
		} catch (err) {
			this.appendNotice((err as Error).message, "error");
		}
	}

	private async refreshState() {
		this.state = await this.plugin.rpc.send<PiState>("get_state");
		this.setStreaming(this.state.isStreaming);
		const m = this.state.model;
		this.modelBtn.setText(m ? m.name || m.id : "No model");
		this.modelBtn.setAttr("aria-label", m ? `${m.provider}/${m.id} — click to change` : "Pick a model");
	}

	private async restart() {
		await this.plugin.restartRpc();
	}

	async reconnect() {
		await this.connect();
	}

	private async newSession() {
		try {
			await this.plugin.ensureRunning();
			await this.plugin.rpc.send("new_session");
			this.messagesEl.empty();
			this.tools.clear();
			this.renderEmpty();
			this.setThreadEmpty(true);
			await this.refreshState();
			this.input.focus();
		} catch (err) {
			new Notice(`Pi: ${(err as Error).message}`);
		}
	}

	private async pickModel() {
		try {
			await this.plugin.ensureRunning();
			const { models } = await this.plugin.rpc.send<{ models: PiModel[] }>("get_available_models");
			new ModelModal(this.app, models, async (m) => {
				try {
					await this.plugin.rpc.send("set_model", { provider: m.provider, modelId: m.id });
					await this.refreshState();
				} catch (err) {
					new Notice(`Pi: ${(err as Error).message}`);
				}
			}).open();
		} catch (err) {
			new Notice(`Pi: ${(err as Error).message}`);
		}
	}

	/** Focus the prompt input. */
	focusInput() {
		this.input?.focus();
	}

	private async submit() {
		const typed = this.input.value.trim();
		if (!typed) return;
		this.input.value = "";
		const pending = this.pendingContext();
		const ctx = this.skipContext ? null : pending;
		// A dismissed highlight counts as handled too, so it doesn't come back.
		const key = pending && selectionKey(pending);
		if (key) this.lastSentSelection = key;
		this.skipContext = false;
		this.updateContextChip();
		// Tell Pi which files the user's [[links]] point to; it can't resolve them itself.
		const links = resolveLinks(this.app, typed);
		const message = ctx || links.length ? `${formatContext(ctx, links)}\n\n${typed}` : typed;
		this.scrollToBottom(true);
		try {
			await this.plugin.ensureRunning();
			const payload: Record<string, unknown> = { message };
			// While a run is active, new input steers it instead of erroring.
			if (this.state.isStreaming) payload.streamingBehavior = "steer";
			const res = await this.plugin.rpc.send<{ disposition: string }>("prompt", payload);
			if (res?.disposition === "queued") this.flash("Queued — Pi will pick it up after the current step.");
		} catch (err) {
			this.input.value = typed;
			this.appendNotice((err as Error).message, "error");
		}
	}

	private async abort() {
		try {
			await this.plugin.rpc.send("abort");
		} catch (err) {
			new Notice(`Pi: ${(err as Error).message}`);
		}
	}

	// ---- events ----------------------------------------------------------

	private handleEvent(e: PiEvent) {
		switch (e.type) {
			case "agent_start":
				this.setStreaming(true);
				break;
			case "agent_settled":
				this.setStreaming(false);
				this.transient = "";
				this.updateStatus();
				void this.refreshState().catch(() => {});
				break;
			case "message_start":
				if (e.message?.role === "assistant") this.startAssistant();
				else this.renderMessage(e.message);
				break;
			case "message_update":
				this.onAssistantDelta(e.assistantMessageEvent);
				break;
			case "message_end":
				if (e.message?.role === "assistant") this.finishAssistant(e.message);
				else if (e.message?.role === "toolResult") this.renderMessage(e.message);
				break;
			case "tool_execution_start":
				this.tools.get(e.toolCallId)?.root.addClass("is-running");
				break;
			case "tool_execution_update": {
				const t = this.tools.get(e.toolCallId);
				if (t) t.result.setText(truncate(textOf(e.partialResult?.content)));
				break;
			}
			case "tool_execution_end": {
				const t = this.tools.get(e.toolCallId);
				if (t) {
					t.root.removeClass("is-running");
					t.root.toggleClass("is-error", !!e.isError);
					t.result.setText(truncate(textOf(e.result?.content)));
				}
				break;
			}
			case "auto_retry_start":
				this.flash(`Retrying (${e.attempt}/${e.maxAttempts}): ${e.errorMessage ?? ""}`);
				break;
			case "compaction_start":
				this.flash("Compacting context…");
				break;
			case "compaction_end":
				this.flash("");
				break;
			case "session_info_changed":
			case "thinking_level_changed":
				void this.refreshState().catch(() => {});
				break;
			case "extension_ui_request":
				void this.handleExtensionUi(e);
				break;
			case "extension_error":
				this.appendNotice(`Extension error (${e.event}): ${e.error}`, "error");
				break;
		}
	}

	private startAssistant() {
		this.messagesEl.querySelector(".pi-empty")?.remove();
		this.blocks.clear();
		this.currentAssistant = this.messagesEl.createDiv("pi-msg pi-assistant");
		this.scrollToBottom();
	}

	private onAssistantDelta(ev: any) {
		if (!ev || !this.currentAssistant) return;
		const idx: number = ev.contentIndex;
		switch (ev.type) {
			case "text_start":
				this.blocks.set(idx, this.makeTextBlock(this.currentAssistant, ""));
				break;
			case "text_delta":
			case "text_end": {
				let b = this.blocks.get(idx);
				if (!b) this.blocks.set(idx, (b = this.makeTextBlock(this.currentAssistant, "")));
				if (b.kind !== "text") return;
				b.text = ev.type === "text_end" && typeof ev.content === "string" ? ev.content : b.text + (ev.delta ?? "");
				b.dirty = true;
				this.queueRender();
				break;
			}
			case "thinking_start":
				this.blocks.set(idx, this.makeThinkingBlock(this.currentAssistant, ""));
				break;
			case "thinking_delta":
			case "thinking_end": {
				let b = this.blocks.get(idx);
				if (!b) this.blocks.set(idx, (b = this.makeThinkingBlock(this.currentAssistant, "")));
				if (b.kind !== "thinking") return;
				b.text = ev.type === "thinking_end" && typeof ev.content === "string" ? ev.content : b.text + (ev.delta ?? "");
				b.body.setText(b.text);
				this.scrollToBottom();
				break;
			}
			case "toolcall_start": {
				const el = this.makeToolBlock(this.currentAssistant, ev.id, ev.toolName, undefined);
				this.blocks.set(idx, { kind: "tool", el });
				break;
			}
			case "toolcall_end": {
				const tc = ev.toolCall;
				if (tc) this.fillToolArgs(tc.id, tc.name, tc.arguments);
				break;
			}
		}
	}

	private finishAssistant(message: any) {
		const el = this.currentAssistant ?? this.messagesEl.createDiv("pi-msg pi-assistant");
		// Replace the streamed reconstruction with the authoritative message.
		for (const b of this.blocks.values()) if (b.kind === "text") b.comp?.unload();
		this.blocks.clear();
		el.empty();
		this.fillAssistant(el, message);
		this.currentAssistant = null;
		this.scrollToBottom();
	}

	private async handleExtensionUi(req: PiEvent) {
		const rpc = this.plugin.rpc;
		switch (req.method) {
			case "notify":
				new Notice(`Pi: ${stripAnsi(String(req.message ?? ""))}`);
				return;
			case "setStatus":
				if (req.statusText) this.extStatus.set(req.statusKey, stripAnsi(String(req.statusText)));
				else this.extStatus.delete(req.statusKey);
				this.updateStatus();
				return;
			case "set_editor_text":
				if (typeof req.text === "string") this.input.value = req.text;
				return;
			case "select": {
				const value = await new SelectModal(this.app, req.title, req.options ?? []).ask();
				rpc.respondUi(req.id, value === undefined ? { cancelled: true } : { value });
				return;
			}
			case "confirm": {
				const confirmed = await new ConfirmModal(this.app, req.title, req.message).ask();
				rpc.respondUi(req.id, confirmed === undefined ? { cancelled: true } : { confirmed });
				return;
			}
			case "input":
			case "editor": {
				const value = await new InputModal(this.app, req.title, req.placeholder ?? req.prefill ?? "", req.method === "editor").ask();
				rpc.respondUi(req.id, value === undefined ? { cancelled: true } : { value });
				return;
			}
		}
	}

	// ---- rendering -------------------------------------------------------

	/**
	 * Make [[links]] in messages behave like they do in notes: click to open
	 * (Mod-click for a new tab) and hover for a preview. Pi's replies are rendered
	 * markdown, so this covers links it writes too.
	 */
	private registerLinkHandlers(el: HTMLElement) {
		const linkAt = (e: MouseEvent) => (e.target instanceof HTMLElement ? e.target.closest<HTMLAnchorElement>("a.internal-link") : null);
		this.registerDomEvent(el, "click", (e) => {
			const a = linkAt(e);
			const href = a?.getAttr("data-href") ?? a?.getAttr("href");
			if (!href) return;
			e.preventDefault();
			void this.app.workspace.openLinkText(href, "", Keymap.isModEvent(e));
		});
		this.registerDomEvent(el, "mouseover", (e) => {
			const a = linkAt(e);
			const href = a?.getAttr("data-href") ?? a?.getAttr("href");
			if (!a || !href) return;
			this.app.workspace.trigger("hover-link", { event: e, source: VIEW_TYPE_PI, hoverParent: this, targetEl: a, linktext: href });
		});
	}

	private renderEmpty() {
		const el = this.messagesEl.createDiv("pi-empty");
		el.setText(`Pi is running in ${this.plugin.vaultPath()}. Ask it anything about your notes.`);
	}

	private renderMessage(m: any) {
		if (!m) return;
		this.messagesEl.querySelector(".pi-empty")?.remove();
		switch (m.role) {
			case "user": {
				const { context, body } = splitContext(textOf(m.content));
				const el = this.messagesEl.createDiv("pi-msg pi-user");
				if (context) {
					const details = el.createEl("details", { cls: "pi-user-context" });
					const pane = /^Active pane: (.*)$/m.exec(context)?.[1];
					const label = pane ? (pane.replace(/ \(.*\)$/, "").split("/").pop() ?? pane) : "linked notes";
					details.createEl("summary", { text: context.includes("Selected text") ? `${label} + selection` : label });
					details.createEl("pre", { text: context });
					const key = selectionKeyFromBlock(context);
					if (key) this.lastSentSelection = key;
				}
				renderWithLinks(el.createDiv(), body);
				if (this.threadEmpty) this.setThreadEmpty(false);
				break;
			}
			case "assistant":
				this.fillAssistant(this.messagesEl.createDiv("pi-msg pi-assistant"), m);
				break;
			case "toolResult": {
				const t = this.tools.get(m.toolCallId);
				if (t) {
					t.root.removeClass("is-running");
					t.root.toggleClass("is-error", !!m.isError);
					t.result.setText(truncate(textOf(m.content)));
				}
				break;
			}
			case "bashExecution":
				this.appendNotice(`$ ${m.command ?? ""}\n${truncate(m.output ?? "")}`, "info");
				break;
			case "compactionSummary":
				this.appendNotice("Earlier conversation was compacted.", "info");
				break;
			case "custom":
				if (m.display) this.messagesEl.createDiv("pi-msg pi-custom").setText(textOf(m.content));
				break;
		}
		this.scrollToBottom();
	}

	private fillAssistant(el: HTMLElement, m: any) {
		for (const c of m.content ?? []) {
			if (c.type === "text" && c.text?.trim()) {
				const b = this.makeTextBlock(el, c.text);
				this.renderTextBlock(b);
			} else if (c.type === "thinking" && c.thinking?.trim()) {
				this.makeThinkingBlock(el, c.thinking);
			} else if (c.type === "toolCall") {
				const prev = this.tools.get(c.id);
				this.makeToolBlock(el, c.id, c.name, c.arguments);
				// Keep any result that already arrived for this call.
				if (prev) {
					const t = this.tools.get(c.id)!;
					t.result.setText(prev.result.getText());
					t.root.className = prev.root.className;
				}
			}
		}
		if (m.stopReason === "error" || m.stopReason === "aborted") {
			const msg = m.errorMessage || (m.stopReason === "aborted" ? "Aborted" : "Error");
			el.createDiv({ cls: `pi-inline-${m.stopReason}`, text: msg });
		}
	}

	private makeTextBlock(parent: HTMLElement, text: string): Extract<Block, { kind: "text" }> {
		return { kind: "text", text, el: parent.createDiv("pi-text markdown-rendered"), comp: null, dirty: true };
	}

	private makeThinkingBlock(parent: HTMLElement, text: string): Extract<Block, { kind: "thinking" }> {
		const el = parent.createEl("details", { cls: "pi-thinking" });
		el.createEl("summary", { text: "Thinking" });
		const body = el.createDiv("pi-thinking-body");
		body.setText(text);
		return { kind: "thinking", text, el, body };
	}

	private makeToolBlock(parent: HTMLElement, id: string, name: string, args: Record<string, any> | undefined): HTMLElement {
		const root = parent.createEl("details", { cls: "pi-tool" });
		const summary = root.createEl("summary");
		const args_ = root.createEl("pre", { cls: "pi-tool-args" });
		const result = root.createEl("pre", { cls: "pi-tool-result" });
		this.tools.set(id, { root, summary, args: args_, result });
		this.fillToolArgs(id, name, args);
		return root;
	}

	private fillToolArgs(id: string, name: string, args: Record<string, any> | undefined) {
		const t = this.tools.get(id);
		if (!t) return;
		t.summary.empty();
		t.summary.createSpan({ cls: "pi-tool-name", text: name });
		const s = argSummary(args);
		if (s) t.summary.createSpan({ cls: "pi-tool-arg", text: s.split("\n")[0] });
		t.args.setText(args ? JSON.stringify(args, null, 2) : "");
	}

	private queueRender() {
		if (this.renderQueued) return;
		this.renderQueued = true;
		window.requestAnimationFrame(() => {
			this.renderQueued = false;
			for (const b of this.blocks.values()) if (b.kind === "text" && b.dirty) this.renderTextBlock(b);
			this.scrollToBottom();
		});
	}

	private renderTextBlock(b: Extract<Block, { kind: "text" }>) {
		b.dirty = false;
		b.comp?.unload();
		if (b.comp) this.removeChild(b.comp);
		b.comp = this.addChild(new Component());
		b.el.empty();
		void MarkdownRenderer.render(this.app, b.text, b.el, "", b.comp);
	}

	private appendNotice(text: string, kind: "info" | "error") {
		this.messagesEl.querySelector(".pi-empty")?.remove();
		this.messagesEl.createDiv({ cls: `pi-notice pi-notice-${kind}`, text: stripAnsi(text) });
		this.scrollToBottom();
	}

	private setStreaming(on: boolean) {
		this.state.isStreaming = on;
		this.contentEl.toggleClass("is-streaming", on);
		this.updateStatus();
	}

	private flash(text: string) {
		this.transient = text;
		this.updateStatus();
	}

	private updateStatus() {
		if (!this.statusEl) return;
		const parts: string[] = [];
		if (this.state.isStreaming) parts.push("Working…");
		if (this.transient) parts.push(this.transient);
		parts.push(...this.extStatus.values());
		this.statusEl.setText(parts.join("  ·  "));
		this.statusEl.toggleClass("is-empty", parts.length === 0);
	}

	private onScroll() {
		const el = this.messagesEl;
		const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
		// Back at the bottom: pin again. Moving up (and not merely clamped by
		// content shrinking during a re-render): stop following.
		if (distance <= 4) this.pinned = true;
		else if (el.scrollTop < this.lastScrollTop) this.pinned = false;
		this.lastScrollTop = el.scrollTop;
	}

	private followOutput() {
		if (!this.pinned || this.scrollQueued) return;
		this.scrollQueued = true;
		window.requestAnimationFrame(() => {
			this.scrollQueued = false;
			if (this.pinned) this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
		});
	}

	private scrollToBottom(force = false) {
		if (force) this.pinned = true;
		this.followOutput();
	}
}

// ---- modals ---------------------------------------------------------------

class ModelModal extends SuggestModal<PiModel> {
	constructor(app: App, private models: PiModel[], private onPick: (m: PiModel) => void) {
		super(app);
		this.setPlaceholder("Pick a model");
	}
	getSuggestions(query: string) {
		const q = query.toLowerCase();
		return this.models.filter((m) => `${m.provider}/${m.id} ${m.name ?? ""}`.toLowerCase().includes(q));
	}
	renderSuggestion(m: PiModel, el: HTMLElement) {
		el.createDiv({ text: m.name || m.id });
		el.createEl("small", { text: `${m.provider}/${m.id}`, cls: "pi-muted" });
	}
	onChooseSuggestion(m: PiModel) {
		this.onPick(m);
	}
}

class SelectModal extends SuggestModal<string> {
	private resolve!: (v: string | undefined) => void;
	private chosen: string | undefined;
	constructor(app: App, title: string, private options: string[]) {
		super(app);
		this.setPlaceholder(title);
	}
	ask() {
		return new Promise<string | undefined>((r) => {
			this.resolve = r;
			this.open();
		});
	}
	getSuggestions(q: string) {
		return this.options.filter((o) => o.toLowerCase().includes(q.toLowerCase()));
	}
	renderSuggestion(o: string, el: HTMLElement) {
		el.setText(o);
	}
	onChooseSuggestion(o: string) {
		this.chosen = o;
	}
	onClose() {
		// onChooseSuggestion runs before onClose; defer so we see the choice.
		setTimeout(() => this.resolve(this.chosen), 0);
	}
}

class ConfirmModal extends Modal {
	private result: boolean | undefined;
	private resolve!: (v: boolean | undefined) => void;
	constructor(app: App, private heading: string, private body?: string) {
		super(app);
	}
	ask() {
		return new Promise<boolean | undefined>((r) => {
			this.resolve = r;
			this.open();
		});
	}
	onOpen() {
		this.titleEl.setText(this.heading);
		if (this.body) this.contentEl.createEl("p", { text: this.body });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText("No").onClick(() => this.done(false)))
			.addButton((b) => b.setButtonText("Yes").setCta().onClick(() => this.done(true)));
	}
	private done(v: boolean) {
		this.result = v;
		this.close();
	}
	onClose() {
		this.resolve(this.result);
	}
}

class InputModal extends Modal {
	private result: string | undefined;
	private resolve!: (v: string | undefined) => void;
	constructor(app: App, private heading: string, private initial: string, private multiline: boolean) {
		super(app);
	}
	ask() {
		return new Promise<string | undefined>((r) => {
			this.resolve = r;
			this.open();
		});
	}
	onOpen() {
		this.titleEl.setText(this.heading);
		const input = this.multiline
			? this.contentEl.createEl("textarea", { cls: "pi-modal-input", attr: { rows: "10" } })
			: this.contentEl.createEl("input", { cls: "pi-modal-input", type: "text" });
		if (this.multiline) input.value = this.initial;
		else input.placeholder = this.initial;
		(input as HTMLElement).addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" && (!this.multiline || e.metaKey || e.ctrlKey)) {
				e.preventDefault();
				this.result = input.value;
				this.close();
			}
		});
		new Setting(this.contentEl).addButton((b) =>
			b.setButtonText("OK").setCta().onClick(() => {
				this.result = input.value;
				this.close();
			}),
		);
		input.focus();
	}
	onClose() {
		this.resolve(this.result);
	}
}

/** Whether the Mentions plugin (which adds `@` to every editor, including ours) is enabled. */
function mentionsEnabled(app: App): boolean {
	// SAFETY: `plugins` is internal; optional-chained, so a missing field just drops the hint.
	const plugins = (app as unknown as { plugins?: { enabledPlugins?: Set<string> } }).plugins;
	return plugins?.enabledPlugins?.has("mentions") ?? false;
}
