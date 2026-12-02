/**
 * Durable orchestration state.
 *
 * One JSON document per project under `.pi/orchestra/state.json`, written
 * atomically (tmp + rename). The coordinator session is the only writer; worker
 * processes never touch this file, they only exchange mail (see `mail.ts`).
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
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
	promptsDir: string;
	archiveDir: string;
	exportsDir: string;
}

export function storePaths(root: string): StorePaths {
	return {
		root,
		stateFile: join(root, "state.json"),
		logsDir: join(root, "logs"),
		mailDir: join(root, "mail"),
		promptsDir: join(root, "prompts"),
		archiveDir: join(root, "archive"),
		exportsDir: join(root, "exports"),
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
		parsed.ui ??= {};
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

export interface ActiveRunOptions {
	/**
	 * Hide a run whose work is finished once nothing in it has moved for this long
	 * (0 = never; every finished run stays current). See `staleRunHours`.
	 */
	staleAfterMs?: number;
	/** Clock override for tests. */
	now?: number;
}

/** The newest timestamp anything in `run` *did* (creation alone does not count). */
export function runLastActivity(state: OrchestraState, run: Run): number {
	const stamps: Array<string | undefined> = [run.updatedAt];
	for (const dispatch of listDispatches(state, run.id)) {
		// A finished dispatch last did something when it ended; only a live one moves.
		const ended = dispatch.endedAt ?? dispatch.settledAt;
		if (ended) stamps.push(ended);
		else stamps.push(dispatch.startedAt, dispatch.lastEventAt);
	}
	for (const task of listTasks(state, run.id)) stamps.push(task.updatedAt);
	let newest = 0;
	for (const stamp of stamps) {
		if (!stamp) continue;
		const value = Date.parse(stamp);
		if (Number.isFinite(value) && value > newest) newest = value;
	}
	return newest;
}

/**
 * A run is stale when it can no longer make progress on its own — every worker is
 * terminal (note: `orphaned` is not, its process may still be alive) and no task
 * is waiting to run — and its last activity is older than the window.
 *
 * Staleness only affects *visibility*: the run and its history stay in the state
 * and in `/orchestra runs`; it is simply not treated as this session's work.
 */
export function isRunStale(
	state: OrchestraState,
	run: Run,
	staleAfterMs: number,
	now = Date.now(),
): boolean {
	if (!(staleAfterMs > 0)) return false;
	const live = listDispatches(state, run.id).some((dispatch) => !isTerminalStatus(dispatch.status));
	if (live) return false;
	const waiting = listTasks(state, run.id).some(
		(task) => task.status === "pending" || task.status === "ready" || task.status === "running" || task.status === "blocked",
	);
	if (waiting) return false;
	const last = runLastActivity(state, run);
	return last > 0 && now - last >= staleAfterMs;
}

/**
 * The run a session should treat as current.
 *
 * Explicit wins: `state.activeRunId` is honoured even when the run is stale if it
 * was pinned by `/orchestra use`, so an old run can be reopened on purpose. Otherwise
 * stale runs are skipped and a fresh session starts with no run at all.
 */
export function activeRun(state: OrchestraState, options: ActiveRunOptions = {}): Run | undefined {
	const staleAfterMs = options.staleAfterMs ?? 0;
	const now = options.now ?? Date.now();
	const pinned = state.ui?.pinnedRunId;
	const usable = (run: Run): boolean => run.id === pinned || !isRunStale(state, run, staleAfterMs, now);

	const explicit = state.activeRunId ? state.runs[state.activeRunId] : undefined;
	if (explicit && usable(explicit)) return explicit;

	const runs = Object.values(state.runs).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	for (let index = runs.length - 1; index >= 0; index -= 1) {
		if (usable(runs[index])) return runs[index];
	}
	return undefined;
}

export function runOf(state: OrchestraState, options: ActiveRunOptions = {}): Run {
	const run = activeRun(state, options);
	if (!run) {
		const created = createRun(state, { name: "main" });
		state.activeRunId = created.id;
		return created;
	}
	return run;
}

export function createRun(
	state: OrchestraState,
	input: { name?: string; goal?: string; budgetUsd?: number; template?: string },
): Run {
	const now = nowIso();
	const seq = ++state.seq;
	const run: Run = {
		id: newId("run"),
		name: input.name?.trim() || `run-${seq}`,
		goal: input.goal,
		budgetUsd: input.budgetUsd,
		template: input.template,
		status: "active",
		createdAt: now,
		updatedAt: now,
	};
	state.runs[run.id] = run;
	state.activeRunId = run.id;
	// A new run is the current one; drop the `/orchestra use` pin of an older run.
	state.ui = { ...state.ui, pinnedRunId: undefined };
	return run;
}

