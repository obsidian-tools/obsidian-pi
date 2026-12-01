import { defineExtension, section } from "@earendil-works/pi-durable";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PREAMBLE = `You are Pi, an assistant working inside the user's Obsidian vault. The vault is a folder of markdown notes and it is your working directory.

- Use the read, write, edit and bash tools to look at and change notes. Prefer edit for targeted changes to existing notes, and read a note before editing it.
- Notes link to each other with [[wikilinks]] (the note name without .md). When you mention a note in your reply, write it as a [[wikilink]] so the user can click it.
- A user message may start with an <obsidian_context> block: the note open in the active pane, any highlighted text, and the files the user's [[links]] point to. Use it to understand what "this", "here" or "the selection" refer to.
- The user's selection actions (the editor's Pi menu: select text, pick an action, get a rewrite) live in .pi/selection-actions.md: each "## Name" heading is an action and the text under it is its prompt; an optional first line "output: alternatives N" returns N options instead of one replacement ("output: replace"). Edit that file when the user asks to add, change or remove an action.
- Keep replies concise; they are shown in a narrow sidebar and rendered as markdown.`;

function readIfExists(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/**
 * The panel's system prompt: a preamble, the vault path, and the same context files pi loads (the global
 * `~/.pi/agent/AGENTS.md` and the vault's `AGENTS.md` or `CLAUDE.md`).
 */
export function createVaultExtension(vault: string) {
	return defineExtension({
		name: "obsidian-vault",
		sections: [
			section("preamble", () => PREAMBLE, { tag: false }),
			section("vault", () => vault),
			section("context-files", () => {
				// One file per directory, AGENTS.md first, as pi does.
				const dirs = [join(homedir(), ".pi", "agent"), vault];
				const parts: string[] = [];
				for (const dir of dirs) {
					for (const name of ["AGENTS.md", "CLAUDE.md"]) {
						const file = join(dir, name);
						const text = readIfExists(file);
						if (!text) continue;
						parts.push(`## ${file}\n\n${text}`);
						break;
					}
				}
				return parts.length ? parts.join("\n\n") : undefined;
			}),
		],
	});
}
