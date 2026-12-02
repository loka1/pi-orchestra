/**
 * pi-orchestra
 *
 * Orchestration inside pi, with no external runtime: a coordinator session
 * (you) spawns worker sessions (`pi --mode rpc`), assigns them tasks, steers
 * them, answers their questions and collects their results.
 *
 * Concepts (deliberately close to Orca's orchestration model):
 *   Run        a unit of work with a name and a goal
 *   Task       one unit of work inside a run, optionally depending on other tasks
 *   Dispatch   one worker process working on a task (or a free-form spec)
 *   Gate       a question a worker is blocked on
 *
 * Every worker is a full pi session with its own context window, tools, model
 * and session log, so the coordinator stays small.
 *
 * This file is the extension entry point. `extensions/lib/*` holds the pure
 * state, mail, process and formatting layers.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { type AgentScope, discoverAgents, findAgent } from "./lib/agents.ts";
import { type OrchestraConfig, DEFAULT_CONFIG, loadConfig, resolveStateDir } from "./lib/config.ts";
import { type Dispatch, type Gate, type OrchestraState, type Run, type Task, activeRun, archiveAndClearState, archiveRuns, pidAlive, pruneStore, createDispatch, createRun, createTask, ensureStore, isTerminalStatus, killPid, listDispatches, listTasks, loadState, newId,
	reconcileOrphans, setTaskDeps, nowIso, refreshTaskReadiness, runOf, saveState, storePaths, totalUsage } from "./lib/state.ts";
import { pendingQuestions, postQuestion, waitForAnswer, writeAnswer } from "./lib/mail.ts";
import { readRecords, readTranscript, searchLogs, transcriptText } from "./lib/log.ts";
import { type ChatBlock, chatBlockFromEvent, chatBlocks, chatText } from "./lib/chat.ts";
import { metricsJsonl, metricsTable, runMetrics, runReport } from "./lib/metrics.ts";
import { diffReport, gitDiff, gitHead, statText } from "./lib/git.ts";
import { ORCHESTRA_COMMANDS, completeOrchestraArgument } from "./lib/commands.ts";
import { planRetry } from "./lib/retry.ts";
import {
	browseItems,
	dispatchGlyph,
	dispatchReport,
	fit,
	formatCost,
	formatTokens,
	hasLiveWork,
	liveDispatches,
	questionReport,
	runSummary,
	shortId,
	statusLine,
	tasksTable,
	widgetRows,
	workersTable,
} from "./lib/format.ts";
import {
	type BrowseResult,
	type BrowseSession,
	createBrowseComponent,
	createDetailComponent,
	detailTitle,
} from "./ui/browse.ts";
import { createJoinComponent, joinTitle } from "./ui/join.ts";
import {
	type ModelRef,
	formatModel,
	pickAvailableModel,
	probeArgs,
	probeModel,
	providerExtensions,
	resolveExtensions,
	resolveModelChoice,
} from "./lib/providers.ts";
import { redact } from "./lib/redact.ts";
import { type RunTemplate, findTemplate, listTemplates } from "./lib/templates.ts";
import { type PiInvocation, WorkerProcess, getPiInvocation } from "./lib/worker.ts";

const COORDINATOR_ACTIONS = [
	"status",
	"run_create",
	"run_list",
	"run_use",
	"task_create",
	"task_list",
	"task_update",
	"worker_start",
	"worker_resume",
	"worker_list",
	"worker_show",
	"worker_read",
	"worker_stop",
	"worker_keep_open",
	"worker_send",
	"wait",
	"answer",
	"gate_list",
	"archive",
	"search",
	"metrics",
	"export",
	"prune",
	"diff",
	"budget",
	"report",
	"chat",
	"reset",
] as const;

/** Tool result helper: one text block plus structured details for branching/rendering. */
function textResult(text: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

/** Command helper: show text in the transcript and, when available, as a notification. */
function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) {
		try {
			ctx.ui.notify(text, level);
			return;
		} catch {
			// Fall through to a plain message.
		}
	}
	process.stdout.write(`${text}\n`);
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

export default function orchestraExtension(pi: ExtensionAPI): void {
	if (process.env.PI_ORCHESTRA_WORKER === "1") {
		registerWorkerTools(pi);
		return;
	}
	registerCoordinator(pi);
}

// ---------------------------------------------------------------------------
// worker side
// ---------------------------------------------------------------------------

function registerWorkerTools(pi: ExtensionAPI): void {
	const root = process.env.PI_ORCHESTRA_ROOT;
	const dispatchId = process.env.PI_ORCHESTRA_DISPATCH;
	if (!root || !dispatchId) return;

	const timeoutDefault = Number(process.env.PI_ORCHESTRA_ANSWER_TIMEOUT_MS ?? 15 * 60 * 1000);

	pi.registerTool({
		name: "orchestra_ask",
		label: "Ask coordinator",
		description:
			"Ask the orchestrator that dispatched you a question and block until it answers. Use this for a decision you should not make alone, or missing information. Ask one focused question at a time.",
		promptSnippet: "Ask the orchestrator a blocking question when you need a decision",
		promptGuidelines: [
			"Use orchestra_ask when a decision belongs to the orchestrator (scope, destructive changes, missing credentials) instead of guessing.",
			"Use orchestra_ask with a single focused question; do not ask several unrelated questions in one call.",
		],
		parameters: Type.Object({
			question: Type.String({ description: "One focused question for the orchestrator." }),
			options: Type.Optional(
				Type.Array(Type.String(), { description: "Optional list of acceptable answers to choose from." }),
			),
			timeoutMs: Type.Optional(Type.Number({ description: "How long to wait for an answer (default 15m)." })),
		}),
		async execute(_toolCallId, params, signal) {
			const entry = postQuestion(root, dispatchId, params.question, params.options);
			const outcome = await waitForAnswer(root, dispatchId, entry.id, {
				timeoutMs: params.timeoutMs ?? timeoutDefault,
				signal,
			});
			if ("answer" in outcome) {
				return {
					content: [{ type: "text" as const, text: outcome.answer }],
					details: { questionId: entry.id, answer: outcome.answer },
				};
			}
			return {
				content: [
					{
						type: "text" as const,
						text:
							outcome.reason === "aborted"
								? "The question was cancelled before the orchestrator answered."
								: "No answer arrived before the timeout. Continue with your best judgement and say so in your report.",
					},
				],
				details: { questionId: entry.id, reason: outcome.reason },
				isError: true,
			};
		},
	});
}

// ---------------------------------------------------------------------------
// coordinator side
// ---------------------------------------------------------------------------

interface Runtime {
	ready: boolean;
	cwd: string;
	root: string;
	config: OrchestraConfig;
	state: OrchestraState;
	workers: Map<string, WorkerProcess>;
	finalized: Set<string>;
	pollTimer?: NodeJS.Timeout;
	uiTimer?: NodeJS.Timeout;
	uiDirty: boolean;
	/** Per-dispatch budget timers (wrap-up + hard stop). */
	budgetTimers: Map<string, NodeJS.Timeout[]>;
	stallTimer?: NodeJS.Timeout;
	stalled: Set<string>;
	/** Dispatches whose process outlived a previous coordinator session. */
	orphans: string[];
	/** The worker whose chat is joined, with its live conversation. */
	joined?: { dispatchId: string; blocks: ChatBlock[]; repaint?: () => void };
	lastWidget?: string;
	watchId?: string;
	widgetMounted?: boolean;
	widgetTui?: { requestRender(force?: boolean): void };
	browseRepaint?: () => void;
	agentScope: AgentScope;
}

/** Colour a widget row by its leading status glyph (theme is only available inside the mount). */
function colorizeWidget(theme: { fg(color: string, text: string): string }, line: string): string {
	const glyph = line.trimStart()[0];
	if (glyph === "●" || glyph === "◌" || glyph === "?") return theme.fg("accent", line);
	if (glyph === "✗" || glyph === "⏱" || glyph === "☠") return theme.fg("error", line);
	if (glyph === "✓") return theme.fg("success", line);
	if (glyph === "…") return theme.fg("dim", line);
	return line;
}

