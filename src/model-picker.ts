/*
 * Model dropdowns for settings. The options are the models the host can use right now: pi-ai's chat models whose
 * provider has auth (a login in ~/.pi/agent/auth.json or an API key in the environment), grouped by provider, with
 * readable names. Values are the same "provider/modelId" strings the settings always stored.
 *
 * A saved value that isn't in the list (unknown model, no login) stays selected, marked, with a warning, so opening
 * settings never changes it. If the list can't load (Node missing, host failing), the setting falls back to a text
 * field.
 */
import { DropdownComponent, type Setting, TextComponent } from "obsidian";
import type PiAgentPlugin from "./main";
import type { ModelStatus, WireModel } from "./protocol";

export interface ModelDropdownOptions {
	/** The saved "provider/modelId", or "" for the empty choice. */
	value: string;
	/** Label for "" (e.g. "pi default", "Same as panel"). */
	emptyLabel: string;
	placeholder: string;
	onChange: (value: string) => Promise<void> | void;
	/** Where to show the "saved model isn't available" warning; the setting's description if omitted. */
	warningEl?: HTMLElement;
	/** Choices listed after the empty one, before the models (e.g. "Automatic"). */
	extraOptions?: Array<{ value: string; label: string }>;
	/** Skip the built-in warning (the caller shows its own). */
	noWarning?: boolean;
}

export function modelLabel(m: WireModel): string {
	return m.name || m.id;
}

/** The host's usable models, fetched once per settings display. */
export async function loadModels(plugin: PiAgentPlugin): Promise<WireModel[]> {
	await plugin.ensureRunning();
	return plugin.rpc.send<WireModel[]>({ type: "get_models" });
}

export function addModelDropdown(setting: Setting, plugin: PiAgentPlugin, models: Promise<WireModel[]>, opts: ModelDropdownOptions) {
	const warning = opts.warningEl ?? setting.descEl.createDiv({ cls: "pi-setting-warning" });
	const dropdown = new DropdownComponent(setting.controlEl);
	dropdown.selectEl.addClass("pi-model-dropdown");
	const extra = opts.extraOptions ?? [];
	const extraLabel = extra.find((o) => o.value === opts.value)?.label;
	dropdown.addOption(opts.value, extraLabel ?? (opts.value ? `${opts.value} (loading…)` : opts.emptyLabel)).setValue(opts.value).setDisabled(true);
	let value = opts.value;

	const showProblem = async () => {
		warning.empty();
		if (opts.noWarning || !value || extra.some((o) => o.value === value)) return;
		try {
			const status = await plugin.rpc.send<ModelStatus>({ type: "model_status", model: value });
			if (status.problem) warning.setText(`⚠ ${value}: ${status.problem}.`);
		} catch {
			warning.setText(`⚠ ${value} isn't available.`);
		}
	};

	models.then(
		(list) => {
			const select = dropdown.selectEl;
			select.empty();
			select.createEl("option", { value: "", text: opts.emptyLabel });
			for (const o of extra) select.createEl("option", { value: o.value, text: o.label });
			const known = extra.some((o) => o.value === value) || list.some((m) => `${m.provider}/${m.id}` === value);
			if (value && !known) select.createEl("option", { value, text: `⚠ ${value} (not available)` });
			const groups = new Map<string, WireModel[]>();
			for (const m of list) {
				const key = m.providerName ?? m.provider;
				groups.set(key, [...(groups.get(key) ?? []), m]);
			}
			for (const [provider, ms] of groups) {
				const group = select.createEl("optgroup", { attr: { label: provider } });
				for (const m of ms) group.createEl("option", { value: `${m.provider}/${m.id}`, text: modelLabel(m) });
			}
			if (!list.length) select.createEl("option", { value: "__none", text: "No models: log in with pi /login or set an API key", attr: { disabled: "" } });
			dropdown.setValue(value).setDisabled(false);
			dropdown.onChange(async (v) => {
				value = v;
				await opts.onChange(v);
				void showProblem();
			});
			void showProblem();
		},
		(err: Error) => {
			// Fallback: the old free-text field, so the setting stays editable.
			dropdown.selectEl.remove();
			new TextComponent(setting.controlEl)
				.setPlaceholder(opts.placeholder)
				.setValue(value)
				.onChange(async (v) => {
					value = v.trim();
					await opts.onChange(value);
				});
			setting.descEl.createDiv({ cls: "pi-setting-warning", text: `Couldn't list models (${err.message}); type provider/model instead.` });
		},
	);
	return dropdown;
}
