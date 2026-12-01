import esbuild from "esbuild";
import builtins from "builtin-modules";

const prod = process.argv[2] === "production";

// The Obsidian plugin itself (runs in Obsidian's renderer).
const plugin = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtins],
  format: "cjs",
  target: "es2022",
  platform: "node",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
  logLevel: "info",
});

// The pi-durable host the plugin spawns with Node (src/host). ESM for top-level await; CommonJS dependencies still
// need `require` for Node built-ins.
const host = await esbuild.context({
  entryPoints: ["src/host/main.ts"],
  bundle: true,
  format: "esm",
  target: "node22",
  platform: "node",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "host.mjs",
  // pi-coding-agent's extension loader: with PI_BUNDLED_NODE it serves pi's packages (pi-ai, pi-coding-agent, typebox,
  // …) to extensions from this bundle as virtual modules, like the pi CLI binary, instead of resolving them on disk.
  define: { PI_BUNDLED_NODE: "true" },
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: "info",
});

if (prod) {
  await Promise.all([plugin.rebuild(), host.rebuild()]);
  await Promise.all([plugin.dispose(), host.dispose()]);
} else {
  await Promise.all([plugin.watch(), host.watch()]);
}
