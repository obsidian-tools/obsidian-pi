# Pi Agent for Obsidian

An agent panel in Obsidian's right sidebar, backed by [Pi](https://github.com/earendil-works/pi) running as `pi --mode rpc` with the vault as its working directory.

- Streams markdown replies, collapsible thinking, and tool calls with their results
- Enter sends; Shift+Enter adds a newline; Esc or **Stop** aborts. Sending while Pi is working steers the current run
- Click the model name to switch models; ✎ starts a new session; ↻ restarts pi
- Pi extension dialogs (select/confirm/input) appear as Obsidian modals
- Settings: pi binary path, extra CLI args, and whether to continue the last session

## Develop

```sh
npm install
npm run dev     # watch build
npm run build   # typecheck + production build
```

Symlink this folder into `<vault>/.obsidian/plugins/pi-agent` and enable **Pi Agent** under Community plugins.