function registerCoordinator(pi: ExtensionAPI): void {
	const runtime: Runtime = {
		ready: false,
		cwd: process.cwd(),
		root: "",
		config: DEFAULT_CONFIG,
		state: { version: 1, seq: 0, runs: {}, tasks: {}, dispatches: {}, gates: {} },
		workers: new Map(),
		finalized: new Set(),
		budgetTimers: new Map(),
		stalled: new Set(),
		orphans: [],
		uiDirty: true,
		agentScope: "both",
	};

	function ready(cwd: string): Runtime {
		if (runtime.ready) return runtime;
		runtime.cwd = cwd;
		runtime.config = loadConfig(cwd).config;
		runtime.root = resolveStateDir(cwd, runtime.config);
		ensureStore(runtime.root);
		runtime.state = loadState(runtime.root);
		markInterruptedDispatches();
		runtime.ready = true;
		startTimers();
		if (runtime.orphans.length > 0) {
			const ids = runtime.orphans.map(shortId).join(", ");
			notify(
				cwd ? (lastCtx ?? ({} as ExtensionContext)) : ({} as ExtensionContext),
				`${runtime.orphans.length} worker(s) from a previous session are still running (${ids}). /orchestra stop <id> kills the process; /orchestra resume <id> continues its work.`,
				"warning",
			);
		}
		return runtime;
	}

	/** Dispatches left "running" by a previous coordinator process cannot be reached any more. */
	function markInterruptedDispatches(): void {
		const detached = Object.values(runtime.state.dispatches).filter(
			(dispatch: Dispatch) => !isTerminalStatus(dispatch.status) && !runtime.workers.has(dispatch.id),
		);
		const { orphaned, lost } = reconcileOrphans(runtime.state);
		runtime.orphans = [];
		let changed = detached.length > 0;
		if (orphaned.length > 0) {
			runtime.orphans = orphaned;
			// Nothing to attach to, so the task is not "running" in this session any more.
			for (const id of orphaned) {
				const dispatch = runtime.state.dispatches[id];
				if (!dispatch?.taskId) continue;
				const task = runtime.state.tasks[dispatch.taskId];
				if (task && task.status === "running") {
					task.status = "pending";
					task.dispatchId = undefined;
					task.error = `Worker ${dispatch.id} is orphaned (pid ${dispatch.pid ?? "?"}).`;
					task.updatedAt = nowIso();
				}
			}
		}
		if (lost.length > 0) {
			for (const id of lost) {
				const dispatch = runtime.state.dispatches[id];
				if (!dispatch?.taskId) continue;
				const task = runtime.state.tasks[dispatch.taskId];
				if (task && task.status === "running") {
					task.status = "failed";
					task.error = "Worker lost after coordinator restart.";
					task.updatedAt = nowIso();
				}
			}
		}
		// The dispatch is authoritative: a task must not keep a "failed" glyph after its
		// worker settled, nor stay "running" after its worker timed out or was stopped.
		for (const task of Object.values(runtime.state.tasks)) {
			const dispatch = task.dispatchId ? runtime.state.dispatches[task.dispatchId] : undefined;
			if (!dispatch) continue;
			if (dispatch.status === "settled" && task.status !== "done") {
				task.status = "done";
				task.error = undefined;
				task.updatedAt = nowIso();
				changed = true;
			} else if (
				(dispatch.status === "failed" || dispatch.status === "timeout" || dispatch.status === "lost") &&
				task.status !== "failed"
			) {
				task.status = "failed";
				task.error = dispatch.error ?? `Worker ${dispatch.status}.`;
				task.updatedAt = nowIso();
				changed = true;
			} else if (dispatch.status === "stopped" && task.status === "running") {
				task.status = "pending";
				task.dispatchId = undefined;
				task.updatedAt = nowIso();
				changed = true;
			}
		}
		if (changed) {
			refreshTaskReadiness(runtime.state);
			saveState(runtime.root, runtime.state);
		}
	}

	function startTimers(): void {
		if (runtime.pollTimer) return;
		runtime.pollTimer = setInterval(() => void pollMail(), 1000);
		runtime.pollTimer.unref?.();
		runtime.uiTimer = setInterval(() => {
			if (!runtime.uiDirty && !runtime.watchId && !runtime.browseRepaint && !runtime.joined) return;
			runtime.uiDirty = false;
			refreshUI(lastCtx);
		}, 500);
		runtime.uiTimer.unref?.();
		startStallWatch();
	}

	function stopTimers(): void {
		if (runtime.pollTimer) clearInterval(runtime.pollTimer);
		if (runtime.uiTimer) clearInterval(runtime.uiTimer);
		if (runtime.stallTimer) clearInterval(runtime.stallTimer);
		runtime.pollTimer = undefined;
		runtime.uiTimer = undefined;
		runtime.stallTimer = undefined;
	}

	let lastCtx: ExtensionContext | undefined;

	function persist(): void {
		saveState(runtime.root, runtime.state);
		runtime.uiDirty = true;
	}

	/** The staleness window for `activeRun`, from `staleRunHours` (0 = keep every finished run current). */
	function staleAfterMs(): number {
		return Math.max(0, runtime.config.staleRunHours) * 60 * 60 * 1000;
	}

	/**
	 * The run this session works on: the active (or `/orchestra use` pinned) run, otherwise
	 * the newest run that is not stale. `undefined` in a fresh session whose previous runs
	 * finished hours ago — that is what keeps yesterday's run off today's screen.
	 */
	function currentRun(): Run | undefined {
		return activeRun(runtime.state, { staleAfterMs: staleAfterMs() });
	}

	/** `ui.widget` (set by `/orchestra hide|show`) wins over the `widget` config key. */
	function widgetMode(): "auto" | "always" | "off" {
		return runtime.state.ui?.widget ?? runtime.config.widget;
	}

	/** Drop the widget body: used when nothing is live, when switched off, and on shutdown. */
	function unmountWidget(ctx: ExtensionContext): void {
		runtime.widgetMounted = false;
		runtime.widgetTui = undefined;
		runtime.lastWidget = undefined;
		try {
			ctx.ui.setWidget("orchestra", undefined);
		} catch {
			// Best effort: print/rpc modes have no widget surface.
		}
	}

	function refreshUI(ctx: ExtensionContext | undefined): void {
		if (!ctx?.hasUI) return;
		try {
			const mode = widgetMode();
			const run = currentRun();
			if (mode === "off") {
				ctx.ui.setStatus("orchestra", undefined);
				unmountWidget(ctx);
				runtime.browseRepaint?.();
				return;
			}
			// No current run (nothing here yet, or only older sessions' runs): leave both
			// surfaces empty instead of summarising history that is not this session's work.
			if (!run && !runtime.watchId) {
				ctx.ui.setStatus("orchestra", undefined);
				unmountWidget(ctx);
				runtime.browseRepaint?.();
				return;
			}

			ctx.ui.setStatus("orchestra", statusLine(runtime.state, run));
			const lines = widgetText(run);
			// `auto` mounts only while work is live; a watched transcript always shows.
			const mounted = mode === "always" || Boolean(runtime.watchId) || hasLiveWork(runtime.state, run);
			if (!mounted || lines.length === 0) {
				unmountWidget(ctx);
			} else if (ctx.mode === "tui") {
				installWidget(ctx);
			} else {
				const key = lines.join("\n");
				if (key !== runtime.lastWidget) {
					runtime.lastWidget = key;
					ctx.ui.setWidget("orchestra", lines);
				}
			}
			runtime.browseRepaint?.();
		} catch {
			// UI is best effort (print/rpc modes have no widget surface).
		}
	}

	/** The widget body: prioritised, capped and width-fitted by the render callback below. */
	function widgetText(run: Run | undefined): string[] {
		if (runtime.watchId) return watchLines(runtime.watchId);
		if (!run) return [];
		return widgetRows(runtime.state, run, {
			maxLines: runtime.config.widgetMaxLines,
			showSettled: runtime.config.widgetShowSettled,
		});
	}

	/**
	 * Mount the widget once as a component so it can see the viewport width and fit
	 * rows instead of being clipped by pi. Later refreshes only invalidate + repaint.
	 */
	function installWidget(ctx: ExtensionContext): void {
		if (runtime.widgetMounted) {
			runtime.widgetTui?.requestRender();
			return;
		}
		ctx.ui.setWidget("orchestra", (tui, theme) => {
			runtime.widgetMounted = true;
			runtime.widgetTui = tui;
			return {
				render(width: number) {
					return widgetText(currentRun()).map((line) => colorizeWidget(theme, truncateToWidth(line, width)));
				},
				invalidate() {},
			};
		});
	}

	function watchLines(id: string): string[] {
		const dispatch = runtime.state.dispatches[id];
		if (!dispatch) return [`no dispatch ${id}`];
		const entries = readTranscript(logPath(dispatch.id), 12);
		return [
			`${dispatchGlyph(dispatch)} ${dispatch.agent} ${shortId(dispatch.id)} ${dispatch.status}`,
			...transcriptText(entries).split("\n").slice(-12),
		];
	}

	function logPath(dispatchId: string): string {
		return join(storePaths(runtime.root).logsDir, `${dispatchId}.jsonl`);
	}

	// -- mail / questions ---------------------------------------------------

	async function pollMail(): Promise<void> {
		if (!runtime.ready) return;
		let changed = false;
		for (const question of pendingQuestions(runtime.root)) {
			if (runtime.state.gates[question.id]) continue;
			const dispatch = runtime.state.dispatches[question.dispatchId];
			if (!dispatch) continue;
			const gate: Gate = {
				id: question.id,
				runId: dispatch.runId,
				dispatchId: question.dispatchId,
				question: question.question,
				options: question.options,
				status: "pending",
				createdAt: question.createdAt,
			};
			runtime.state.gates[gate.id] = gate;
			if (!isTerminalStatus(dispatch.status)) dispatch.status = "question";
			changed = true;
			wake(questionReport(gate), "orchestra-question", { gateId: gate.id, dispatchId: gate.dispatchId });
		}
		if (changed) persist();
	}

	function wake(content: string, customType: string, details: Record<string, unknown>): void {
		try {
			pi.sendMessage(
				{ customType, content, display: true, details },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} catch {
			// A wake-up must never break worker bookkeeping.
		}
	}

	function answerGate(questionId: string, answer: string): Gate {
		const gate = runtime.state.gates[questionId];
		if (!gate) throw new Error(`Unknown question ${questionId}. Use action=gate_list to see pending questions.`);
		if (gate.status === "answered") throw new Error(`Question ${questionId} was already answered.`);
		writeAnswer(runtime.root, gate.dispatchId, gate.id, answer);
		gate.status = "answered";
		gate.answer = answer;
		gate.answeredAt = nowIso();
		const dispatch = runtime.state.dispatches[gate.dispatchId];
		if (dispatch && dispatch.status === "question") dispatch.status = "running";
		persist();
		return gate;
	}

	// -- workers ------------------------------------------------------------

	function resolveAgent(cwd: string, name?: string): ReturnType<typeof findAgent> {
		const agentName = name?.trim() || runtime.config.defaultAgent;
		return findAgent(cwd, agentName, runtime.agentScope);
	}

	function agentNames(cwd: string): string {
		const names = discoverAgents(cwd, runtime.agentScope).map((agent) => agent.name);
		return names.length > 0 ? names.join(", ") : "none (create ~/.pi/agent/agents/<name>.md)";
	}

	/** The coordinator's own model, as `{provider, id}`. */
	function currentModel(ctx: ExtensionContext | undefined): ModelRef | undefined {
		const model = ctx?.model as { id?: string; provider?: string } | undefined;
		if (!model?.id) return undefined;
		const provider = typeof model.provider === "string" ? model.provider : undefined;
		return { provider, id: model.id };
	}

	/** Every model the coordinator can see, used to disambiguate a bare id. */
	function knownModels(ctx: ExtensionContext | undefined): ModelRef[] {
		try {
			const models = ctx?.modelRegistry?.getAll() ?? [];
			return models.map((model) => ({ provider: model.provider, id: model.id }));
		} catch {
			return [];
		}
	}

	/** Extension files that make `provider` available in an isolated worker. */
	function extensionsForProvider(provider: string | undefined, cwd: string): string[] {
		if (!provider) return [];
		try {
			return providerExtensions(provider, cwd);
		} catch {
			return [];
		}
	}

	/**
	 * Ask a throwaway pi process whether it can see `model` with the same flags
	 * the worker would get. Cached per model, so it costs one spawn at most.
	 */
	async function workerSees(model: ModelRef | undefined, extensions: string[], cwd: string): Promise<boolean> {
		if (!model?.id) return true;
		// Without isolation the worker loads the coordinator's extensions, so the
		// coordinator's own registry already answers the question (and probing would
		// mean loading this extension in a child process).
		if (!runtime.config.workerIsolation) {
			if (!model.provider) return true;
			return knownModels(lastCtx).some((known) => known.id === model.id && known.provider === model.provider);
		}
		try {
			const invocation = getPiInvocation(
				probeArgs({ isolated: true, extensions }),
				runtime.config.workerCommand,
			);
			return await probeModel({
				command: invocation.command,
				args: invocation.args,
				cwd,
				provider: model.provider,
				id: model.id,
			});
		} catch {
			return false;
		}
	}

	function buildArgs(input: {
		model?: string;
		provider?: string;
		thinking?: string;
		tools?: string[];
		systemPromptPath?: string;
		extensions?: string[];
		sessionId?: string;
	}): string[] {
		const args = ["--mode", "rpc"];
		if (runtime.config.sessionMode === "no-session") args.push("--no-session");
		else if (input.sessionId) args.push("--session-id", input.sessionId);
		if (runtime.config.workerIsolation) {
			// Load this extension only: no MCP servers, no other extensions, no interactive gates.
			args.push("--no-extensions", "-e", selfExtensionPath());
			for (const file of input.extensions ?? []) {
				if (file !== selfExtensionPath()) args.push("-e", file);
			}
		}
		// `--provider` first: a bare `--model deepseek/x` would otherwise be read as
		// provider/id and silently resolve to another provider's model.
		if (input.provider) args.push("--provider", input.provider);
		if (input.model) args.push("--model", input.model);
		if (input.thinking) args.push("--thinking", input.thinking);
		if (input.tools && input.tools.length > 0) {
			const tools = new Set(input.tools);
			tools.add("orchestra_ask");
			args.push("--tools", [...tools].join(","));
		}
		if (input.systemPromptPath) args.push("--append-system-prompt", input.systemPromptPath);
		return args;
	}

	/** Absolute path of this extension file, used to load it explicitly into isolated workers. */
	function selfExtensionPath(): string {
		try {
			return fileURLToPath(import.meta.url);
		} catch {
			return join(process.cwd(), "extensions", "orchestra.ts");
		}
	}

	function clearBudgetTimers(dispatchId: string): void {
		const timers = runtime.budgetTimers.get(dispatchId);
		if (!timers) return;
		for (const timer of timers) clearTimeout(timer);
		runtime.budgetTimers.delete(dispatchId);
	}

	/** End a dispatch from the coordinator side and record why it happened. */
	async function stopDispatch(
		dispatch: Dispatch,
		reason: NonNullable<Dispatch["stopReason"]>,
		note: string,
	): Promise<void> {
		if (dispatch.stopReason) return;
		dispatch.stopReason = reason;
		dispatch.stopNote = note;
		dispatch.error = note;
		dispatch.endedAt = nowIso();
		runtime.stalled.delete(dispatch.id);
		const worker = runtime.workers.get(dispatch.id);
		if (worker && !worker.exited) {
			await worker.abort().catch(() => undefined);
			await worker.stop().catch(() => undefined);
		}
		persist();
		if (lastCtx) notify(lastCtx, note, "warning");
	}

	/** Stop a worker from the browser or the command: kill it, free the task, persist. */
	async function stopDispatchNow(dispatch: Dispatch, note = "Stopped from the browser."): Promise<void> {
		// Record the reason before the process dies: finalize() runs from the exit
		// handler and would otherwise classify this as a normal settle and report it
		// that way in the wake-up.
		dispatch.stopReason ??= "user";
		dispatch.stopNote ??= note;
		dispatch.endedAt ??= nowIso();
		const worker = runtime.workers.get(dispatch.id);
		if (worker) {
			await worker.abort().catch(() => undefined);
			await worker.stop().catch(() => undefined);
			runtime.workers.delete(dispatch.id);
		}
		clearBudgetTimers(dispatch.id);
		runtime.stalled.delete(dispatch.id);
		dispatch.status = "stopped";
		dispatch.endedAt = nowIso();
		const task = dispatch.taskId ? runtime.state.tasks[dispatch.taskId] : undefined;
		if (task && task.dispatchId === dispatch.id) {
			task.status = "pending";
			task.dispatchId = undefined;
			task.updatedAt = nowIso();
		}
		refreshTaskReadiness(runtime.state);
		persist();
	}

	/** Cost ceiling for one worker, checked on every event it emits. */
	function checkWorkerBudget(dispatch: Dispatch): void {
		const budget = dispatch.budgetUsd;
		if (!budget || budget <= 0 || dispatch.stopReason) return;
		if (dispatch.usage.cost <= budget) return;
		void stopDispatch(
			dispatch,
			"budget",
			`Cost budget exceeded for ${dispatch.id}: $${dispatch.usage.cost.toFixed(4)} > $${budget.toFixed(2)}.`,
		);
	}

	/**
	 * Wall-clock budget: unlike `timeoutMs` (a hard stop) this first asks the worker
	 * to wrap up, then stops it after a grace period.
	 */
	function startBudgetTimer(dispatch: Dispatch): void {
		const budgetMs = dispatch.budgetMs ?? runtime.config.budgetMsPerWorker;
		if (!budgetMs || budgetMs <= 0) return;
		clearBudgetTimers(dispatch.id);
		const grace = Math.max(0, runtime.config.budgetGraceMs);
		const wrap = setTimeout(() => {
			const current = runtime.state.dispatches[dispatch.id];
			const worker = runtime.workers.get(dispatch.id);
			if (!current || !worker || worker.settled || current.stopReason) return;
			current.stopNote = `Time budget reached (${Math.round(budgetMs / 1000)}s): asked to wrap up.`;
			runtime.uiDirty = true;
			void worker
				.steer("Time budget reached. Stop starting new work, finish what you are doing, and reply with a short report now.")
				.catch(() => undefined);
			const hard = setTimeout(() => {
				const latest = runtime.state.dispatches[dispatch.id];
				if (latest && !isTerminalStatus(latest.status)) {
					void stopDispatch(
						latest,
						"budget",
						`Time budget exceeded for ${dispatch.id}: still running after ${Math.round((budgetMs + grace) / 1000)}s.`,
					);
				}
			}, grace);
			hard.unref?.();
			runtime.budgetTimers.set(dispatch.id, [...(runtime.budgetTimers.get(dispatch.id) ?? []), hard]);
		}, budgetMs);
		wrap.unref?.();
		runtime.budgetTimers.set(dispatch.id, [wrap]);
	}

	/** Once a run's cost ceiling is reached, stop its workers and refuse new ones. */
	function checkRunBudget(run: Run): boolean {
		const budget = run.budgetUsd ?? runtime.config.budgetUsdPerRun;
		if (!budget || budget <= 0) return false;
		const usage = totalUsage(runtime.state, run.id);
		if (usage.cost <= budget) return false;
		const ask = runtime.config.budgetAction === "ask";
		const note = `Run budget exhausted: $${usage.cost.toFixed(4)} > $${budget.toFixed(2)}.`;
		if (run.budgetNote === note && run.budgetPaused === ask) return true;
		run.budgetNote = note;
		run.updatedAt = nowIso();
		if (ask) {
			// Pause: live workers finish what they are doing, nothing new starts.
			run.budgetPaused = true;
			persist();
			if (lastCtx) {
				notify(
					lastCtx,
					`${note} Live workers keep running; new ones are paused. Raise it with orchestra action=budget usd=<n>.`,
					"warning",
				);
			}
			return true;
		}
		for (const dispatch of liveDispatches(runtime.state, run.id)) {
			void stopDispatch(dispatch, "budget", note);
		}
		persist();
		return true;
	}

	/** Flag (or stop) workers that have produced no events for `stallMs`. */
	function startStallWatch(): void {
		if (runtime.stallTimer) return;
		runtime.stallTimer = setInterval(() => {
			const stallMs = runtime.config.stallMs;
			if (!stallMs || stallMs <= 0) return;
			for (const dispatch of liveDispatches(runtime.state)) {
				if (dispatch.status === "question" || dispatch.stalledAt) continue;
				const last = Date.parse(dispatch.lastEventAt ?? dispatch.startedAt);
				if (Number.isNaN(last)) continue;
				const silent = Date.now() - last;
				if (silent < stallMs) continue;

				dispatch.stalledAt = nowIso();
				runtime.stalled.add(dispatch.id);
				runtime.uiDirty = true;
				const message = `Worker ${dispatch.id} (${dispatch.agent}) has produced no events for ${Math.round(silent / 60000)}m${
					dispatch.lastToolCall ? ` (last tool: ${dispatch.lastToolCall})` : ""
				}.`;
				if (runtime.config.stallAction === "abort") {
					void stopDispatch(dispatch, "stall", `${message} Stopped by the stall watchdog.`);
				} else {
					persist();
					if (lastCtx) notify(lastCtx, message, "warning");
				}
			}
		}, 15_000);
		runtime.stallTimer.unref?.();
	}

	/** Create a run and its tasks from a parsed template, wiring deps by title. */
	function applyTemplate(template: RunTemplate, name?: string, goal?: string): { run: ReturnType<typeof createRun>; created: Task[] } {
		const run = createRun(runtime.state, {
			name: name ?? template.name,
			goal: goal ?? template.goal,
			template: template.name,
		});
		const ids = new Map<string, string>();
		const created: Task[] = [];
		for (const item of template.tasks) {
			const deps: string[] = [];
			for (const depTitle of item.deps) {
				const id = ids.get(depTitle) ?? ids.get(depTitle.toLowerCase());
				if (!id) {
					throw new Error(
						`Template task "${item.title}" depends on "${depTitle}", which must be defined earlier in the template.`,
					);
				}
				deps.push(id);
			}
			const task = createTask(runtime.state, {
				runId: run.id,
				title: item.title,
				description: item.description,
				agent: item.agent ?? template.agent,
				deps,
			});
			ids.set(item.title, task.id);
			ids.set(item.title.toLowerCase(), task.id);
			created.push(task);
		}
		return { run, created };
	}

	async function startWorker(input: {
		ctx: ExtensionContext;
		spec: string;
		agentName?: string;
		taskId?: string;
		model?: string;
		provider?: string;
		thinking?: string;
		tools?: string[];
		budgetUsd?: number;
		budgetMs?: number;
		timeoutMs?: number;
		timeoutMode?: "total" | "idle";
		resumeFrom?: Dispatch;
		retryOf?: Dispatch;
		message?: string;
		retries?: number;
	}): Promise<{ dispatch: Dispatch; worker: WorkerProcess }> {
		const cwd = runtime.cwd;
		const live = liveDispatches(runtime.state, currentRun()?.id);
		if (live.length >= runtime.config.maxConcurrency) {
			throw new Error(
				`Concurrency limit reached (${runtime.config.maxConcurrency} workers running). Wait for one to settle or raise maxConcurrency in .pi/orchestra.json.`,
			);
		}

		const run = runOf(runtime.state, { staleAfterMs: staleAfterMs() });
		if (checkRunBudget(run)) {
			throw new Error(
				run.budgetPaused
					? `${run.budgetNote} The run is paused: raise it with orchestra action=budget usd=<n>.`
					: `${run.budgetNote} Archive the run, raise budgetUsdPerRun, or start a new run.`,
			);
		}
		let task: Task | undefined;
		if (input.taskId) {
			task = runtime.state.tasks[input.taskId];
			if (!task) throw new Error(`Unknown task ${input.taskId}.`);
			if (task.status === "running") throw new Error(`Task ${task.title} is already running (${task.dispatchId}).`);
			if (task.status === "done" && !input.resumeFrom) throw new Error(`Task ${task.title} is already done.`);
			if (task.status === "blocked") throw new Error(`Task ${task.title} is blocked by a failed dependency.`);
		}

		const agentName = input.agentName?.trim() || task?.agent || runtime.config.defaultAgent;
		const agent = resolveAgent(cwd, agentName);
		if (!agent) {
			throw new Error(`Unknown agent "${agentName}". Available agents: ${agentNames(cwd)}.`);
		}

		const previous = input.resumeFrom ?? input.retryOf;
		const override = runtime.config.agents[agent.name] ?? {};
		const inherited = currentModel(input.ctx);
		const requested: ModelRef | undefined = resolveModelChoice({
			requested: { model: input.model ?? previous?.model, provider: input.provider ?? previous?.provider },
			agent: {
				model: override.model ?? agent.model,
				provider: override.provider ?? agent.provider,
			},
			inherited,
			known: knownModels(input.ctx),
			inherit: runtime.config.inheritModel,
		});
		const thinking = input.thinking ?? previous?.thinking ?? override.thinking ?? agent.thinking;
		const tools = input.tools ?? previous?.tools ?? override.tools ?? agent.tools;

		// Make the provider available inside the isolated worker, then prove the worker
		// really sees the model; otherwise use the coordinator's model instead of letting
		// pi fuzzy-match something else.
		const configuredExtensions = resolveExtensions(runtime.config.providerExtensions, cwd);
		const extensionsFor = (model: ModelRef | undefined) => [
			...new Set([...configuredExtensions, ...extensionsForProvider(model?.provider, cwd)]),
		];
		const picked = await pickAvailableModel({
			requested,
			inherited,
			sees: (model) => workerSees(model, extensionsFor(model), cwd),
		});
		const model = picked.model;
		const modelNote = picked.note;
		const extensions = extensionsFor(model);

		const spec = input.spec.trim() || input.resumeFrom?.spec.trim() || input.retryOf?.spec.trim() || "";
		if (!spec) throw new Error("A worker needs a non-empty spec.");

		// Only a stored session can be reopened; a no-session worker has nothing to resume.
		if (input.resumeFrom && !input.resumeFrom.sessionId) {
			throw new Error(
				`Dispatch ${input.resumeFrom.id} has no stored session (sessionMode was "no-session"). Start a new worker, or set sessionMode: "session" so workers can be resumed.`,
			);
		}
		const sessionId =
			input.resumeFrom?.sessionId ??
			(runtime.config.sessionMode === "session" ? `orchestra-${newId("session")}` : undefined);

		const dispatch = createDispatch(runtime.state, {
			runId: run.id,
			taskId: task?.id,
			agent: agent.name,
			spec,
			model: model?.id,
			provider: model?.provider,
			modelNote,
			thinking,
			tools,
			budgetUsd: input.budgetUsd ?? (runtime.config.budgetUsdPerWorker || undefined),
			budgetMs: input.budgetMs ?? (runtime.config.budgetMsPerWorker || undefined),
			// `undefined` means "use the config"; an explicit 0 disables the limit.
			timeoutMs: input.timeoutMs ?? input.retryOf?.timeoutMs ?? undefined,
			timeoutMode: input.timeoutMode ?? input.retryOf?.timeoutMode ?? undefined,
			sessionId,
			resumedFrom: input.resumeFrom?.id,
			retryOf: input.retryOf?.id,
			// A retry continues the same work, so keep the original base commit.
			baseCommit: input.retryOf?.baseCommit ?? gitHead(cwd),
			attempt: (input.retryOf?.attempt ?? 0) + 1,
			retries: input.retries ?? input.retryOf?.retries ?? runtime.config.retries,
			keepOpen: runtime.config.keepOpen,
		});

		if (input.resumeFrom && task) {
			task.status = "running";
			task.dispatchId = dispatch.id;
			task.updatedAt = nowIso();
		}

		let systemPromptPath: string | undefined;
		if (agent.systemPrompt.trim()) {
			const promptsDir = join(runtime.root, "prompts");
			mkdirSync(promptsDir, { recursive: true });
			systemPromptPath = join(promptsDir, `${dispatch.id}.md`);
			writeFileSync(systemPromptPath, `${agent.systemPrompt}\n`, "utf8");
		}

		const invocation: PiInvocation = getPiInvocation(
			buildArgs({
				model: model?.id,
				provider: model?.provider,
				thinking,
				tools,
				systemPromptPath,
				extensions,
				sessionId,
			}),
			runtime.config.workerCommand,
		);

		const worker = new WorkerProcess({
			cwd,
			command: invocation.command,
			args: invocation.args,
			env: {
				PI_ORCHESTRA_WORKER: "1",
				PI_ORCHESTRA_ROOT: runtime.root,
				PI_ORCHESTRA_DISPATCH: dispatch.id,
				PI_ORCHESTRA_RUN: run.id,
				PI_ORCHESTRA_COORDINATOR_PID: String(process.pid),
			},
			logPath: logPath(dispatch.id),
			timeoutMs: dispatch.timeoutMs ?? runtime.config.timeoutMs,
			timeoutMode: dispatch.timeoutMode ?? runtime.config.timeoutMode,
			onEvent: (event) => {
				const current = runtime.state.dispatches[dispatch.id];
				if (!current) return;
				if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
					current.lastToolCall = event.toolName;
				}
				current.usage = { ...worker.usage };
				current.lastEventAt = nowIso();
				if (current.stalledAt) {
					current.stalledAt = undefined;
					runtime.stalled.delete(current.id);
					if (runtime.config.notifyOnSettle) {
						void pi.sendMessage({
							content: `Worker ${current.id} (${current.agent}) is producing events again after a stall.`,
							triggerTurn: false,
						}).catch(() => undefined);
					}
				}
				const joined = runtime.joined;
				if (joined && joined.dispatchId === current.id) {
					const blocks = chatBlockFromEvent(event);
					if (blocks.length > 0) {
						joined.blocks.push(...blocks);
						joined.repaint?.();
					}
				}
				runtime.uiDirty = true;
				checkWorkerBudget(current);
			},
			onSettled: () => void finalize(dispatch.id),
			onExit: () => void finalize(dispatch.id),
			onTimeout: () => {
				const current = runtime.state.dispatches[dispatch.id];
				if (current && !isTerminalStatus(current.status)) current.status = "timeout";
				persist();
			},
		});

		runtime.workers.set(dispatch.id, worker);
		startBudgetTimer(dispatch);
		try {
			worker.start();
		} catch (error) {
			dispatch.status = "failed";
			dispatch.error = error instanceof Error ? error.message : String(error);
			dispatch.endedAt = nowIso();
			persist();
			throw error;
		}

		dispatch.pid = worker.pid;
		dispatch.status = "running";
		if (worker.pid === undefined) dispatch.pid = undefined;
		persist();

		const prompt = input.resumeFrom
			? resumePreamble(dispatch, run.name, cwd, input.resumeFrom, input.message)
			: input.retryOf
				? retryPreamble(dispatch, run.name, cwd, input.retryOf, spec, input.message)
				: workerPreamble(dispatch, run.name, cwd, spec);
		try {
			await worker.prompt(prompt);
		} catch (error) {
			dispatch.status = "failed";
			dispatch.error = error instanceof Error ? error.message : String(error);
			await worker.stop();
			persist();
			throw error;
		}

		return { dispatch, worker };
	}

	function workerPreamble(dispatch: Dispatch, runName: string, cwd: string, spec: string): string {
		return [
			`You are worker ${dispatch.id} (agent "${dispatch.agent}") in run "${runName}", dispatched by a pi orchestrator.`,
			`Working directory: ${cwd}`,
			"",
			"## Task",
			spec,
			"",
			"## Rules",
			"- Work autonomously; you own this task until you report back.",
			"- If you need a decision that belongs to the orchestrator, call `orchestra_ask` with one focused question. It blocks until the orchestrator answers.",
			"- Do not start other workers or delegate; report back instead.",
			"- Finish with a short report: what you changed, evidence (commands and key output), and anything unfinished.",
		].join("\n");
	}

	/** Prompt for a resumed session: the context is already there, only the delta matters. */
	function resumePreamble(
		dispatch: Dispatch,
		runName: string,
		cwd: string,
		previous: Dispatch,
		message?: string,
	): string {
		return [
			`You are worker ${dispatch.id} (agent "${dispatch.agent}"), resuming dispatch ${previous.id} in run "${runName}".`,
			`Your earlier session ended as ${previous.status}${previous.error ? `: ${previous.error}` : ""}. Your context is intact; do not redo finished work.`,
			`Working directory: ${cwd}`,
			"",
			"## Continue with",
			(message ?? "Continue where you stopped, finish the task, and report what changed.").trim(),
			"",
			"## Rules",
			"- Work autonomously; you own this task until you report back.",
			"- If you need a decision that belongs to the orchestrator, call `orchestra_ask` with one focused question.",
			"- Finish with a short report: what you changed, evidence, and anything unfinished.",
		].join("\n");
	}

	/** Queue a repair dispatch when the policy allows one. */
	function scheduleRetry(dispatch: Dispatch): void {
		const decision = planRetry(dispatch, runtime.config, { runExhausted: Boolean(dispatch.budgetUsd) });
		if (!decision.retry) return;
		dispatch.retryAt = new Date(Date.now() + decision.delayMs).toISOString();
		persist();
		if (lastCtx) {
			notify(lastCtx, `Retrying ${dispatch.id} (${decision.reason}) after ${dispatch.status}.`);
		}
		const timer = setTimeout(() => {
			const current = runtime.state.dispatches[dispatch.id];
			if (!current) return;
			current.retryAt = undefined;
			void startWorker({
				ctx: lastCtx as ExtensionContext,
				spec: current.spec,
				agentName: current.agent,
				taskId: current.taskId,
				model: current.model,
				provider: current.provider,
				thinking: current.thinking,
				tools: current.tools,
				budgetUsd: current.budgetUsd,
				budgetMs: current.budgetMs,
				timeoutMs: current.timeoutMs,
				timeoutMode: current.timeoutMode,
				retryOf: current,
			}).catch((error) => {
				if (lastCtx) notify(lastCtx, `Retry of ${current.id} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			});
		}, decision.delayMs);
		timer.unref?.();
	}

	/** Prompt for a repair attempt: the old failure is part of the brief. */
	function retryPreamble(
		dispatch: Dispatch,
		runName: string,
		cwd: string,
		previous: Dispatch,
		spec: string,
		message?: string,
	): string {
		const report = (previous.summary ?? "").trim();
		return [
			`You are worker ${dispatch.id} (agent "${dispatch.agent}") in run "${runName}". This is a repair attempt for dispatch ${previous.id}, which ended as ${previous.status}.`,
			`Working directory: ${cwd}`,
			"",
			"## Previous attempt",
			previous.error ? `error: ${previous.error}` : "error: (none recorded)",
			previous.lastToolCall ? `last tool: ${previous.lastToolCall}` : "",
			report ? `report:\n${report.length > 2000 ? `${report.slice(0, 2000)}\n…[truncated]` : report}` : "",
			"",
			"## Task",
			spec,
			message ? `\n## Note from the orchestrator\n${message}` : "",
			"",
			"## Rules",
			"- Do not repeat work the previous attempt already finished; verify the tree first (git status, diff).",
			"- Work autonomously; you own this task until you report back.",
			"- If you need a decision that belongs to the orchestrator, call `orchestra_ask` with one focused question.",
			"- Finish with a short report: what you changed, evidence, and what is still blocking.",
		]
			.filter((line) => line !== undefined)
			.join("\n");
	}

	async function finalize(dispatchId: string): Promise<void> {
		if (runtime.finalized.has(dispatchId)) return;
		const dispatch = runtime.state.dispatches[dispatchId];
		const worker = runtime.workers.get(dispatchId);
		if (!dispatch || !worker) return;
		// Wait a tick so a settle event that lands together with exit is observed first.
		await new Promise((resolve) => setTimeout(resolve, 50));
		if (runtime.finalized.has(dispatchId)) return;
		runtime.finalized.add(dispatchId);

		clearBudgetTimers(dispatchId);
		runtime.stalled.delete(dispatchId);
		const text = await worker.lastText();
		dispatch.usage = { ...worker.usage };
		dispatch.summary = text ? redact(text) : undefined;
		dispatch.endedAt = nowIso();
		dispatch.settledAt = worker.settled ? nowIso() : undefined;
		dispatch.exitCode = worker.exitCode;
		dispatch.signal = worker.exitSignal;
		dispatch.aborted = worker.aborted;

		if (dispatch.stopReason === "budget" || dispatch.stopReason === "stall") {
			dispatch.status = "failed";
			dispatch.error ??= dispatch.stopNote;
		} else if (dispatch.stopReason === "user") {
			dispatch.status = "stopped";
		} else if (dispatch.status === "timeout") {
			// keep timeout
		} else if (worker.settled) {
			dispatch.status = worker.aborted ? "stopped" : "settled";
		} else if (worker.killed) {
			dispatch.status = "stopped";
		} else {
			dispatch.status = "failed";
			dispatch.error ??=
				redact(worker.getStderr().trim().split("\n").slice(-3).join("\n")) || "Worker exited before settling.";
		}

		if (dispatch.taskId) {
			const task = runtime.state.tasks[dispatch.taskId];
			if (task) {
				if (dispatch.status === "settled") {
					task.status = "done";
					task.result = text || undefined;
				} else if (dispatch.status === "stopped") {
					task.status = "pending";
					task.dispatchId = undefined;
				} else {
					task.status = "failed";
					task.error = dispatch.error ?? dispatch.status;
				}
				task.updatedAt = nowIso();
			}
		}
		refreshTaskReadiness(runtime.state);
		persist();

		if (!runtime.config.keepOpen) {
			await worker.stop();
			runtime.workers.delete(dispatchId);
		}

		// Queue a repair dispatch before the wake-up, so the report can mention it.
		scheduleRetry(dispatch);

		if (runtime.config.notifyOnSettle) {
			const task = dispatch.taskId ? runtime.state.tasks[dispatch.taskId] : undefined;
			wake(dispatchReport(dispatch, task, text), "orchestra", {
				dispatchId,
				status: dispatch.status,
				usage: dispatch.usage,
			});
		}
	}

	// -- tools --------------------------------------------------------------

	pi.registerTool({
		name: "orchestra",
		label: "Orchestra",
		description:
			"Orchestrate worker agents from inside pi. Manage the active run, its tasks and its worker dispatches: start workers, list/inspect/read/stop them, answer their questions, and reset state. Prefer one tool call per action. Workers run in the background: after starting one you can end your turn and you will be woken when it settles or asks a question.",
		promptSnippet: "Coordinate pi worker agents: runs, tasks, dispatches, questions",
		promptGuidelines: [
			"Use orchestra action=worker_start to start a pi worker agent for a self-contained task; give each worker a complete spec with a definition of done.",
			"Use orchestra action=worker_list before starting more workers, and keep at most 4 running unless the user asks otherwise.",
			"After worker_start, end your turn instead of blocking: you are woken when a worker settles or asks a question, so the user stays free to work. Use orchestra_wait only when nothing else can proceed (or the user asked you to wait).",
			"Never poll worker_list in a loop; a single orchestra_wait with a timeout replaces polling.",
			"Use orchestra_answer when a worker is blocked on a question (see action=gate_list).",
			"Use orchestra_send to steer a running worker or to give a settled one follow-up work.",
		],
		parameters: Type.Object({
			action: StringEnum(COORDINATOR_ACTIONS),
			runId: Type.Optional(Type.String()),
			name: Type.Optional(Type.String()),
			goal: Type.Optional(Type.String()),
			taskId: Type.Optional(Type.String()),
			title: Type.Optional(Type.String()),
			description: Type.Optional(Type.String()),
			agent: Type.Optional(Type.String()),
			model: Type.Optional(Type.String({ description: "Model id for the worker (default: inherit the coordinator's)." })),
			provider: Type.Optional(Type.String({ description: "Provider that serves `model`, when the id alone is ambiguous." })),
			thinking: Type.Optional(Type.String()),
			tools: Type.Optional(Type.Array(Type.String())),
			spec: Type.Optional(Type.String()),
			dispatch: Type.Optional(Type.String()),
			questionId: Type.Optional(Type.String()),
			answer: Type.Optional(Type.String()),
			status: Type.Optional(Type.String({ description: "task_update: new status." })),
			deps: Type.Optional(
				Type.Array(Type.String(), {
					description: "task_update: replace a task's dependencies (cycles and unknown ids are refused).",
				}),
			),
			timeoutMs: Type.Optional(
				Type.Number({ description: "worker_start: hard limit for this worker in ms (0 = no limit)." }),
			),
			timeoutMode: Type.Optional(
				StringEnum(["total", "idle"], {
					description:
						"worker_start: count timeoutMs from spawn (total) or restart it on every event (idle, safe for long jobs).",
				}),
			),
			tailLines: Type.Optional(Type.Number()),
			keep: Type.Optional(Type.Number({ description: "archive: how many of the newest runs to keep (default 5)." })),
			format: Type.Optional(
				StringEnum(["jsonl", "json", "md"] as const, {
					description: "export: file format (default jsonl); report: md writes exports/<runId>.md.",
				}),
			),
			days: Type.Optional(
				Type.Number({ description: "prune: delete archived runs and orphaned files older than this many days (default 30)." }),
			),
			dryRun: Type.Optional(Type.Boolean({ description: "prune: report what would be deleted without deleting." })),
			// action=budget reuses `budgetUsd`.
			budgetUsd: Type.Optional(
				Type.Number({ description: "Cost ceiling in USD for this worker (worker_start) or run (run_create)." }),
			),
			budgetMs: Type.Optional(
				Type.Number({ description: "Wall-clock budget in ms for this worker: wrap up, then stop after a grace period." }),
			),
			template: Type.Optional(
				Type.String({ description: "run_create: build the run and its tasks from .pi/orchestra/templates/<name>.md." }),
			),
			message: Type.Optional(
				Type.String({ description: "Message for a resumed or retried worker; on resume it defaults to 'continue where you stopped'." }),
			),
			retryOf: Type.Optional(
				Type.String({ description: "worker_start: repair this dispatch — reuse its spec/agent/tools and prepend the failure." }),
			),
			retries: Type.Optional(
				Type.Number({ description: "worker_start: extra attempts after a failure (0 = none, default from config)." }),
			),
			includeThinking: Type.Optional(
				Type.Boolean({ description: "chat: include the worker's thinking blocks." }),
			),
			filter: Type.Optional(
				Type.String({ description: "Only rows matching this text (title, id, agent or status). Used by status/task_list/worker_list." }),
			),
			limit: Type.Optional(Type.Number({ description: "Maximum rows to return (default 20 for lists)." })),
			offset: Type.Optional(Type.Number({ description: "Skip this many rows before returning; the footer says what is left." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			ready(ctx.cwd);

			switch (params.action) {
				case "status": {
					const run = currentRun();
					if (!run) {
						return textResult(
							`orchestra: no run yet. Create one with action=run_create, then add tasks with action=task_create. Agents: ${agentNames(ctx.cwd)}.`,
						);
					}
					const body = [
						runSummary(runtime.state, run),
						"",
						"## Tasks",
						tasksTable(runtime.state, run.id, { filter: params.filter, limit: params.limit ?? 12, offset: params.offset }),
						"",
						"## Workers",
						workersTable(runtime.state, run.id, { filter: params.filter, limit: 6, offset: 0 }),
						"",
						"Use action=task_list or action=worker_list with filter/limit/offset for more.",
					].join("\n");
					return textResult(body, { runId: run.id });
				}

				case "run_create": {
					if (params.template) {
						const template = findTemplate(ctx.cwd, params.template);
						if (!template) {
							const available = listTemplates(ctx.cwd).map((entry) => entry.name);
							throw new Error(
								`Unknown template "${params.template}". Available: ${available.length > 0 ? available.join(", ") : "none (add .pi/orchestra/templates/<name>.md)"}.`,
							);
						}
						const { run, created } = applyTemplate(template, params.name, params.goal);
						persist();
						const lines = [
							`Created run ${run.id} "${run.name}" from template "${template.name}" (${created.length} task(s)).`,
							...created.map(
								(task) => `  ${shortId(task.id)} ${task.status.padEnd(7)} ${task.title}${task.agent ? ` [${task.agent}]` : ""}`,
							),
							"",
							"Start the ready ones with action=worker_start taskId=<id>.",
						];
						return textResult(lines.join("\n"), { runId: run.id, tasks: created.map((task) => task.id) });
					}
					const run = createRun(runtime.state, {
						name: params.name,
						goal: params.goal,
						budgetUsd: params.budgetUsd ?? (runtime.config.budgetUsdPerRun || undefined),
					});
					persist();
					return textResult(
						`Created run ${run.id} "${run.name}"${run.budgetUsd ? ` (budget $${run.budgetUsd})` : ""}.`,
						{ runId: run.id },
					);
				}

				case "run_list": {
					const runs = Object.values(runtime.state.runs).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
					if (runs.length === 0) return textResult("No runs yet.");
					const active = runtime.state.activeRunId;
					const body = runs
						.map((run) => {
							const tasks = listTasks(runtime.state, run.id);
							const dispatches = listDispatches(runtime.state, run.id);
							return `${run.id === active ? "*" : " "} ${shortId(run.id)} ${run.status.padEnd(8)} ${run.name} (${
								tasks.length
							} tasks, ${dispatches.length} workers)`;
						})
						.join("\n");
					return textResult(body);
				}

				case "run_use": {
					if (!params.runId || !runtime.state.runs[params.runId]) {
						throw new Error(`Unknown run. Use action=run_list to see runs.`);
					}
					runtime.state.activeRunId = params.runId;
					// Pin it: an explicitly reopened run stays current even when it is old enough
					// for the staleness window (see `staleRunHours`).
					runtime.state.ui = { ...runtime.state.ui, pinnedRunId: params.runId };
					persist();
					return textResult(`Active run is now ${params.runId}.`);
				}

				case "task_create": {
					if (!params.title) throw new Error("task_create requires `title`.");
					const run = params.runId ? runtime.state.runs[params.runId] : runOf(runtime.state, { staleAfterMs: staleAfterMs() });
					if (!run) throw new Error(`Unknown run ${params.runId}.`);
					const task = createTask(runtime.state, {
						runId: run.id,
						title: params.title,
						description: params.description,
						agent: params.agent,
						deps: params.deps,
					});
					persist();
					return textResult(
						`Created task ${task.id} "${task.title}" (${task.status}). Start it with action=worker_start taskId=${task.id}.`,
						{ taskId: task.id, runId: run.id },
					);
				}

				case "task_list": {
					return textResult(
						tasksTable(runtime.state, params.runId, {
							filter: params.filter,
							limit: params.limit,
							offset: params.offset,
						}),
					);
				}

				case "task_update": {
					if (!params.taskId) throw new Error("task_update requires taskId.");
					const task = runtime.state.tasks[params.taskId];
					if (!task) throw new Error(`Unknown task ${params.taskId}.`);
					if (params.deps) setTaskDeps(runtime.state, task.id, params.deps);
					if (params.status) {
						const allowed = ["pending", "ready", "running", "done", "failed", "blocked"];
						if (!allowed.includes(params.status)) throw new Error(`status must be one of ${allowed.join(", ")}.`);
						task.status = params.status as Task["status"];
						if (task.status !== "blocked") task.error = undefined;
					} else if (!params.deps) {
						throw new Error("task_update requires status or deps.");
					}
					if (params.description) task.description = params.description;
					task.updatedAt = nowIso();
					refreshTaskReadiness(runtime.state);
					persist();
					const depsNote = params.deps ? ` deps: ${task.deps.map(shortId).join(", ") || "none"}` : "";
					return textResult(`Task ${task.id} is now ${task.status}.${depsNote}`);
				}

				case "worker_start": {
					if (!params.spec && !params.taskId && !params.retryOf) {
						throw new Error("worker_start requires `spec` (a self-contained task), `taskId` or `retryOf`.");
					}
					const task = params.taskId ? runtime.state.tasks[params.taskId] : undefined;
					const spec =
						params.spec ??
						[task?.title, task?.description].filter(Boolean).join("\n\n") ??
						"";
					const { dispatch } = await startWorker({
						ctx,
						spec: spec || params.title || "",
						agentName: params.agent ?? task?.agent,
						taskId: params.taskId,
						model: params.model,
						provider: params.provider,
						thinking: params.thinking,
						tools: params.tools,
						budgetUsd: params.budgetUsd,
						budgetMs: params.budgetMs,
						timeoutMs: params.timeoutMs,
						timeoutMode: params.timeoutMode,
						retryOf: params.retryOf ? requireDispatch(params.retryOf) : undefined,
						message: params.message,
						retries: params.retries,
					});
					return textResult(
						`${dispatchGlyph(dispatch)} Started ${dispatch.agent} worker ${dispatch.id} (pid ${dispatch.pid ?? "?"}) model=${formatModel(dispatch)}.${dispatch.modelNote ? `\nNote: ${dispatch.modelNote}` : ""} End your turn or use orchestra_wait; you will be woken when it settles.`,
						{ dispatchId: dispatch.id, taskId: dispatch.taskId },
					);
				}

				case "worker_list": {
					return textResult(
						workersTable(runtime.state, params.runId, {
							filter: params.filter,
							limit: params.limit,
							offset: params.offset,
						}),
					);
				}

				case "worker_resume": {
					const previous = requireDispatch(params.dispatch);
					const live = runtime.workers.get(previous.id);
					if (live && !live.settled && !live.exited) {
						throw new Error(
							`${previous.id} is still running. Use orchestra_send to steer it, or worker_stop first.`,
						);
					}
					const { dispatch } = await startWorker({
						ctx,
						spec: previous.spec,
						agentName: previous.agent,
						taskId: previous.taskId,
						model: previous.model,
						provider: previous.provider,
						thinking: previous.thinking,
						tools: previous.tools,
						budgetUsd: previous.budgetUsd,
						budgetMs: previous.budgetMs,
						resumeFrom: previous,
						message: params.message,
					});
					return textResult(
						`${dispatchGlyph(dispatch)} Resumed ${previous.id} as ${dispatch.id} (session ${dispatch.sessionId ?? "?"}) model=${formatModel(dispatch)}. Use orchestra_wait; you will be woken when it settles.`,
						{ dispatchId: dispatch.id, resumedFrom: previous.id },
					);
				}

				case "worker_show": {
					const dispatch = requireDispatch(params.dispatch);
					const task = dispatch.taskId ? runtime.state.tasks[dispatch.taskId] : undefined;
					const entries = readTranscript(logPath(dispatch.id), params.tailLines ?? 15);
					const body = [
						`dispatch ${dispatch.id} — ${dispatch.agent} — ${dispatch.status}`,
						`task: ${task?.title ?? "(free-form spec)"}`,
						`model: ${formatModel(dispatch)}${dispatch.thinking ? ` thinking=${dispatch.thinking}` : ""}${dispatch.modelNote ? `\nnote: ${dispatch.modelNote}` : ""}`,
						`pid: ${dispatch.pid ?? "?"} · started ${dispatch.startedAt}${dispatch.endedAt ? ` · ended ${dispatch.endedAt}` : ""}`,
						`usage: ${dispatch.usage.turns} turns · ${dispatch.usage.toolCalls} tools · ↑${formatTokens(
							dispatch.usage.input,
						)} ↓${formatTokens(dispatch.usage.output)} · ${formatCost(dispatch.usage.cost)}${
							dispatch.budgetUsd ? ` · budget $${dispatch.budgetUsd}` : ""
						}${dispatch.budgetMs ? ` · ${Math.round(dispatch.budgetMs / 1000)}s` : ""}`,
						`activity: last event ${dispatch.lastEventAt ?? "?"}${dispatch.stalledAt ? ` · ⚠ stalled since ${dispatch.stalledAt}` : ""}`,
						dispatch.retryAt ? `retry: queued for ${dispatch.retryAt} (attempt ${(dispatch.attempt ?? 1) + 1})` : "",
		dispatch.error ? `error: ${dispatch.error}` : "",
						"",
						"## Spec",
						dispatch.spec,
						"",
						"## Transcript (tail)",
						transcriptText(entries) || "(no events yet)",
					]
						.filter(Boolean)
						.join("\n");
					return textResult(body, { dispatchId: dispatch.id });
				}

				case "worker_read": {
					const dispatch = requireDispatch(params.dispatch);
					const entries = readTranscript(logPath(dispatch.id), params.tailLines ?? 40);
					const body = [
						`dispatch ${dispatch.id} — ${dispatch.status} — ${formatModel(dispatch)}${dispatch.modelNote ? `\nnote: ${dispatch.modelNote}` : ""}`,
						transcriptText(entries) || "(no events yet)",
					].join("\n");
					return textResult(body, { dispatchId: dispatch.id });
				}

				case "worker_stop": {
					const dispatch = requireDispatch(params.dispatch);
					const worker = runtime.workers.get(dispatch.id);
					if (!worker && dispatch.pid && pidAlive(dispatch.pid)) {
						killPid(dispatch.pid, "SIGTERM");
						dispatch.error = `Sent SIGTERM to orphaned process ${dispatch.pid}.`;
					}
					dispatch.status = "stopped";
					dispatch.stopReason ??= "user";
					dispatch.stopNote ??= "Stopped by the coordinator.";
					dispatch.endedAt = nowIso();
					if (worker) {
						await worker.abort().catch(() => undefined);
						await worker.stop();
						runtime.workers.delete(dispatch.id);
					}
					if (dispatch.taskId) {
						const task = runtime.state.tasks[dispatch.taskId];
						if (task && task.status === "running") {
							task.status = "pending";
							task.dispatchId = undefined;
							task.updatedAt = nowIso();
						}
					}
					refreshTaskReadiness(runtime.state);
					persist();
					return textResult(`Stopped worker ${dispatch.id}.`);
				}

				case "worker_keep_open": {
					const dispatch = requireDispatch(params.dispatch);
					dispatch.keepOpen = true;
					persist();
					return textResult(`Worker ${dispatch.id} will stay open after it settles.`);
				}

				case "worker_send": {
					const dispatch = requireDispatch(params.dispatch);
					if (!params.spec && !params.description) {
						throw new Error("worker_send requires `spec` (the message to send).");
					}
					return sendToWorker(dispatch, params.spec ?? params.description ?? "", ctx);
				}

				case "wait": {
					const targets = resolveWaitTargets(params.dispatch);
					const outcome = await waitForSettled(targets, params.timeoutMs ?? 120_000, _signal);
					return textResult(outcome, {});
				}

				case "answer": {
					if (!params.questionId || params.answer === undefined) {
						throw new Error("answer requires questionId and answer.");
					}
					const gate = answerGate(params.questionId, params.answer);
					return textResult(`Answered ${gate.id} for worker ${gate.dispatchId}.`, { gateId: gate.id });
				}

				case "gate_list": {
					const gates = Object.values(runtime.state.gates).filter((gate) => gate.status === "pending");
					if (gates.length === 0) return textResult("No pending questions.");
					return textResult(gates.map(questionReport).join("\n\n"));
				}

				case "search": {
					const query = (params.filter ?? "").trim();
					if (!query) throw new Error("search requires `filter` (the text to look for in worker transcripts).");
					const scoped = params.runId ? [params.runId] : currentRun() ? [currentRun()?.id as string] : [];
					const dispatchIds =
						params.runId || scoped.length
							? Object.values(runtime.state.dispatches)
									.filter((dispatch) => scoped.length === 0 || scoped.includes(dispatch.runId))
									.map((dispatch) => dispatch.id)
							: undefined;
					const hits = searchLogs(storePaths(runtime.root).logsDir, query, {
						limit: params.limit ?? 30,
						dispatches: dispatchIds,
					});
					if (hits.length === 0) {
						return textResult(`No transcript matches for "${query}".`);
					}
					const byDispatch = new Map<string, typeof hits>();
					for (const hit of hits) {
						const list = byDispatch.get(hit.dispatchId) ?? [];
						list.push(hit);
						byDispatch.set(hit.dispatchId, list);
					}
					const lines = [`${hits.length} match(es) for "${query}" in ${byDispatch.size} worker(s):`];
					for (const [dispatchId, list] of byDispatch) {
						const dispatch = runtime.state.dispatches[dispatchId];
						const task = dispatch?.taskId ? runtime.state.tasks[dispatch.taskId] : undefined;
						lines.push(
							"",
							`${dispatchGlyph(dispatch ?? { status: "lost" })} ${dispatchId} — ${dispatch?.status ?? "unknown"} · ${
								task?.title ?? dispatch?.agent ?? "worker"
							}`,
						);
						for (const hit of list) lines.push(`  ${hit.line}: ${hit.kind === "tool" ? "→ " : ""}${hit.text}`);
					}
					lines.push("", `Narrow it with filter="two words" or action=worker_read dispatch=<id>.`);
					return textResult(lines.join("\n"), { query, hits: hits.length });
				}

				case "metrics": {
					const run = params.runId
						? runtime.state.runs[params.runId]
						: (currentRun() ?? undefined);
					if (!run) throw new Error("No run to measure. Pass runId or create a run first.");
					const metrics = runMetrics(runtime.state, run.id);
					return textResult(metricsTable(metrics), {
						runId: run.id,
						cost: metrics.totals.cost,
						turns: metrics.totals.turns,
					});
				}

				case "diff": {
					const dispatch = requireDispatch(params.dispatch);
					const base = dispatch.baseCommit;
					const summary = gitDiff(ctx.cwd, base, { maxLines: params.tailLines ?? 600 });
					return textResult(
						diffReport(summary, `dispatch ${dispatch.id} (${dispatch.agent}, ${dispatch.status})`),
						{ dispatchId: dispatch.id, baseCommit: base, files: summary?.files ?? [] },
					);
				}

				case "chat": {
					const dispatch = requireDispatch(params.dispatch);
					const blocks = conversationFor(dispatch);
					return textResult(
						`${dispatch.id} — ${dispatch.agent} — ${dispatch.status}\n\n${chatText(blocks, { thinking: params.includeThinking === true })}`,
						{ dispatchId: dispatch.id, blocks: blocks.length },
					);
				}

				case "report": {
					const run = params.runId ? runtime.state.runs[params.runId] : (currentRun() ?? undefined);
					if (!run) throw new Error("No run to report on. Pass runId or create a run first.");
					const metrics = runMetrics(runtime.state, run.id);
					const changes: Record<string, string> = {};
					for (const dispatch of listDispatches(runtime.state, run.id)) {
						if (!dispatch.baseCommit) continue;
						const summary = gitDiff(ctx.cwd, dispatch.baseCommit, { maxLines: 0 });
						if (summary && summary.files.length > 0) changes[dispatch.id] = statText(summary);
					}
					const text = runReport(runtime.state, metrics, { changes });
					if (params.format === "md" || params.format === undefined) {
						const paths = storePaths(runtime.root);
						mkdirSync(paths.exportsDir, { recursive: true });
						const file = join(paths.exportsDir, `${run.id}.md`);
						writeFileSync(file, text, "utf8");
						return textResult(`${text}\n\n_written to ${file}_`, { path: file, runId: run.id });
					}
					return textResult(text, { runId: run.id });
				}

				case "budget": {
					const run = params.runId ? runtime.state.runs[params.runId] : (currentRun() ?? undefined);
					if (!run) throw new Error("No run to budget. Pass runId or create a run first.");
					const usage = totalUsage(runtime.state, run.id);
					if (params.budgetUsd === undefined) {
						const ceiling = run.budgetUsd ?? runtime.config.budgetUsdPerRun;
						return textResult(
							`${run.name}: spent ${formatCost(usage.cost)}${ceiling ? ` of ${formatCost(ceiling)}` : " (no ceiling)"}${
								run.budgetPaused ? " · paused" : ""
							}${run.budgetNote ? `\n${run.budgetNote}` : ""}\nRaise it with action=budget budgetUsd=<n>.`,
						);
					}
					run.budgetUsd = params.budgetUsd;
					run.budgetPaused = false;
					run.budgetNote = undefined;
					run.updatedAt = nowIso();
					persist();
					refreshUI(ctx);
					return textResult(
						`${run.name}: ceiling is now ${formatCost(params.budgetUsd)} (spent ${formatCost(usage.cost)}).${
							run.budgetPaused ? "" : " New workers may start again."
						}`,
					);
				}

				case "prune": {
					const result = pruneStore(runtime.root, runtime.state, {
						days: params.days,
						dryRun: params.dryRun,
					});
					const kb = Math.round(result.bytes / 1024);
					const verb = result.dryRun ? "Would remove" : "Removed";
					if (result.files.length === 0) {
						return textResult(`Nothing older than ${result.days} days to prune.`, { days: result.days });
					}
					return textResult(
						`${verb} ${result.files.length} item(s) (~${kb} KB) older than ${result.days} days${
							result.runs.length ? `, including ${result.runs.length} archived run(s)` : ""
						}.${result.dryRun ? " Dry run: nothing was deleted." : ""}`,
						{ ...result, dryRun: Boolean(params.dryRun) },
					);
				}

				case "export": {
					const run = params.runId
						? runtime.state.runs[params.runId]
						: (currentRun() ?? undefined);
					if (!run) throw new Error("No run to export. Pass runId or create a run first.");
					const metrics = runMetrics(runtime.state, run.id);
					const format = (params.format ?? "jsonl").toLowerCase();
					const paths = storePaths(runtime.root);
					mkdirSync(paths.exportsDir, { recursive: true });
					const file = join(paths.exportsDir, `${run.id}.${format === "json" ? "json" : "jsonl"}`);
					writeFileSync(
						file,
						format === "json" ? `${JSON.stringify(metrics, null, 2)}\n` : metricsJsonl(metrics),
						"utf8",
					);
					return textResult(
						`Exported ${metrics.dispatches.length} workers and ${metrics.timeline.length} timeline points to ${file}.`,
						{ path: file, format, runId: run.id },
					);
				}

				case "archive": {
					const result = archiveRuns(runtime.root, runtime.state, {
						keep: params.keep ?? 5,
						runIds: params.runId ? [params.runId] : undefined,
					});
					persist();
					if (result.archived.length === 0) {
						return textResult(
							`Nothing to archive: ${result.kept.length} run(s) live. Use keep=<n> to archive all but the newest n.`,
						);
					}
					const lines = [`Archived ${result.archived.length} run(s):`];
					for (const id of result.archived) lines.push(`  ${id} → ${result.dirs[id]}`);
					lines.push(`${result.kept.length} run(s) left live.`);
					return textResult(lines.join("\n"), { archived: result.archived });
				}

				case "reset": {
					await Promise.all(
						[...runtime.workers.values()].map(async (worker) => {
							await worker.abort().catch(() => undefined);
							await worker.stop().catch(() => undefined);
						}),
					);
					runtime.workers.clear();
					runtime.finalized.clear();
					const { archive } = archiveAndClearState(runtime.root, runtime.state);
					persist();
					runtime.watchId = undefined;
					refreshUI(ctx);
					return textResult(
						archive
							? `Reset orchestration state (archived to ${archive}).`
							: "Reset orchestration state (there was no state file to archive).",
					);
				}

				default:
					throw new Error(`Unknown action ${params.action as string}.`);
			}
		},
	});

	pi.registerTool({
		name: "orchestra_wait",
		label: "Wait for workers",
		description:
			"Block until workers settle (or a timeout fires) instead of polling. Waits for one dispatch id, or for every live worker in the run.",
		promptSnippet: "Block until worker agents settle instead of polling",
		promptGuidelines: ["Use orchestra_wait after starting workers, rather than repeatedly calling orchestra worker_list."],
		parameters: Type.Object({
			dispatch: Type.Optional(Type.String({ description: "Dispatch id, or omit to wait for all live workers." })),
			timeoutMs: Type.Optional(Type.Number({ description: "Maximum time to wait (default 120000)." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			lastCtx = ctx;
			ready(ctx.cwd);
			const targets = resolveWaitTargets(params.dispatch);
			if (targets.length === 0) return textResult("No live workers to wait for.");
			const outcome = await waitForSettled(targets, params.timeoutMs ?? 120_000, signal);
			return textResult(outcome);
		},
	});

	pi.registerTool({
		name: "orchestra_send",
		label: "Message worker",
		description:
			"Send a message to a worker: steer a running worker mid-task, or give a settled worker follow-up work. The worker reports back again when it settles.",
		promptSnippet: "Message a worker agent (steer or follow-up)",
		promptGuidelines: ["Use orchestra_send to correct a running worker or to hand a settled worker follow-up work."],
		parameters: Type.Object({
			dispatch: Type.String({ description: "Dispatch id, or \"*\" to message every live worker." }),
			message: Type.String({ description: "What to tell the worker." }),
			mode: Type.Optional(StringEnum(["steer", "followUp"] as const)),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			ready(ctx.cwd);
			if (params.dispatch.trim() === "*") {
				const targets = liveDispatches(runtime.state, currentRun()?.id);
				if (targets.length === 0) return textResult("No live workers to broadcast to.");
				const lines: string[] = [];
				for (const target of targets) {
					try {
						await sendToWorker(target, params.message, ctx, params.mode);
						lines.push(`✓ ${shortId(target.id)} ${target.agent}`);
					} catch (error) {
						lines.push(`✗ ${shortId(target.id)} ${target.agent}: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
				return textResult(`Broadcast to ${targets.length} worker(s):\n${lines.join("\n")}`, {
					dispatches: targets.map((target) => target.id),
				});
			}
			const dispatch = requireDispatch(params.dispatch);
			return sendToWorker(dispatch, params.message, ctx, params.mode);
		},
	});

	pi.registerTool({
		name: "orchestra_answer",
		label: "Answer worker",
		description: "Answer a question a worker is blocked on. The worker resumes as soon as the answer is written.",
		promptSnippet: "Answer a blocking question from a worker agent",
		promptGuidelines: ["Use orchestra_answer with a questionId from orchestra action=gate_list or a question message."],
		parameters: Type.Object({
			questionId: Type.String({ description: "Question id (q_xxxxxxxx)." }),
			answer: Type.String({ description: "The answer, as plain text." }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			ready(ctx.cwd);
			const gate = answerGate(params.questionId, params.answer);
			return textResult(`Answered ${gate.id} for worker ${shortId(gate.dispatchId)}.`, { gateId: gate.id });
		},
	});

	async function sendToWorker(
		dispatch: Dispatch,
		message: string,
		ctx: ExtensionContext,
		mode?: "steer" | "followUp",
	) {
		const worker = runtime.workers.get(dispatch.id);
		if (!worker || worker.exited) {
			const options = dispatch.sessionId
				? `Resume it to keep its context: orchestra action=worker_resume dispatch=${dispatch.id}.`
				: `Set sessionMode: "session" to make settled workers resumable.`;
			throw new Error(
				`Worker ${dispatch.id} has no live process (status ${dispatch.status}). ${options} Or start a new dispatch with the previous result as context, and keepOpen=true in .pi/orchestra.json so settled workers stay reachable.`,
			);
		}
		dispatch.status = worker.settled ? "running" : dispatch.status;
		runtime.finalized.delete(dispatch.id);
		if (dispatch.taskId) {
			const task = runtime.state.tasks[dispatch.taskId];
			if (task && task.status === "done") {
				task.status = "running";
				task.updatedAt = nowIso();
			}
		}
		persist();
		if (mode === "followUp" || worker.settled) await worker.prompt(message);
		else await worker.steer(message);
		return textResult(
			`${worker.settled ? "Follow-up" : "Steering message"} delivered to ${dispatch.id} (${dispatch.agent}). You will be woken when it settles.`,
			{ dispatchId: dispatch.id },
		);
	}

	function requireDispatch(id?: string): Dispatch {
		if (!id) throw new Error("This action needs `dispatch` (a dispatch id). Use action=worker_list.");
		const exact = runtime.state.dispatches[id];
		if (exact) return exact;
		const matches = Object.values(runtime.state.dispatches).filter((dispatch) => dispatch.id.endsWith(id));
		if (matches.length === 1) return matches[0] as Dispatch;
		if (matches.length > 1) throw new Error(`Ambiguous dispatch suffix "${id}". Use the full id.`);
		throw new Error(`Unknown dispatch "${id}". Use action=worker_list.`);
	}

	/** A run by full id or unique suffix, for `/orchestra use`. */
	function findRun(state: OrchestraState, id: string): Run | undefined {
		const exact = state.runs[id];
		if (exact) return exact;
		const matches = Object.values(state.runs).filter((run) => run.id.endsWith(id));
		if (matches.length > 1) throw new Error(`Ambiguous run suffix "${id}". Use the full id.`);
		return matches[0];
	}

	function resolveWaitTargets(id?: string): string[] {
		if (id) return [requireDispatch(id).id];
		return liveDispatches(runtime.state, currentRun()?.id).map((dispatch) => dispatch.id);
	}

	async function waitForSettled(ids: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
		const pending = ids
			.map((id) => runtime.workers.get(id))
			.filter((worker): worker is WorkerProcess => Boolean(worker));
		if (pending.length === 0) return "No live workers to wait for.";

		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), Math.max(1000, timeoutMs));
			timer.unref?.();
		});
		const abort = new Promise<"aborted">((resolve) => {
			if (!signal) return;
			if (signal.aborted) resolve("aborted");
			else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
		});

		const settled = Promise.all(pending.map((worker) => worker.whenSettled())).then(() => "settled" as const);

		// A worker blocked on a question will never settle. Return early so the coordinator can answer.
		let questionTimer: NodeJS.Timeout | undefined;
		const question = new Promise<"question">((resolve) => {
			questionTimer = setInterval(() => {
				const blocked = Object.values(runtime.state.gates).some(
					(gate) => gate.status === "pending" && ids.includes(gate.dispatchId),
				);
				if (blocked) resolve("question");
			}, 400);
			questionTimer.unref?.();
		});

		const outcome = await Promise.race([settled, timeout, abort, question]);
		if (timer) clearTimeout(timer);
		if (questionTimer) clearInterval(questionTimer);

		if (outcome === "question") {
			const gates = Object.values(runtime.state.gates).filter(
				(gate) => gate.status === "pending" && ids.includes(gate.dispatchId),
			);
			return [
				"A worker is blocked and needs an answer before the run can continue:",
				"",
				gates.map(questionReport).join("\n\n"),
				"",
				"Answer with `orchestra_answer`, then call `orchestra_wait` again.",
			].join("\n");
		}

		if (outcome === "timeout") {
			const still = ids
				.filter((id) => runtime.workers.get(id) && !runtime.workers.get(id)?.settled)
				.map((id) => shortId(id));
			return `Timed out after ${Math.round(timeoutMs / 1000)}s. Still running: ${still.join(", ") || "none"}. Use orchestra action=worker_read to inspect.`;
		}
		if (outcome === "aborted") return "Wait cancelled.";

		const lines = ids.map((id) => {
			const dispatch = runtime.state.dispatches[id];
			if (!dispatch) return `${id}: unknown`;
			const task = dispatch.taskId ? runtime.state.tasks[dispatch.taskId] : undefined;
			const summary = (dispatch.summary ?? "").trim();
			const short = summary.length > 1200 ? `${summary.slice(0, 1200)}\n…[truncated]` : summary;
			return `${dispatchGlyph(dispatch)} ${dispatch.id} ${dispatch.status} — ${task?.title ?? dispatch.agent}\n${short}`;
		});
		return lines.join("\n\n");
	}

	// -- interactive browser ------------------------------------------------

	/** Text fallback for print/rpc modes, where a TUI list cannot be focused. */
	function browseText(scope: BrowseSession["scope"], filter: string): string {
		if (scope === "workers") return workersTable(runtime.state, undefined, { filter, limit: 40 });
		if (scope === "runs") {
			const rows = browseItems(runtime.state, undefined, "runs", filter);
			if (rows.length === 0) return "No runs yet.";
			return rows.map((row) => `${row.glyph} ${shortId(row.id)} ${row.status.padEnd(8)} ${row.title} · ${row.meta}`).join("\n");
		}
		return tasksTable(runtime.state, undefined, { filter, limit: 40 });
	}

	function detailLines(
		item: { id: string; kind: string; title: string; status: string; taskId?: string; dispatchId?: string; meta: string },
		transcriptLimit = 60,
	): string[] {
		const lines: string[] = [];
		if (item.kind === "task") {
			const task = runtime.state.tasks[item.id];
			if (task) {
				lines.push(
					`status:   ${item.status}`,
					`agent:    ${task.agent ?? "(default)"}`,
					`created:  ${task.createdAt}`,
					`updated:  ${task.updatedAt}`,
				);
				if (task.description) lines.push("", task.description);
				if (task.deps.length > 0) lines.push("", `depends on: ${task.deps.join(", ")}`);
				if (task.error) lines.push("", `error: ${task.error}`);
			}
		}
		const dispatchId = item.dispatchId ?? (item.taskId ? runtime.state.tasks[item.taskId]?.dispatchId : undefined);
		const dispatch = dispatchId ? runtime.state.dispatches[dispatchId] : undefined;
		if (dispatch) {
			lines.push(
				"",
				`## Worker ${dispatch.id}`,
				`agent ${dispatch.agent} · model ${formatModel(dispatch)} · pid ${dispatch.pid ?? "?"} · ${dispatch.usage.turns} turns · ${dispatch.usage.toolCalls} tools · ${formatCost(dispatch.usage.cost)}`,
				`started ${dispatch.startedAt}${dispatch.endedAt ? ` · ended ${dispatch.endedAt}` : ""}`,
			);
			if (dispatch.error) lines.push(`error: ${dispatch.error}`);
			if (dispatch.summary) lines.push("", "## Report", dispatch.summary);
			if (dispatch.baseCommit) {
				const summary = gitDiff(runtime.cwd, dispatch.baseCommit, { maxLines: 0 });
				if (summary && summary.files.length > 0) {
					lines.push("", "## Changes (press D in the list for the diff)", summary.stat);
				}
			}
			const entries = readTranscript(logPath(dispatch.id), transcriptLimit);
			lines.push(
				"",
				`## Transcript${transcriptLimit > 200 ? " (full log)" : ""}`,
				transcriptText(entries) || "(no events yet)",
			);
		} else if (item.kind === "run") {
			const run = runtime.state.runs[item.id];
			if (run) {
				lines.push(...runSummary(runtime.state, run).split("\n"));
				const metrics = runMetrics(runtime.state, run.id);
				if (metrics.dispatches.length > 0) lines.push("", "## Cost & turns", metricsTable(metrics));
			}
		} else if (item.kind === "worker") {
			lines.push(`status: ${item.status}`, item.meta);
		}
		return lines;
	}

	async function showDetail(
		ctx: ExtensionContext,
		item: Parameters<typeof detailLines>[0],
		options: { transcriptLimit?: number; lines?: () => string[]; title?: string } = {},
	): Promise<void> {
		const transcriptLimit = options.transcriptLimit ?? 60;
		const body = options.lines ?? (() => detailLines(item, transcriptLimit));
		if (ctx.mode !== "tui") {
			notify(ctx, body().join("\n"));
			return;
		}
		await ctx.ui.custom<void>((tui, theme, keybindings, done) =>
			createDetailComponent(
				tui as never,
				theme as never,
				keybindings as never,
				() => done(undefined),
				{
					title: options.title ?? detailTitle(item as never),
					lines: body,
					// The full-log pager opens at the tail and follows; a normal detail starts at the top.
					follow: transcriptLimit > 200,
					onMount: (repaint) => {
						runtime.browseRepaint = repaint;
					},
				},
			) as never,
		);
		runtime.browseRepaint = undefined;
	}

	function dispatchFor(item: { taskId?: string; dispatchId?: string }): Dispatch | undefined {
		const id = item.dispatchId ?? (item.taskId ? runtime.state.tasks[item.taskId]?.dispatchId : undefined);
		return id ? runtime.state.dispatches[id] : undefined;
	}

	/** Seed a dispatch's conversation from its log, so joining shows the history. */
	function conversationFor(dispatch: Dispatch): ChatBlock[] {
		const blocks = chatBlocks(readRecords(logPath(dispatch.id), 3000));
		if (blocks.length === 0) blocks.push({ kind: "note", text: "no events yet" });
		return blocks;
	}

	/** Send typed text to a joined worker, choosing steer/prompt by its state. */
	async function sendToJoined(ctx: ExtensionContext, dispatch: Dispatch, text: string): Promise<string> {
		const joined = runtime.joined;
		if (joined && joined.dispatchId === dispatch.id) {
			joined.blocks.push({ kind: "user", text });
			joined.repaint?.();
		}
		const worker = runtime.workers.get(dispatch.id);
		const current = runtime.state.dispatches[dispatch.id] ?? dispatch;
		if (!worker || worker.exited) {
			if (current.sessionId) {
				return "That worker's process is gone. Type /resume to continue it in the same session.";
			}
			return "That worker's process is gone and it kept no session. Use /retry to start a repair dispatch.";
		}
		if (current.status === "running" || current.status === "question") {
			await worker.steer(text);
			return "steered the running worker";
		}
		await worker.prompt(text);
		current.status = "running";
		persist();
		return "sent as a follow-up turn";
	}

	/** Slash commands available in the joined composer. */
	async function joinCommand(
		ctx: ExtensionContext,
		dispatch: Dispatch,
		command: string,
		argument: string,
		exit: (target: "orchestra" | "main") => void,
	): Promise<string | undefined> {
		switch (command) {
			case "help":
				return "commands: /stop /retry /resume /diff /open /back (to the list) /exit (to your session) — ctrl+t thinking, ctrl+o tool output, ctrl+e editor";
			case "stop": {
				await stopDispatchNow(dispatch, "Stopped from the joined chat.");
				return "stopped the worker";
			}
			case "retry": {
				const { dispatch: next } = await startWorker({
					ctx,
					spec: dispatch.spec,
					agentName: dispatch.agent,
					taskId: dispatch.taskId,
					model: dispatch.model,
					provider: dispatch.provider,
					thinking: dispatch.thinking,
					tools: dispatch.tools,
					budgetUsd: dispatch.budgetUsd,
					budgetMs: dispatch.budgetMs,
					timeoutMs: dispatch.timeoutMs,
					timeoutMode: dispatch.timeoutMode,
					retryOf: dispatch,
				});
				exit("orchestra");
				return `started repair dispatch ${shortId(next.id)}`;
			}
			case "resume": {
				const { dispatch: next } = await startWorker({
					ctx,
					spec: dispatch.spec,
					agentName: dispatch.agent,
					taskId: dispatch.taskId,
					model: dispatch.model,
					provider: dispatch.provider,
					thinking: dispatch.thinking,
					tools: dispatch.tools,
					budgetUsd: dispatch.budgetUsd,
					budgetMs: dispatch.budgetMs,
					timeoutMs: dispatch.timeoutMs,
					timeoutMode: dispatch.timeoutMode,
					resumeFrom: dispatch,
					message: argument || undefined,
				});
				exit("orchestra");
				return `resumed as ${shortId(next.id)}`;
			}
			case "diff": {
				const summary = gitDiff(ctx.cwd, dispatch.baseCommit, { maxLines: 200 });
				const files = summary ? summary.files.length : 0;
				return summary ? `${files} changed file(s) — open the browser and press D for the patch` : "no diff available";
			}
			case "open": {
				exit("orchestra");
				return undefined;
			}
			case "back": {
				// /back returns to the list you came from; /exit leaves orchestra entirely.
				exit("orchestra");
				return undefined;
			}
			case "exit": {
				exit("main");
				return undefined;
			}
			default:
				return `unknown command /${command} — try /help`;
		}
	}

	/**
	 * Join a worker's chat: a full-screen conversation you can type into. Esc goes
	 * back to the browser, ctrl+g to the main session.
	 */
	async function joinWorker(ctx: ExtensionContext, dispatch: Dispatch, options: { fromBrowser?: boolean } = {}): Promise<void> {
		if (ctx.mode !== "tui") {
			notify(ctx, chatText(conversationFor(dispatch), { thinking: true }));
			return;
		}
		for (;;) {
			const blocks = conversationFor(dispatch);
			const joined = { dispatchId: dispatch.id, blocks, repaint: undefined as (() => void) | undefined };
			runtime.joined = joined;
			const exit = await ctx.ui.custom<"orchestra" | "main">((tui, theme, keybindings, done) =>
				createJoinComponent(tui as never, theme as never, keybindings as never, done, {
					title: () => joinTitle(runtime.state.dispatches[dispatch.id] ?? dispatch),
					header: () => {
						const current = runtime.state.dispatches[dispatch.id];
						if (!current) return ["this dispatch is gone"];
						const task = current.taskId ? runtime.state.tasks[current.taskId] : undefined;
						return [
							`${dispatchGlyph(current)} ${current.status} · ${task?.title ?? fit(current.spec.split("\n")[0] ?? "", 60)}`,
							`${formatModel(current)} · ${current.usage.turns} turns · ${current.usage.toolCalls} tools · ${formatCost(current.usage.cost)}${
								current.budgetUsd ? ` of ${formatCost(current.budgetUsd)}` : ""
							}${current.retryAt ? ` · retry queued ${current.retryAt}` : ""}`,
						];
					},
					blocks: () => joined.blocks,
					send: async (text) => sendToJoined(ctx, dispatch, text),
					command: async (command, argument, doneExit) => joinCommand(ctx, dispatch, command, argument, doneExit),
					editor: async (current) => ctx.ui.editor("Message the worker", current),
					onMount: (repaint) => {
						joined.repaint = repaint;
					},
				}) as never,
			);
			runtime.joined = undefined;
			if (exit === "orchestra" && (options.fromBrowser ?? false)) return;
			if (exit === "orchestra") {
				await openBrowser(ctx);
				return;
			}
			return;
		}
	}

	async function openBrowser(ctx: ExtensionContext, initial: Partial<BrowseSession> = {}): Promise<void> {
		const session: BrowseSession = {
			scope: initial.scope ?? "tasks",
			filter: initial.filter ?? "",
			selectedId: initial.selectedId,
		};
		if (ctx.mode !== "tui") {
			notify(ctx, browseText(session.scope, session.filter));
			return;
		}
		for (;;) {
			const result = await ctx.ui.custom<BrowseResult>((tui, theme, keybindings, done) =>
				createBrowseComponent(
					tui as never,
					theme as never,
					keybindings as never,
					done,
					{
						items: (scope, filter, sort) =>
							browseItems(runtime.state, currentRun(), scope, filter, sort),
						title: () => {
							const run = currentRun();
							return run ? `orchestra — ${run.name} (${shortId(run.id)})` : "orchestra — no run";
						},
						initial: session,
						onMount: (repaint) => {
							runtime.browseRepaint = repaint;
						},
					},
				) as never,
			);
			runtime.browseRepaint = undefined;
			if (!result || result.kind === "close") return;

			if (result.kind === "open") {
				session.selectedId = result.item.id;
				await showDetail(ctx, result.item);
				continue;
			}
			if (result.kind === "log") {
				session.selectedId = result.item.id;
				await showDetail(ctx, result.item, { transcriptLimit: 5000 });
				continue;
			}
			if (result.kind === "diff") {
				session.selectedId = result.item.id;
				const dispatch = dispatchFor(result.item);
				if (!dispatch) {
					notify(ctx, "That item has no worker yet, so there are no changes to show.", "warning");
					continue;
				}
				const summary = gitDiff(ctx.cwd, dispatch.baseCommit, { maxLines: 2000 });
				await showDetail(ctx, result.item, {
					title: `diff — ${shortId(dispatch.id)} ${dispatch.agent}`,
					lines: () => diffReport(summary, `dispatch ${dispatch.id} (${dispatch.agent})`).split("\n"),
				});
				continue;
			}

			if (result.kind === "join") {
				session.selectedId = result.item.id;
				const joinTarget = dispatchFor(result.item);
				if (!joinTarget) {
					notify(ctx, "That item has no worker to join yet.", "warning");
					continue;
				}
				runtime.browseRepaint = undefined;
				await joinWorker(ctx, joinTarget, { fromBrowser: true });
				continue;
			}
			if (result.kind === "copy") {
				const ids = result.items.map((entry) => entry.dispatchId ?? entry.id);
				ctx.ui.setEditorText(ids.join(" "));
				notify(ctx, `Put ${ids.length} id(s) in the editor: ${ids.map(shortId).join(", ")}`, "info");
				continue;
			}
			if (result.kind === "retry") {
				const lines: string[] = [];
				for (const entry of result.items) {
					const previous = dispatchFor(entry);
					if (!previous) {
						lines.push(`✗ ${entry.title}: no worker to retry`);
						continue;
					}
					try {
						const { dispatch } = await startWorker({
							ctx,
							spec: previous.spec,
							agentName: previous.agent,
							taskId: previous.taskId,
							model: previous.model,
							provider: previous.provider,
							thinking: previous.thinking,
							tools: previous.tools,
							budgetUsd: previous.budgetUsd,
							budgetMs: previous.budgetMs,
							retryOf: previous,
						});
						lines.push(`✓ ${shortId(previous.id)} → ${shortId(dispatch.id)}`);
					} catch (error) {
						lines.push(`✗ ${shortId(previous.id)}: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
				notify(ctx, `Retry:\n${lines.join("\n")}`);
				continue;
			}
			if (result.kind === "stopMany") {
				const targets = result.items
					.map((entry) => dispatchFor(entry))
					.filter((entry): entry is Dispatch => Boolean(entry));
				if (targets.length === 0) {
					notify(ctx, "Nothing running in the selection.", "warning");
					continue;
				}
				const ok = await ctx.ui.confirm(
					"Stop workers",
					`Stop ${targets.length} worker(s): ${targets.map((entry) => shortId(entry.id)).join(", ")}?`,
				);
				if (!ok) continue;
				for (const target of targets) await stopDispatchNow(target);
				notify(ctx, `Stopped ${targets.length} worker(s).`, "info");
				continue;
			}

			session.selectedId = result.item.id;
			if (result.kind === "useRun") {
				runtime.state.activeRunId = result.item.runId;
				runtime.state.ui = { ...runtime.state.ui, pinnedRunId: result.item.runId };
				persist();
				refreshUI(ctx);
				notify(ctx, `Active run is now ${result.item.title}.`, "info");
				continue;
			}
			const dispatch = dispatchFor(result.item);
			if (!dispatch) {
				notify(ctx, "That item has no worker yet. Start one with worker_start.", "warning");
				continue;
			}
			if (result.kind === "follow") {
				runtime.watchId = dispatch.id;
				runtime.uiDirty = true;
				refreshUI(ctx);
				notify(ctx, `Watching ${shortId(dispatch.id)}. /orchestra unwatch to stop.`, "info");
				continue;
			}
			if (result.kind === "message") {
				const message = await ctx.ui.editor(`Message ${shortId(dispatch.id)}`, "");
				if (!message?.trim()) continue;
				try {
					const sent = await sendToWorker(dispatch, message.trim(), ctx);
					notify(ctx, sent.content[0]?.text ?? "Sent.");
				} catch (error) {
					notify(ctx, error instanceof Error ? error.message : String(error), "error");
				}
				continue;
			}
			if (result.kind === "stop") {
				const ok = await ctx.ui.confirm("Stop worker", `Stop ${shortId(dispatch.id)} (${dispatch.agent})?`);
				if (!ok) continue;
				await stopDispatchNow(dispatch);
				notify(ctx, `Stopped ${shortId(dispatch.id)}.`, "info");
				continue;
			}
		}
	}

	// -- command ------------------------------------------------------------

	pi.registerCommand("orchestra", {
		description: "Show or manage pi-orchestra runs, tasks and workers",
		getArgumentCompletions: (prefix) =>
			completeOrchestraArgument(prefix, {
				state: runtime.ready ? runtime.state : undefined,
				templates: listTemplates(lastCtx?.cwd ?? runtime.cwd).map((template) => ({
					name: template.name,
					tasks: template.tasks.length,
				})),
			}),
		handler: async (args, ctx) => {
			lastCtx = ctx;
			ready(ctx.cwd);
			const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const arg = rest.join(" ");

			if (!sub && ctx.mode === "tui") {
				await openBrowser(ctx);
				return;
			}

			switch (sub) {
				case undefined:
				case "status": {
					const run = currentRun();
					const body = run
						? [
								runSummary(runtime.state, run),
								"",
								tasksTable(runtime.state, run.id),
								"",
								workersTable(runtime.state, run.id),
							].join("\n")
						: "No run yet. Ask the model to start one, or use /orchestra workers after a dispatch.";
					notify(ctx, body);
					const earlier = Object.values(runtime.state.runs).length;
					if (!run && earlier > 0) {
						notify(
							ctx,
							`${earlier} earlier run(s) are kept from previous sessions but are not current (/orchestra runs, then /orchestra use <id>).`,
							"info",
						);
					}
					return;
				}
				case "browse":
					await openBrowser(ctx, { filter: arg.trim() || undefined });
					return;
				case "find":
					notify(ctx, browseText("tasks", arg.trim()));
					return;
				case "open": {
					const needle = arg.trim();
					const run = currentRun();
					const candidates = [
						...browseItems(runtime.state, run, "tasks"),
						...browseItems(runtime.state, run, "workers"),
						...browseItems(runtime.state, run, "runs"),
					];
					const item =
						candidates.find((candidate) => candidate.id === needle) ??
						candidates.find((candidate) => candidate.id.endsWith(needle));
					if (!item) {
						notify(ctx, `No task, worker or run matching "${needle}". /orchestra browse to look around.`, "error");
						return;
					}
					await showDetail(ctx, item);
					return;
				}
				case "tasks":
					notify(ctx, tasksTable(runtime.state, undefined, { limit: 40 }));
					return;
				case "workers":
					notify(ctx, workersTable(runtime.state, undefined, { limit: 40 }));
					return;
				case "read": {
					const dispatch = requireDispatch(arg.trim());
					const entries = readTranscript(logPath(dispatch.id), 40);
					notify(ctx, `${dispatch.id} — ${dispatch.status}\n${transcriptText(entries) || "(no events yet)"}`);
					return;
				}
				case "watch": {
					const dispatch = requireDispatch(arg.trim());
					runtime.watchId = dispatch.id;
					runtime.uiDirty = true;
					refreshUI(ctx);
					notify(ctx, `Watching ${dispatch.id}. Use /orchestra unwatch to stop.`, "info");
					return;
				}
				case "unwatch":
					runtime.watchId = undefined;
					runtime.uiDirty = true;
					refreshUI(ctx);
					notify(ctx, "Stopped watching.", "info");
					return;
				case "hide":
				case "show": {
					const requested = arg.trim().toLowerCase();
					if (sub === "hide") {
						runtime.state.ui = { ...runtime.state.ui, widget: "off" };
						persist();
						refreshUI(ctx);
						notify(
							ctx,
							"Orchestra UI hidden for this project. `/orchestra show` brings the widget back; `/orchestra status` always works.",
							"info",
						);
						return;
					}
					if (requested && requested !== "auto" && requested !== "always" && requested !== "off") {
						notify(ctx, "Usage: /orchestra show [auto|always|off]", "error");
						return;
					}
					const mode = (requested || "auto") as "auto" | "always" | "off";
					runtime.state.ui = { ...runtime.state.ui, widget: mode };
					persist();
					refreshUI(ctx);
					notify(
						ctx,
						mode === "off"
							? "Orchestra UI off for this project."
							: mode === "always"
								? "Widget pinned on for this project, even when nothing is running."
								: "Widget back to auto: it appears while workers are live and clears when they settle.",
						"info",
					);
					return;
				}
				case "reset":
				case "clean": {
					const live = [...runtime.workers.keys()];
					if (ctx.mode === "tui" || ctx.mode === "rpc") {
						const counts = `${Object.keys(runtime.state.runs).length} run(s), ${Object.keys(runtime.state.tasks).length} task(s), ${live.length} live worker(s)`;
						const ok = await ctx.ui.confirm(
							"Reset orchestra state",
							`Archive this project's state (${counts}) and start clean? Logs stay on disk.`,
						);
						if (!ok) return;
					}
					await Promise.all(
						[...runtime.workers.values()].map(async (worker) => {
							await worker.abort().catch(() => undefined);
							await worker.stop().catch(() => undefined);
						}),
					);
					runtime.workers.clear();
					runtime.finalized.clear();
					runtime.watchId = undefined;
					const { archive } = archiveAndClearState(runtime.root, runtime.state);
					persist();
					refreshUI(ctx);
					notify(
						ctx,
						archive
							? `Reset. Previous state archived to ${archive}.`
							: "Reset. There was no state file to archive.",
						"info",
					);
					return;
				}
				case "stop": {
					const dispatch = requireDispatch(arg.trim());
					const worker = runtime.workers.get(dispatch.id);
					if (worker) {
						await worker.abort().catch(() => undefined);
						await worker.stop();
						runtime.workers.delete(dispatch.id);
					}
					dispatch.status = "stopped";
					dispatch.endedAt = nowIso();
					persist();
					notify(ctx, `Stopped ${dispatch.id}.`, "info");
					return;
				}
				case "retry": {
					const [id, ...words] = arg.trim().split(/\s+/);
					if (!id) {
						notify(ctx, "Usage: /orchestra retry <dispatch id> [note]", "error");
						return;
					}
					const previous = requireDispatch(id);
					try {
						const { dispatch } = await startWorker({
							ctx,
							spec: previous.spec,
							agentName: previous.agent,
							taskId: previous.taskId,
							model: previous.model,
							provider: previous.provider,
							thinking: previous.thinking,
							tools: previous.tools,
							budgetUsd: previous.budgetUsd,
							budgetMs: previous.budgetMs,
							retryOf: previous,
							message: words.join(" ") || undefined,
						});
						notify(ctx, `Retrying ${previous.id} as ${dispatch.id}.`, "info");
					} catch (error) {
						notify(ctx, error instanceof Error ? error.message : String(error), "error");
					}
					return;
				}
				case "resume": {
					const [id, ...words] = arg.trim().split(/\s+/);
					if (!id) {
						notify(ctx, "Usage: /orchestra resume <dispatch id> [message]", "error");
						return;
					}
					const previous = requireDispatch(id);
					try {
						const { dispatch } = await startWorker({
							ctx,
							spec: previous.spec,
							agentName: previous.agent,
							taskId: previous.taskId,
							model: previous.model,
							provider: previous.provider,
							thinking: previous.thinking,
							tools: previous.tools,
							budgetUsd: previous.budgetUsd,
							budgetMs: previous.budgetMs,
							resumeFrom: previous,
							message: words.join(" ") || undefined,
						});
						notify(ctx, `Resumed ${previous.id} as ${dispatch.id} (${formatModel(dispatch)}).`, "info");
					} catch (error) {
						notify(ctx, error instanceof Error ? error.message : String(error), "error");
					}
					return;
				}
				case "runs": {
					const runs = Object.values(runtime.state.runs).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
					notify(
						ctx,
						runs.length === 0
							? "No runs yet. Ask the model to start one, or create a task."
							: runs
									.map((run) => {
										const marker = run.id === runtime.state.activeRunId ? "→" : " ";
										const counts = Object.values(runtime.state.tasks).filter((task) => task.runId === run.id).length;
										return `${marker} ${shortId(run.id)} ${run.status.padEnd(9)} ${run.name ?? run.goal ?? ""} · ${counts} task(s)${run.budgetPaused ? " · ⏸ budget paused" : ""}`;
									})
									.join("\n"),
					);
					return;
				}
				case "use": {
					const runId = arg.trim();
					const run = runId ? findRun(runtime.state, runId) : undefined;
					if (!run) {
						notify(ctx, runId ? `Unknown run ${runId} — /orchestra runs lists them.` : "Usage: /orchestra use <run id>", "error");
						return;
					}
					runtime.state.activeRunId = run.id;
					runtime.state.ui = { ...runtime.state.ui, pinnedRunId: run.id };
					persist();
					refreshUI(ctx);
					notify(ctx, `Active run is now ${run.id}${run.name ? ` — ${run.name}` : ""}.`);
					return;
				}
				case "templates": {
					const templates = listTemplates(ctx.cwd);
					notify(
						ctx,
						templates.length === 0
							? "No templates. Add .pi/orchestra/templates/<name>.md (or ~/.pi/agent/orchestra/templates/)."
							: templates.map((template) => `${template.name} — ${template.tasks.length} task(s) · ${template.path}`).join("\n"),
					);
					return;
				}
				case "template": {
					const name = arg.trim();
					if (!name) {
						const templates = listTemplates(ctx.cwd);
						notify(
							ctx,
							templates.length === 0
								? "No templates. Add .pi/orchestra/templates/<name>.md."
								: `Usage: /orchestra template <name>\n${templates.map((template) => `  ${template.name} (${template.tasks.length} tasks)`).join("\n")}`,
						);
						return;
					}
					const template = findTemplate(ctx.cwd, name);
					if (!template) {
						notify(ctx, `Unknown template "${name}". /orchestra templates to list them.`, "error");
						return;
					}
					const { run, created } = applyTemplate(template);
					persist();
					notify(
						ctx,
						`Created run "${run.name}" with ${created.length} task(s): ${created.map((task) => task.title).join(" · ")}`,
					);
					refreshUI(ctx);
					return;
				}
				case "export": {
					const run = currentRun();
					if (!run) {
						notify(ctx, "No active run to export.", "warning");
						return;
					}
					const metrics = runMetrics(runtime.state, run.id);
					const format = (rest[0] ?? "jsonl").toLowerCase() === "json" ? "json" : "jsonl";
					const paths = storePaths(runtime.root);
					mkdirSync(paths.exportsDir, { recursive: true });
					const file = join(paths.exportsDir, `${run.id}.${format}`);
					writeFileSync(
						file,
						format === "json" ? `${JSON.stringify(metrics, null, 2)}\n` : metricsJsonl(metrics),
						"utf8",
					);
					notify(ctx, `Exported ${run.name} to ${file}`);
					return;
				}
				case "metrics": {
					const run = currentRun();
					if (!run) {
						notify(ctx, "No active run to measure.", "warning");
						return;
					}
					notify(ctx, metricsTable(runMetrics(runtime.state, run.id)));
					return;
				}
				case "broadcast": {
					const message = arg.trim();
					if (!message) {
						notify(ctx, "Usage: /orchestra broadcast <message>", "error");
						return;
					}
					const targets = liveDispatches(runtime.state, currentRun()?.id);
					if (targets.length === 0) {
						notify(ctx, "No live workers to broadcast to.", "warning");
						return;
					}
					const lines: string[] = [];
					for (const target of targets) {
						try {
							await sendToWorker(target, message, ctx);
							lines.push(`✓ ${shortId(target.id)} ${target.agent}`);
						} catch (error) {
							lines.push(`✗ ${shortId(target.id)}: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
					notify(ctx, `Broadcast to ${targets.length} worker(s):\n${lines.join("\n")}`);
					return;
				}
				case "join": {
					const target = arg.trim();
					if (!target) {
						notify(ctx, "Usage: /orchestra join <dispatch id>", "error");
						return;
					}
					const dispatch = requireDispatch(target);
					await joinWorker(ctx, dispatch);
					return;
				}
				case "back": {
					// Symmetry for people who type it instead of pressing esc in a joined chat.
					notify(ctx, "Back in the coordinator session.");
					return;
				}
				case "chat": {
					const target = arg.trim();
					if (!target) {
						notify(ctx, "Usage: /orchestra chat <dispatch id>", "error");
						return;
					}
					const dispatch = requireDispatch(target);
					notify(ctx, chatText(conversationFor(dispatch), { thinking: true }));
					return;
				}
				case "grep": {
					const query = arg.trim();
					if (!query) {
						notify(ctx, "Usage: /orchestra grep <text>", "error");
						return;
					}
					const hits = searchLogs(storePaths(runtime.root).logsDir, query, { limit: 30 });
					notify(
						ctx,
						hits.length === 0
							? `No transcript matches for "${query}".`
							: hits
									.map(
										(hit) =>
											`${shortId(hit.dispatchId)}:${hit.line} ${hit.kind === "tool" ? "→ " : ""}${hit.text}`,
									)
									.join("\n"),
					);
					return;
				}
				case "diff": {
					const target = arg.trim();
					if (!target) {
						notify(ctx, "Usage: /orchestra diff <dispatch id>", "error");
						return;
					}
					const dispatch = requireDispatch(target);
					const summary = gitDiff(ctx.cwd, dispatch.baseCommit);
					notify(ctx, diffReport(summary, `dispatch ${dispatch.id} (${dispatch.agent}, ${dispatch.status})`));
					return;
				}

				case "report": {
					const run = currentRun();
					if (!run) {
						notify(ctx, "No active run to report on.", "warning");
						return;
					}
					const metrics = runMetrics(runtime.state, run.id);
					const changes: Record<string, string> = {};
					for (const dispatch of listDispatches(runtime.state, run.id)) {
						if (!dispatch.baseCommit) continue;
						const summary = gitDiff(ctx.cwd, dispatch.baseCommit, { maxLines: 0 });
						if (summary && summary.files.length > 0) changes[dispatch.id] = statText(summary);
					}
					const text = runReport(runtime.state, metrics, { changes });
					const paths = storePaths(runtime.root);
					mkdirSync(paths.exportsDir, { recursive: true });
					const file = join(paths.exportsDir, `${run.id}.md`);
					writeFileSync(file, text, "utf8");
					notify(ctx, text, undefined);
					notify(ctx, `Report written to ${file}`);
					return;
				}
				case "budget": {
					const run = currentRun();
					if (!run) {
						notify(ctx, "No active run to budget.", "warning");
						return;
					}
					const usage = totalUsage(runtime.state, run.id);
					const ceiling = Number(arg.trim());
					if (!arg.trim() || !Number.isFinite(ceiling) || ceiling <= 0) {
						notify(
							ctx,
							`${run.name}: spent ${formatCost(usage.cost)}${run.budgetUsd ? ` of ${formatCost(run.budgetUsd)}` : " (no ceiling)"}${
								run.budgetPaused ? " · paused" : ""
							}\nUsage: /orchestra budget <usd>`,
						);
						return;
					}
					run.budgetUsd = ceiling;
					run.budgetPaused = false;
					run.budgetNote = undefined;
					run.updatedAt = nowIso();
					persist();
					refreshUI(ctx);
					notify(ctx, `${run.name}: ceiling is now ${formatCost(ceiling)} (spent ${formatCost(usage.cost)}).`);
					return;
				}
				case "prune": {
					const dryRun = /--dry-run|dry/.test(arg);
					const days = Number(arg.replace(/--\S+/g, "").trim() || 30);
					const result = pruneStore(runtime.root, runtime.state, {
						days: Number.isFinite(days) ? days : 30,
						dryRun,
					});
					notify(
						ctx,
						result.files.length === 0
							? `Nothing older than ${result.days} days.`
							: `${dryRun ? "Would remove" : "Removed"} ${result.files.length} item(s) (~${Math.round(result.bytes / 1024)} KB) older than ${result.days} days.`,
					);
					return;
				}
				case "archive": {
					const keep = Number(arg.trim() || 5);
					const result = archiveRuns(runtime.root, runtime.state, { keep: Number.isFinite(keep) ? keep : 5 });
					persist();
					notify(
						ctx,
						result.archived.length
							? `Archived ${result.archived.length} run(s) to ${storePaths(runtime.root).archiveDir}. ${result.kept.length} live.`
							: `Nothing to archive (${result.kept.length} run(s) live).`,
					);
					return;
				}
				case "questions": {
					const gates = Object.values(runtime.state.gates).filter((gate) => gate.status === "pending");
					notify(ctx, gates.length > 0 ? gates.map(questionReport).join("\n\n") : "No pending questions.");
					return;
				}
				case "config": {
					const { sources } = loadConfig(ctx.cwd);
					notify(
						ctx,
						[
							`state: ${runtime.root}`,
							`config: ${sources.length > 0 ? sources.join(", ") : "(defaults only)"}`,
							"",
							JSON.stringify(runtime.config, null, 2),
						].join("\n"),
					);
					return;
				}
				default:
					notify(
						ctx,
						`Usage: /orchestra ${ORCHESTRA_COMMANDS.map((command) =>
							command.takes === "none" ? command.name : `${command.name} <${command.takes === "free" ? "text" : command.takes === "either" ? "id" : command.takes}>`,
						).join(" | ")}`,
						"error",
					);
			}
		},
	});

	// -- rendering ----------------------------------------------------------

	pi.registerMessageRenderer("orchestra", (message, options, theme) => {
		const details = (message.details ?? {}) as { status?: string };
		const color = details.status === "settled" ? "success" : details.status === "failed" || details.status === "timeout" ? "error" : "dim";
		const content = typeof message.content === "string" ? message.content : "";
		return new Text(theme.fg(color, content), options.outputPad, 0);
	});

	pi.registerMessageRenderer("orchestra-question", (message, options, theme) => {
		const content = typeof message.content === "string" ? message.content : "";
		return new Text(theme.fg("warning", content), options.outputPad, 0);
	});

	// -- lifecycle ----------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		ready(ctx.cwd);
		refreshUI(ctx);
	});

	pi.on("session_shutdown", async () => {
		stopTimers();
		await Promise.all(
			[...runtime.workers.values()].map(async (worker) => {
				await worker.abort().catch(() => undefined);
				await worker.stop().catch(() => undefined);
			}),
		);
		runtime.workers.clear();
	});

	pi.on("before_agent_start", async (event) => {
		const run = currentRun();
		if (!run) return;
		const live = liveDispatches(runtime.state, run.id);
		if (live.length === 0) return;
		try {
			event.systemPromptOptions.sections.orchestra = [
				`run ${run.id} "${run.name}" has ${live.length} live worker(s):`,
				...live.map(
					(dispatch) =>
						`- ${dispatch.id} (${dispatch.agent}) ${dispatch.status}${dispatch.lastToolCall ? ` in ${dispatch.lastToolCall}` : ""}`,
				),
				"Use orchestra action=worker_list / worker_read and orchestra_wait. Do not poll with sleep loops.",
			].join("\n");
		} catch {
			// sections are best effort across pi versions
		}
	});
}
