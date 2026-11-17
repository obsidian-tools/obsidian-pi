import { spawn, execFile, type ChildProcessWithoutNullStreams } from "child_process";
import { existsSync } from "fs";
import { userInfo } from "os";
import { delimiter, join } from "path";

// Shapes we care about from Pi's RPC protocol (docs/rpc.md, docs/json.md).
export type PiEvent = { type: string; [key: string]: any };

export interface PiModel {
	id: string;
	name?: string;
	provider: string;
	reasoning?: boolean;
}

export interface PiState {
	model?: PiModel;
	thinkingLevel?: string;
	isStreaming: boolean;
	sessionId?: string;
	sessionName?: string;
	messageCount?: number;
}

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
	binary: string; // empty = look up "pi" on the login-shell PATH
	cwd: string;
	args: string[];
}

export class PiRpc {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private buffer = "";
	private nextId = 1;
	private pending = new Map<string, Pending>();
	private listeners = new Set<(e: PiEvent) => void>();
	private exitListeners = new Set<(msg: string) => void>();
	private stderrTail = "";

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

	async start(): Promise<void> {
		if (this.proc) return;
		const env = await getShellEnv();
		const bin = this.opts.binary.trim() || findOnPath("pi", env.PATH ?? "");
		if (!bin) throw new Error("Couldn't find the `pi` binary on your shell PATH. Set its path in the Pi Agent settings.");

		const proc = spawn(bin, ["--mode", "rpc", ...this.opts.args], {
			cwd: this.opts.cwd,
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
		proc.on("error", (err) => finish(`Failed to start pi: ${err.message}`));
		proc.on("exit", (code, signal) => {
			const tail = this.stderrTail.trim();
			finish(`pi exited (${signal ?? `code ${code}`})${tail ? `\n${tail}` : ""}`);
		});
	}

	/** Pi's JSONL framing: split on LF only (not U+2028/2029), strip optional CR. */
	private onStdout(chunk: string) {
		this.buffer += chunk;
		let nl: number;
		while ((nl = this.buffer.indexOf("\n")) !== -1) {
			let line = this.buffer.slice(0, nl);
			this.buffer = this.buffer.slice(nl + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			let rec: PiEvent;
			try {
				rec = JSON.parse(line);
			} catch {
				console.warn("[pi-agent] unparseable line", line);
				continue;
			}
			this.dispatch(rec);
		}
	}

	private dispatch(rec: PiEvent) {
		if (rec.type === "response" && typeof rec.id === "string" && this.pending.has(rec.id)) {
			const p = this.pending.get(rec.id)!;
			this.pending.delete(rec.id);
			if (rec.success) p.resolve(rec.data);
			else p.reject(new Error(rec.error ?? `${rec.command} failed`));
			return;
		}
		for (const fn of this.listeners) fn(rec);
	}

	private write(obj: object) {
		if (!this.proc) throw new Error("pi is not running");
		this.proc.stdin.write(JSON.stringify(obj) + "\n");
	}

	send<T = any>(type: string, payload: Record<string, unknown> = {}): Promise<T> {
		const id = `obsidian-${this.nextId++}`;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			try {
				this.write({ id, type, ...payload });
			} catch (err) {
				this.pending.delete(id);
				reject(err as Error);
			}
		});
	}

	/** Reply to an extension_ui_request (no response record comes back). */
	respondUi(id: string, body: Record<string, unknown>) {
		this.write({ type: "extension_ui_response", id, ...body });
	}

	stop(): Promise<void> {
		const proc = this.proc;
		if (!proc) return Promise.resolve();
		const exited = new Promise<void>((r) => proc.once("exit", () => r()));
		// Closing stdin asks pi for an orderly shutdown; SIGTERM as a backstop.
		proc.stdin.end();
		setTimeout(() => {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
		}, 3000);
		return exited;
	}
}
