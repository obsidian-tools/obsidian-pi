import { createHash } from "crypto";
import { App, FileSystemAdapter, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { homedir } from "os";
import { basename, join } from "path";
import { ContextTracker, inactiveSelection } from "./context";
import { PiHistoryBridge } from "./history";
import { McpModal } from "./mcp";
import type { McpStatus } from "./protocol";
import { PiRpc, type PiRpcOptions } from "./rpc";
import { PiView, VIEW_TYPE_PI } from "./view";

interface PiAgentSettings {
	nodePath: string;
	/** "provider/modelId" for new conversations; empty = pi's default model. */
	model: string;
	thinkingLevel: string;
	continueSession: boolean;
	contextMode: "new-thread" | "every-message" | "off";
	/** MCP servers from pi's mcp.json the panel doesn't connect. */
	disabledMcpServers: string[];
}

const DEFAULT_SETTINGS: PiAgentSettings = {
	nodePath: "",
	model: "",
	thinkingLevel: "",
	continueSession: true,
	contextMode: "new-thread",
	disabledMcpServers: [],
};

export default class PiAgentPlugin extends Plugin {
	declare settings: PiAgentSettings;
	rpc!: PiRpc;
	context!: ContextTracker;
	/** The MCP servers' latest status, from the host. */
	mcpStatus: McpStatus | null = null;

	async onload() {
		await this.loadSettings();
		this.rpc = new PiRpc(this.rpcOptions());
		// Record Pi's edits in Automerge History (if installed) under Pi's own author.
		const history = new PiHistoryBridge(this.app, () => this.vaultPath());
		this.rpc.onEvent((e) => history.handle(e));
		this.rpc.onEvent((e) => {
			if (e.type === "mcp") this.mcpStatus = e.status;
		});
		this.rpc.onExit(() => history.endAll());
		this.context = this.addChild(new ContextTracker(this.app));
		this.registerEditorExtension(inactiveSelection);

		this.registerView(VIEW_TYPE_PI, (leaf) => new PiView(leaf, this));
		// Hovering a [[link]] in the panel shows Obsidian's page preview (with Mod, like the editor).
		this.registerHoverLinkSource(VIEW_TYPE_PI, { display: "Pi agent", defaultMod: true });
		this.addRibbonIcon("bot", "Open Pi agent", () => this.activateView());
		this.addCommand({ id: "open", name: "Open agent panel", callback: () => this.activateView() });
		this.addCommand({
			id: "toggle-focus",
			name: "Focus agent input (or return to note)",
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: "l" }],
			callback: () => this.toggleFocus(),
		});
		this.addCommand({ id: "mcp-servers", name: "MCP servers", callback: () => this.openMcpServers() });
		this.addSettingTab(new PiSettingTab(this.app, this));

		// Make sure the panel lives in the right sidebar without stealing focus.
		this.app.workspace.onLayoutReady(async () => {
			if (this.app.workspace.getLeavesOfType(VIEW_TYPE_PI).length === 0) {
				await this.app.workspace.getRightLeaf(false)?.setViewState({ type: VIEW_TYPE_PI, active: false });
			}
		});
	}

	onunload() {
		this.rpc?.stop();
	}

	vaultPath(): string {
		const adapter = this.app.vault.adapter;
		return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : process.cwd();
	}

	/**
	 * Where this vault's durable session lives: under pi's own directory rather than the vault, so it isn't synced (a
	 * live SQLite file doesn't survive file sync) and isn't mistaken for notes.
	 */
	storagePath(): string {
		const vault = this.vaultPath();
		const slug = basename(vault).replace(/[^A-Za-z0-9._-]+/g, "-") || "vault";
		const hash = createHash("sha1").update(vault).digest("hex").slice(0, 8);
		return join(homedir(), ".pi", "agent", "obsidian", `${slug}-${hash}`, "session.sqlite");
	}

	private rpcOptions(): PiRpcOptions {
		const vault = this.vaultPath();
		return {
			node: this.settings.nodePath,
			hostPath: join(vault, this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`, "host.mjs"),
			config: {
				vault,
				storagePath: this.storagePath(),
				model: this.settings.model.trim() || undefined,
				thinkingLevel: this.settings.thinkingLevel || undefined,
				newSession: !this.settings.continueSession,
				disabledMcpServers: this.settings.disabledMcpServers,
			},
		};
	}

	async ensureRunning() {
		await this.rpc.start();
	}

	/** Apply changed settings by restarting the host. The session is durable, so nothing is lost. */
	async restartRpc() {
		await this.rpc.stop();
		this.rpc.setOptions(this.rpcOptions());
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PI)) {
			if (leaf.view instanceof PiView) await leaf.view.reconnect();
		}
	}

	/** The MCP servers picker, with fresh status from the host. */
	async openMcpServers() {
		try {
			await this.ensureRunning();
			this.mcpStatus = await this.rpc.send<McpStatus>({ type: "get_mcp" });
		} catch (err) {
			if (!this.mcpStatus) {
				new Notice(`Pi: ${(err as Error).message}`);
				return;
			}
		}
		new McpModal(this.app, this, this.mcpStatus!).open();
	}

	/** Turn an MCP server on or off for the panel; applies by restarting the host. */
	async setMcpServerEnabled(name: string, enabled: boolean) {
		const disabled = new Set(this.settings.disabledMcpServers);
		if (enabled) disabled.delete(name);
		else disabled.add(name);
		this.settings.disabledMcpServers = [...disabled].sort();
		await this.saveSettings();
		await this.restartRpc();
	}

	async activateView() {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_PI)[0];
		if (!leaf) {
			leaf = workspace.getRightLeaf(false)!;
			await leaf.setViewState({ type: VIEW_TYPE_PI, active: true });
		}
		await workspace.revealLeaf(leaf);
		const view = leaf.view instanceof PiView ? leaf.view : null;
		// The sidebar may still be expanding; focus once it's laid out.
		view?.focusInput();
		requestAnimationFrame(() => view?.focusInput());
	}

	/** Jump to the Pi input; if already there, jump back to the note you came from. */
	async toggleFocus() {
		const active = document.activeElement;
		if (active instanceof HTMLElement && active.closest(`.workspace-leaf-content[data-type="${VIEW_TYPE_PI}"]`)) {
			const leaf = this.context.currentLeaf();
			if (leaf) this.app.workspace.setActiveLeaf(leaf, { focus: true });
			return;
		}
		await this.activateView();
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

class PiSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: PiAgentPlugin) {
		super(app, plugin);
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;

		new Setting(containerEl)
			.setName("Node binary")
			.setDesc("Pi runs in its own Node.js process (22.5 or newer). Leave empty to find `node` on your login shell's PATH.")
			.addText((t) =>
				t.setPlaceholder("node").setValue(s.nodePath).onChange(async (v) => {
					s.nodePath = v.trim();
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Default model")
			.setDesc("provider/model for new conversations, e.g. anthropic/claude-opus-5-5. Leave empty to use pi's default model.")
			.addText((t) =>
				t.setPlaceholder("pi default").setValue(s.model).onChange(async (v) => {
					s.model = v.trim();
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Thinking level")
			.setDesc("For new conversations.")
			.addDropdown((d) =>
				d
					.addOptions({ "": "pi default", off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" })
					.setValue(s.thinkingLevel)
					.onChange(async (v) => {
						s.thinkingLevel = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Continue last session")
			.setDesc("Reopen the last conversation when the panel starts. Off: start a new one each time.")
			.addToggle((t) =>
				t.setValue(s.continueSession).onChange(async (v) => {
					s.continueSession = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Workspace context")
			.setDesc("Attach the active pane and any highlighted text to your message.")
			.addDropdown((d) =>
				d
					.addOptions({ "new-thread": "First message of a thread", "every-message": "Every message", off: "Off" })
					.setValue(s.contextMode)
					.onChange(async (v) => {
						s.contextMode = v as PiAgentSettings["contextMode"];
						await this.plugin.saveSettings();
						this.plugin.app.workspace.trigger("pi-agent:settings-changed");
					}),
			);

		this.displayMcp(containerEl);

		new Setting(containerEl)
			.setName("Apply")
			.setDesc(`Restart Pi with these settings. Conversations are stored in ${this.plugin.storagePath()}.`)
			.addButton((b) => b.setButtonText("Restart Pi").onClick(() => this.plugin.restartRpc()));
	}

	/** A toggle per server in pi's mcp.json (as the host last reported them). */
	private displayMcp(containerEl: HTMLElement) {
		new Setting(containerEl)
			.setName("MCP servers")
			.setHeading()
			.setDesc("Servers come from ~/.pi/agent/mcp.json (and the vault's .pi/mcp.json if pi trusts the vault), shared with the pi CLI, as are sign-ins. Turning one off here only affects the panel and restarts Pi.");
		const servers = this.plugin.mcpStatus?.servers ?? [];
		if (!servers.length) {
			containerEl.createDiv({ cls: "setting-item-description", text: this.plugin.rpc.running ? "No MCP servers configured." : "Open the Pi panel to list MCP servers." });
		}
		for (const server of servers) {
			const offInConfig = server.disabledBy === "config";
			new Setting(containerEl)
				.setName(server.name)
				.setDesc(offInConfig ? `Disabled in ${server.source}` : (server.description ?? (server.transport === "http" ? "Remote server" : "Local server")))
				.addToggle((t) =>
					t
						.setValue(!offInConfig && !this.plugin.settings.disabledMcpServers.includes(server.name))
						.setDisabled(offInConfig)
						.onChange(async (v) => {
							await this.plugin.setMcpServerEnabled(server.name, v);
						}),
				);
		}
	}
}
