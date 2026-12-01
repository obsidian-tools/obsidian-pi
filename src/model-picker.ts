/*
 * Model dropdowns for settings. The options are the models the host can use right now: pi-ai's chat models whose
 * provider has auth (a login in ~/.pi/agent/auth.json or an API key in the environment), grouped by provider, with
 * readable names. Values are the same "provider/modelId" strings the settings always stored.
 *
 * A saved value that isn't in the list (unknown model, no login) stays selected, marked, with a warning, so opening
 * settings never changes it. Never a free-text field: while the list loads, or if it can't (Node missing, host failing),
 * the dropdown is disabled with the saved value selected; a failure shows the error and a Retry button.
 */
import { ButtonComponent, DropdownComponent, type Setting } from "obsidian";
import type PiAgentPlugin from "./main";
import type { ModelStatus, WireModel } from "./protocol";

export interface ModelDropdownOptions {
	/** The saved "provider/modelId", or "" for the empty choice. */
	value: string;
	/** Label for "" (e.g. "pi default", "Same as panel"). */
	emptyLabel: string;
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
	const loadError = setting.descEl.createDiv({ cls: "pi-setting-warning" });
	const extra = opts.extraOptions ?? [];
	let value = opts.value;
	let retry: ButtonComponent | null = null;

	/** Disabled, with only the saved value, labeled with `note` ("loading…", "couldn't load"). */
	const placeholderState = (note: string) => {
		const label = extra.find((o) => o.value === value)?.label ?? (value || opts.emptyLabel);
		dropdown.selectEl.empty();
		dropdown.addOption(value, `${label} (${note})`).setValue(value).setDisabled(true);
	};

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

	const populate = (list: WireModel[]) => {
		loadError.empty();
		retry?.buttonEl.remove();
		retry = null;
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
		void showProblem();
	};

	const failed = (err: Error) => {
		placeholderState("couldn't load models");
		loadError.setText(`⚠ Couldn't list models: ${err.message}`);
		if (!retry) {
			retry = new ButtonComponent(setting.controlEl).setButtonText("Retry").onClick(() => load(loadModels(plugin)));
		}
	};

	const load = (p: Promise<WireModel[]>) => {
		placeholderState("loading…");
		loadError.empty();
		retry?.setDisabled(true);
		// One quiet retry first: a host restart in flight rejects requests that are then fine a moment later.
		p.catch(() => new Promise<void>((r) => setTimeout(r, 1500)).then(() => loadModels(plugin))).then(populate, (err: Error) => {
			retry?.setDisabled(false);
			failed(err);
		});
	};

	dropdown.onChange(async (v) => {
		value = v;
		await opts.onChange(v);
		void showProblem();
	});
	load(models);
	return dropdown;
}
