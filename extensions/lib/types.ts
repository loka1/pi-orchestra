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
	| "lost"; // state says running, but the process is gone (older session)

export interface Run {
	id: string;
	name: string;
	goal?: string;
	status: RunStatus;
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

export interface OrchestraState {
	version: 1;
	activeRunId?: string;
	seq: number;
	runs: Record<string, Run>;
	tasks: Record<string, Task>;
	dispatches: Record<string, Dispatch>;
	gates: Record<string, Gate>;
}

export function emptyState(): OrchestraState {
	return { version: 1, seq: 0, runs: {}, tasks: {}, dispatches: {}, gates: {} };
}

export function emptyUsage(): DispatchUsage {
	return { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, toolCalls: 0 };
}

export function isLiveStatus(status: DispatchStatus): boolean {
	return status === "starting" || status === "running" || status === "question";
}