/**
 * Follow `deps` from one task and return the path back to it when they loop.
 * Returns undefined when the graph under `taskId` is acyclic.
 */
export function findDependencyCycle(state: OrchestraState, taskId: string): string[] | undefined {
	const path: string[] = [];
	const seen = new Set<string>();
	const walk = (id: string): string[] | undefined => {
		if (seen.has(id)) return undefined;
		seen.add(id);
		path.push(id);
		for (const dep of state.tasks[id]?.deps ?? []) {
			if (dep === taskId) return [...path, taskId];
			const found = walk(dep);
			if (found) return found;
		}
		path.pop();
		return undefined;
	};
	return walk(taskId);
}

/** Throw when setting `deps` on `taskId` would create a dependency loop. */
export function assertNoCycle(state: OrchestraState, taskId: string, deps: string[]): void {
	const clone: OrchestraState = { ...state, tasks: { ...state.tasks } };
	if (clone.tasks[taskId]) clone.tasks[taskId] = { ...(clone.tasks[taskId] as Task), deps };
	for (const dep of deps) {
		if (dep === taskId) throw new Error(`Task ${taskId} cannot depend on itself.`);
		if (!clone.tasks[dep]) throw new Error(`Unknown dependency ${dep}.`);
	}
	const cycle = findDependencyCycle(clone, taskId);
	if (cycle) {
		const titles = cycle.map((id) => clone.tasks[id]?.title ?? id);
		throw new Error(`Dependency cycle: ${titles.join(" -> ")}.`);
	}
}

/** Tasks that are part of a loop, mapped to their path, for load-time repair. */
export function cyclicTasks(state: OrchestraState): Map<string, string[]> {
	const found = new Map<string, string[]>();
	for (const task of Object.values(state.tasks)) {
		if (task.deps.length === 0) continue;
		const cycle = findDependencyCycle(state, task.id);
		if (cycle) found.set(task.id, cycle);
	}
	return found;
}

export function setTaskDeps(state: OrchestraState, taskId: string, deps: string[]): Task {
	const task = state.tasks[taskId];
	if (!task) throw new Error(`Unknown task ${taskId}.`);
	assertNoCycle(state, taskId, deps);
	task.deps = [...new Set(deps)];
	task.updatedAt = nowIso();
	refreshTaskReadiness(state);
	return task;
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
	for (const dep of task.deps) {
		if (!state.tasks[dep]) throw new Error(`Unknown dependency ${dep}.`);
		if (dep === task.id) throw new Error("A task cannot depend on itself.");
	}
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
		budgetUsd?: number;
		budgetMs?: number;
		timeoutMs?: number;
		timeoutMode?: "total" | "idle";
		sessionId?: string;
		resumedFrom?: string;
		retryOf?: string;
		baseCommit?: string;
		attempt?: number;
		retries?: number;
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
		budgetUsd: input.budgetUsd,
		budgetMs: input.budgetMs,
		timeoutMs: input.timeoutMs,
		timeoutMode: input.timeoutMode,
		sessionId: input.sessionId,
		resumedFrom: input.resumedFrom,
		retryOf: input.retryOf,
		baseCommit: input.baseCommit,
		attempt: input.attempt ?? 1,
		retries: input.retries,
		lastEventAt: nowIso(),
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
	const cycles = cyclicTasks(state);
	for (const [taskId, cycle] of cycles) {
		const task = state.tasks[taskId];
		if (!task || task.status === "running" || task.status === "done") continue;
		const note = `dependency cycle: ${cycle.map((id) => state.tasks[id]?.title ?? id).join(" -> ")}`;
		if (task.status !== "blocked" || task.error !== note) {
			task.status = "blocked";
			task.error = note;
			task.updatedAt = nowIso();
		}
	}
	for (const task of Object.values(state.tasks)) {
		if (task.status !== "pending" && task.status !== "ready" && task.status !== "blocked") continue;
		if (cycles.has(task.id)) continue;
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
	return status !== "starting" && status !== "running" && status !== "question" && status !== "orphaned";
}

/** True when the pid belongs to a live process we can still signal. */
export function pidAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Classify dispatches that a previous coordinator left non-terminal: a live pid
 * becomes `orphaned` (stoppable, resumable), a dead one `lost`.
 */
export function reconcileOrphans(
	state: OrchestraState,
	options: { isAlive?: (pid: number | undefined) => boolean } = {},
): { orphaned: string[]; lost: string[] } {
	const alive = options.isAlive ?? pidAlive;
	const result: { orphaned: string[]; lost: string[] } = { orphaned: [], lost: [] };
	for (const dispatch of Object.values(state.dispatches)) {
		if (isTerminalStatus(dispatch.status)) continue;
		if (alive(dispatch.pid)) {
			dispatch.status = "orphaned";
			dispatch.error = `Process ${dispatch.pid} is still running, but it belongs to a previous coordinator session. Stop it with worker_stop (SIGTERM) or resume the work with worker_resume.`;
			dispatch.stalledAt = undefined;
			dispatch.lastEventAt = dispatch.lastEventAt ?? dispatch.startedAt;
			result.orphaned.push(dispatch.id);
		} else {
			dispatch.status = "lost";
			dispatch.endedAt = nowIso();
			dispatch.error = "Coordinator restarted; the worker process is gone.";
			result.lost.push(dispatch.id);
		}
	}
	return result;
}

/** Signal a pid, politely first. Returns true when a signal was delivered. */
export function killPid(pid: number | undefined, signal: NodeJS.Signals = "SIGTERM"): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}


