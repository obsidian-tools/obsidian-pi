import { App, FileSystemAdapter, Plugin, PluginSettingTab, Setting } from "obsidian";
import { ContextTracker, inactiveSelection } from "./context";
import { PiHistoryBridge } from "./history";
import { PiRpc, type PiRpcOptions } from "./rpc";
import { PiView, VIEW_TYPE_PI } from "./view";

interface PiAgentSettings {
	binaryPath: string;
	extraArgs: string;
	continueSession: boolean;
	contextMode: "new-thread" | "every-message" | "off";
}

const DEFAULT_SETTINGS: PiAgentSettings = {
	binaryPath: "",
	extraArgs: "",
	continueSession: true,
	contextMode: "new-thread",
};

/** Split a CLI string on whitespace, honoring simple single/double quotes. */
function splitArgs(s: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
	return out;
}

export default class PiAgentPlugin extends Plugin {
	declare settings: PiAgentSettings;
	rpc!: PiRpc;
	context!: ContextTracker;

	async onload() {
		await this.loadSettings();
		this.rpc = new PiRpc(this.rpcOptions());
		// Record Pi's edits in Automerge History (if installed) under Pi's own author.
		const history = new PiHistoryBridge(this.app, () => this.vaultPath());
		this.rpc.onEvent((e) => history.handle(e));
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

	private rpcOptions(): PiRpcOptions {
		const args = splitArgs(this.settings.extraArgs);
		if (this.settings.continueSession) args.unshift("--continue");
		return { binary: this.settings.binaryPath, cwd: this.vaultPath(), args };
	}

	async ensureRunning() {
		await this.rpc.start();
	}

	/** Apply changed settings by restarting pi with the new arguments. */
	async restartRpc() {
		await this.rpc.stop();
		this.rpc.setOptions(this.rpcOptions());
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PI)) {
			if (leaf.view instanceof PiView) await leaf.view.reconnect();
		}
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
			.setName("Pi binary")
			.setDesc("Path to the pi executable. Leave empty to find `pi` on your login shell's PATH.")
			.addText((t) =>
				t.setPlaceholder("pi").setValue(s.binaryPath).onChange(async (v) => {
					s.binaryPath = v.trim();
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Extra arguments")
			.setDesc("Passed to `pi --mode rpc`, e.g. --model anthropic/claude-opus-5-5 --thinking high")
			.addText((t) =>
				t.setValue(s.extraArgs).onChange(async (v) => {
					s.extraArgs = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Continue last session")
			.setDesc("Resume the most recent pi session for this vault when the panel starts.")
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

		new Setting(containerEl)
			.setName("Apply")
			.setDesc("Restart pi with these settings.")
			.addButton((b) => b.setButtonText("Restart pi").onClick(() => this.plugin.restartRpc()));
	}
}
