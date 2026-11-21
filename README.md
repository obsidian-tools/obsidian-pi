# Pi Agent for Obsidian

An agent panel in Obsidian's right sidebar, backed by [Pi](https://github.com/earendil-works/pi) running as `pi --mode rpc` with the vault as its working directory.

- Streams markdown replies, collapsible thinking, and tool calls with their results
- Enter sends; Shift+Enter adds a newline; Esc or **Stop** aborts. Sending while Pi is working steers the current run
- Click the model name to switch models; ✎ starts a new session; ↻ restarts pi
- The input is Obsidian's own markdown editor, so `[[` link completion, live preview, editor hotkeys and editor plugins all work there, including the `@` menu from [Mentions](../obsidian-mentions) if it's enabled. Linked notes, and the dates daily-note links stand for, are passed to Pi as context (Pi only reads `[[wikilinks]]`). Embedding the editor relies on Obsidian internals (`src/editor.ts`); if that breaks, the panel falls back to a plain textarea
- Pi extension dialogs (select/confirm/input) appear as Obsidian modals
- With [Automerge History](../obsidian-automerge) installed, Pi's `write`/`edit`/`bash` changes to notes are recorded in note history under Pi's own author, along with the prompt that caused them
- Settings: pi binary path, extra CLI args, and whether to continue the last session

## Develop

```sh
npm install
npm run dev     # watch build
npm run build   # typecheck + production build
```

Symlink this folder into `<vault>/.obsidian/plugins/pi-agent` and enable **Pi Agent** under Community plugins.
