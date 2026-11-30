/**
 * Cost and turn accounting for a run: a per-worker table, a chronological
 * timeline with cumulative spend, and an exportable JSONL form.
 *
 * Everything here is derived from `state.json`; no log parsing is involved, so
 * the numbers match what `worker_show` and the widget already report.
 */

import { listDispatches, listTasks } from "./state.ts";
import type { Dispatch, OrchestraState, Run } from "./types.ts";

export interface DispatchMetrics {
	id: string;
	agent: string;
	title: string;
	status: string;
	turns: number;
	toolCalls: number;
	input: number;
	output: number;
	cost: number;
	startedAt: string;
	endedAt?: string;
	durationMs?: number;
}

export interface TimelinePoint {
	at: string;
	kind: "start" | "end";
	dispatchId: string;
	label: string;
	/** Cost of this step (the dispatch's total at its end, 0 at its start). */
	cost: number;
	cumCost: number;
	cumTurns: number;
}

export interface MetricsDelta {
	runId: string;
	name: string;
	createdAt: string;
	cost: number;
	turns: number;
	toolCalls: number;
	wallMs: number;
}

export interface RunMetrics {
	runId: string;
	name: string;
	status: string;
	budgetUsd?: number;
	tasks: number;
	done: number;
	failed: number;
	totals: {
		turns: number;
		toolCalls: number;
		input: number;
		output: number;
		cost: number;
		dispatches: number;
		wallMs: number;
	};
	dispatches: DispatchMetrics[];
	timeline: TimelinePoint[];
	/** The previous run with the same template (or name), when there is one. */
	previous?: MetricsDelta;
}

const SPARK = "▁▂▃▄▅▆▇█";

export function sparkline(values: number[], width = 24): string {
	if (values.length === 0) return "";
	const max = Math.max(...values, 0);
	const min = Math.min(...values, 0);
	const span = max - min;
	// Collapse to `width` buckets, keeping the last value exact.
	const step = Math.max(1, Math.ceil(values.length / width));
	const buckets: number[] = [];
	for (let index = 0; index < values.length; index += step) {
		const slice = values.slice(index, index + step);
		buckets.push(slice[slice.length - 1] as number);
	}
	if (buckets[buckets.length - 1] !== (values[values.length - 1] as number)) {
		buckets[buckets.length - 1] = values[values.length - 1] as number;
	}
	return buckets
		.map((value) => {
			if (span <= 0) return SPARK[0];
			const ratio = (value - min) / span;
			const position = Math.min(SPARK.length - 1, Math.max(0, Math.round(ratio * (SPARK.length - 1))));
			return SPARK[position];
		})
		.join("");
}

function durationMs(startedAt: string, endedAt?: string): number | undefined {
	const start = Date.parse(startedAt);
	const end = endedAt ? Date.parse(endedAt) : undefined;
	if (Number.isNaN(start) || (end !== undefined && Number.isNaN(end))) return undefined;
	return (end ?? start) - start;
}

/** All numbers a run produced, plus the order in which they arrived. */
export function runMetrics(
	state: OrchestraState,
	runId: string,
	options: { withPrevious?: boolean } = {},
): RunMetrics {
	const run: Run | undefined = state.runs[runId];
	const tasks = listTasks(state, runId);
	const dispatches = listDispatches(state, runId);

	const rows: DispatchMetrics[] = dispatches.map((dispatch: Dispatch) => {
		const task = dispatch.taskId ? state.tasks[dispatch.taskId] : undefined;
		return {
			id: dispatch.id,
			agent: dispatch.agent,
			title: task?.title ?? dispatch.spec.split("\n")[0]?.slice(0, 80) ?? "(free-form)",
			status: dispatch.status,
			turns: dispatch.usage.turns,
			toolCalls: dispatch.usage.toolCalls,
			input: dispatch.usage.input,
			output: dispatch.usage.output,
			cost: dispatch.usage.cost,
			startedAt: dispatch.startedAt,
			endedAt: dispatch.endedAt,
			durationMs: durationMs(dispatch.startedAt, dispatch.endedAt),
		};
	});
	rows.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));

	const events: Omit<TimelinePoint, "cumCost" | "cumTurns">[] = [];
	for (const row of rows) {
		events.push({
			at: row.startedAt,
			kind: "start",
			dispatchId: row.id,
			label: `${row.agent} started`,
			cost: 0,
		});
		if (row.endedAt) {
			events.push({
				at: row.endedAt,
				kind: "end",
				dispatchId: row.id,
				label: `${row.agent} ${row.status} · ${row.turns} turns · ${formatUsd(row.cost)}`,
				cost: row.cost,
			});
		}
	}
	events.sort((a, b) => a.at.localeCompare(b.at) || (a.kind === b.kind ? 0 : a.kind === "start" ? -1 : 1));

	const byId = new Map(rows.map((row) => [row.id, row]));
	let cumCost = 0;
	let cumTurns = 0;
	const timeline: TimelinePoint[] = events.map((event) => {
		if (event.kind === "end") {
			const row = byId.get(event.dispatchId);
			cumCost += row?.cost ?? 0;
			cumTurns += row?.turns ?? 0;
		}
		return { ...event, cumCost, cumTurns };
	});

	const starts = rows.map((row) => Date.parse(row.startedAt)).filter((value) => !Number.isNaN(value));
	const ends = rows.map((row) => Date.parse(row.endedAt ?? row.startedAt)).filter((value) => !Number.isNaN(value));

	const previous = options.withPrevious === false ? undefined : previousRun(state, runId);

	return {
		runId,
		name: run?.name ?? runId,
		status: run?.status ?? "unknown",
		budgetUsd: run?.budgetUsd,
		tasks: tasks.length,
		done: tasks.filter((task) => task.status === "done").length,
		failed: tasks.filter((task) => task.status === "failed").length,
		totals: {
			turns: rows.reduce((sum, row) => sum + row.turns, 0),
			toolCalls: rows.reduce((sum, row) => sum + row.toolCalls, 0),
			input: rows.reduce((sum, row) => sum + row.input, 0),
			output: rows.reduce((sum, row) => sum + row.output, 0),
			cost: rows.reduce((sum, row) => sum + row.cost, 0),
			dispatches: rows.length,
			wallMs: starts.length && ends.length ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : 0,
		},
		dispatches: rows,
		timeline,
		previous,
	};
}

