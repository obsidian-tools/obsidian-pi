import { matchSlashCommand, type SlashCommandInfo, slashHints } from "./slash";
import { App, Component, ItemView, Keymap, MarkdownRenderer, Notice, SuggestModal, WorkspaceLeaf, setIcon } from "obsidian";
import { createPromptEditor, createTextareaInput, type PromptEditorOptions, type PromptInput } from "./editor";
import { renderWithLinks, resolveLinks } from "./links";
import type PiAgentPlugin from "./main";
import { needsAttention, signIn, summarize } from "./mcp";
import { OBSIDIAN_USER_ENTRY, type HostState, type McpStatus, type ObsidianUserData, type Snapshot, type WireEntry, type WireLive, type WireModel } from "./protocol";
import type { PiEvent } from "./rpc";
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

/** Tool output (bash) can carry ANSI escapes; drop them for the DOM. */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
function stripAnsi(s: string): string {
	return s.replace(ANSI_RE, "");
}

function isUserEntry(e: WireEntry): boolean {
	return e.kind === OBSIDIAN_USER_ENTRY || e.kind === "pi.user";
}

const FAILURE_TEXT: Record<string, string> = {
	model_error: "The model request failed.",
	no_model: "No model is configured, or it isn't available. Pick one above.",
	interrupted: "The run was interrupted too many times.",
	restart_limit: "The run kept crashing and was stopped.",
	turn_limit: "The run reached its turn limit.",
	faulted: "The run failed.",
	orphaned: "The run couldn't continue.",
	reset: "The run ended when the context was reset.",
	nothing_to_answer: "Nothing to answer.",
};

