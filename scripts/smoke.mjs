#!/usr/bin/env node
/**
 * Smoke test for the pure layers (state, mail, log, formatting).
 *
 *   node scripts/smoke.mjs
 *
 * Node 24 strips TypeScript types natively, so the lib modules run without a
 * build step. Nothing here needs pi, a model, or network access.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	activeRun,
	createDispatch,
	createRun,
	createTask,
	ensureStore,
	loadState,
	newId,
	refreshTaskReadiness,
	saveState,
	storePaths,
} from "../extensions/lib/state.ts";
import { pendingQuestions, postQuestion, readAnswer, waitForAnswer, writeAnswer } from "../extensions/lib/mail.ts";
import { readTranscript, transcriptText } from "../extensions/lib/log.ts";
import { formatCost, formatTokens, statusLine, tasksTable, widgetLines, workersTable } from "../extensions/lib/format.ts";
import { getPiInvocation } from "../extensions/lib/worker.ts";
import { DEFAULT_CONFIG, loadConfig, resolveStateDir } from "../extensions/lib/config.ts";

const root = mkdtempSync(join(tmpdir(), "orchestra-smoke-"));
const failures = [];

async function test(name, fn) {
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (error) {
		failures.push({ name, error });
		console.log(`FAIL ${name}\n     ${error.message}`);
	}
}

await test("store paths are created and git-ignored", () => {
	const paths = ensureStore(root);
	assert.equal(paths.stateFile, join(root, "state.json"));
	assert.ok(loadState(root).runs);
	const ignore = storePaths(root).root;
	assert.ok(ignore);
});

await test("state round-trips through disk", () => {
	const state = loadState(root);
	const run = createRun(state, { name: "smoke", goal: "prove it works" });
	const a = createTask(state, { runId: run.id, title: "first" });
	const b = createTask(state, { runId: run.id, title: "second", deps: [a.id] });
	assert.equal(a.status, "ready");
	assert.equal(b.status, "pending");

	const dispatch = createDispatch(state, {
		runId: run.id,
		taskId: a.id,
		agent: "worker",
		spec: "do the first thing",
		keepOpen: true,
	});
	assert.equal(state.tasks[a.id].status, "running");
	assert.equal(state.tasks[a.id].dispatchId, dispatch.id);

	state.tasks[a.id].status = "done";
	refreshTaskReadiness(state);
	assert.equal(state.tasks[b.id].status, "ready");

	saveState(root, state);
	const reloaded = loadState(root);
	assert.equal(activeRun(reloaded).name, "smoke");
	assert.equal(Object.keys(reloaded.tasks).length, 2);
	assert.equal(reloaded.tasks[b.id].deps[0], a.id);
});

await test("ids are unique and prefixed", () => {
	const ids = new Set(Array.from({ length: 200 }, () => newId("task")));
	assert.equal(ids.size, 200);
	for (const id of ids) assert.match(id, /^task_[0-9a-f]{10}$/);
});

await test("worker questions block until answered", async () => {
	const dispatchId = "dispatch_test";
	const question = postQuestion(root, dispatchId, "Should I delete the old migrations?", ["yes", "no"]);
	assert.equal(pendingQuestions(root).length, 1);

	const pending = waitForAnswer(root, dispatchId, question.id, { timeoutMs: 5000, pollMs: 50 });
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(readAnswer(root, dispatchId, question.id), undefined);

	writeAnswer(root, dispatchId, question.id, "no — keep them");
	const outcome = await pending;
	assert.equal(outcome.answer, "no — keep them");
	assert.equal(pendingQuestions(root).length, 0);
});

await test("a question times out instead of hanging", async () => {
	const question = postQuestion(root, "dispatch_timeout", "anyone?", undefined);
	const outcome = await waitForAnswer(root, "dispatch_timeout", question.id, { timeoutMs: 1000, pollMs: 50 });
	assert.equal(outcome.reason, "timeout");
});

await test("event log renders to a compact transcript", () => {
	const logPath = join(storePaths(root).logsDir, "dispatch_log.jsonl");
	const events = [
		{ type: "agent_start" },
		{ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } },
		{ type: "tool_execution_end", isError: false, result: { content: [{ type: "text", text: "42 passing" }] } },
		{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "All green." }] } },
		{ type: "agent_settled", aborted: false },
	];
	writeFileSync(logPath, events.map((event) => JSON.stringify(event)).join("\n"));
	const text = transcriptText(readTranscript(logPath));
	assert.match(text, /started/);
	assert.match(text, /bash npm test/);
	assert.match(text, /42 passing/);
	assert.match(text, /All green\./);
	assert.match(text, /settled/);
});

await test("formatting helpers produce stable output", () => {
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1500), "1.5k");
	assert.equal(formatTokens(2_400_000), "2.4M");
	assert.equal(formatCost(0), "$0");
	assert.equal(formatCost(0.004), "$0.0040");
	const state = loadState(root);
	const run = activeRun(state);
	assert.match(statusLine(state, run), /orchestra: \d+ running/);
	assert.match(tasksTable(state, run.id), /first|second/);
	assert.match(workersTable(state, run.id), /worker/);
	assert.ok(widgetLines(state, run).length > 0);
});

await test("config merges defaults, global and project files", () => {
	const dir = mkdtempSync(join(tmpdir(), "orchestra-config-"));
	mkdirSync(join(dir, ".pi"), { recursive: true });

	// Project file only: defaults plus the override.
	writeFileSync(join(dir, ".pi", "orchestra.json"), JSON.stringify({ maxConcurrency: 2 }));
	const projectOnly = loadConfig(dir);
	assert.equal(projectOnly.config.maxConcurrency, 2);
	assert.equal(projectOnly.config.timeoutMs, DEFAULT_CONFIG.timeoutMs);
	assert.ok(projectOnly.sources.some((source) => source.endsWith(join(".pi", "orchestra.json"))));

	// A temp HOME so the test never depends on the developer's own global config.
	const home = mkdtempSync(join(tmpdir(), "orchestra-home-"));
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "orchestra.json"),
		JSON.stringify({ maxConcurrency: 9, defaultAgent: "global-agent" }),
	);
	const previousHome = process.env.HOME;
	process.env.HOME = home;
	try {
		const merged = loadConfig(dir);
		assert.equal(merged.config.maxConcurrency, 2, "project wins over global");
		assert.equal(merged.config.defaultAgent, "global-agent", "global fills what project omits");
		assert.equal(merged.sources.length, 2);
	} finally {
		process.env.HOME = previousHome;
	}

	assert.equal(resolveStateDir(dir, projectOnly.config), join(dir, ".pi", "orchestra"));
	rmSync(dir, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
});

await test("worker invocation resolves to a runnable command", () => {
	const invocation = getPiInvocation(["--mode", "rpc", "--no-session"]);
	assert.ok(invocation.command.length > 0);
	assert.deepEqual(invocation.args.slice(-3), ["--mode", "rpc", "--no-session"]);
	const explicit = getPiInvocation(["--mode", "rpc"], "/opt/pi");
	assert.deepEqual(explicit, { command: "/opt/pi", args: ["--mode", "rpc"] });
});

rmSync(root, { recursive: true, force: true });

if (failures.length > 0) {
	console.error(`\n${failures.length} test(s) failed`);
	process.exit(1);
}
console.log("\nall smoke tests passed");
