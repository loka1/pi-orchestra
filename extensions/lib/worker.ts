/**
 * A worker is a separate `pi --mode rpc` process driven over strict JSONL.
 *
 * Nothing here imports pi at runtime: the process is spawned with the same
 * invocation the built-in subagent example uses (respecting Bun-compiled
 * binaries), then controlled with the documented RPC protocol.
 *
 * Commands are correlated by `id`; session events arrive on stdout as their own
 * records. stdout is parsed as bytes and split only on LF, which keeps
 * U+2028/U+2029 inside JSON strings intact.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFileSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import { redact } from "./redact.ts";
import { emptyUsage, type DispatchUsage } from "./types.ts";

export interface PiInvocation {
	command: string;
	args: string[];
}

/**
 * Work out how to start another pi process.
 *
 * Order: explicit override (config `workerCommand`) -> the current runtime
 * (node/bun running pi's entry, so a dev checkout works) -> `pi` on PATH.
 */
export function getPiInvocation(passthrough: string[], override?: string): PiInvocation {
	if (override) return { command: override, args: [...passthrough] };

	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));

	if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...passthrough] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) return { command: process.execPath, args: [...passthrough] };

	return { command: "pi", args: [...passthrough] };
}

export interface WorkerOptions {
	cwd: string;
	env: Record<string, string>;
	command: string;
	args: string[];
	logPath?: string;
	timeoutMs?: number;
	/**
	 * How `timeoutMs` is measured. "total" (default) counts from spawn, so a worker
	 * is stopped that long after it started no matter how busy it is. "idle" re-arms
	 * on every event, so only silence that long stops it — safe for long jobs.
	 */
	timeoutMode?: "total" | "idle";
	onEvent?: (event: Record<string, unknown>) => void;
	onSettled?: (info: { aborted: boolean }) => void;
	onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
	onTimeout?: () => void;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

export class WorkerProcess {
	readonly command: string;
	readonly args: string[];
	readonly cwd: string;
	readonly logPath?: string;

	pid: number | undefined;
	started = false;
	exited = false;
	settled = false;
	aborted = false;
	exitCode: number | null = null;
	exitSignal: NodeJS.Signals | null = null;
	lastAssistantText = "";
	usage: DispatchUsage = emptyUsage();
	lastToolCall: string | undefined;

	private child: ChildProcessWithoutNullStreams | null = null;
	private buffer: Buffer = Buffer.alloc(0);
	private nextRequestId = 1;
	private pending = new Map<number, PendingRequest>();
	private stderr = "";
	private readonly options: WorkerOptions;
	private timeoutTimer: NodeJS.Timeout | undefined;
	private streaming = false;
	private killedByUs = false;
	private settleResolvers: Array<() => void> = [];
	private settledPromise: Promise<void>;
	private settleResolved = false;

	constructor(options: WorkerOptions) {
		this.options = options;
		this.command = options.command;
		this.args = options.args;
		this.cwd = options.cwd;
		this.logPath = options.logPath;
		this.settledPromise = new Promise<void>((resolve) => {
			this.settleResolvers.push(resolve);
		});
	}

	/** Resolves when the worker reaches `agent_settled`, or when its process exits. */
	whenSettled(): Promise<void> {
		return this.settledPromise;
	}

