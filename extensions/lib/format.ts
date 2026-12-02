/**
 * Pure formatting helpers: status bar text, widget rows, browse items, tables.
 *
 * No pi imports, so `node scripts/smoke.mjs` exercises all of this directly.
 * Anything width-specific (truncateToWidth) is left to the UI layer: these
 * helpers build short, prioritised rows and the render callback fits them.
 */

import {
	type Dispatch,
	type Gate,
	type OrchestraState,
	type Run,
	type Task,
	isLiveStatus,
} from "./types.ts";
import { formatModel } from "./providers.ts";
import { listDispatches, listTasks, totalUsage } from "./state.ts";

// ---------------------------------------------------------------------------
// numbers
// ---------------------------------------------------------------------------

export function formatTokens(count: number): string {
	if (!count) return "0";
	if (count < 1000) return String(count);
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatCost(cost: number): string {
	if (!cost) return "$0";
	return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

/** "3m", "2h", "4d" — how long something has been running or has been done. */
export function age(iso: string | undefined, now = Date.now()): string {
	if (!iso) return "";
	const started = Date.parse(iso);
	if (Number.isNaN(started)) return "";
	const seconds = Math.max(0, Math.round((now - started) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
	if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
	return `${Math.round(seconds / 86_400)}d`;
}

export function shortId(id: string): string {
	return id.length > 14 ? id.slice(-10) : id;
}

// ---------------------------------------------------------------------------
// status: dispatch wins over task
// ---------------------------------------------------------------------------

export type EffectiveStatus = string;

export interface Effective {
	status: EffectiveStatus;
	dispatch?: Dispatch;
}

/**
 * A dispatch is authoritative while it exists: a task whose worker settled must
 * never render a failure glyph just because the task row was written first.
 */
export function effectiveTask(state: OrchestraState, task: Task): Effective {
	const dispatch = task.dispatchId ? state.dispatches[task.dispatchId] : undefined;
	if (!dispatch) return { status: task.status };
	if (dispatch.status === "settled") return { status: "done", dispatch };
	return { status: dispatch.status, dispatch };
}

const GLYPHS: Record<string, string> = {
	question: "?",
	running: "●",
	starting: "◌",
	ready: "◌",
	pending: "·",
	done: "✓",
	settled: "✓",
	stopped: "◼",
	timeout: "⏱",
	failed: "✗",
	lost: "☠",
	blocked: "⊘",
	active: "●",
	stalled: "⚠",
	orphaned: "⚡",
	abandoned: "◼",
};

export function statusGlyph(status: string): string {
	return GLYPHS[status] ?? "·";
}

/** Lower sorts first: things that need a human or are moving. */
const PRIORITY: Record<string, number> = {
	question: 0,
	running: 1,
	starting: 2,
	timeout: 3,
	failed: 4,
	orphaned: 4.5,
	lost: 5,
	ready: 6,
	pending: 7,
	blocked: 8,
	stopped: 9,
	done: 10,
	settled: 10,
};

export function statusPriority(status: string): number {
	return PRIORITY[status] ?? 20;
}

export function statusLabel(status: string, since?: string): string {
	switch (status) {
		case "running":
		case "starting":
		case "question":
			return since ? `${status} ${age(since)}` : status;
		case "timeout":
			return since ? `timeout ${age(since)}` : "timeout";
		case "orphaned":
			return "orphaned";
		case "stalled":
			return since ? `stalled ${age(since)}` : "stalled";
		default:
			return status;
	}
}

export function dispatchGlyph(dispatch: Dispatch): string {
	// A deliberate stop stays "stopped" even when the exit handler set "settled"
	// first, so the glyph and the report never disagree.
	if (dispatch.stopReason === "user" && dispatch.status === "settled") return statusGlyph("stopped");
	return statusGlyph(dispatch.status);
}

export function taskGlyph(task: Task): string {
	return statusGlyph(task.status);
}

export function liveDispatches(state: OrchestraState, runId?: string): Dispatch[] {
	return listDispatches(state, runId).filter((dispatch) => isLiveStatus(dispatch.status));
}

// ---------------------------------------------------------------------------
// status line
// ---------------------------------------------------------------------------

export function statusLine(state: OrchestraState, run?: Run): string {
	const dispatches = listDispatches(state, run?.id);
	const tasks = listTasks(state, run?.id);
	const live = dispatches.filter((d) => d.status === "running" || d.status === "starting").length;
	const questions = dispatches.filter((d) => d.status === "question").length;
	const timeout = dispatches.filter((d) => d.status === "timeout").length;
	const failed = dispatches.filter((d) => d.status === "failed").length;
	const stalled = dispatches.filter((d) => d.stalledAt && (d.status === "running" || d.status === "starting")).length;
	const ready = tasks.filter((t) => effectiveTask(state, t).status === "ready").length;
	const done = tasks.filter((t) => effectiveTask(state, t).status === "done").length;

	const parts = [`orchestra: ${live} running`];
	if (questions) parts.push(`${questions} question${questions === 1 ? "" : "s"}`);
	if (ready) parts.push(`${ready} ready`);
	if (stalled) parts.push(`${stalled} stalled`);
	const orphans = dispatches.filter((dispatch) => dispatch.status === "orphaned").length;
	if (orphans) parts.push(`${orphans} orphaned`);
	if (timeout) parts.push(`${timeout} timeout`);
	if (failed) parts.push(`${failed} failed`);
	if (done) parts.push(`${done} done`);
	return parts.join(" · ");
}

// ---------------------------------------------------------------------------
// widget rows (the compact, always-on map)
// ---------------------------------------------------------------------------

export interface WidgetOptions {
	maxLines?: number;
	showSettled?: boolean;
	titleWidth?: number;
	now?: number;
}

/**
 * True while something is actually *running* in this run: a worker starting, running
 * or waiting on an answer, an orphaned process still alive, or a task that is running
 * or blocked. Ready/pending tasks alone do not count — they wait for the coordinator,
 * and the status line already says how many there are.
 *
 * The widget's `auto` mode mounts only when this is true, so a settled run leaves the
 * viewport alone instead of holding eight rows of finished history.
 */
export function hasLiveWork(state: OrchestraState, run?: Run): boolean {
	if (!run) return false;
	const dispatches = listDispatches(state, run.id);
	// `orphaned` counts: the process may still be alive and its task is stuck until you decide.
	if (dispatches.some((dispatch) => isLiveStatus(dispatch.status) || dispatch.status === "orphaned")) return true;
	return listTasks(state, run.id).some((task) => {
		const status = effectiveTask(state, task).status;
		return status === "running" || status === "blocked";
	});
}

interface Row {
	priority: number;
	created: string;
	text: string;
}

export function widgetRows(state: OrchestraState, run?: Run, options: WidgetOptions = {}): string[] {
	const maxLines = options.maxLines ?? 8;
	const showSettled = options.showSettled ?? false;
	const titleWidth = options.titleWidth ?? 72;
	const now = options.now ?? Date.now();

	const tasks = listTasks(state, run?.id);
	const dispatches = listDispatches(state, run?.id);
	if (tasks.length === 0 && dispatches.length === 0) return [];

	const header: string[] = [];
	if (run) {
		const counts = `tasks ${tasks.length} · workers ${dispatches.length}`;
		header.push(`${fit(run.name, 40)}  (${shortId(run.id)})  ${counts}`);
	}

	const rows: Row[] = [];
	let settledCount = 0;
	let timedOut = 0;
	let stalled = 0;

	for (const task of tasks) {
		const { status, dispatch } = effectiveTask(state, task);
		if (dispatch?.stalledAt && (status === "running" || status === "starting")) stalled += 1;
		if (status === "done" || status === "settled") {
			settledCount += 1;
			if (!showSettled) continue;
		}
		if (status === "timeout") timedOut += 1;
		const since = dispatch?.startedAt ?? task.createdAt;
		const revealStall = Boolean(dispatch?.stalledAt) && (status === "running" || status === "starting");
		const label = statusLabel(revealStall ? "stalled" : status, dispatch?.stalledAt ?? since);
		rows.push({
			priority: revealStall ? 1.5 : statusPriority(status),
			created: task.createdAt,
			text: `${statusGlyph(revealStall ? "stalled" : status)} ${fit(label, 12).padEnd(12)} ${fit(task.title, titleWidth)}`,
		});
	}

	for (const dispatch of dispatches) {
		if (dispatch.taskId && state.tasks[dispatch.taskId]) continue;
		if (dispatch.status === "settled") {
			settledCount += 1;
			if (!showSettled) continue;
		}
		if (dispatch.status === "timeout") timedOut += 1;
		const label = statusLabel(dispatch.status, dispatch.startedAt);
		rows.push({
			priority: statusPriority(dispatch.status),
			created: dispatch.startedAt,
			text: `${dispatchGlyph(dispatch)} ${fit(label, 12).padEnd(12)} ${fit(
				`${shortId(dispatch.id)} ${dispatch.agent}`,
				titleWidth,
			)}`,
		});
	}

	rows.sort((a, b) => a.priority - b.priority || a.created.localeCompare(b.created));

	const out = [...header];
	const budget = Math.max(1, maxLines);
	const visible = rows.slice(0, budget);
	for (const row of visible) out.push(row.text);

	const hidden = rows.length - visible.length;
	const notes: string[] = [];
	if (hidden > 0) notes.push(`+${hidden} more`);
	if (settledCount > 0 && !showSettled) notes.push(`✓ ${settledCount} settled`);
	if (timedOut > 0) notes.push(`⏱ ${timedOut} timed out`);
	if (stalled > 0) notes.push(`⚠ ${stalled} stalled`);
	if (notes.length > 0) out.push(`… ${notes.join(" · ")} — /orchestra browse`);

	const usage = totalUsage(state, run?.id);
	if (usage.turns || usage.toolCalls) {
		out.push(
			`${usage.turns} turns · ${usage.toolCalls} tools · ↑${formatTokens(usage.input)} ↓${formatTokens(
				usage.output,
			)} · ${formatCost(usage.cost)}`,
		);
	}
	void now;
	return out;
}

export function fit(text: string, width: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= width) return flat;
	return `${flat.slice(0, Math.max(0, width - 1)).trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// browse items (interactive list + text tables)
// ---------------------------------------------------------------------------

export type BrowseScope = "tasks" | "workers" | "runs";

export interface BrowseItem {
	id: string;
	kind: "task" | "worker" | "run";
	glyph: string;
	status: string;
	title: string;
	meta: string;
	runId: string;
	taskId?: string;
	dispatchId?: string;
	priority: number;
	created: string;
	/** Spend so far, used by the cost sort and `cost:` filters. */
	cost?: number;
	agent?: string;
	model?: string;
	turns?: number;
}

export interface FilterTerm {
	/** Lowercased field name, e.g. "status". */
	field?: string;
	operator?: ":" | ">" | "<" | ">=" | "<=";
	value: string;
	/** The raw token, for error messages. */
	raw: string;
}

const FILTER_FIELDS = new Set(["status", "agent", "kind", "run", "id", "task", "cost", "turns", "model"]);

/**
 * Split a query into field terms (`status:failed`, `cost:>0.1`) and free text.
 * A `word:value` token is only a field term when the field is known, so
 * `fix: the bug` still searches for text.
 */
export function parseFilter(query: string): { terms: FilterTerm[]; text: string[] } {
	const terms: FilterTerm[] = [];
	const text: string[] = [];
	for (const raw of query.trim().split(/\s+/).filter(Boolean)) {
		// `field:value`, `field:>0.1` and `field>0.1` all describe the same field term.
		const match = /^([A-Za-z_]+)(?::(>=|<=|>|<)?|(>=|<=|>|<))(.+)$/.exec(raw);
		if (!match || !FILTER_FIELDS.has((match[1] as string).toLowerCase())) {
			text.push(raw.replace(/:$/, ""));
			continue;
		}
		terms.push({
			field: (match[1] as string).toLowerCase(),
			operator: (match[2] ?? match[3] ?? ":") as FilterTerm["operator"],
			value: match[4] as string,
			raw,
		});
	}
	return { terms, text };
}

export interface FilterableItem {
	id: string;
	kind: string;
	status: string;
	title: string;
	meta: string;
	runId: string;
	taskId?: string;
	dispatchId?: string;
	agent?: string;
	model?: string;
	cost?: number;
	turns?: number;
}

function compareValue(actual: number, operator: FilterTerm["operator"], expected: string): boolean {
	const wanted = Number(expected);
	if (Number.isNaN(wanted)) return false;
	switch (operator) {
		case ">":
			return actual > wanted;
		case "<":
			return actual < wanted;
		case ">=":
			return actual >= wanted;
		case "<=":
			return actual <= wanted;
		default:
			return actual === wanted;
	}
}

/** Structured + free-text match used by browseItems, task_list and worker_list. */
export function matchesItem(item: FilterableItem, query: string): boolean {
	const { terms, text } = parseFilter(query);
	const hay = [item.title, item.id, item.meta, item.status, item.taskId, item.dispatchId, item.runId]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	if (!text.every((token) => hay.includes(token.toLowerCase()))) return false;

	return terms.every((term) => {
		const value = term.value.toLowerCase();
		switch (term.field) {
			case "status":
				return item.status.toLowerCase().includes(value);
			case "agent":
				return (item.agent ?? "").toLowerCase().includes(value);
			case "model":
				return (item.model ?? "").toLowerCase().includes(value);
			case "kind":
				return item.kind.toLowerCase() === value;
			case "run":
				return item.runId.toLowerCase().includes(value);
			case "id":
				return [item.id, item.taskId, item.dispatchId]
					.filter(Boolean)
					.some((candidate) => (candidate as string).toLowerCase().includes(value));
			case "task":
				return item.title.toLowerCase().includes(value);
			case "cost":
				return compareValue(item.cost ?? 0, term.operator, term.value);
			case "turns":
				return compareValue(item.turns ?? 0, term.operator, term.value);
			default:
				return hay.includes(value);
		}
	});
}

/** AND over whitespace-separated tokens, case-insensitive substring match. */
export function matchesQuery(query: string, haystack: Array<string | undefined>): boolean {
	const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return true;
	const hay = haystack.filter(Boolean).join(" ").toLowerCase();
	return tokens.every((token) => hay.includes(token));
}

export type BrowseSort = "priority" | "cost" | "time";

export function browseItems(
	state: OrchestraState,
	run: Run | undefined,
	scope: BrowseScope = "tasks",
	query = "",
	sort: BrowseSort = "priority",
): BrowseItem[] {
	const items: BrowseItem[] = [];

	if (scope === "tasks") {
		for (const task of listTasks(state, run?.id)) {
			const { status, dispatch } = effectiveTask(state, task);
			const meta = [
				dispatch ? `${shortId(dispatch.id)} · ${dispatch.agent} · ${formatModel(dispatch)}` : task.agent,
				dispatch ? `${dispatch.usage.turns} turns · ${formatCost(dispatch.usage.cost)}` : undefined,
				task.deps.length ? `after ${task.deps.map(shortId).join(", ")}` : undefined,
			]
				.filter(Boolean)
				.join(" · ");
			items.push({
				id: task.id,
				kind: "task",
				glyph: statusGlyph(status),
				status,
				title: task.title,
				meta,
				runId: task.runId,
				taskId: task.id,
				dispatchId: dispatch?.id,
				priority: statusPriority(status),
				created: task.createdAt,
				cost: dispatch?.usage.cost ?? 0,
				agent: dispatch?.agent ?? task.agent,
				model: dispatch ? formatModel(dispatch) : undefined,
				turns: dispatch?.usage.turns,
			});
		}
	} else if (scope === "workers") {
		for (const dispatch of listDispatches(state, run?.id)) {
			const task = dispatch.taskId ? state.tasks[dispatch.taskId] : undefined;
			items.push({
				id: dispatch.id,
				kind: "worker",
				glyph: dispatchGlyph(dispatch),
				status: dispatch.status,
				title: task?.title ?? fit(dispatch.spec.split("\n")[0] ?? "", 80),
				meta: [
					dispatch.agent,
					formatModel(dispatch),
					`${dispatch.usage.turns} turns · ${dispatch.usage.toolCalls} tools · ${formatCost(dispatch.usage.cost)}`,
					age(dispatch.startedAt),
				]
					.filter(Boolean)
					.join(" · "),
				runId: dispatch.runId,
				taskId: dispatch.taskId,
				dispatchId: dispatch.id,
				priority: statusPriority(dispatch.status),
				created: dispatch.startedAt,
				cost: dispatch.usage.cost,
				agent: dispatch.agent,
				model: formatModel(dispatch),
				turns: dispatch.usage.turns,
			});
		}
	} else {
		for (const item of Object.values(state.runs)) {
			const tasks = listTasks(state, item.id);
			const dispatches = listDispatches(state, item.id);
			items.push({
				id: item.id,
				kind: "run",
				glyph: item.id === state.activeRunId ? "●" : "·",
				status: item.status,
				title: item.name,
				meta: `${tasks.length} tasks · ${dispatches.length} workers · ${age(item.createdAt)}`,
				runId: item.id,
				priority: item.id === state.activeRunId ? 0 : 1,
				created: item.createdAt,
				cost: totalUsage(state, item.id).cost,
			});
		}
	}

	const filtered = items.filter((item) => matchesItem(item, query));
	if (sort === "cost") {
		return filtered.sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || a.title.localeCompare(b.title));
	}
	if (sort === "time") {
		return filtered.sort((a, b) => b.created.localeCompare(a.created) || a.title.localeCompare(b.title));
	}
	return filtered.sort((a, b) => a.priority - b.priority || a.created.localeCompare(b.created) || a.title.localeCompare(b.title));
}

// ---------------------------------------------------------------------------
// tables with paging
// ---------------------------------------------------------------------------

export interface PageOptions {
	limit?: number;
	offset?: number;
	filter?: string;
}

export function pageOf<T>(items: T[], options: PageOptions = {}): { rows: T[]; footer?: string; total: number } {
	const limit = options.limit && options.limit > 0 ? Math.floor(options.limit) : 20;
	const offset = options.offset && options.offset > 0 ? Math.floor(options.offset) : 0;
	const rows = items.slice(offset, offset + limit);
	const total = items.length;
	if (total <= limit && offset === 0) return { rows, total };
	const end = offset + rows.length;
	const footer =
		end < total
			? `showing ${offset + 1}–${end} of ${total} — offset=${end} for the rest`
			: `showing ${offset + 1}–${end} of ${total}`;
	return { rows, footer, total };
}

export function tasksTable(state: OrchestraState, runId?: string, options: PageOptions = {}): string {
	const all = browseItems(state, runId ? state.runs[runId] : undefined, "tasks", options.filter ?? "");
	if (all.length === 0) return "No tasks in this run.";
	const page = pageOf(all, options);
	const lines = page.rows.map((item) => {
		const deps = item.meta.includes("after") ? ` ${item.meta.slice(item.meta.indexOf("after"))}` : "";
		const dispatch = item.dispatchId ? ` → ${shortId(item.dispatchId)}` : "";
		return `${item.glyph} ${shortId(item.id)} ${item.status.padEnd(9)} ${item.title}${deps}${dispatch}`;
	});
	if (page.footer) lines.push(page.footer);
	return lines.join("\n");
}

export function workersTable(state: OrchestraState, runId?: string, options: PageOptions = {}): string {
	const all = browseItems(state, runId ? state.runs[runId] : undefined, "workers", options.filter ?? "");
	if (all.length === 0) return "No workers in this run.";
	const page = pageOf(all, options);
	const header = "   id           agent      status    turns  tools  cost     task";
	const lines = page.rows.map((item) => {
		const dispatch = item.dispatchId ? state.dispatches[item.dispatchId] : undefined;
		const usage = dispatch?.usage;
		const id = shortId(item.id).padEnd(12);
		const agent = (dispatch?.agent ?? "").padEnd(10);
		const turns = String(usage?.turns ?? 0).padEnd(6);
		const tools = String(usage?.toolCalls ?? 0).padEnd(6);
		const cost = formatCost(usage?.cost ?? 0).padEnd(8);
		return `${item.glyph} ${id} ${agent} ${item.status.padEnd(9)} ${turns} ${tools} ${cost} ${item.title}`;
	});
	if (page.footer) lines.push(page.footer);
	return [header, ...lines].join("\n");
}

// ---------------------------------------------------------------------------
// reports
// ---------------------------------------------------------------------------

export function dispatchReport(dispatch: Dispatch, task?: Task, body?: string): string {
	const title = task?.title ?? dispatch.spec.split("\n")[0]?.slice(0, 80) ?? dispatch.agent;
	const lines: string[] = [];
	// A deliberate stop must never read as "settled", even if the exit handler won
	// the race against the status update.
	const status = dispatch.status === "settled" && dispatch.stopReason === "user" ? "stopped" : dispatch.status;
	lines.push(`${dispatchGlyph(dispatch)} Worker ${shortId(dispatch.id)} (${dispatch.agent}) — ${status}`);
	lines.push(`Task: ${title}`);
	lines.push(`Model: ${formatModel(dispatch)}`);
	if (dispatch.error) lines.push(`Error: ${dispatch.error}`);
	if (dispatch.status === "timeout") {
		lines.push(`Timeout: stopped after ${age(dispatch.startedAt, Date.parse(dispatch.endedAt ?? new Date().toISOString()))}${dispatch.lastToolCall ? ` (last tool: ${dispatch.lastToolCall})` : ""}.`);
	}

	const usage = dispatch.usage;
	lines.push(
		`Usage: ${usage.turns} turns · ${usage.toolCalls} tools · ↑${formatTokens(usage.input)} ↓${formatTokens(
			usage.output,
		)} · ${formatCost(usage.cost)}`,
	);

	const text = (body ?? dispatch.summary ?? "").trim();
	if (text) {
		lines.push("");
		lines.push(text.length > 4000 ? `${text.slice(0, 4000)}\n…[truncated]` : text);
	}
	lines.push("");
	lines.push(
		`Next: \`orchestra_read\` for the full log, \`orchestra_send\` to reply (reopens a settled worker), \`orchestra\` action=worker_list for the run.`,
	);
	return lines.join("\n");
}

export function questionReport(gate: Gate): string {
	const lines = [`? Worker ${shortId(gate.dispatchId)} is blocked on a question`, "", gate.question];
	if (gate.options?.length) {
		lines.push("", `Options: ${gate.options.join(" | ")}`);
	}
	lines.push("", `Answer: \`orchestra_answer\` questionId=${gate.id} answer="..."`);
	return lines.join("\n");
}

export function runSummary(state: OrchestraState, run: Run): string {
	const tasks = listTasks(state, run.id);
	const dispatches = listDispatches(state, run.id);
	const usage = totalUsage(state, run.id);
	const running = dispatches.filter((d) => isLiveStatus(d.status)).length;
	const done = tasks.filter((t) => effectiveTask(state, t).status === "done").length;
	const failed = tasks.filter((t) => {
		const status = effectiveTask(state, t).status;
		return status === "failed" || status === "timeout";
	}).length;
	return [
		`run ${run.id} "${run.name}" — ${run.status}`,
		run.goal ? `goal: ${run.goal}` : undefined,
		`tasks: ${tasks.length} (${done} done, ${failed} failed) · workers: ${dispatches.length} (${running} active)`,
		`usage: ${usage.turns} turns · ↑${formatTokens(usage.input)} ↓${formatTokens(usage.output)} · ${formatCost(usage.cost)}${
			run.budgetUsd ? ` of ${formatCost(run.budgetUsd)}` : ""
		}`,
		run.budgetPaused ? `⏸ budget paused — ${run.budgetNote ?? "ceiling reached"}` : run.budgetNote,
	]
		.filter(Boolean)
		.join("\n");
}
