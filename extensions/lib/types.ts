/**
 * Shared types for the pi-orchestra extension.
 *
 * Everything in this file is type-only: the modules under `extensions/lib`
 * deliberately avoid runtime imports from pi so they can be unit-tested with
 * plain `node scripts/smoke.mjs`.
 */

export type RunStatus = "active" | "done" | "abandoned";

export type TaskStatus = "pending" | "ready" | "running" | "done" | "failed" | "blocked";

export type DispatchStatus =
	| "starting"
	| "running"
	| "question" // waiting on an answer from the coordinator
	| "settled"
	| "stopped"
	| "failed"
	| "timeout"
	| "orphaned" // the process is still alive, but it belongs to a previous coordinator
	| "lost"; // state says running, but the process is gone (older session)

export interface Run {
	id: string;
	name: string;
	goal?: string;
	status: RunStatus;
	/** Cost ceiling for the whole run; new workers are refused once it is reached. */
	budgetUsd?: number;
	/** Set when the run hit its budget or was stopped as a whole. */
	budgetNote?: string;
	/** budgetAction "ask" hit the ceiling: live workers keep going, new ones wait. */
	budgetPaused?: boolean;
	/** Template the run was created from, for cost comparisons. */
	template?: string;
	createdAt: string;
	updatedAt: string;
}

export interface Task {
	id: string;
	runId: string;
	title: string;
	description?: string;
	agent?: string;
	status: TaskStatus;
	deps: string[];
	dispatchId?: string;
	createdAt: string;
	updatedAt: string;
	result?: string;
	error?: string;
}

export interface Dispatch {
	id: string;
	runId: string;
	taskId?: string;
	agent: string;
	spec: string;
	status: DispatchStatus;
	pid?: number;
	model?: string;
	/** Provider that serves `model` in the worker; needed when the id is ambiguous. */
	provider?: string;
	/** Set when the requested model was not available and the coordinator's model was used. */
	modelNote?: string;
	thinking?: string;
	tools?: string[];
	keepOpen: boolean;
	startedAt: string;
	endedAt?: string;
	settledAt?: string;
	exitCode?: number | null;
	signal?: string | null;
	error?: string;
	summary?: string;
	aborted?: boolean;
	usage: DispatchUsage;
	lastToolCall?: string;
	/** Last time the worker produced any event; drives the stall watchdog. */
	lastEventAt?: string;
	/** Set while the worker has been silent for longer than `stallMs`. */
	stalledAt?: string;
	/** Cost ceiling for this dispatch. */
	budgetUsd?: number;
	/** Wall-clock ceiling that first asks the worker to wrap up, then stops it. */
	budgetMs?: number;
	/** Per-dispatch override of `timeoutMs` (0 = no limit). */
	timeoutMs?: number;
	/** Per-dispatch override of `timeoutMode`. */
	timeoutMode?: "total" | "idle";
	/** pi session id, recorded when `sessionMode` is "session" so it can be resumed. */
	sessionId?: string;
	/** Dispatch this one continues (same session). */
	resumedFrom?: string;
	/** Dispatch this one repairs (fresh context, with the failure prepended). */
	retryOf?: string;
	/** git HEAD when the worker started, so its changes can be reviewed. */
	baseCommit?: string;
	/** 1-based attempt number; a repair dispatch carries the previous one + 1. */
	attempt?: number;
	/** Extra attempts allowed for this dispatch (0 or undefined = no retry). */
	retries?: number;
	/** Set while a retry is queued, so the coordinator can show it. */
	retryAt?: string;
	/** Why the coordinator stopped it, as opposed to the worker finishing. */
	stopReason?: "budget" | "stall" | "user" | "timeout";
	/** Human-readable explanation of the stop/budget event. */
	stopNote?: string;
}

export interface DispatchUsage {
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	toolCalls: number;
}

export interface Gate {
	id: string;
	runId: string;
	dispatchId: string;
	question: string;
	options?: string[];
	status: "pending" | "answered" | "expired";
	answer?: string;
	createdAt: string;
	answeredAt?: string;
}

/** How much of the always-on UI this project wants. */
export type WidgetMode = "auto" | "always" | "off";

/**
 * Per-project UI preferences, persisted in `state.json` so they survive sessions:
 * what `/orchestra hide` / `/orchestra show` and `/orchestra use` set.
 */
export interface UiState {
	/** Overrides the `widget` config key for this project. */
	widget?: WidgetMode;
	/** Run reopened with `/orchestra use`; it stays current even when a stale run would be hidden. */
	pinnedRunId?: string;
}

export interface OrchestraState {
	version: 1;
	activeRunId?: string;
	seq: number;
	runs: Record<string, Run>;
	tasks: Record<string, Task>;
	dispatches: Record<string, Dispatch>;
	gates: Record<string, Gate>;
	ui?: UiState;
}

export function emptyState(): OrchestraState {
	return { version: 1, seq: 0, runs: {}, tasks: {}, dispatches: {}, gates: {}, ui: {} };
}

export function emptyUsage(): DispatchUsage {
	return { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, toolCalls: 0 };
}

export function isLiveStatus(status: DispatchStatus): boolean {
	return status === "starting" || status === "running" || status === "question";
}