	start(): void {
		if (this.started) throw new Error("Worker already started");
		this.started = true;

		const child = spawn(this.command, this.args, {
			cwd: this.cwd,
			env: { ...process.env, ...this.options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;
		this.pid = child.pid;

		if (this.logPath) {
			try {
				mkdirSync(path.dirname(this.logPath), { recursive: true });
			} catch {
				// A missing log directory must never break a dispatch.
			}
		}

		child.stdout.on("data", (chunk: Buffer) => this.onStdoutChunk(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString();
			this.stderr = `${this.stderr}${text}`.slice(-64_000);
		});

		child.once("error", (error) => {
			this.exited = true;
			this.rejectAll(new Error(`Failed to start worker: ${error.message}`));
			this.finishSettle();
			this.options.onExit?.({ code: null, signal: null });
		});

		child.once("exit", (code, signal) => {
			this.exited = true;
			this.exitCode = code;
			this.exitSignal = signal;
			this.clearTimeout();
			this.rejectAll(
				new Error(`Worker exited before answering (code=${code ?? "null"}, signal=${signal ?? "null"})`),
			);
			this.finishSettle();
			this.options.onExit?.({ code, signal });
		});

		this.armTimeout();
	}

	/**
	 * (Re)start the wall-clock timer. In "idle" mode this is called again on every
	 * event, so a working worker keeps extending its own deadline.
	 */
	private armTimeout(): void {
		this.clearTimeout();
		const limit = this.options.timeoutMs ?? 0;
		if (!(limit > 0)) return;
		if (this.settled || this.exited) return;
		this.timeoutTimer = setTimeout(() => {
			this.aborted = true;
			this.options.onTimeout?.();
			void this.stop();
		}, limit);
		this.timeoutTimer.unref?.();
	}

	/** Send the initial (or follow-up) prompt. */
	async prompt(message: string): Promise<string> {
		const data = (await this.request("prompt", {
			message,
			...(this.streaming ? { streamingBehavior: "followUp" } : {}),
		})) as { disposition?: string } | undefined;
		return data?.disposition ?? "started";
	}

	/** Queue a steering message into the running turn. */
	async steer(message: string): Promise<void> {
		if (this.exited) throw new Error("Worker process has exited");
		if (!this.streaming) {
			await this.prompt(message);
			return;
		}
		await this.request("steer", { message });
	}

	async abort(): Promise<void> {
		this.aborted = true;
		if (this.exited) return;
		await this.request("abort", {}, 30_000).catch(() => undefined);
	}

	/** Ask for the final assistant text; falls back to what we captured from events. */
	async lastText(): Promise<string> {
		if (this.exited) return this.lastAssistantText;
		try {
			const data = (await this.request("get_last_assistant_text", {}, 5_000)) as { text?: string } | undefined;
			return data?.text?.trim() || this.lastAssistantText;
		} catch {
			return this.lastAssistantText;
		}
	}

	/** Graceful stop: close stdin, then SIGTERM, then SIGKILL after five seconds. */
	async stop(): Promise<void> {
		this.killedByUs = true;
		this.clearTimeout();
		const child = this.child;
		if (!child || this.exited) {
			this.finishSettle();
			return;
		}

		try {
			child.stdin.end();
		} catch {
			// Already closed.
		}

		const exited = new Promise<void>((resolve) => {
			child.once("exit", () => resolve());
		});

		child.kill("SIGTERM");
		const hardKill = setTimeout(() => {
			if (!this.exited) child.kill("SIGKILL");
		}, 5_000);
		hardKill.unref?.();

		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 6_000))]);
		clearTimeout(hardKill);
	}

	getStderr(): string {
		return this.stderr;
	}

	get killed(): boolean {
		return this.killedByUs;
	}

	// ---------------------------------------------------------------------
	// internals
	// ---------------------------------------------------------------------

	private write(record: Record<string, unknown>): Promise<void> {
		const child = this.child;
		if (!child || this.exited) return Promise.reject(new Error("Worker process is not running"));
		const line = `${JSON.stringify(record)}\n`;
		return new Promise((resolve, reject) => {
			const onError = (error: Error) => reject(error);
			child.stdin.once("error", onError);
			const ok = child.stdin.write(line, (error) => {
				if (error) reject(error);
			});
			child.stdin.off("error", onError);
			if (ok) resolve();
			else child.stdin.once("drain", () => resolve());
		});
	}

