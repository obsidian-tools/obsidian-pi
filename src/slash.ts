/** Commands typed in the panel's input ("/new"). Anything else starting with "/" goes to the model as typed. */
export interface SlashCommandInfo {
	id: string;
	names: string[];
	description: string;
}

export const SLASH_COMMANDS: SlashCommandInfo[] = [
	{ id: "new", names: ["new", "clear"], description: "Start a new conversation (the current one stays saved)" },
];

/** The command `typed` runs: exactly "/name" (any case, surrounding whitespace ignored). */
export function matchSlashCommand(typed: string): SlashCommandInfo | undefined {
	const m = /^\/(\S+)$/.exec(typed.trim());
	return m ? SLASH_COMMANDS.find((c) => c.names.includes(m[1].toLowerCase())) : undefined;
}

/** Commands to hint while typing: input is "/" plus a prefix of a name, with no space yet. */
export function slashHints(typed: string): SlashCommandInfo[] {
	const t = typed.trim().toLowerCase();
	if (!t.startsWith("/") || /\s/.test(t)) return [];
	return SLASH_COMMANDS.filter((c) => c.names.some((n) => `/${n}`.startsWith(t)));
}
