# Pi Agent for Obsidian

An agent panel in Obsidian's right sidebar, backed by [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable), Pi's durable agent harness, with the vault as its working directory.

The harness runs in its own Node.js process (`host.mjs`, built from `src/host`) that the plugin talks to over JSONL on stdio (`src/protocol.ts`). Every user message, model turn and tool call is committed to SQLite before it's shown. If Obsidian quits or crashes mid-run, the run picks up where it stopped the next time the panel starts. A tool call that was cut off returns an "interrupted" result to the model, which carries on from there.

- Streams markdown replies, collapsible thinking, and tool calls with their running output and results
- Enter sends; Shift+Enter adds a newline; Esc or **Stop** aborts. Sending while Pi is working steers the current run
- Click the model name to switch models, and the level next to it to change thinking. ✎ starts a new conversation; ↻ restarts the host process (the conversation stays)
- When a run fails (a model error, say), the panel says why and offers **Retry**, which continues the run from where it ended
- Uses the logins you already have for the pi CLI: credentials come from `~/.pi/agent/auth.json`, including OAuth logins (token refreshes take the same lock the CLI takes). The default model and thinking level come from `~/.pi/agent/settings.json` unless set in the plugin settings. `AGENTS.md`/`CLAUDE.md` from `~/.pi/agent` and the vault root go into the system prompt
- Tools: `read`, `write`, `edit` and `bash`, plus the tools of your MCP servers (below)
- The input is Obsidian's own markdown editor, so `[[` link completion, live preview, editor hotkeys and editor plugins all work there, including the `@` menu from [Mentions](https://github.com/obsidian-tools/obsidian-mentions) if it's enabled. Linked notes, and the dates daily-note links stand for, are passed to Pi as context (Pi only reads `[[wikilinks]]`). Embedding the editor relies on Obsidian internals (`src/editor.ts`); if that breaks, the panel falls back to a plain textarea
- With [Automerge History](https://github.com/obsidian-tools/obsidian-automerge) installed, Pi's `write`/`edit`/`bash` changes to notes are recorded in note history under Pi's own author, along with the prompt that caused them
- Conversations are stored per vault in `~/.pi/agent/obsidian/<vault>-<hash>/session.sqlite`, outside the vault, so file sync never touches a live database
- Settings: Node binary, default model and thinking level, whether to reopen the last conversation, and workspace context

Unlike the pi CLI, the panel doesn't load pi extensions, packages, skills, prompt templates or `models.json` custom providers: pi-durable has its own extension API, and the host installs only the built-in tools, MCP servers and its own prompt.

## MCP servers

The panel connects to the [MCP servers](https://modelcontextprotocol.io) the pi CLI uses: `~/.pi/agent/mcp.json`, and the vault's `.pi/mcp.json` if pi trusts the vault (`~/.pi/agent/trust.json`). Both stdio and streamable HTTP servers work, using the same format as the CLI (`pi mcp add` writes it). `${VAR}` and `!command` values resolve in your login shell's environment.

- Tools are named `mcp__<server>__<tool>`. A server's `exposure` works as in the CLI: `direct` tools are offered to the model; `deferred` and `codemode` (the default) tools are found with `tool_search` and offered once loaded (the panel has no code mode); `hidden` tools are left out. `toolExposure` overrides it per tool
- Servers connect in the background when the host starts. The first prompt waits up to 10 seconds for them, and a run resumed after a restart waits too, so it finds their tools
- The plug icon in the panel header lists the servers and their state; it gets a dot when one needs you. Pick a server to sign in, reconnect it, or turn it back on. The **MCP servers** command opens the same list, and the settings tab has a toggle per server that turns it off for the panel only
- Remote servers that use OAuth (Linear, Sentry, ...) sign in from that list, or from the notice the panel shows: your browser opens the server's sign-in page, and the server connects once you approve. Sign-ins are shared with the pi CLI through `~/.pi/agent/mcp-auth.json`, under the same locks, so `pi mcp login <server>` works too; the panel picks it up at the next prompt
- Results over 20 KB are cut in the middle; the full text is saved to a temp file the model can `read`. Images pass through

For example, Linear:

```json
{
  "mcpServers": {
    "linear": { "url": "https://mcp.linear.app/mcp", "description": "Linear: search, create and update issues" }
  }
}
```

Not supported yet: MCP resources and prompts, `"auth": { "provider" }` entries, and pasting a redirect URL when the browser can't reach the loopback callback.

## Requirements

- Obsidian desktop (the plugin is desktop-only).
- Node.js 22.13 or newer (for `node:sqlite`) on your login shell's PATH, or set its path in the settings. Obsidian's built-in Electron runtime can't run the host.
- A model login for [Pi](https://github.com/earendil-works/pi): install the pi CLI and sign in or add an API key (`~/.pi/agent/auth.json`). The plugin reuses those credentials; it doesn't have its own login.

## Install

Not in the community plugin directory yet. To install manually:

1. Build it (below), or download `main.js`, `host.mjs`, `manifest.json` and `styles.css` from a release.
2. Copy those four files into `<vault>/.obsidian/plugins/pi-agent/`.
3. Enable **Pi Agent** under Settings → Community plugins, then open the panel with the ribbon icon or the **Open agent panel** command.

## Settings

- **Node binary**: path to `node` if it isn't on your login shell's PATH.
- **Default model** and **Thinking level**: defaults for new conversations (empty uses pi's `~/.pi/agent/settings.json`).
- **Continue last session**: reopen the previous conversation when the panel starts.
- **Workspace context**: send the active note and selection with a new thread, with every message, or never.
- **MCP servers**: turn individual servers off for the panel only.

## Develop

```sh
npm install
npm run dev     # watch build (main.js and host.mjs)
npm run build   # typecheck + production build
```

Symlink this folder into `<vault>/.obsidian/plugins/pi-agent` and enable **Pi Agent** under Community plugins. Both `main.js` and `host.mjs` must be in the plugin folder.

## License

[MIT](LICENSE)