	private request(type: string, payload: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<unknown> {
		const id = this.nextRequestId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`RPC request timed out: ${type}`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, { resolve, reject, timer });
			this.write({ id, type, ...payload }).catch((error: Error) => {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error);
			});
		});
	}

	private onStdoutChunk(chunk: Buffer): void {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		let index = this.buffer.indexOf(0x0a);
		while (index !== -1) {
			const line = this.buffer.subarray(0, index).toString("utf8").replace(/\r$/, "");
			this.buffer = this.buffer.subarray(index + 1);
			if (line.trim()) this.handleLine(line);
			index = this.buffer.indexOf(0x0a);
		}
	}

	private handleLine(line: string): void {
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}

		if (record.type === "extension_ui_request") {
			this.handleUiRequest(record);
			const method = String(record.method ?? "");
			// Status/widget churn from the worker's own UI is not part of its transcript.
			if (method === "setStatus" || method === "setWidget" || method === "setTitle") return;
		}

		if (this.logPath) {
			try {
				// Redact before the secret ever reaches disk.
				appendFileSync(this.logPath, `${redact(line)}\n`);
			} catch {
				// Logging is best effort and must never break a dispatch.
			}
		}

		if (record.type === "response" && typeof record.id === "number") {
			const pending = this.pending.get(record.id);
			if (!pending) return;
			this.pending.delete(record.id);
			clearTimeout(pending.timer);
			if (record.success === false) pending.reject(new Error(String(record.error ?? "RPC command failed")));
			else pending.resolve(record.data);
			return;
		}

		if (this.options.timeoutMode === "idle") this.armTimeout();
		this.track(record);
		this.options.onEvent?.(record);
	}

	private track(record: Record<string, unknown>): void {
		switch (record.type) {
			case "agent_start":
				this.settled = false;
				this.streaming = true;
				break;
			case "turn_end":
				this.usage.turns += 1;
				break;
			case "tool_execution_start":
				this.usage.toolCalls += 1;
				if (typeof record.toolName === "string") this.lastToolCall = record.toolName;
				break;
			case "message_end": {
				const message = record.message as
					| {
							role?: string;
							content?: unknown;
							usage?: {
								input?: number;
								output?: number;
								cacheRead?: number;
								cacheWrite?: number;
								cost?: { total?: number } | number;
							};
					  }
					| undefined;
				if (!message) break;
				if (message.usage) {
					this.usage.input += message.usage.input ?? 0;
					this.usage.output += message.usage.output ?? 0;
					this.usage.cacheRead += message.usage.cacheRead ?? 0;
					this.usage.cacheWrite += message.usage.cacheWrite ?? 0;
					const cost = message.usage.cost;
					this.usage.cost += typeof cost === "number" ? cost : (cost?.total ?? 0);
				}
				if (message.role === "assistant") {
					const text = extractText(message.content);
					if (text) this.lastAssistantText = text;
				}
				break;
			}
			case "agent_settled":
				this.settled = true;
				this.streaming = false;
				if (record.aborted === true) this.aborted = true;
				this.finishSettle();
				this.options.onSettled?.({ aborted: this.aborted });
				break;
			default:
				break;
		}
	}

	/**
	 * Workers run headless, so a dialog must never block one forever. Deny/cancel it and let the
	 * worker adapt; `workerIsolation` prevents most dialogs by not loading other extensions.
	 */
	private handleUiRequest(record: Record<string, unknown>): void {
		const id = record.id;
		const method = String(record.method ?? "");
		if (typeof id !== "string") return;
		if (method === "confirm") {
			void this.write({ type: "extension_ui_response", id, confirmed: false }).catch(() => undefined);
		} else if (method === "select" || method === "input" || method === "editor") {
			void this.write({ type: "extension_ui_response", id, cancelled: true }).catch(() => undefined);
		}
	}

	private finishSettle(): void {
		if (this.settleResolved) return;
		this.settleResolved = true;
		this.clearTimeout();
		for (const resolve of this.settleResolvers) resolve();
	}

	private clearTimeout(): void {
		if (this.timeoutTimer) {
			clearTimeout(this.timeoutTimer);
			this.timeoutTimer = undefined;
		}
	}

	private rejectAll(error: Error): void {
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
	}
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
			const text = (block as { text?: string }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n").trim();
}
