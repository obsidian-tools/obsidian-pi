import { type App, moment } from "obsidian";

const LINK = /\[\[([^[\]\n]+?)\]\]/g;

export interface LinkedNote {
	/** What the user wrote between the brackets, minus any alias. */
	target: string;
	/** Vault path it resolves to, or null if there's no such note. */
	path: string | null;
	/** For daily-note links (e.g. from an `@tomorrow` mention), the date they stand for. */
	date?: string;
}

/** The `[[wikilinks]]` in a message, resolved the way Obsidian would resolve them from the vault root. */
export function resolveLinks(app: App, text: string): LinkedNote[] {
	const out = new Map<string, LinkedNote>();
	for (const m of text.matchAll(LINK)) {
		const target = m[1].split("|")[0].trim();
		if (!target || out.has(target)) continue;
		const linkpath = target.split("#")[0];
		const file = linkpath ? app.metadataCache.getFirstLinkpathDest(linkpath, "") : null;
		const date = linkpath ? describeDailyNote(app, linkpath) : null;
		out.set(target, { target, path: file?.path ?? null, ...(date ? { date } : {}) });
	}
	return [...out.values()];
}

/** Render plain text with `[[wikilinks]]` as clickable internal links. */
export function renderWithLinks(el: HTMLElement, text: string) {
	let last = 0;
	for (const m of text.matchAll(LINK)) {
		const index = m.index ?? 0;
		if (index > last) el.appendText(text.slice(last, index));
		const [target, alias] = m[1].split("|");
		el.createEl("a", {
			cls: "internal-link",
			text: (alias ?? target).trim(),
			attr: { href: target.trim(), "data-href": target.trim(), target: "_blank", rel: "noopener" },
		});
		last = index + m[0].length;
	}
	if (last < text.length) el.appendText(text.slice(last));
}

/**
 * If `linkpath` names a daily note (per the daily-notes core plugin's format),
 * the date it stands for, e.g. "Tuesday, November 24, 2026".
 */
function describeDailyNote(app: App, linkpath: string): string | null {
	// SAFETY: `internalPlugins` is undocumented; every access is optional-chained with defaults.
	const internal = (app as unknown as {
		internalPlugins?: { getPluginById(id: string): { instance?: { options?: { format?: string; folder?: string } } } | null };
	}).internalPlugins;
	const options = internal?.getPluginById("daily-notes")?.instance?.options;
	const format = options?.format || "YYYY-MM-DD";
	const folder = (options?.folder ?? "").replace(/^\/+|\/+$/g, "");
	const name = folder && linkpath.startsWith(`${folder}/`) ? linkpath.slice(folder.length + 1) : linkpath;
	// SAFETY: Obsidian re-exports the callable moment function; its d.ts types it as a namespace.
	const parse = moment as unknown as (input: string, format: string, strict: boolean) => { isValid(): boolean; format(f: string): string };
	const date = parse(name, format, true);
	return date.isValid() ? date.format("dddd, MMMM D, YYYY") : null;
}