// ---------------------------------------------------------------------------
// retention: delete data that archiving only moved aside
// ---------------------------------------------------------------------------

export interface PruneOptions {
	/** Delete things older than this many days (default 30). */
	days?: number;
	/** Report what would go without deleting anything. */
	dryRun?: boolean;
	/** Reference time, for tests. */
	now?: number;
}

export interface PruneResult {
	files: string[];
	bytes: number;
	/** Directories removed (archived runs). */
	runs: string[];
	dryRun: boolean;
	days: number;
}

function directorySize(dir: string): number {
	let total = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) total += directorySize(full);
		else if (entry.isFile()) {
			try {
				total += statSync(full).size;
			} catch {
				// vanished while we walked; ignore
			}
		}
	}
	return total;
}

/**
 * Newest content mtime under a path. A directory is judged by the newest thing
 * inside it (not by its own mtime, which changes when anything is written), so
 * an archived run expires N days after its last file was touched.
 */
function newestMtime(target: string): number {
	let stats;
	try {
		stats = statSync(target);
	} catch {
		return 0;
	}
	if (!stats.isDirectory()) return stats.mtimeMs;
	let newest = 0;
	let entries = 0;
	for (const entry of readdirSync(target, { withFileTypes: true })) {
		entries += 1;
		newest = Math.max(newest, newestMtime(join(target, entry.name)));
	}
	return entries === 0 ? stats.mtimeMs : newest;
}

/**
 * Remove archived runs and orphaned files older than a window. Live state is
 * never touched: archived runs are already out of `state.json`, and an orphan is
 * a log/prompt/mail/export whose dispatch no longer exists.
 */
export function pruneStore(root: string, state: OrchestraState, options: PruneOptions = {}): PruneResult {
	const paths = storePaths(root);
	const days = options.days && options.days > 0 ? options.days : 30;
	const now = options.now ?? Date.now();
	const cutoff = now - days * 86_400_000;
	const result: PruneResult = { files: [], bytes: 0, runs: [], dryRun: Boolean(options.dryRun), days };

	const old = (file: string): boolean => {
		const mtime = newestMtime(file);
		return mtime > 0 && mtime < cutoff;
	};

	// Archived runs: whole directories, judged by their newest file.
	if (existsSync(paths.archiveDir)) {
		for (const entry of readdirSync(paths.archiveDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const dir = join(paths.archiveDir, entry.name);
			if (!old(dir)) continue;
			result.runs.push(entry.name);
			result.files.push(dir);
			result.bytes += directorySize(dir);
			if (!options.dryRun) rmSync(dir, { recursive: true, force: true });
		}
	}

	// Orphans: data whose dispatch or run no longer exists in the live state.
	const knownDispatches = new Set(Object.keys(state.dispatches));
	const knownRuns = new Set(Object.keys(state.runs));
	const sweep = (dir: string, keep: (name: string) => boolean) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const name = entry.name;
			if (keep(name)) continue;
			const full = join(dir, name);
			if (!old(full)) continue;
			result.files.push(full);
			result.bytes += entry.isDirectory() ? directorySize(full) : statSync(full).size;
			if (!options.dryRun) rmSync(full, { recursive: true, force: true });
		}
	};

	sweep(paths.logsDir, (name) => knownDispatches.has(name.replace(/\.jsonl$/, "")));
	sweep(paths.promptsDir, (name) => knownDispatches.has(name.replace(/\.md$/, "")));
	sweep(paths.mailDir, (name) => knownDispatches.has(name));
	sweep(paths.exportsDir, (name) => knownRuns.has(name.replace(/\.(jsonl|json|md)$/, "")));

	return result;
}

