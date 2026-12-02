/*
 * Selection actions: the store format (`.pi/selection-actions.md`) and the one-shot prompt an action runs.
 *
 * Pure functions with no Obsidian imports, so they can be tested with `node --test`.
 *
 * Format: each `## Name` heading is an action and its body is the prompt. An optional first body line
 * `output: alternatives 3` asks for that many options; the default, `output: replace`, returns one result. Text before
 * the first `##` heading is kept as is (the seeded file explains the format there).
 */

/** Vault-relative path of the store. Dot-folders are hidden from Obsidian's file explorer. */
export const ACTIONS_PATH = ".pi/selection-actions.md";

/**
 * Default fast model for one-shot calls: "auto", the newest Haiku you can use, preferring the panel model's provider,
 * then pi-sub-anthropic, then anthropic (claude-haiku-5-5 in the bundled pi-ai). Resolved by the host.
 */
export const DEFAULT_FAST_MODEL = "auto";
/** The default before "auto"; a saved copy of it is migrated to "auto". */
export const LEGACY_DEFAULT_FAST_MODEL = "anthropic/claude-haiku-5-5";

export const MAX_ALTERNATIVES = 10;
const DEFAULT_ALTERNATIVES = 3;

export type ActionOutput = { kind: "replace" } | { kind: "alternatives"; count: number };

export interface SelectionAction {
	name: string;
	output: ActionOutput;
	prompt: string;
}

export interface ActionsFile {
	/** Text before the first action heading, kept verbatim. */
	preamble: string;
	actions: SelectionAction[];
}

export interface ParseError {
	/** 1-based line in the file. */
	line: number;
	message: string;
}

export type ParseResult = { ok: true; file: ActionsFile } | { ok: false; errors: ParseError[] };

export const DEFAULT_ACTIONS_TEXT = `# Selection actions

<!--
Select text in a note and pick one of these from the editor's right-click menu (Pi), or run
"Pi Agent: Run … on selection" from the command palette. Each "## " heading is an action; the
text under it is the prompt. An optional first line "output: alternatives 3" returns 3 options
to pick from instead of one replacement. You can edit this file in Pi Agent's settings, or ask Pi.
-->

## Alternatives
output: alternatives 3

Reword this three different ways. Keep the meaning, length and voice.

## Shorten
Cut this to about half its length without losing anything important.

## Tighten
Remove filler and redundancy. Change as few words as possible.
`;

const HEADING = /^##\s+(.*?)\s*#*\s*$/;
const OUTPUT = /^output\s*:\s*(.*?)\s*$/i;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

export function parseOutput(value: string): ActionOutput | string {
	const v = value.trim().toLowerCase();
	if (v === "" || v === "replace") return { kind: "replace" };
	const m = /^alternatives(?:\s+(\d+))?$/.exec(v);
	if (!m) return `Unknown output "${value.trim()}": use "replace" or "alternatives N"`;
	const count = m[1] ? Number(m[1]) : DEFAULT_ALTERNATIVES;
	if (count < 1 || count > MAX_ALTERNATIVES) return `alternatives must be between 1 and ${MAX_ALTERNATIVES}`;
	return { kind: "alternatives", count };
}

export function formatOutput(output: ActionOutput): string {
	return output.kind === "replace" ? "replace" : `alternatives ${output.count}`;
}

/** Command-id-safe slug for an action name. */
export function actionSlug(name: string): string {
	return (
		name
			.normalize("NFKD")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "action"
	);
}

export function parseActions(text: string): ParseResult {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const errors: ParseError[] = [];
	const preamble: string[] = [];
	const sections: Array<{ name: string; line: number; body: string[]; bodyStart: number }> = [];
	let fence: string | null = null;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const f = FENCE.exec(line);
		if (f) {
			if (!fence) fence = f[1];
			else if (f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = null;
		}
		const h = !fence && !f ? HEADING.exec(line) : null;
		if (h) {
			sections.push({ name: h[1], line: i + 1, body: [], bodyStart: i + 2 });
			continue;
		}
		if (sections.length) sections[sections.length - 1].body.push(line);
		else preamble.push(line);
	}

	const actions: SelectionAction[] = [];
	const seen = new Map<string, number>();
	for (const s of sections) {
		if (!s.name) {
			errors.push({ line: s.line, message: "Action heading has no name" });
			continue;
		}
		const slug = actionSlug(s.name);
		const dup = seen.get(slug);
		if (dup !== undefined) errors.push({ line: s.line, message: `"${s.name}" has the same name as the action on line ${dup}` });
		else seen.set(slug, s.line);

		let output: ActionOutput = { kind: "replace" };
		const body = [...s.body];
		const first = body.findIndex((l) => l.trim() !== "");
		if (first !== -1) {
			const m = OUTPUT.exec(body[first].trim());
			if (m) {
				const parsed = parseOutput(m[1]);
				if (typeof parsed === "string") errors.push({ line: s.bodyStart + first, message: parsed });
				else output = parsed;
				body.splice(0, first + 1);
			}
		}
		const prompt = body.join("\n").trim();
		if (!prompt) errors.push({ line: s.line, message: `"${s.name}" has no prompt` });
		actions.push({ name: s.name, output, prompt });
	}

	if (errors.length) return { ok: false, errors };
	return { ok: true, file: { preamble: preamble.join("\n").trimEnd(), actions } };
}