/** Same template when known, otherwise the same run name; older than `runId`. */
function previousRun(state: OrchestraState, runId: string): MetricsDelta | undefined {
	const run = state.runs[runId];
	if (!run) return undefined;
	const candidates = Object.values(state.runs)
		.filter((other) => other.id !== runId && other.createdAt < run.createdAt)
		.filter((other) => (run.template ? other.template === run.template : other.name === run.name))
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	const older = candidates[0];
	if (!older) return undefined;
	const other = runMetrics(state, older.id, { withPrevious: false });
	return {
		runId: older.id,
		name: older.name,
		createdAt: older.createdAt,
		cost: other.totals.cost,
		turns: other.totals.turns,
		toolCalls: other.totals.toolCalls,
		wallMs: other.totals.wallMs,
	};
}

function signed(value: number, format: (input: number) => string): string {
	if (value === 0) return "±0";
	return `${value > 0 ? "+" : "−"}${format(Math.abs(value))}`;
}

/** One line comparing the run with its predecessor. */
export function regressionLine(metrics: RunMetrics): string | undefined {
	const previous = metrics.previous;
	if (!previous) return undefined;
	const cost = metrics.totals.cost - previous.cost;
	const turns = metrics.totals.turns - previous.turns;
	const tools = metrics.totals.toolCalls - previous.toolCalls;
	const wall = metrics.totals.wallMs - previous.wallMs;
	return `vs previous ${previous.name} (${new Date(previous.createdAt).toISOString().slice(0, 10)}): ${signed(cost, formatUsd)} cost · ${signed(turns, (input) => `${Math.round(input)}`)} turns · ${signed(tools, (input) => `${Math.round(input)}`)} tools · ${signed(wall, formatDuration)} wall`;
}

export function formatUsd(value: number): string {
	if (value === 0) return "$0";
	if (value < 0.01) return `$${value.toFixed(4)}`;
	if (value < 1) return `$${value.toFixed(3)}`;
	return `$${value.toFixed(2)}`;
}

