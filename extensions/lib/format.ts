/**
 * Pure formatting helpers: status bar text, widget lines, wake-up messages.
 * No pi imports, so these can be exercised by `node scripts/smoke.mjs`.
 */

import { type Dispatch, type Gate, type OrchestraState, type Run, type Task, isLiveStatus } from "./types.ts";
import { listDispatches, listTasks, totalUsage } from "./state.ts";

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

export function dispatchGlyph(dispatch: Dispatch): string {
	switch (dispatch.status) {
		case "starting":
			return "◌";
		case "running":
			return "●";
		case "question":
			return "?";
		case "settled":
			return "✓";
		case "stopped":
			return "◼";
		case "timeout":
			return "⏱";
		case "failed":
			return "✗";
		case "lost":
			return "☠";
		default:
			return "·";
	}
}

export function taskGlyph(task: Task): string {
	switch (task.status) {
		case "pending":
			return "·";
		case "ready":
			return "◌";
		case "running":
			return "●";
		case "done":
			return "✓";
		case "failed":
			return "✗";
		case "blocked":
			return "⊘";
		default:
			return "·";
	}
}

export function liveDispatches(state: OrchestraState, runId?: string): Dispatch[] {
	return listDispatches(state, runId).filter((dispatch) => isLiveStatus(dispatch.status));
}

export function statusLine(state: OrchestraState, run?: Run): string {
	const dispatches = listDispatches(state, run?.id);
	const running = dispatches.filter((d) => d.status === "running" || d.status === "starting").length;
	const questions = dispatches.filter((d) => d.status === "question").length;
	const settled = dispatches.filter((d) => d.status === "settled").length;
	const failed = dispatches.filter((d) => d.status === "failed" || d.status === "timeout").length;

	const parts = [`orchestra: ${running} running`];
	if (questions) parts.push(`${questions} question${questions === 1 ? "" : "s"}`);
	if (settled) parts.push(`${settled} settled`);
	if (failed) parts.push(`${failed} failed`);
	return parts.join(" · ");
}

export function widgetLines(state: OrchestraState, run?: Run): string[] {
	const tasks = listTasks(state, run?.id);
	const dispatches = listDispatches(state, run?.id);
	if (tasks.length === 0 && dispatches.length === 0) return [];

	const lines: string[] = [];
	if (run) lines.push(`${run.name}  (${run.id})`);

	for (const task of tasks) {
		const dispatch = task.dispatchId ? state.dispatches[task.dispatchId] : undefined;
		const suffix = dispatch ? ` [${dispatch.id.slice(-10)} ${dispatch.status}]` : "";
		lines.push(`${taskGlyph(task)} ${task.title}${suffix}`);
	}

	const orphanDispatches = dispatches.filter((d) => !d.taskId || !state.tasks[d.taskId]);
	for (const dispatch of orphanDispatches) {
		lines.push(`${dispatchGlyph(dispatch)} ${dispatch.id.slice(-10)} ${dispatch.agent} ${dispatch.status}`);
	}

	const usage = totalUsage(state, run?.id);
	if (usage.turns || usage.toolCalls) {
		lines.push(
			`${usage.turns} turns · ${usage.toolCalls} tools · ↑${formatTokens(usage.input)} ↓${formatTokens(
				usage.output,
			)} · ${formatCost(usage.cost)}`,
		);
	}
	return lines;
}

export function shortId(id: string): string {
	return id.length > 14 ? id.slice(-10) : id;
}

export function dispatchReport(dispatch: Dispatch, task?: Task, body?: string): string {
	const title = task?.title ?? dispatch.spec.split("\n")[0]?.slice(0, 80) ?? dispatch.agent;
	const lines: string[] = [];
	const glyph = dispatchGlyph(dispatch);
	lines.push(`${glyph} Worker ${shortId(dispatch.id)} (${dispatch.agent}) settled — ${title}`);
	if (dispatch.status === "timeout") lines.push(`Status: timeout after ${dispatch.usage.turns} turns.`);
	if (dispatch.error) lines.push(`Error: ${dispatch.error}`);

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
	const lines = [
		`? Worker ${shortId(gate.dispatchId)} is blocked on a question`,
		"",
		gate.question,
	];
	if (gate.options?.length) {
		lines.push("", `Options: ${gate.options.join(" | ")}`);
	}
	lines.push("", `Answer: \`orchestra_answer\` questionId=${gate.id} answer="..."`);
	return lines.join("\n");
}

export function workersTable(state: OrchestraState, runId?: string): string {
	const rows = listDispatches(state, runId);
	if (rows.length === 0) return "No workers in this run.";
	const header = "id           agent      status    turns  tools  cost     task";
	const lines = rows.map((dispatch) => {
		const task = dispatch.taskId ? state.tasks[dispatch.taskId] : undefined;
		const id = shortId(dispatch.id).padEnd(12);
		const status = dispatch.status.padEnd(9);
		const turns = String(dispatch.usage.turns).padEnd(6);
		const tools = String(dispatch.usage.toolCalls).padEnd(6);
		const cost = formatCost(dispatch.usage.cost).padEnd(8);
		return `${dispatchGlyph(dispatch)} ${id} ${dispatch.agent.padEnd(10)} ${status} ${turns} ${tools} ${cost} ${
			task?.title ?? ""
		}`;
	});
	return [header, ...lines].join("\n");
}

export function tasksTable(state: OrchestraState, runId?: string): string {
	const rows = listTasks(state, runId);
	if (rows.length === 0) return "No tasks in this run.";
	return rows
		.map((task) => {
			const deps = task.deps.length ? ` deps:${task.deps.map(shortId).join(",")}` : "";
			const dispatch = task.dispatchId ? ` → ${shortId(task.dispatchId)}` : "";
			return `${taskGlyph(task)} ${shortId(task.id)} ${task.status.padEnd(8)} ${task.title}${deps}${dispatch}`;
		})
		.join("\n");
}

export function runSummary(state: OrchestraState, run: Run): string {
	const tasks = listTasks(state, run.id);
	const dispatches = listDispatches(state, run.id);
	const usage = totalUsage(state, run.id);
	const running = dispatches.filter((d) => isLiveStatus(d.status)).length;
	return [
		`run ${run.id} "${run.name}" — ${run.status}`,
		run.goal ? `goal: ${run.goal}` : undefined,
		`tasks: ${tasks.length} (${tasks.filter((t) => t.status === "done").length} done) · workers: ${dispatches.length} (${running} active)`,
		`usage: ${usage.turns} turns · ↑${formatTokens(usage.input)} ↓${formatTokens(usage.output)} · ${formatCost(usage.cost)}`,
	]
		.filter(Boolean)
		.join("\n");
}
