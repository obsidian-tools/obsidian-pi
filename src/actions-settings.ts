/*
 * Settings for selection actions: the fast model (with a warning when it falls back), the action list (name, output,
 * prompt; add, delete, reorder), parse errors, and "Restore previous version…". The list writes back to
 * .pi/selection-actions.md through the store.
 */
import { type App, debounce, Notice, Setting, SuggestModal } from "obsidian";
import { type ActionOutput, formatOutput, MAX_ALTERNATIVES, type SelectionAction } from "./actions";
import type { ActionRevision } from "./action-store";
import type PiAgentPlugin from "./main";
import { addModelDropdown } from "./model-picker";
import { AUTO_FAST_MODEL, type ModelCheck, type WireModel } from "./protocol";

export function displayFastModel(plugin: PiAgentPlugin, containerEl: HTMLElement, models: Promise<WireModel[]>) {
	new Setting(containerEl).setName("Selection actions").setHeading();
	const s = plugin.settings;
	const setting = new Setting(containerEl)
		.setName("Fast model")
		.setDesc("For selection actions. Automatic picks the newest Haiku you have a login for, preferring the panel model's provider, then pi-sub-anthropic. If the model is unavailable, actions use the panel's model.");
	const warning = setting.descEl.createDiv({ cls: "pi-setting-warning" });
	addModelDropdown(setting, plugin, models, {
		value: s.fastModel,
		emptyLabel: "Same as panel",
		placeholder: "provider/model, or auto",
		extraOptions: [{ value: AUTO_FAST_MODEL, label: "Automatic (newest Haiku)" }],
		warningEl: warning,
		// The fallback check below says the same thing, plus what answers instead.
		noWarning: true,
		onChange: async (v) => {
			s.fastModel = v;
			await plugin.saveSettings();
			await check();
		},
	});
	const show = (c: ModelCheck | null) => {
		warning.empty();
		if (c?.automatic && c.model) warning.createDiv({ cls: "pi-muted", text: `Automatic: ${c.model.name ?? c.model.id} (${c.model.provider}/${c.model.id}).` });
		if (!c?.fallbackReason) return;
		const used = c.model ? `${c.model.provider}/${c.model.id}` : "no model";
		warning.setText(`⚠ ${c.fallbackReason}. Actions use the panel's model (${used}) instead.`);
	};
	const check = async () => {
		if (!plugin.rpc.running) {
			show(plugin.fastModelCheck);
			return;
		}
		try {
			plugin.fastModelCheck = await plugin.rpc.send<ModelCheck>({ type: "check_model", model: s.fastModel });
		} catch {
			// The host is busy starting or gone; keep the last known state.
		}
		show(plugin.fastModelCheck);
	};
	show(plugin.fastModelCheck);
	void check();
	// The list starts the host if it wasn't running; check again once it's up.
	models.then(() => check(), () => undefined);
}

const OUTPUTS: Record<string, string> = { replace: "Replace (one result)" };
for (let n = 2; n <= MAX_ALTERNATIVES; n++) OUTPUTS[`alternatives ${n}`] = `${n} alternatives`;

function outputKey(o: ActionOutput): string {
	return o.kind === "alternatives" && o.count === 1 ? "replace" : formatOutput(o);
}

function outputOf(key: string): ActionOutput {
	const m = /^alternatives (\d+)$/.exec(key);
	return m ? { kind: "alternatives", count: Number(m[1]) } : { kind: "replace" };
}