// ---------------------------------------------------------------------------
// archiving: keep state.json small without losing history
// ---------------------------------------------------------------------------

/**
 * The blunt instrument behind `action=reset` and `/orchestra reset`: copy the whole
 * store aside, then empty the live state in place so the coordinator keeps its reference.
 *
 * Logs, prompts, mail and the archive stay on disk (use `prune` to reclaim them).
 * The project's *UI preference* survives — hiding the widget is a choice about the
 * terminal, not about the data — while the `/orchestra use` pin does not.
 */
export function archiveAndClearState(root: string, state: OrchestraState): { archive?: string } {
	const paths = storePaths(root);
	let archive: string | undefined;
	if (existsSync(paths.stateFile)) {
		archive = join(root, `state.${Date.now()}.bak.json`);
		try {
			writeFileSync(archive, readFileSync(paths.stateFile));
		} catch {
			// Archiving is best effort: a reset must still clear the state.
			archive = undefined;
		}
	}
	for (const bucket of [state.runs, state.tasks, state.dispatches, state.gates] as Array<Record<string, unknown>>) {
		for (const key of Object.keys(bucket)) delete bucket[key];
	}
	state.seq = 0;
	state.activeRunId = undefined;
	state.ui = { widget: state.ui?.widget };
	return { archive };
}

export interface ArchiveResult {
	/** Runs moved out of the live state. */
	archived: string[];
	/** Where each run was written, keyed by run id. */
	dirs: Record<string, string>;
	/** Runs still live afterwards. */
	kept: string[];
}

export interface ArchiveOptions {
	/** Keep this many of the most recent runs; everything older is archived. */
	keep?: number;
	/** Archive exactly these runs, whatever `keep` says. */
	runIds?: string[];
}

/**
 * Move whole runs (tasks, dispatches, gates, logs, prompts, mail) into
 * `archive/<runId>/`. The live `state.json` keeps only what is still useful.
 */
export function archiveRuns(root: string, state: OrchestraState, options: ArchiveOptions = {}): ArchiveResult {
	const paths = storePaths(root);
	const runs = Object.values(state.runs).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	const keep = Math.max(0, options.keep ?? 5);
	const explicit = options.runIds?.length ? options.runIds : undefined;

	const targets = explicit
		? runs.filter((run) => explicit.includes(run.id))
		: runs.filter((run, index) => index >= keep && run.id !== state.activeRunId);

	const result: ArchiveResult = { archived: [], dirs: {}, kept: [] };
	if (targets.length === 0) {
		result.kept = runs.map((run) => run.id);
		return result;
	}

	mkdirSync(paths.archiveDir, { recursive: true });
	for (const run of targets) {
		const dir = join(paths.archiveDir, run.id);
		mkdirSync(join(dir, "logs"), { recursive: true });
		mkdirSync(join(dir, "prompts"), { recursive: true });
		mkdirSync(join(dir, "mail"), { recursive: true });

		const tasks = listTasks(state, run.id);
		const dispatches = listDispatches(state, run.id);
		const gates = Object.values(state.gates).filter((gate) => gate.runId === run.id);

		for (const dispatch of dispatches) {
			const logFile = join(paths.logsDir, `${dispatch.id}.jsonl`);
			if (existsSync(logFile)) renameSync(logFile, join(dir, "logs", `${dispatch.id}.jsonl`));
			const promptFile = join(paths.promptsDir, `${dispatch.id}.md`);
			if (existsSync(promptFile)) renameSync(promptFile, join(dir, "prompts", `${dispatch.id}.md`));
			const mail = join(paths.mailDir, dispatch.id);
			if (existsSync(mail)) renameSync(mail, join(dir, "mail", dispatch.id));
			delete state.dispatches[dispatch.id];
		}

		writeFileSync(
			join(dir, "run.json"),
			`${JSON.stringify({ run, tasks, dispatches, gates, archivedAt: nowIso() }, null, 2)}\n`,
			"utf8",
		);

		for (const task of tasks) delete state.tasks[task.id];
		for (const gate of gates) delete state.gates[gate.id];
		delete state.runs[run.id];
		result.archived.push(run.id);
		result.dirs[run.id] = dir;
	}

	if (state.activeRunId && !state.runs[state.activeRunId]) {
		const next = Object.values(state.runs).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
		state.activeRunId = next?.id;
	}
	result.kept = Object.keys(state.runs);
	return result;
}