/** Failures a continue can pick up from. */
const RETRYABLE = new Set(["model_error", "interrupted", "restart_limit", "turn_limit", "faulted"]);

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
	private thinkingBtn!: HTMLButtonElement;
	private mcpBtn!: HTMLButtonElement;
	/** MCP servers whose sign-in prompt was shown, so it's shown once. */
	private promptedSignIn = new Set<string>();
	private contextEl!: HTMLElement;
	private slashHintEl!: HTMLElement;
	/** True until the current thread has a user message. */
	private threadEmpty = false;
	/** User dismissed the context chip for the next message. */
	private skipContext = false;
	/** The highlight most recently sent (or dismissed) in this thread. */
	private lastSentSelection: string | null = null;

	private state: Partial<HostState> & { isStreaming: boolean } = { isStreaming: false };
	private blocks = new Map<number, Block>();
	/** The streamed answer being generated, until its entry replaces it. */
	private currentAssistant: HTMLElement | null = null;
	private partialAttempt = 0;
	/** The run failure already shown, so it isn't shown again on every update. */
	private shownFailure: number | null = null;
	/** Status derived from the live state: retries, compaction. */
	private liveStatus = "";
	private tools = new Map<string, ToolEl>();
	private renderQueued = false;
	/** Follow new output while the user is at the bottom of the conversation. */
	private pinned = true;
	private lastScrollTop = 0;
	private scrollQueued = false;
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
		this.thinkingBtn = header.createEl("button", { cls: "pi-thinking-level clickable-icon", attr: { "aria-label": "Thinking level" } });
		this.thinkingBtn.onclick = () => this.pickThinking();
		header.createDiv("pi-spacer");
		this.mcpBtn = header.createEl("button", { cls: "pi-mcp-button clickable-icon is-hidden" });
		setIcon(this.mcpBtn, "plug");
		this.mcpBtn.onclick = () => this.plugin.openMcpServers();
		const newBtn = header.createEl("button", { cls: "pi-new-button clickable-icon", attr: { "aria-label": "New conversation (/new). The current one stays saved." } });
		setIcon(newBtn.createSpan(), "square-pen");
		newBtn.createSpan({ text: "New" });
		newBtn.onclick = () => this.newSession();
		const restartBtn = header.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Restart Pi" } });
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
		this.slashHintEl = composer.createDiv("pi-slash-hint is-hidden");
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
		// Hint the slash commands while the input starts with "/".
		const updateHint = () => this.updateSlashHint();
		this.registerDomEvent(this.input.el, "input", updateHint);
		this.registerDomEvent(this.input.el, "keyup", updateHint);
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
			this.renderSnapshot(await this.plugin.rpc.send<Snapshot>({ type: "get_snapshot" }));
			this.applyMcp(await this.plugin.rpc.send<McpStatus>({ type: "get_mcp" }));
		} catch (err) {
			this.appendNotice((err as Error).message, "error");
		}
	}

	private renderSnapshot(snap: Snapshot) {
		this.discardPartial();
		for (const b of this.blocks.values()) if (b.kind === "text") b.comp?.unload();
		this.blocks.clear();
		this.messagesEl.empty();
		this.tools.clear();
		this.lastSentSelection = null;
		this.threadEmpty = true;
		if (snap.truncated) this.messagesEl.createDiv({ cls: "pi-notice pi-notice-info", text: "Earlier messages aren't shown." });
		for (const e of snap.entries) this.renderEntry(e);
		if (!snap.entries.some(isUserEntry)) this.renderEmpty();
		// A failure from before this snapshot is shown once, with a way to retry.
		this.shownFailure = null;
		this.applyLive(snap.live);
		this.applyState(snap.state);
		this.setThreadEmpty(!snap.entries.some(isUserEntry));
		this.scrollToBottom(true);
	}

	private applyState(state: HostState) {
		this.state = { ...state };
		this.setStreaming(state.isStreaming);
		const m = state.model;
		this.modelBtn.setText(m ? m.name || m.id : "No model");
		this.modelBtn.setAttr("aria-label", m ? `${m.provider}/${m.id} — click to change` : "Pick a model");
		this.thinkingBtn.setText(state.thinkingLevel ?? "");
		this.thinkingBtn.toggleClass("is-hidden", !m?.reasoning);
	}

	private async refreshState() {
		this.applyState(await this.plugin.rpc.send<HostState>({ type: "get_state" }));
	}

	private async restart() {
		await this.plugin.restartRpc();
	}

	async reconnect() {
		await this.connect();
	}

	/** Start a new conversation, stopping any run; the old one stays in the session store. */
	async newSession() {
		try {
			await this.plugin.ensureRunning();
			// The host answers with a snapshot of the new conversation.
			await this.plugin.rpc.send({ type: "new_session" });
			this.input.focus();
		} catch (err) {
			new Notice(`Pi: ${(err as Error).message}`);
		}
	}

	private async pickModel() {
		try {
			await this.plugin.ensureRunning();
			const models = await this.plugin.rpc.send<WireModel[]>({ type: "get_models" });
			new ModelModal(this.app, models, this.state?.model, async (m) => {
				try {
					await this.plugin.rpc.send({ type: "set_model", provider: m.provider, modelId: m.id });
					await this.refreshState();
				} catch (err) {
					new Notice(`Pi: ${(err as Error).message}`);
				}
			}).open();
		} catch (err) {
			new Notice(`Pi: ${(err as Error).message}`);
		}
	}

	private pickThinking() {
		new ThinkingModal(this.app, async (level) => {
			try {
				await this.plugin.rpc.send({ type: "set_thinking", level });
				await this.refreshState();
			} catch (err) {
				new Notice(`Pi: ${(err as Error).message}`);
			}
		}).open();
	}

	/** Focus the prompt input. */
	focusInput() {
		this.input?.focus();
	}

	private updateSlashHint() {
		const el = this.slashHintEl;
		const matches = slashHints(this.input.value);
		el.empty();
		el.toggleClass("is-hidden", !matches.length);
		for (const c of matches) {
			const row = el.createDiv({ cls: "pi-slash-hint-row", attr: { "aria-label": "Click or press Enter" } });
			row.createSpan({ cls: "pi-slash-hint-name", text: c.names.map((n) => `/${n}`).join(", ") });
			row.createSpan({ cls: "pi-muted", text: ` ${c.description}` });
			row.onclick = () => {
				this.input.value = "";
				this.updateSlashHint();
				void this.runSlash(c);
			};
		}
	}

	private async runSlash(c: SlashCommandInfo) {
		switch (c.id) {
			case "new":
				return this.newSession();
		}
	}

	private async submit() {
		const typed = this.input.value.trim();
		if (!typed) return;
		// Slash commands run here instead of going to the model.
		const command = matchSlashCommand(typed);
		if (command) {
			this.input.value = "";
			this.updateSlashHint();
			await this.runSlash(command);
			return;
		}
		this.slashHintEl.addClass("is-hidden");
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
		const context = ctx || links.length ? formatContext(ctx, links) : undefined;
		const content = context ? `${context}\n\n${typed}` : typed;
		this.scrollToBottom(true);
		try {
			await this.plugin.ensureRunning();
			// While a run is active, new input steers it.
			const res = await this.plugin.rpc.send<{ disposition: string }>({
				type: "prompt",
				content,
				data: { body: typed, context },
				steer: this.state.isStreaming,
			});
			if (res?.disposition === "steered") this.flash("Sent — Pi will see it after the current step.");
			else if (res?.disposition === "queued") this.flash("Queued — Pi will pick it up after this run.");
		} catch (err) {
			this.input.value = typed;
			this.appendNotice((err as Error).message, "error");
		}
	}

	private async abort() {
		try {
			await this.plugin.rpc.send({ type: "abort" });
		} catch (err) {
			new Notice(`Pi: ${(err as Error).message}`);
		}
	}

	private async continueRun() {
		try {
			await this.plugin.rpc.send({ type: "continue" });
		} catch (err) {
			new Notice(`Pi: ${(err as Error).message}`);
		}
	}

	// ---- events ----------------------------------------------------------

	private handleEvent(e: PiEvent) {
		switch (e.type) {
			case "snapshot":
				this.renderSnapshot(e);
				break;
			case "entries":
				for (const entry of e.entries) this.renderEntry(entry);
				break;
			case "live":
				this.applyLive(e.live);
				break;
			case "state":
				this.applyState(e.state);
				break;
			case "report":
				this.appendNotice(`${e.kind.replace(/_/g, " ")}: ${e.message}`, "error");
				break;
			case "mcp":
				this.applyMcp(e.status);
				break;
		}
	}

	/** The header's MCP button (marked when a server needs the user), and a one-time prompt per server to sign in. */
	private applyMcp(status: McpStatus) {
		if (!this.mcpBtn) return;
		this.mcpBtn.toggleClass("is-hidden", status.servers.length === 0 && status.errors.length === 0);
		this.mcpBtn.toggleClass("has-attention", status.servers.some(needsAttention) || status.errors.length > 0);
		this.mcpBtn.setAttr("aria-label", summarize(status));
		for (const server of status.servers) {
			if (server.state !== "needs-auth" || this.promptedSignIn.has(server.name)) continue;
			this.promptedSignIn.add(server.name);
			this.messagesEl.querySelector(".pi-empty")?.remove();
			const el = this.messagesEl.createDiv({ cls: "pi-notice pi-notice-info pi-mcp-signin" });
			el.createSpan({ text: `MCP server "${server.name}" needs you to sign in before Pi can use it.` });
			const btn = el.createEl("button", { cls: "pi-retry", text: "Sign in" });
			btn.onclick = () => {
				el.remove();
				void signIn(this.plugin, server.name);
			};
			this.scrollToBottom();
		}
	}

	/** One committed transcript entry. */
	private renderEntry(e: WireEntry) {
		const message = e.model?.[0];
		switch (e.kind) {
			case OBSIDIAN_USER_ENTRY: {
				const data = (e.data ?? {}) as ObsidianUserData;
				this.renderUser(data.body ?? "", data.context ?? null);
				break;
			}
			case "pi.user":
				this.renderMessage(message);
				break;
			case "pi.assistant":
				if (this.currentAssistant) this.finishAssistant(message);
				else this.renderMessage(message);
				break;
			case "pi.tool-result":
				this.renderMessage(message);
				break;
			case "pi.compaction":
				this.appendNotice("Earlier conversation was compacted.", "info");
				break;
			case "pi.reset":
				this.appendNotice("Context was reset; Pi doesn't see the messages above.", "info");
				break;
		}
	}

	/**
	 * The conversation's live state: whether a run is going, the answer being streamed, running tools' output, retries
	 * and compactions, and why the last run ended without an answer.
	 */
	private applyLive(live: WireLive) {
		this.setStreaming(!!live.run);

		const gen = live.generation;
		if (gen?.message) this.updatePartial(gen.message, gen.attempt);
		else this.discardPartial();

		for (const slot of live.tools ?? []) {
			const t = this.tools.get(slot.callId);
			if (!t) continue;
			const running = slot.status !== "done";
			t.root.toggleClass("is-running", running);
			if (running && slot.output) t.result.setText(truncate(stripAnsi(slot.output)));
		}

		const status: string[] = [];
		if (gen?.retry) status.push(`Retrying${gen.retry.error ? `: ${gen.retry.error}` : ""}`);
		else if (gen?.deferred) status.push("Waiting for the model…");
		if (live.compactions?.length) status.push("Compacting context…");
		this.liveStatus = status.join("  ·  ");
		if (!live.run) this.transient = "";
		this.updateStatus();

		const failure = live.runFailure;
		if (failure && failure.taskId !== this.shownFailure) {
			this.shownFailure = failure.taskId;
			// An abort already shows as "Aborted" on the answer it cut off.
			if (failure.reason !== "aborted") this.renderFailure(failure);
		}
	}

	private renderFailure(failure: NonNullable<WireLive["runFailure"]>) {
		const text = FAILURE_TEXT[failure.reason] ?? `The run ended without an answer (${failure.reason}).`;
		const el = this.messagesEl.createDiv({ cls: "pi-notice pi-notice-error" });
		el.createSpan({ text: failure.detail ? `${text} ${stripAnsi(failure.detail)}` : text });
		if (RETRYABLE.has(failure.reason)) {
			const btn = el.createEl("button", { cls: "pi-retry", text: "Retry" });
			btn.onclick = () => {
				btn.disabled = true;
				void this.continueRun();
			};
		}
		this.scrollToBottom();
	}

	private startAssistant() {
		this.messagesEl.querySelector(".pi-empty")?.remove();
		this.blocks.clear();
		this.currentAssistant = this.messagesEl.createDiv("pi-msg pi-assistant");
		this.scrollToBottom();
	}

	/** Bring the streamed answer up to date with the newest committed partial. */
	private updatePartial(message: any, attempt: number) {
		if (this.currentAssistant && attempt !== this.partialAttempt) this.discardPartial();
		if (!this.currentAssistant) this.startAssistant();
		this.partialAttempt = attempt;
		const el = this.currentAssistant!;
		const content: any[] = message?.content ?? [];
		for (let i = 0; i < content.length; i++) {
			const c = content[i];
			let b = this.blocks.get(i);
			if (c.type === "text") {
				if (b?.kind !== "text") this.blocks.set(i, (b = this.makeTextBlock(el, "")));
				if (b.kind === "text" && b.text !== (c.text ?? "")) {
					b.text = c.text ?? "";
					b.dirty = true;
					this.queueRender();
				}
			} else if (c.type === "thinking") {
				if (b?.kind !== "thinking") this.blocks.set(i, (b = this.makeThinkingBlock(el, "")));
				if (b.kind === "thinking" && b.text !== (c.thinking ?? "")) {
					b.text = c.thinking ?? "";
					b.body.setText(b.text);
				}
			} else if (c.type === "toolCall") {
				if (b?.kind !== "tool") this.blocks.set(i, { kind: "tool", el: this.makeToolBlock(el, c.id, c.name, c.arguments) });
				else this.fillToolArgs(c.id, c.name, c.arguments);
			}
		}
		this.scrollToBottom();
	}

	/** Drop a streamed answer that no entry replaced (a retry starts over). */
	private discardPartial() {
		if (!this.currentAssistant) return;
		for (const b of this.blocks.values()) if (b.kind === "text") b.comp?.unload();
		this.blocks.clear();
		this.currentAssistant.remove();
		this.currentAssistant = null;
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

	private renderUser(body: string, context: string | null) {
		this.messagesEl.querySelector(".pi-empty")?.remove();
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
		this.scrollToBottom();
	}

	private renderMessage(m: any) {
		if (!m) return;
		this.messagesEl.querySelector(".pi-empty")?.remove();
		switch (m.role) {
			case "user": {
				const { context, body } = splitContext(textOf(m.content));
				this.renderUser(body, context);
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
					t.result.setText(truncate(stripAnsi(textOf(m.content))));
				}
				break;
			}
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
		if (this.liveStatus) parts.push(this.liveStatus);
		if (this.transient) parts.push(this.transient);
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

class ModelModal extends SuggestModal<WireModel> {
	constructor(app: App, private models: WireModel[], private current: WireModel | undefined, private onPick: (m: WireModel) => void) {
		super(app);
		this.setPlaceholder("Pick a model (the ones you have a login or API key for)");
		this.emptyStateText = models.length ? "No matching model." : "No models available: log in with pi /login or set an API key.";
		// Keep the conversation's model visible even when it isn't usable any more.
		if (current && !models.some((m) => m.provider === current.provider && m.id === current.id)) this.models = [{ ...current, providerName: "⚠ not available (unknown model or no login)" }, ...models];
	}
	getSuggestions(query: string) {
		const q = query.toLowerCase();
		return this.models.filter((m) => `${m.provider}/${m.id} ${m.name ?? ""} ${m.providerName ?? ""}`.toLowerCase().includes(q));
	}
	renderSuggestion(m: WireModel, el: HTMLElement) {
		const isCurrent = m.provider === this.current?.provider && m.id === this.current?.id;
		el.createDiv({ text: `${m.name || m.id}${isCurrent ? " ✓" : ""}` });
		el.createEl("small", { text: `${m.providerName ?? m.provider} · ${m.provider}/${m.id}`, cls: "pi-muted" });
	}
	onChooseSuggestion(m: WireModel) {
		this.onPick(m);
	}
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

class ThinkingModal extends SuggestModal<string> {
	constructor(app: App, private onPick: (level: string) => void) {
		super(app);
		this.setPlaceholder("Thinking level");
	}
	getSuggestions(query: string) {
		return THINKING_LEVELS.filter((l) => l.includes(query.toLowerCase()));
	}
	renderSuggestion(level: string, el: HTMLElement) {
		el.setText(level);
	}
	onChooseSuggestion(level: string) {
		this.onPick(level);
	}
}

/** Whether the Mentions plugin (which adds `@` to every editor, including ours) is enabled. */
function mentionsEnabled(app: App): boolean {
	// SAFETY: `plugins` is internal; optional-chained, so a missing field just drops the hint.
	const plugins = (app as unknown as { plugins?: { enabledPlugins?: Set<string> } }).plugins;
	return plugins?.enabledPlugins?.has("mentions") ?? false;
}