export function serializeActions(file: ActionsFile): string {
	const parts: string[] = [];
	if (file.preamble.trim()) parts.push(file.preamble.trimEnd());
	for (const a of file.actions) {
		const head = [`## ${a.name.replace(/\s+/g, " ").trim()}`];
		if (a.output.kind !== "replace") head.push(`output: ${formatOutput(a.output)}`, "");
		parts.push([...head, a.prompt.trim()].join("\n"));
	}
	return parts.join("\n\n") + "\n";
}

// ---- running an action -----------------------------------------------------------

/** Note text sent on each side of the selection, at most. */
const CONTEXT_CHARS = 6000;

export interface ActionInput {
	selection: string;
	/** Note text before and after the selection. */
	before: string;
	after: string;
	notePath?: string;
}

export interface ActionRequest {
	system: string;
	prompt: string;
}

const SYSTEM = `You rewrite a passage from the user's Obsidian note as instructed. You have no tools and this is a one-shot request: never ask questions.
- Reply with only the rewritten passage: no preamble, no explanation, no quotes or code fences around it.
- Keep the passage's Markdown, [[wikilinks]] and language unless the instruction says otherwise.
- The surrounding note is context only; change nothing outside the passage.`;

function clip(text: string, side: "before" | "after"): string {
	if (text.length <= CONTEXT_CHARS) return text;
	return side === "before" ? `…${text.slice(-CONTEXT_CHARS)}` : `${text.slice(0, CONTEXT_CHARS)}…`;
}

export function buildActionRequest(action: SelectionAction, input: ActionInput): ActionRequest {
	const n = action.output.kind === "alternatives" ? action.output.count : 1;
	const format =
		n > 1
			? `Give exactly ${n} different versions. Wrap each one in <option>…</option> tags and write nothing outside them.`
			: "Reply with the rewritten passage only.";
	const note = `${clip(input.before, "before")}<selection>${input.selection}</selection>${clip(input.after, "after")}`;
	const prompt = [
		`<note${input.notePath ? ` path="${input.notePath.replace(/"/g, "&quot;")}"` : ""}>`,
		note,
		"</note>",
		"",
		"The passage (the text inside <selection> above):",
		"<passage>",
		input.selection,
		"</passage>",
		"",
		`Instruction: ${action.prompt}`,
		"",
		format,
	].join("\n");
	return { system: SYSTEM, prompt };
}

/** Undo the wrapping a model sometimes adds anyway: tags, or a code fence the passage didn't have. */
function unwrap(text: string, selection: string): string {
	let t = text.trim();
	t = t.replace(/^<(passage|selection)>\s*([\s\S]*?)\s*<\/\1>$/, "$2");
	const fenced = /^(`{3,})[^\n]*\n([\s\S]*?)\n\1$/.exec(t);
	if (fenced && !selection.trimStart().startsWith("```")) t = fenced[2];
	return t;
}

/** Keep the selection's own leading/trailing whitespace (a trailing newline, say), which models drop. */
function rewrap(text: string, selection: string): string {
	const lead = /^\s*/.exec(selection)![0];
	const trail = /\s*$/.exec(selection.slice(lead.length))![0];
	return lead + text.trim() + trail;
}

/** The options in a model reply: one per <option> tag, or the whole reply. */
export function parseActionResults(reply: string, action: SelectionAction, selection: string): string[] {
	const options: string[] = [];
	if (action.output.kind === "alternatives") {
		for (const m of reply.matchAll(/<option>([\s\S]*?)(?:<\/option>|$)/g)) {
			const t = unwrap(m[1], selection);
			if (t) options.push(t);
		}
	}
	if (!options.length) {
		const t = unwrap(reply.replace(/<\/?option>/g, ""), selection);
		if (t) options.push(t);
	}
	const unique = [...new Set(options)];
	return unique.map((t) => rewrap(t, selection));
}

/** One line, at most `max` characters. */
function oneLine(s: string, max: number): string {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Context for the history entry of an applied action: the passage before and after, shortened. */
export function describeApply(original: string, replacement: string, max = 60): string {
	return `“${oneLine(original, max)}” → “${oneLine(replacement, max)}”`;
}