export function formatDuration(ms: number | undefined): string {
	if (ms === undefined || Number.isNaN(ms)) return "—";
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Text form used by `action=metrics` and the run detail pane. */
export function metricsTable(metrics: RunMetrics): string {
	const lines: string[] = [];
	const budget = metrics.budgetUsd ? ` of ${formatUsd(metrics.budgetUsd)}` : "";
	lines.push(
		`${metrics.name} — ${metrics.status} · ${metrics.tasks} tasks (${metrics.done} done${metrics.failed ? `, ${metrics.failed} failed` : ""})`,
		`total: ${formatUsd(metrics.totals.cost)}${budget} · ${metrics.totals.turns} turns · ${metrics.totals.toolCalls} tools · ↑${metrics.totals.input} ↓${metrics.totals.output} tokens · wall ${formatDuration(metrics.totals.wallMs)}`,
	);
	if (metrics.totals.cost > 0) lines.push(`spend: ${sparkline(metrics.timeline.map((point) => point.cumCost))}`);
	const regression = regressionLine(metrics);
	if (regression) lines.push(regression);
	if (metrics.dispatches.length === 0) {
		lines.push("", "No workers yet.");
		return lines.join("\n");
	}
	lines.push("", "   dispatch      agent      status     turns  tools  cost      time");
	const width = Math.max(...metrics.dispatches.map((row) => row.agent.length), 10);
	for (const row of metrics.dispatches) {
		lines.push(
			`   ${row.id.slice(-12).padEnd(12)}  ${row.agent.padEnd(width)}  ${row.status.padEnd(9)}  ${String(row.turns).padEnd(5)}  ${String(row.toolCalls).padEnd(5)}  ${formatUsd(row.cost).padEnd(8)}  ${formatDuration(row.durationMs)}`,
		);
	}
	return lines.join("\n");
}

export interface ReportInput {
	/** Extra sections supplied by the caller (diff stats, unresolved questions). */
	notes?: string[];
	/** Diff summary lines per dispatch, keyed by dispatch id. */
	changes?: Record<string, string>;
}

/** Markdown report for a run: goal, task outcome, evidence, cost, changes. */
export function runReport(state: OrchestraState, metrics: RunMetrics, input: ReportInput = {}): string {
	const lines: string[] = [];
	const run = state.runs[metrics.runId];
	lines.push(`# ${metrics.name} — run report`);
	lines.push("");
	if (run?.goal) lines.push(`**Goal:** ${run.goal}`, "");
	lines.push(
		`**Status:** ${metrics.status} · **Tasks:** ${metrics.tasks} (${metrics.done} done, ${metrics.failed} failed) · **Cost:** ${formatUsd(metrics.totals.cost)}${metrics.budgetUsd ? ` of ${formatUsd(metrics.budgetUsd)}` : ""} · **Turns:** ${metrics.totals.turns} · **Wall:** ${formatDuration(metrics.totals.wallMs)}`,
	);
	const regression = regressionLine(metrics);
	if (regression) lines.push("", `_${regression}_`);

	const tasks = listTasks(state, metrics.runId);
	lines.push("", "## Tasks", "", "| Task | Status | Agent | Dispatch | Turns | Cost |", "| --- | --- | --- | --- | --- | --- |");
	for (const task of tasks) {
		const dispatch = task.dispatchId ? state.dispatches[task.dispatchId] : undefined;
		lines.push(
			`| ${task.title.replace(/\|/g, "\\|")} | ${task.status} | ${dispatch?.agent ?? task.agent ?? "—"} | ${
				dispatch ? `\`${dispatch.id.slice(-12)}\`` : "—"
			} | ${dispatch?.usage.turns ?? 0} | ${formatUsd(dispatch?.usage.cost ?? 0)} |`,
		);
	}

	const reported = metrics.dispatches.filter((row) => {
		const dispatch = state.dispatches[row.id];
		return Boolean(dispatch?.summary?.trim());
	});
	if (reported.length > 0) {
		lines.push("", "## Outcome", "");
		for (const row of reported) {
			const dispatch = state.dispatches[row.id];
			const task = dispatch?.taskId ? state.tasks[dispatch.taskId] : undefined;
			const summary = (dispatch?.summary ?? "").trim();
			const clipped = summary.length > 2000 ? `${summary.slice(0, 2000)}\n…[truncated]` : summary;
			lines.push(`### ${task?.title ?? row.title}`, "", `\`${row.id.slice(-12)}\` · ${row.agent} · ${row.status} · ${formatUsd(row.cost)}`, "", clipped, "");
		}
	}

	const failures = metrics.dispatches.filter((row) => row.status === "failed" || row.status === "timeout");
	if (failures.length > 0) {
		lines.push("## Failures", "");
		for (const row of failures) {
			lines.push(`- \`${row.id.slice(-12)}\` ${row.agent} (${row.status}): ${state.dispatches[row.id]?.error ?? "no error recorded"}`);
		}
		lines.push("");
	}

	const changes = Object.entries(input.changes ?? {});
	if (changes.length > 0) {
		lines.push("## Changes", "");
		for (const [dispatchId, stat] of changes) {
			lines.push(`\`${dispatchId.slice(-12)}\``, "", "```", stat.trim() || "(no changes)", "```", "");
		}
	}

	if (input.notes && input.notes.length > 0) {
		lines.push("## Notes", "");
		for (const note of input.notes) lines.push(`- ${note}`);
		lines.push("");
	}

	lines.push("---", `Generated by pi-orchestra · ${new Date().toISOString()}`);
	return `${lines.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
}

/** One JSON object per line: a header, a row per worker, then the timeline. */
export function metricsJsonl(metrics: RunMetrics): string {
	const lines = [
		JSON.stringify({
			type: "run",
			runId: metrics.runId,
			name: metrics.name,
			status: metrics.status,
			budgetUsd: metrics.budgetUsd ?? null,
			tasks: metrics.tasks,
			done: metrics.done,
			failed: metrics.failed,
			...metrics.totals,
		}),
		...metrics.dispatches.map((row) => JSON.stringify({ type: "worker", ...row })),
		...metrics.timeline.map((point) => JSON.stringify({ type: "point", ...point })),
	];
	return `${lines.join("\n")}\n`;
}
