/*
 * The selection-action store: `.pi/selection-actions.md` in the vault is the single source of truth. Both the user
 * (settings tab, any editor) and Pi (its write/edit tools) change it, so the plugin keeps the last parsed set and the
 * file's mtime, and re-reads it whenever something may have changed it: a settings write, Pi's write/edit/bash tool
 * calls finishing, the settings tab or the editor menu opening, and the "Reload selection actions" command. No watcher,
 * no polling.
 *
 * Hidden files aren't TFiles, so everything goes through `vault.adapter`. automerge-history doesn't track them either,
 * so the store keeps its own short revision list in the plugin folder.
 */
import { type App, normalizePath } from "obsidian";
import { ACTIONS_PATH, type ActionsFile, DEFAULT_ACTIONS_TEXT, type ParseError, parseActions, type SelectionAction, serializeActions } from "./actions";

/** Who made a change to the store. */
export type ChangeSource = "you" | "pi" | "outside";

export interface ActionRevision {
	/** The file's text before the change. */
	text: string;
	/** When it was replaced (ms). */
	time: number;
	/** Who replaced it. */
	changedBy: ChangeSource;
}

interface RevisionsFile {
	/** The text last loaded, so changes made while Obsidian was closed still get a revision. */
	current?: string;
	revisions: ActionRevision[];
}

const MAX_REVISIONS = 10;
/** Consecutive settings edits within this window share one revision. */
const COALESCE_MS = 5 * 60_000;

export class ActionStore {
	/** The last set that parsed; stays active while the file has errors. */
	file: ActionsFile = { preamble: "", actions: [] };
	/** Parse errors in the file as it is on disk; empty when it parsed. */
	errors: ParseError[] = [];
	/** The file as last read. */
	text: string | null = null;
	private mtime = -1;
	private revisions: RevisionsFile | null = null;
	private listeners = new Set<(source: ChangeSource) => void>();
	private checking: Promise<void> | null = null;

	constructor(
		private app: App,
		/** Vault-relative path of action-revisions.json. */
		private revisionsPath: string,
	) {}

	get actions(): SelectionAction[] {
		return this.file.actions;
	}

	get path(): string {
		return ACTIONS_PATH;
	}

	onChange(fn: (source: ChangeSource) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** Re-read the file if its mtime moved (or `force`). Creates it with the defaults if it's missing. */
	check(source: ChangeSource, force = false): Promise<void> {
		// One check at a time; a check asked for meanwhile runs after it, so it sees the newest file.
		const run = async () => {
			try {
				await this.checkNow(source, force);
			} catch (err) {
				console.warn("[pi-agent] couldn't load selection actions", err);
			}
		};
		this.checking = (this.checking ?? Promise.resolve()).then(run);
		return this.checking;
	}

	private async checkNow(source: ChangeSource, force: boolean) {
		const adapter = this.app.vault.adapter;
		let stat = await adapter.stat(ACTIONS_PATH);
		if (!stat) {
			await this.ensureFolder();
			await adapter.write(ACTIONS_PATH, DEFAULT_ACTIONS_TEXT);
			stat = await adapter.stat(ACTIONS_PATH);
		}
		const mtime = stat?.mtime ?? 0;
		if (!force && mtime === this.mtime) return;
		this.mtime = mtime;
		const text = await adapter.read(ACTIONS_PATH);
		await this.load(text, source);
	}

	private async load(text: string, source: ChangeSource) {
		const previous = this.text ?? (await this.readRevisions()).current ?? null;
		this.text = text;
		if (previous !== null && previous !== text) await this.addRevision(previous, source);
		await this.saveCurrent(text);

		const parsed = parseActions(text);
		if (parsed.ok) {
			this.file = parsed.file;
			this.errors = [];
		} else this.errors = parsed.errors;
		for (const fn of this.listeners) fn(source);
	}

	/** Write new file text (from settings) and load it right away. */
	async writeText(text: string, source: ChangeSource = "you") {
		await this.ensureFolder();
		await this.app.vault.adapter.write(ACTIONS_PATH, text);
		await this.check(source, true);
	}

	async writeActions(actions: SelectionAction[]) {
		await this.writeText(serializeActions({ preamble: this.file.preamble, actions }));
	}

	private async ensureFolder() {
		const dir = ACTIONS_PATH.slice(0, ACTIONS_PATH.lastIndexOf("/"));
		if (!(await this.app.vault.adapter.exists(dir))) await this.app.vault.adapter.mkdir(dir);
	}

	// ---- revisions ------------------------------------------------------------------

	async listRevisions(): Promise<ActionRevision[]> {
		return [...(await this.readRevisions()).revisions];
	}

	/** Put an old version back. The version it replaces becomes a revision, so a restore can be undone too. */
	async restore(revision: ActionRevision) {
		await this.writeText(revision.text, "you");
	}

	private async readRevisions(): Promise<RevisionsFile> {
		if (this.revisions) return this.revisions;
		try {
			const raw = JSON.parse(await this.app.vault.adapter.read(normalizePath(this.revisionsPath)));
			this.revisions = { current: typeof raw.current === "string" ? raw.current : undefined, revisions: Array.isArray(raw.revisions) ? raw.revisions : [] };
		} catch {
			this.revisions = { revisions: [] };
		}
		return this.revisions;
	}

	private async addRevision(text: string, changedBy: ChangeSource) {
		const file = await this.readRevisions();
		const now = Date.now();
		const last = file.revisions[0];
		// Editing several fields in settings in a row is one change, not ten.
		if (changedBy === "you" && last?.changedBy === "you" && now - last.time < COALESCE_MS) return;
		file.revisions.unshift({ text, time: now, changedBy });
		file.revisions.splice(MAX_REVISIONS);
	}

	private async saveCurrent(text: string) {
		const file = await this.readRevisions();
		file.current = text;
		try {
			await this.app.vault.adapter.write(normalizePath(this.revisionsPath), JSON.stringify(file, null, "\t"));
		} catch (err) {
			console.warn("[pi-agent] couldn't save action revisions", err);
		}
	}
}
