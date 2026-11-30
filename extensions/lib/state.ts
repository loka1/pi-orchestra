/**
 * Durable orchestration state.
 *
 * One JSON document per project under `.pi/orchestra/state.json`, written
 * atomically (tmp + rename). The coordinator session is the only writer; worker
 * processes never touch this file, they only exchange mail (see `mail.ts`).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	type Dispatch,
	type DispatchStatus,
	type OrchestraState,
	type Run,
	type Task,
	emptyState,
	emptyUsage,
} from "./types.ts";

export interface StorePaths {
	root: string;
	stateFile: string;
	logsDir: string;
	mailDir: string;
}

export function storePaths(root: string): StorePaths {
	return {
		root,
		stateFile: join(root, "state.json"),
		logsDir: join(root, "logs"),
		mailDir: join(root, "mail"),
	};
}

export function ensureStore(root: string): StorePaths {
	const paths = storePaths(root);
	mkdirSync(paths.root, { recursive: true });
	mkdirSync(paths.logsDir, { recursive: true });
	mkdirSync(paths.mailDir, { recursive: true });
	const ignore = join(paths.root, ".gitignore");
	if (!existsSync(ignore)) {
		// Keep run artifacts out of the user's git index without asking them to edit .gitignore.
		writeFileSync(ignore, "*\n", "utf8");
	}
	return paths;
}

export function loadState(root: string): OrchestraState {
	const { stateFile } = storePaths(root);
	if (!existsSync(stateFile)) return emptyState();
	try {
		const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as OrchestraState;
		if (!parsed || parsed.version !== 1) return emptyState();
		parsed.runs ??= {};
		parsed.tasks ??= {};
		parsed.dispatches ??= {};
		parsed.gates ??= {};
		parsed.seq ??= 0;
		return parsed;
	} catch {
		return emptyState();
	}
}

export function saveState(root: string, state: OrchestraState): void {
	const { stateFile } = storePaths(root);
	mkdirSync(root, { recursive: true });
	const tmp = `${stateFile}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, stateFile);
}

export function newId(prefix: string): string {
	return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

export function nowIso(): string {
	return new Date().toISOString();
}

export function activeRun(state: OrchestraState): Run | undefined {
	if (state.activeRunId && state.runs[state.activeRunId]) return state.runs[state.activeRunId];
	const runs = Object.values(state.runs).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	return runs.length > 0 ? runs[runs.length - 1] : undefined;
}

export function runOf(state: OrchestraState): Run {
	const run = activeRun(state);
	if (!run) {
		const created = createRun(state, { name: "main" });
		state.activeRunId = created.id;
		return created;
	}
	return run;
}

export function createRun(state: OrchestraState, input: { name?: string; goal?: string }): Run {
	const now = nowIso();
	const seq = ++state.seq;
	const run: Run = {
		id: newId("run"),
		name: input.name?.trim() || `run-${seq}`,
		goal: input.goal,
		status: "active",
		createdAt: now,
		updatedAt: now,
	};
	state.runs[run.id] = run;
	state.activeRunId = run.id;
	return run;
}

export function createTask(
	state: OrchestraState,
	input: { runId: string; title: string; description?: string; agent?: string; deps?: string[] },
): Task {
	const now = nowIso();
	const task: Task = {
		id: newId("task"),
		runId: input.runId,
		title: input.title.trim(),
		description: input.description,
		agent: input.agent,
		status: "pending",
		deps: input.deps ?? [],
		createdAt: now,
		updatedAt: now,
	};
	state.tasks[task.id] = task;
	refreshTaskReadiness(state);
	return task;
}

export function createDispatch(
	state: OrchestraState,
	input: {
		runId: string;
		taskId?: string;
		agent: string;
		spec: string;
		model?: string;
		provider?: string;
		modelNote?: string;
		thinking?: string;
		tools?: string[];
		keepOpen: boolean;
	},
): Dispatch {
	const dispatch: Dispatch = {
		id: newId("dispatch"),
		runId: input.runId,
		taskId: input.taskId,
		agent: input.agent,
		spec: input.spec,
		status: "starting",
		model: input.model,
		provider: input.provider,
		modelNote: input.modelNote,
		thinking: input.thinking,
		tools: input.tools,
		keepOpen: input.keepOpen,
		startedAt: nowIso(),
		usage: emptyUsage(),
	};
	state.dispatches[dispatch.id] = dispatch;
	if (input.taskId && state.tasks[input.taskId]) {
		const task = state.tasks[input.taskId];
		task.status = "running";
		task.dispatchId = dispatch.id;
		task.updatedAt = nowIso();
	}
	return dispatch;
}

export function listTasks(state: OrchestraState, runId?: string): Task[] {
	const run = runId ?? activeRun(state)?.id;
	return Object.values(state.tasks)
		.filter((task) => !run || task.runId === run)
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function listDispatches(state: OrchestraState, runId?: string): Dispatch[] {
	const run = runId ?? activeRun(state)?.id;
	return Object.values(state.dispatches)
		.filter((dispatch) => !run || dispatch.runId === run)
		.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export function refreshTaskReadiness(state: OrchestraState): void {
	for (const task of Object.values(state.tasks)) {
		if (task.status !== "pending" && task.status !== "ready" && task.status !== "blocked") continue;
		const deps = task.deps.map((dep) => state.tasks[dep]).filter(Boolean);
		if (deps.some((dep) => dep.status === "failed")) {
			if (task.status !== "blocked") {
				task.status = "blocked";
				task.updatedAt = nowIso();
			}
			continue;
		}
		const ready = deps.every((dep) => dep.status === "done");
		const next = ready ? "ready" : "pending";
		if (task.status !== next) {
			task.status = next;
			task.updatedAt = nowIso();
		}
	}
}

export function totalUsage(state: OrchestraState, runId?: string) {
	const totals = emptyUsage();
	for (const dispatch of listDispatches(state, runId)) {
		totals.turns += dispatch.usage.turns;
		totals.input += dispatch.usage.input;
		totals.output += dispatch.usage.output;
		totals.cacheRead += dispatch.usage.cacheRead;
		totals.cacheWrite += dispatch.usage.cacheWrite;
		totals.cost += dispatch.usage.cost;
		totals.toolCalls += dispatch.usage.toolCalls;
	}
	return totals;
}

export function isTerminalStatus(status: DispatchStatus): boolean {
	return status !== "starting" && status !== "running" && status !== "question";
}
