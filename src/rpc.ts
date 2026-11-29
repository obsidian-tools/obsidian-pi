import { spawn, execFile, type ChildProcessWithoutNullStreams } from "child_process";
import { existsSync } from "fs";
import { userInfo } from "os";
import { delimiter, join } from "path";

import type { HostCommand, HostConfig, HostEvent } from "./protocol";

export type PiEvent = Exclude<HostEvent, { type: "response" }>;

interface Pending {
	resolve: (data: any) => void;
	reject: (err: Error) => void;
}

/**
 * Obsidian is launched from the Dock, so it doesn't inherit the environment set
 * up by the user's shell (mise, homebrew, exported API keys, ...). Ask an
 * interactive login shell for it once and merge it over process.env.
 */
let shellEnvPromise: Promise<NodeJS.ProcessEnv> | null = null;
export function getShellEnv(): Promise<NodeJS.ProcessEnv> {
	if (!shellEnvPromise) {
		shellEnvPromise = new Promise((resolve) => {
			const shell = process.env.SHELL || userInfo().shell || "/bin/zsh";
			const marker = "__PI_AGENT_ENV__";
			// -i as well as -l: tools like mise are often only activated in interactive rc files.
			execFile(
				shell,
				["-l", "-i", "-c", `echo ${marker}; env -0`],
				{ timeout: 8000, maxBuffer: 10 * 1024 * 1024 },
				(_err, stdout) => {
					const env: NodeJS.ProcessEnv = { ...process.env };
					const dump = stdout?.split(marker + "\n")[1];
					if (dump) {
						for (const entry of dump.split("\0")) {
							const eq = entry.indexOf("=");
							if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
						}
					}
					const home = userInfo().homedir;
					const extra = [join(home, ".local/bin"), join(home, ".local/share/mise/shims"), "/opt/homebrew/bin", "/usr/local/bin"];
					env.PATH = [env.PATH ?? "", ...extra].filter(Boolean).join(delimiter);
					resolve(env);
				},
			);
		});
	}
	return shellEnvPromise;
}

function findOnPath(bin: string, path: string): string | null {
	for (const dir of path.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, bin);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export interface PiRpcOptions {
	/** Node binary; empty = look up `node` on the login-shell PATH. */
	node: string;
	/** The bundled pi-durable host (host.mjs). */
	hostPath: string;
	config: HostConfig;
}

export class PiRpc {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private buffer = "";
	private nextId = 1;
	private pending = new Map<string, Pending>();
	private listeners = new Set<(e: PiEvent) => void>();
	private exitListeners = new Set<(msg: string) => void>();
	private stderrTail = "";
	/** A start in progress, so concurrent starts spawn one host. */
	private starting: Promise<void> | null = null;
	/** Bumped by stop(), so a start still waiting for the shell env doesn't spawn a host nobody will stop. */
	private generation = 0;

	constructor(private opts: PiRpcOptions) {}

	setOptions(opts: PiRpcOptions) {
		this.opts = opts;
	}

	get running(): boolean {
		return this.proc !== null;
	}

	onEvent(fn: (e: PiEvent) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	onExit(fn: (msg: string) => void): () => void {
		this.exitListeners.add(fn);
		return () => this.exitListeners.delete(fn);
	}

	start(): Promise<void> {
		if (this.proc) return Promise.resolve();
		this.starting ??= this.spawnHost().finally(() => {
			this.starting = null;
		});
		return this.starting;
	}

	private async spawnHost(): Promise<void> {
		const generation = this.generation;
		const env = await getShellEnv();
		if (generation !== this.generation) throw new Error("The Pi host was stopped while starting");
		const bin = this.opts.node.trim() || findOnPath("node", env.PATH ?? "");
		if (!bin) throw new Error("Couldn't find `node` (22.5 or newer) on your shell PATH. Set its path in the Pi Agent settings.");
		if (!existsSync(this.opts.hostPath)) throw new Error(`Missing ${this.opts.hostPath}. Run \`npm run build\` in the plugin folder.`);

		const proc = spawn(bin, [this.opts.hostPath, JSON.stringify(this.opts.config)], {
			cwd: this.opts.config.vault,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;
		this.buffer = "";
		this.stderrTail = "";

		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => this.onStdout(chunk));
		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-2000);
		});

		const finish = (msg: string) => {
			if (this.proc !== proc) return;
			this.proc = null;
			for (const p of this.pending.values()) p.reject(new Error(msg));
			this.pending.clear();
			for (const fn of this.exitListeners) fn(msg);
		};
		proc.on("error", (err) => finish(`Failed to start the Pi host: ${err.message}`));
		proc.on("exit", (code, signal) => {
			const tail = this.stderrTail.trim();
			finish(`Pi host exited (${signal ?? `code ${code}`})${tail ? `\n${tail}` : ""}`);
		});
	}

	/** JSONL framing: split on LF only (not U+2028/2029), strip optional CR. */
	private onStdout(chunk: string) {
		this.buffer += chunk;
		let nl: number;
		while ((nl = this.buffer.indexOf("\n")) !== -1) {
			let line = this.buffer.slice(0, nl);
			this.buffer = this.buffer.slice(nl + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			let rec: HostEvent;
			try {
				rec = JSON.parse(line);
			} catch {
				console.warn("[pi-agent] unparseable line", line);
				continue;
			}
			this.dispatch(rec);
		}
	}

	private dispatch(rec: HostEvent) {
		if (rec.type === "response") {
			const p = this.pending.get(rec.id);
			if (!p) return;
			this.pending.delete(rec.id);
			if (rec.success) p.resolve(rec.data);
			else p.reject(new Error(rec.error ?? "Command failed"));
			return;
		}
		for (const fn of this.listeners) fn(rec);
	}

	private write(obj: object) {
		if (!this.proc) throw new Error("The Pi host is not running");
		this.proc.stdin.write(JSON.stringify(obj) + "\n");
	}

	send<T = any>(command: HostCommand): Promise<T> {
		const id = `obsidian-${this.nextId++}`;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			try {
				this.write({ id, ...command });
			} catch (err) {
				this.pending.delete(id);
				reject(err as Error);
			}
		});
	}


	stop(): Promise<void> {
		this.generation++;
		const proc = this.proc;
		if (!proc) return Promise.resolve();
		const exited = new Promise<void>((r) => proc.once("exit", () => r()));
		// Closing stdin asks the host for an orderly shutdown; SIGTERM as a backstop. Everything is committed as it
		// happens, so even a hard stop loses nothing a restart can't resume.
		proc.stdin.end();
		setTimeout(() => {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
		}, 3000);
		return exited;
	}
}