export function displayActionSettings(plugin: PiAgentPlugin, el: HTMLElement) {
	el.empty();
	const store = plugin.actions;
	const desc = new Setting(el)
		.setName("Actions")
		.setDesc(`Select text and pick one from the editor's right-click menu (Pi), or bind a hotkey to its command. Stored in ${store.path}, which Pi can edit too ("add an action that…").`);
	desc.addExtraButton((b) =>
		b
			.setIcon("history")
			.setTooltip("Restore previous version…")
			.onClick(async () => {
				const revisions = await store.listRevisions();
				if (!revisions.length) {
					new Notice("Pi: no earlier versions of the selection actions yet.");
					return;
				}
				new RevisionModal(plugin.app, revisions, async (r) => {
					await store.restore(r);
					displayActionSettings(plugin, el);
					new Notice("Pi: restored the selection actions.");
				}).open();
			}),
	);
	desc.addExtraButton((b) =>
		b
			.setIcon("refresh-cw")
			.setTooltip("Reload from file")
			.onClick(async () => {
				await store.check("outside", true);
				displayActionSettings(plugin, el);
			}),
	);

	if (store.errors.length) {
		const box = el.createDiv("pi-actions-errors");
		box.createDiv({ text: `${store.path} has errors, so the actions below (the last set that loaded) are still in use. Fix the file, ask Pi to, or restore a previous version:` });
		const list = box.createEl("ul");
		for (const e of store.errors) list.createEl("li", { text: `Line ${e.line}: ${e.message}` });
		// Editing the list here would overwrite the file and lose whatever was being written in it.
		return;
	}

	const actions = store.actions.map((a) => ({ ...a }));
	const save = debounce(() => void store.writeActions(actions), 800, true);
	const saveNow = async () => {
		await store.writeActions(actions);
		displayActionSettings(plugin, el);
	};

	actions.forEach((action, i) => {
		const item = el.createDiv("pi-action-setting");
		new Setting(item)
			.addText((t) =>
				t
					.setPlaceholder("Name")
					.setValue(action.name)
					.onChange((v) => {
						if (!v.trim()) return;
						action.name = v.trim();
						save();
					}),
			)
			.addDropdown((d) =>
				d
					.addOptions(OUTPUTS)
					.setValue(outputKey(action.output))
					.onChange((v) => {
						action.output = outputOf(v);
						save();
					}),
			)
			.addExtraButton((b) =>
				b
					.setIcon("arrow-up")
					.setTooltip("Move up")
					.setDisabled(i === 0)
					.onClick(() => {
						if (i === 0) return;
						[actions[i - 1], actions[i]] = [actions[i], actions[i - 1]];
						void saveNow();
					}),
			)
			.addExtraButton((b) =>
				b
					.setIcon("arrow-down")
					.setTooltip("Move down")
					.setDisabled(i === actions.length - 1)
					.onClick(() => {
						if (i === actions.length - 1) return;
						[actions[i + 1], actions[i]] = [actions[i], actions[i + 1]];
						void saveNow();
					}),
			)
			.addExtraButton((b) =>
				b
					.setIcon("trash")
					.setTooltip("Delete")
					.onClick(() => {
						actions.splice(i, 1);
						void saveNow();
					}),
			);
		const prompt = item.createEl("textarea", { cls: "pi-action-prompt", attr: { rows: "3", placeholder: "Prompt: what to do with the selected text" } });
		prompt.value = action.prompt;
		prompt.addEventListener("input", () => {
			if (!prompt.value.trim()) return;
			action.prompt = prompt.value;
			save();
		});
	});

	new Setting(el).addButton((b) =>
		b.setButtonText("Add action").onClick(() => {
			const taken = new Set(actions.map((a) => a.name.toLowerCase()));
			let name = "New action";
			for (let n = 2; taken.has(name.toLowerCase()); n++) name = `New action ${n}`;
			const added: SelectionAction = { name, output: { kind: "replace" }, prompt: "Describe what to do with the selected text." };
			actions.push(added);
			void saveNow();
		}),
	);
}

const SOURCE_LABEL: Record<ActionRevision["changedBy"], string> = { you: "you", pi: "Pi", outside: "an outside edit" };

class RevisionModal extends SuggestModal<ActionRevision> {
	constructor(
		app: App,
		private revisions: ActionRevision[],
		private onPick: (r: ActionRevision) => void,
	) {
		super(app);
		this.setPlaceholder("Restore the selection actions as they were before…");
	}

	getSuggestions(query: string) {
		const q = query.toLowerCase();
		return this.revisions.filter((r) => r.text.toLowerCase().includes(q));
	}

	renderSuggestion(r: ActionRevision, el: HTMLElement) {
		const names = [...r.text.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].trim());
		el.createDiv({ text: `${new Date(r.time).toLocaleString()}, before a change by ${SOURCE_LABEL[r.changedBy]}` });
		el.createEl("small", { cls: "pi-muted", text: names.length ? names.join(", ") : "(no actions)" });
	}

	onChooseSuggestion(r: ActionRevision) {
		this.onPick(r);
	}
}
