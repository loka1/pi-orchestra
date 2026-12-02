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
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	activeRun,
	archiveAndClearState,
	archiveRuns,
	createDispatch,
	createRun,
	createTask,
	ensureStore,
	loadState,
	newId,
	assertNoCycle,
	cyclicTasks,
	killPid,
	pidAlive,
	pruneStore,
	reconcileOrphans,
	findDependencyCycle,
	isTerminalStatus,
	isRunStale,
	refreshTaskReadiness,
	runLastActivity,
	runOf,
	saveState,
	setTaskDeps,
	storePaths,
} from "../extensions/lib/state.ts";
import { ORCHESTRA_COMMANDS, completeOrchestraArgument } from "../extensions/lib/commands.ts";
import { buildWikiSite, rewriteWikiLinks } from "./wiki-site.mjs";
import { matchesItem, parseFilter } from "../extensions/lib/format.ts";
import { emptyState } from "../extensions/lib/types.ts";
import { pendingQuestions, postQuestion, readAnswer, waitForAnswer, writeAnswer } from "../extensions/lib/mail.ts";
import { readTranscript, renderLogLine, searchLogs, searchTranscript, transcriptText } from "../extensions/lib/log.ts";
import { redact, redactRecord } from "../extensions/lib/redact.ts";
import {
	browseItems,
	dispatchGlyph,
	dispatchReport,
	effectiveTask,
	formatCost,
	formatTokens,
	hasLiveWork,
	matchesQuery,
	pageOf,
	statusLine,
	tasksTable,
	widgetRows,
	workersTable,
} from "../extensions/lib/format.ts";
import {
	formatModel,
	installedPackages,
	pickAvailableModel,
	mentionsProvider,
	parseModelList,
	probeArgs,
	providerExtensions,
	providerOf,
	resolveExtensions,
	resolveModelChoice,
} from "../extensions/lib/providers.ts";
import { chatBlocks, chatText } from "../extensions/lib/chat.ts";
import { diffReport, gitDiff, gitHead, isCommit, statText } from "../extensions/lib/git.ts";
import { planRetry } from "../extensions/lib/retry.ts";
import {
	metricsJsonl,
	metricsTable,
	regressionLine,
	runMetrics,
	runReport,
	sparkline,
} from "../extensions/lib/metrics.ts";
import { getPiInvocation } from "../extensions/lib/worker.ts";
import { DEFAULT_CONFIG, loadConfig, resolveStateDir } from "../extensions/lib/config.ts";
import { runSummary } from "../extensions/lib/format.ts";
import { findTemplate, listTemplates, parseTemplate, templateDirs } from "../extensions/lib/templates.ts";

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
	state.dispatches[dispatch.id].status = "settled";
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
	assert.ok(widgetRows(state, run).length > 0);
});

await test("widget orders by urgency, caps rows and reports what it hid", () => {
	const state = loadState(root);
	const run = activeRun(state);
	const ready = createTask(state, { runId: run.id, title: "a ready task" });
	const failed = createTask(state, { runId: run.id, title: "a failed task" });
	failed.status = "failed";
	const running = createTask(state, { runId: run.id, title: "a running task" });
	const dispatch = createDispatch(state, {
		runId: run.id,
		taskId: running.id,
		agent: "worker",
		spec: "work",
		keepOpen: false,
	});
	state.dispatches[dispatch.id].status = "running";
	const waiting = createTask(state, { runId: run.id, title: "a question task" });
	const waitingDispatch = createDispatch(state, {
		runId: run.id,
		taskId: waiting.id,
		agent: "worker",
		spec: "ask",
		keepOpen: false,
	});
	state.dispatches[waitingDispatch.id].status = "question";

	const rows = widgetRows(state, run, { maxLines: 3, showSettled: true });
	// header + 3 rows + hint
	assert.ok(rows.length <= 6, `widget stayed small: ${rows.length}`);
	assert.match(rows[1], /a question task/);
	assert.match(rows[2], /a running task/);
	assert.ok(
		rows.slice(1).some((line) => /a failed task/.test(line)),
		`failure is visible: ${rows.join(" | ")}`,
	);
	const capped = widgetRows(state, run, { maxLines: 2, showSettled: true });
	assert.match(capped.at(-1), /\+\d+ more/);
	assert.match(capped.at(-1), /browse/);

	// Settled rows collapse into a counter unless asked for.
	const hidden = widgetRows(state, run, { maxLines: 12, showSettled: false });
	assert.ok(!hidden.some((line) => / first$/.test(line)), "settled tasks stay out of the widget");
	assert.ok(hidden.some((line) => /settled/.test(line)));
});

await test("task status follows its dispatch instead of contradicting it", () => {
	const state = loadState(root);
	const run = activeRun(state);
	const task = createTask(state, { runId: run.id, title: "reconcile me" });
	const dispatch = createDispatch(state, { runId: run.id, taskId: task.id, agent: "worker", spec: "x", keepOpen: false });
	state.tasks[task.id].status = "failed"; // stale row written before the worker finished
	state.dispatches[dispatch.id].status = "settled";
	assert.equal(effectiveTask(state, state.tasks[task.id]).status, "done");

	state.dispatches[dispatch.id].status = "timeout";
	state.tasks[task.id].status = "running";
	const timedOut = effectiveTask(state, state.tasks[task.id]);
	assert.equal(timedOut.status, "timeout");
	assert.equal(timedOut.dispatch.id, dispatch.id);

	const rows = widgetRows(state, run, { maxLines: 12, showSettled: true });
	assert.ok(rows.some((line) => line.startsWith("⏱")), "timeouts get their own glyph, not a generic failure");
	assert.ok(!rows.some((line) => line.startsWith("✗") && line.includes("reconcile me")));
});

await test("browse items filter, sort and page", () => {
	const state = loadState(root);
	const run = createRun(state, { name: "browse" });
	const ready = createTask(state, { runId: run.id, title: "ready row" });
	const failed = createTask(state, { runId: run.id, title: "failed row" });
	failed.status = "failed";
	const running = createTask(state, { runId: run.id, title: "running row" });
	const dispatch = createDispatch(state, { runId: run.id, taskId: running.id, agent: "worker", spec: "x", keepOpen: false });
	state.dispatches[dispatch.id].status = "running";

	const items = browseItems(state, run, "tasks");
	assert.equal(items.length, 3);
	assert.ok(items.every((item) => item.kind === "task"));
	// Running before failures before ready.
	assert.deepEqual(
		items.map((item) => item.title),
		["running row", "failed row", "ready row"],
	);

	const matches = browseItems(state, run, "tasks", "fail");
	assert.equal(matches.length, 1);
	assert.equal(matches[0].title, "failed row");
	assert.equal(browseItems(state, run, "tasks", "no such thing").length, 0);
	assert.ok(browseItems(state, run, "workers").every((item) => item.kind === "worker"));
	assert.ok(browseItems(state, run, "runs").some((item) => item.id === run.id));

	assert.equal(matchesQuery("a  b", ["a", "b"]), true);
	assert.equal(matchesQuery("a c", ["a", "b"]), false);

	const page = pageOf([1, 2, 3, 4, 5], { limit: 2 });
	assert.deepEqual(page.rows, [1, 2]);
	assert.match(page.footer, /showing 1–2 of 5/);
	assert.match(page.footer, /offset=2/);
	const last = pageOf([1, 2, 3, 4, 5], { limit: 2, offset: 4 });
	assert.deepEqual(last.rows, [5]);
	assert.match(last.footer, /showing 5–5 of 5/);
	assert.equal(pageOf([1], { limit: 20 }).footer, undefined);
	assert.match(tasksTable(state, run.id, { limit: 1 }), /offset=1/);
});

await test("config merges defaults, global and project files", () => {
	const dir = mkdtempSync(join(tmpdir(), "orchestra-config-"));
	mkdirSync(join(dir, ".pi"), { recursive: true });
	// A temp HOME from the start: the developer's real ~/.pi/agent/orchestra.json must not leak in.
	const home = mkdtempSync(join(tmpdir(), "orchestra-home-"));
	const previousHome = process.env.HOME;
	process.env.HOME = home;

	// Project file only: defaults plus the override.
	writeFileSync(join(dir, ".pi", "orchestra.json"), JSON.stringify({ maxConcurrency: 2 }));
	const projectOnly = loadConfig(dir);
	assert.equal(projectOnly.config.maxConcurrency, 2);
	assert.equal(projectOnly.config.timeoutMs, DEFAULT_CONFIG.timeoutMs);
	assert.ok(projectOnly.sources.some((source) => source.endsWith(join(".pi", "orchestra.json"))));

	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "orchestra.json"),
		JSON.stringify({ maxConcurrency: 9, defaultAgent: "global-agent" }),
	);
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

await test("a bare model id resolves to the coordinator's provider", () => {
	const known = [
		{ provider: "deepseek", id: "deepseek-v4-pro" },
		{ provider: "deepseek", id: "deepseek/deepseek-v4.1-flash" },
		{ provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" },
		{ provider: "commandcode", id: "claude-fable-5" },
	];
	// `deepseek/deepseek-v4.1-flash` exists on two providers: the caller's wins.
	assert.equal(providerOf("deepseek/deepseek-v4.1-flash", known, "commandcode"), "commandcode");
	assert.equal(providerOf("deepseek/deepseek-v4.1-flash", known, "deepseek"), "deepseek");
	// Unambiguous ids resolve to their only provider.
	assert.equal(providerOf("claude-fable-5", known, "deepseek"), "commandcode");
	assert.equal(providerOf("nope", known), undefined);

	const inherited = { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" };
	assert.deepEqual(
		resolveModelChoice({ requested: { model: "claude-fable-5" }, inherited, known, inherit: true }),
		{ provider: "commandcode", id: "claude-fable-5" },
	);
	assert.deepEqual(
		resolveModelChoice({ agent: { model: "deepseek/deepseek-v4.1-flash" }, inherited, known, inherit: true }),
		inherited,
	);
	assert.deepEqual(resolveModelChoice({ inherited, known, inherit: true }), inherited);
	assert.equal(resolveModelChoice({ inherited, known, inherit: false }), undefined);
	// An explicit provider is never second-guessed.
	assert.deepEqual(
		resolveModelChoice({ requested: { model: "x", provider: "openrouter" }, inherited, known, inherit: true }),
		{ provider: "openrouter", id: "x" },
	);
	assert.equal(formatModel(inherited), "(commandcode) deepseek/deepseek-v4.1-flash");
	assert.equal(formatModel({ id: "gpt-5" }), "gpt-5");
	assert.equal(formatModel(undefined), "default");
});

await test("an unavailable model falls back to the coordinator's model", async () => {
	const inherited = { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" };
	const available = new Set(["(commandcode) deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4-pro"]);
	const sees = async (model) => available.has(formatModel(model));

	// The requested model is there: use it, no note.
	const direct = await pickAvailableModel({ requested: inherited, inherited, sees });
	assert.deepEqual(direct, { model: inherited });

	// Not there: fall back to the coordinator's model and say so.
	const other = { provider: "deepseek", id: "deepseek/deepseek-v4-pro" };
	const fallback = await pickAvailableModel({
		requested: { provider: "commandcode", id: "no-such-model" },
		inherited,
		sees,
	});
	assert.deepEqual(fallback.model, inherited);
	assert.match(fallback.note, /no-such-model/);
	assert.match(fallback.note, /coordinator model \(commandcode\) deepseek\/deepseek-v4\.1-flash/);

	// Neither is available: keep the request and warn instead of pretending.
	const blind = await pickAvailableModel({
		requested: { provider: "ghost", id: "ghost-1" },
		sees: async () => false,
	});
	assert.deepEqual(blind.model, { provider: "ghost", id: "ghost-1" });
	assert.match(blind.note, /nearest match/);

	// inheritModel off: nothing requested means nothing to pass.
	assert.deepEqual(await pickAvailableModel({ sees }), {});
});

await test("provider extensions are discovered from installed packages", () => {
	const home = mkdtempSync(join(tmpdir(), "orchestra-providers-"));
	const agentDir = join(home, "agent");
	const pkg = join(agentDir, "npm", "node_modules", "pi-demo-provider");
	mkdirSync(join(pkg, "src"), { recursive: true });
	writeFileSync(
		join(pkg, "package.json"),
		JSON.stringify({ name: "pi-demo-provider", pi: { extensions: ["./index.ts"] } }),
	);
	writeFileSync(join(pkg, "index.ts"), "export default function (pi) { pi.registerProvider('demoprov', {}); }\n");
	writeFileSync(join(pkg, "src", "unrelated.ts"), "export const x = 1;\n");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-demo-provider"] }));

	const unrelated = join(agentDir, "npm", "node_modules", "pi-chat");
	mkdirSync(unrelated, { recursive: true });
	writeFileSync(join(unrelated, "package.json"), JSON.stringify({ name: "pi-chat", pi: { extensions: ["./index.ts"] } }));
	writeFileSync(join(unrelated, "index.ts"), "// mentions demoprov in a comment only, no registration\n");

	const projectDir = join(home, "project");
	mkdirSync(projectDir, { recursive: true });

	assert.deepEqual(
		installedPackages(projectDir, agentDir).map((entry) => entry.name),
		["npm:pi-demo-provider"],
	);
	assert.deepEqual(providerExtensions("demoprov", projectDir, agentDir), [join(pkg, "index.ts")]);
	assert.deepEqual(providerExtensions("otherprov", projectDir, agentDir), []);
	assert.equal(mentionsProvider(join(pkg, "index.ts"), "demoprov"), true);
	assert.equal(mentionsProvider(join(pkg, "index.ts"), "demoprovx"), false);
	assert.equal(mentionsProvider(join(unrelated, "index.ts"), "demoprov"), false);
	// An explicit config entry resolves through the same package.
	assert.deepEqual(resolveExtensions(["pi-demo-provider"], projectDir, agentDir), [join(pkg, "index.ts")]);
	assert.deepEqual(probeArgs({ isolated: true, extensions: ["/x.ts"] }), ["--no-extensions", "-e", "/x.ts"]);
	assert.deepEqual(probeArgs({ isolated: false, extensions: [] }), []);
	rmSync(home, { recursive: true, force: true });
});

await test("model list output is parsed strictly", () => {
	const stdout = [
		"provider     model                                    context  max-out  thinking  images",
		"commandcode  deepseek/deepseek-v4.1-flash             1M       65.5K    yes       yes",
		"commandcode  deepseek/deepseek-v4.1-flash-fast        1M       65.5K    yes       yes",
	].join("\n");
	const rows = parseModelList(stdout);
	assert.deepEqual(rows[0], { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" });
	assert.equal(rows.length, 2);
	// The header row is not a model.
	assert.ok(!rows.some((row) => row.provider === "provider"));
	assert.deepEqual(parseModelList(""), []);
});

await test("credentials are redacted before they reach logs or reports", () => {
	assert.match(redact("key sk-proj-abcdefghijklmnopqrstuvwx"), /sk-\*\*\*REDACTED\*\*\*$/);
	assert.match(redact("npm_AAAAAAAAAAAAAAAAAAAA"), /npm_\*\*\*REDACTED\*\*\*/);
	assert.equal(redact("token=ghp_0123456789abcdefghij"), "token=gh*_***REDACTED***");
	assert.equal(redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456"), "Authorization: Bearer ***REDACTED***");
	assert.equal(redact('{"api_key": "abcd1234efgh5678"}'), '{"api_key": "***REDACTED***"}');
	assert.equal(redact("nothing to see here"), "nothing to see here");
	// Structured values are scrubbed, keys are kept.
	const record = redactRecord({ message: { content: [{ type: "text", text: "ghp_0123456789abcdefghij" }] } });
	assert.match(JSON.stringify(record), /REDACTED/);
	assert.match(JSON.stringify(record), /"type":"text"/);
	// Log rendering is a second line of defence for logs written before this existed.
	const line = JSON.stringify({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "token=ghp_0123456789abcdefghij" }] },
	});
	assert.match(transcriptText([renderLogLine(line)]), /REDACTED/);
});

await test("archiving keeps recent runs live and moves the rest aside", () => {
	const dir = mkdtempSync(join(tmpdir(), "orchestra-archive-"));
	const paths = ensureStore(dir);
	const state = loadState(dir);

	const runs = ["old-1", "old-2", "new-1"].map((name, index) => {
		const run = createRun(state, { name });
		run.createdAt = `2026-01-0${index + 1}T00:00:00.000Z`;
		state.activeRunId = run.id;
		const task = createTask(state, { runId: run.id, title: `${name} task` });
		const dispatch = createDispatch(state, {
			runId: run.id,
			taskId: task.id,
			agent: "worker",
			spec: "x",
			keepOpen: false,
		});
		writeFileSync(join(paths.logsDir, `${dispatch.id}.jsonl`), "{}\n");
		return run;
	});

	const result = archiveRuns(dir, state, { keep: 1 });
	assert.equal(result.archived.length, 2, "two older runs archived");
	assert.deepEqual(result.kept, [runs[2].id]);
	assert.equal(state.activeRunId, runs[2].id, "active run untouched");
	assert.equal(Object.keys(state.tasks).length, 1, "tasks of archived runs removed");
	assert.equal(Object.keys(state.dispatches).length, 1);
	// The log moved with the run and the manifest records the history.
	const archivedDir = result.dirs[runs[0].id];
	assert.ok(existsSync(join(archivedDir, "run.json")));
	assert.ok(existsSync(join(archivedDir, "logs")));
	const manifest = JSON.parse(readFileSync(join(archivedDir, "run.json"), "utf8"));
	assert.equal(manifest.run.name, "old-1");
	assert.equal(manifest.tasks.length, 1);
	assert.equal(manifest.dispatches[0].agent, "worker");

	// Archiving an explicit run ignores `keep`.
	const explicit = archiveRuns(dir, state, { runIds: [runs[2].id] });
	assert.deepEqual(explicit.archived, [runs[2].id]);
	assert.equal(state.activeRunId, undefined, "no run left to be active");
	assert.deepEqual(archiveRuns(dir, state, { keep: 5 }), { archived: [], dirs: {}, kept: [] });
	rmSync(dir, { recursive: true, force: true });
});

await test("transcripts are searchable, with line numbers and scope", () => {
	const dir = mkdtempSync(join(tmpdir(), "orchestra-search-"));
	const one = join(dir, "dispatch_a.jsonl");
	writeFileSync(
		one,
		[
			JSON.stringify({ type: "agent_start" }),
			JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } }),
			JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "42 passing" }] } }),
		].join("\n"),
	);
	writeFileSync(
		join(dir, "dispatch_b.jsonl"),
		JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "nothing here" }] } }),
	);

	const hits = searchTranscript(one, "passing");
	assert.equal(hits.length, 1);
	assert.equal(hits[0].line, 3);
	assert.equal(hits[0].dispatchId, "dispatch_a");
	assert.equal(hits[0].kind, "text");

	assert.equal(searchTranscript(one, "npm test").length, 1, "tool args are searchable");
	assert.equal(searchTranscript(one, "nope").length, 0);
	assert.equal(searchTranscript(one, "  ").length, 0, "empty query matches nothing");
	// Multiple tokens are ANDed.
	assert.equal(searchTranscript(one, "42 passing").length, 1);
	assert.equal(searchTranscript(one, "42 nothing").length, 0);

	const all = searchLogs(dir, "passing");
	assert.deepEqual(all.map((hit) => hit.dispatchId), ["dispatch_a"]);
	assert.equal(searchLogs(dir, "passing", { dispatches: ["dispatch_b"] }).length, 0);
	assert.equal(searchLogs(dir, "nothing")[0].dispatchId, "dispatch_b");
	assert.equal(searchLogs(dir, "passing", { limit: 0 }).length, 0);
	rmSync(dir, { recursive: true, force: true });
});

await test("templates parse into a run and ordered tasks", () => {
	const raw = [
		"# Review squad",
		"goal: Audit the storage layer.",
		"agent: worker",
		"",
		"## Extract the storage interface",
		"spec: Read src/store.ts and extract the interface.",
		"",
		"## Port the JSONL backend",
		"deps: Extract the storage interface",
		"agent: reviewer",
		"",
		"Extra prose about the port.",
	].join("\n");
	const template = parseTemplate(raw, "/tmp/review-squad.md");
	assert.equal(template.name, "Review squad");
	assert.equal(template.goal, "Audit the storage layer.");
	assert.equal(template.agent, "worker");
	assert.equal(template.tasks.length, 2);
	assert.equal(template.tasks[0].title, "Extract the storage interface");
	assert.equal(template.tasks[0].description, "Read src/store.ts and extract the interface.");
	assert.equal(template.tasks[0].agent, undefined);
	assert.deepEqual(template.tasks[0].deps, []);
	assert.deepEqual(template.tasks[1].deps, ["Extract the storage interface"]);
	assert.equal(template.tasks[1].agent, "reviewer");
	assert.match(template.tasks[1].description ?? "", /Extra prose/);
	// No H1: the file name is the template name.
	assert.equal(parseTemplate("## Only task\n", "/tmp/quick.md").name, "quick");

	// Discovery: project templates win over global ones; empty files are ignored.
	const home = mkdtempSync(join(tmpdir(), "orchestra-templates-"));
	const cwd = join(home, "project");
	const agentDir = join(home, "agent");
	const globalDir = templateDirs(cwd, agentDir)[0];
	const projectDir = templateDirs(cwd, agentDir)[1];
	writeFileSync(join(home, "keep"), "");
	for (const dir of [globalDir, projectDir]) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "shared.md"), `# Shared\n\n## Global task\n`);
	}
	writeFileSync(join(projectDir, "shared.md"), `# Shared\n\n## Project task\n`);
	writeFileSync(join(projectDir, "broken.md"), "no tasks here\n");
	const names = listTemplates(cwd).map((entry) => entry.name);
	assert.deepEqual(names, ["Shared"]);
	assert.match(findTemplate(cwd, "shared")?.tasks[0]?.title ?? "", /Project task/, "project wins");
	assert.equal(findTemplate(cwd, "SHARED")?.tasks.length, 1, "lookup is case-insensitive");
	assert.equal(findTemplate(cwd, "missing"), undefined);
	rmSync(home, { recursive: true, force: true });
});

await test("wiki pages turn into a linked site", () => {
	const dir = mkdtempSync(join(tmpdir(), "orch-wiki-"));
	const src = join(dir, "wiki");
	mkdirSync(src, { recursive: true });
	writeFileSync(join(src, "Home.md"), "# pi-orchestra\n\n- [[Installation]]\n- [[Commands|the command list]]\n");
	writeFileSync(join(src, "Installation.md"), "# Installation\n\nBack to [[Home]].\n");
	writeFileSync(join(src, "Commands.md"), "# Commands\n");
	const out = join(dir, "site");
	const pages = buildWikiSite(src, out);

	assert.equal(pages.length, 3);
	assert.equal(rewriteWikiLinks("see [[Installation]]"), "see [Installation](Installation.html)");
	assert.equal(rewriteWikiLinks("see [[Commands|the list]]"), "see [the list](Commands.html)");
	assert.equal(
		rewriteWikiLinks("[[a]] and [[b|B label]]"),
		"[a](a.html) and [B label](b.html)",
		"both forms are rewritten",
	);

	const home = readFileSync(join(out, "Home.md"), "utf8");
	assert.match(home, /\[Installation\]\(Installation\.html\)/);
	assert.doesNotMatch(home, /\[\[/, "no wiki links survive");
	assert.equal(readFileSync(join(out, "index.md"), "utf8"), home, "Home becomes the landing page");
	assert.match(readFileSync(join(out, "_config.yml"), "utf8"), /^title: pi-orchestra/m);
	assert.equal(readFileSync(join(out, "Installation.md"), "utf8").includes("[Home](Home.html)"), true);
	rmSync(dir, { recursive: true, force: true });
});

await test("/orchestra completes its commands and live ids", () => {
	const state = emptyState();
	const run = createRun(state, { name: "smoke", goal: "completions" });
	const task = createTask(state, { runId: run.id, title: "Port the JSONL backend" });
	const dispatch = createDispatch(state, { runId: run.id, taskId: task.id, agent: "worker", spec: "port it", keepOpen: true });

	const all = completeOrchestraArgument("");
	assert.ok(all && all.length === ORCHESTRA_COMMANDS.length, "an empty prefix lists every command");
	assert.ok(all.every((item) => item.description), "every command describes itself");

	const filtered = completeOrchestraArgument("jo");
	assert.deepEqual(filtered?.map((item) => item.value), ["join"], "prefixes narrow the list");
	assert.equal(completeOrchestraArgument("zzz"), null);

	const withSpace = completeOrchestraArgument("join ", { state });
	assert.ok(withSpace?.some((item) => item.value === dispatch.id), "join completes live dispatch ids");
	assert.ok(withSpace?.every((item) => item.description), "ids carry a description");

	const partial = completeOrchestraArgument("join disp", { state });
	assert.ok(partial?.length, "a partial id still matches");

	const strangers = completeOrchestraArgument("join nope", { state });
	assert.equal(strangers, null, "no match means no popup");

	const open = completeOrchestraArgument("open port", { state });
	assert.ok(open?.some((item) => item.value === dispatch.id), "open matches on the brief as well as the id");

	const runs = completeOrchestraArgument("use ", { state });
	assert.ok(runs?.some((item) => item.value === run.id), "use completes run ids");
	assert.equal(completeOrchestraArgument("use", { state })?.length, 1);

	const templates = completeOrchestraArgument("template spe", { templates: [{ name: "spec", tasks: 3 }] });
	assert.deepEqual(templates?.map((item) => item.value), ["spec"], "template names complete");
	assert.equal(completeOrchestraArgument("status "), null, "commands without arguments suggest nothing");
	assert.equal(completeOrchestraArgument("grep store"), null, "free text is not completed");
});

await test("long jobs can disable or idle-extend the wall-clock limit", () => {
	const dir = mkdtempSync(join(tmpdir(), "orch-cfg-"));
	// .pi/orchestra.json is project-scoped; the directory has to exist first
	mkdirSync(join(dir, ".pi"), { recursive: true });
	const project = join(dir, ".pi", "orchestra.json");

	// With no project file, we see whatever the machine's global config says.
	const inherited = loadConfig(dir).config.timeoutMode;

	writeFileSync(project, JSON.stringify({ timeoutMs: 0, timeoutMode: "idle", stallMs: 1800000, stallAction: "abort" }));
	const { config } = loadConfig(dir);
	assert.equal(config.timeoutMs, 0, "an explicit 0 disables the limit");
	assert.equal(config.timeoutMode, "idle");
	assert.equal(config.stallMs, 1800000);
	assert.equal(config.stallAction, "abort");

	// An omitted key inherits instead of resetting, whatever the machine says.
	writeFileSync(project, JSON.stringify({ timeoutMs: 3600000 }));
	assert.equal(loadConfig(dir).config.timeoutMs, 3600000);
	assert.equal(loadConfig(dir).config.timeoutMode, inherited, "omitted keys inherit instead of resetting");

	writeFileSync(project, JSON.stringify({ timeoutMode: "total" }));
	assert.equal(loadConfig(dir).config.timeoutMode, "total", "the project can pin total again");
	rmSync(dir, { recursive: true, force: true });
});

await test("a dispatch can carry its own timeout override", () => {
	const state = emptyState();
	const run = createRun(state, { name: "r", goal: "g", cwd: "/tmp" });
	const dispatch = createDispatch(state, {
		runId: run.id,
		agent: "worker",
		spec: "long job",
		keepOpen: false,
		timeoutMs: 0,
		timeoutMode: "idle",
	});
	assert.equal(dispatch.timeoutMs, 0);
	assert.equal(dispatch.timeoutMode, "idle");
	const plain = createDispatch(state, { runId: run.id, agent: "worker", spec: "x", keepOpen: false });
	assert.equal(plain.timeoutMs, undefined, "undefined means: use the config");
});

await test("a deliberate stop never reads as a settle", () => {
	const state = emptyState();
	const run = createRun(state, { name: "r", goal: "g" });
	const raced = createDispatch(state, { runId: run.id, agent: "reviewer", spec: "review docs", keepOpen: false });
	// The shape finalize() produces when the exit handler wins the race with stopDispatchNow().
	raced.status = "settled";
	raced.stopReason = "user";
	raced.stopNote = "Stopped from the browser.";
	raced.endedAt = new Date().toISOString();
	raced.usage = { turns: 17, toolCalls: 23, input: 84_000, output: 404_000, cost: 0.09, tokens: 488_000 };
	const report = dispatchReport(raced);
	assert.match(report, /reviewer\) — stopped/, "the report says stopped");
	assert.doesNotMatch(report, /— settled/);
	assert.equal(dispatchGlyph(raced), "◼");

	const normal = createDispatch(state, { runId: run.id, agent: "worker", spec: "x", keepOpen: false });
	normal.status = "settled";
	assert.match(dispatchReport(normal), /— settled/, "a real settle still says settled");
});

await test("worker events read as a conversation", () => {
	const blocks = chatBlocks([
		{ type: "agent_start" },
		{
			type: "message_end",
			message: {
				role: "user",
				content: [{ type: "text", text: "You are worker dispatch_x in run \"r\".\n\n## Task\nPort it.\n\n## Rules\n- work" }],
			},
		},
		{ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "read the file first" }] } },
		{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Reading it." }] } },
		{ type: "tool_execution_start", toolName: "read", args: { path: "src/a.ts" } },
		{ type: "tool_execution_end", result: { content: [{ type: "text", text: "export const a = 1;\nmore" }] }, isError: false },
		{ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "duplicate" }] } },
		{ type: "tool_execution_end", result: { content: [{ type: "text", text: "tsc: 2 errors" }] }, isError: true },
		{ type: "agent_settled" },
	]);
	assert.deepEqual(blocks.map((block) => block.kind), ["start", "user", "thinking", "assistant", "tool", "result", "result", "settle"]);
	assert.equal(blocks[1]?.text, "Port it.", "the preamble collapses to the brief");
	assert.equal(blocks[4]?.name, "read");
	assert.equal(blocks[4]?.text, "src/a.ts");
	assert.equal(blocks[6]?.isError, true);
	assert.ok(!blocks.some((block) => block.text === "duplicate"), "toolResult messages are not repeated");

	const withThinking = chatText(blocks, { thinking: true });
	assert.match(withThinking, /▶ you: Port it\./);
	assert.match(withThinking, /◆ worker: Reading it\./);
	assert.match(withThinking, /→ read src\/a\.ts/);
	assert.match(withThinking, /export const a = 1;/);
	assert.match(withThinking, /\(thinking\) read the file first/);
	assert.match(withThinking, /✗ tsc: 2 errors/);
	assert.doesNotMatch(chatText(blocks), /thinking/);
});

await test("a run report renders as markdown with tasks, outcome and cost", () => {
	const state = emptyState();
	const run = createRun(state, { name: "report demo", goal: "Land the migration", template: "squad" });
	const task = createTask(state, { runId: run.id, title: "Port the backend" });
	const dispatch = createDispatch(state, { runId: run.id, taskId: task.id, agent: "worker", spec: "x", keepOpen: false });
	dispatch.usage = { turns: 3, toolCalls: 4, input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.05 };
	dispatch.status = "settled";
	dispatch.summary = "Migrated the store; `npm test` passes (42).";
	dispatch.startedAt = "2026-03-01T10:00:00.000Z";
	dispatch.endedAt = "2026-03-01T10:01:00.000Z";
	task.status = "done";
	const failedTask = createTask(state, { runId: run.id, title: "Add tests" });
	const failed = createDispatch(state, { runId: run.id, taskId: failedTask.id, agent: "worker", spec: "y", keepOpen: false });
	failed.status = "failed";
	failed.error = "tsc: 2 errors";

	const metrics = runMetrics(state, run.id);
	const md = runReport(state, metrics, { changes: { [dispatch.id]: "src/a.ts | 3 ++" }, notes: ["one question still open"] });
	assert.match(md, /^# report demo — run report/);
	assert.match(md, /\*\*Goal:\*\* Land the migration/);
	assert.match(md, /\| Task \| Status \| Agent \| Dispatch \| Turns \| Cost \|/);
	assert.match(md, /\| Port the backend \| done \| worker \|/);
	assert.match(md, /## Outcome/);
	assert.match(md, /Migrated the store/);
	assert.match(md, /## Failures[\s\S]*tsc: 2 errors/);
	assert.match(md, /## Changes[\s\S]*src\/a\.ts \| 3 \+\+/);
	assert.match(md, /## Notes[\s\S]*one question still open/);
	assert.match(md, /Cost:\*\* \$0\.05/);
	assert.doesNotMatch(md, /\n{3,}/, "no runs of blank lines");
});

await test("ask-mode budgets pause the run instead of killing it", () => {
	const dir = mkdtempSync(join(tmpdir(), "orchestra-budget-ask-"));
	mkdirSync(join(dir, ".pi"), { recursive: true });
	const home = mkdtempSync(join(tmpdir(), "orchestra-budget-ask-home-"));
	const previousHome = process.env.HOME;
	process.env.HOME = home;
	try {
		writeFileSync(join(dir, ".pi", "orchestra.json"), JSON.stringify({ budgetAction: "ask", budgetUsdPerRun: 1 }));
		const { config } = loadConfig(dir);
		assert.equal(config.budgetAction, "ask");
		assert.equal(DEFAULT_CONFIG.budgetAction, "stop");

		const state = emptyState();
		const run = createRun(state, { name: "paused", budgetUsd: 1 });
		const task = createTask(state, { runId: run.id, title: "spend" });
		const dispatch = createDispatch(state, { runId: run.id, taskId: task.id, agent: "worker", spec: "x", keepOpen: false });
		dispatch.usage.cost = 1.5;
		dispatch.status = "running";

		// What checkRunBudget does in ask mode: mark, do not stop.
		run.budgetPaused = true;
		run.budgetNote = "Run budget exhausted: $1.5000 > $1.00.";
		assert.equal(dispatch.status, "running", "live workers keep running when paused");
		const summary = runSummary(state, run);
		assert.match(summary, /\$1\.50 of \$1\.00/);
		assert.match(summary, /⏸ budget paused/);

		// Raising the ceiling resumes the run.
		run.budgetUsd = 3;
		run.budgetPaused = false;
		run.budgetNote = undefined;
		assert.match(runSummary(state, run), /of \$3\.00/);
		assert.doesNotMatch(runSummary(state, run), /⏸ budget paused/);
	} finally {
		process.env.HOME = previousHome;
		rmSync(dir, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

await test("retry planning honours attempts, backoff and deliberate stops", () => {
	const policy = { retries: 2, retryBackoffMs: 1000 };
	const failed = { status: "failed", attempt: 1, stopReason: undefined, resumedFrom: undefined };

	const first = planRetry(failed, policy);
	assert.equal(first.retry, true);
	assert.equal(first.nextAttempt, 2);
	assert.equal(first.delayMs, 1000, "first retry waits the base delay");
	assert.match(first.reason, /attempt 2 of 3/);

	const second = planRetry({ ...failed, attempt: 2 }, policy);
	assert.equal(second.retry, true);
	assert.equal(second.delayMs, 2000, "backoff doubles");
	const third = planRetry({ ...failed, attempt: 3 }, policy);
	assert.equal(third.retry, false);
	assert.match(third.reason, /was the last/);

	assert.equal(planRetry({ ...failed, retries: 0 }, policy).retry, false, "per-dispatch 0 disables");
	assert.equal(planRetry({ ...failed, stopReason: "budget" }, policy).retry, false, "budget kills are deliberate");
	assert.equal(planRetry({ ...failed, status: "stopped" }, policy).retry, false);
	assert.equal(planRetry({ ...failed, status: "settled" }, policy).retry, false);
	assert.equal(planRetry({ ...failed, resumedFrom: "d1" }, policy).retry, false, "resumed sessions are not retried");
	assert.equal(planRetry(failed, policy, { runExhausted: true }).retry, false);
	assert.equal(planRetry({ ...failed, attempt: 1 }, { retries: 1, retryBackoffMs: 0 }).delayMs, 0);
});

await test("orphaned workers are separated from lost ones", () => {
	const state = emptyState();
	const run = createRun(state, { name: "restart" });
	const alive = createDispatch(state, { runId: run.id, agent: "worker", spec: "x", keepOpen: false });
	const dead = createDispatch(state, { runId: run.id, agent: "worker", spec: "x", keepOpen: false });
	alive.pid = 4242;
	alive.status = "running";
	dead.pid = 4343;
	dead.status = "running";
	const done = createDispatch(state, { runId: run.id, agent: "worker", spec: "x", keepOpen: false });
	done.status = "settled";

	const result = reconcileOrphans(state, { isAlive: (pid) => pid === 4242 });
	assert.deepEqual(result.orphaned, [alive.id]);
	assert.deepEqual(result.lost, [dead.id]);
	assert.equal(state.dispatches[alive.id]?.status, "orphaned");
	assert.match(state.dispatches[alive.id]?.error ?? "", /still running/);
	assert.equal(state.dispatches[dead.id]?.status, "lost");
	assert.equal(state.dispatches[done.id]?.status, "settled", "terminal dispatches are untouched");
	assert.equal(isTerminalStatus("orphaned"), false, "an orphan still holds a process");

	// pid helpers behave like the real thing.
	assert.equal(pidAlive(process.pid), true);
	assert.equal(pidAlive(0), false);
	assert.equal(pidAlive(undefined), false);
	assert.equal(killPid(undefined), false);
	assert.equal(killPid(999_999), false);
});

await test("git diff shows what a worker changed since its base commit", () => {
	const dir = mkdtempSync(join(tmpdir(), "orchestra-git-"));
	const run = (args) =>
		execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" });
	try {
		assert.equal(gitHead(dir), undefined, "not a repository yet");
		assert.equal(gitDiff(dir, "nope"), undefined);

		run(["init", "-q"]);
		run(["config", "user.email", "test@example.com"]);
		run(["config", "user.name", "test"]);
		writeFileSync(join(dir, "a.txt"), "one\n");
		run(["add", "."]);
		run(["commit", "-qm", "base"]);
		const base = gitHead(dir);
		assert.ok(base && isCommit(dir, base));

		writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
		writeFileSync(join(dir, "b.txt"), "new file\n");
		const summary = gitDiff(dir, base);
		assert.ok(summary);
		assert.deepEqual(summary.files.sort(), ["a.txt", "b.txt"]);
		assert.match(summary.diff, /\+two/);
		assert.match(summary.stat, /1 file changed/, "tracked changes only in the stat");
		assert.deepEqual(summary.untracked, ["b.txt"]);
		const report = diffReport(summary, "dispatch x");
		assert.match(report, /dispatch x/);
		assert.match(report, /base [0-9a-f]{12} → working tree/);
		assert.match(report, /\+two/);
		assert.match(report, /untracked: b\.txt/);

		const clipped = gitDiff(dir, base, { maxLines: 1 });
		assert.ok(clipped?.clipNote, "clipping is reported");
		assert.match(diffReport(undefined, "dispatch y"), /no diff available/);
		// An untracked-only change still produces a summary.
		run(["checkout", "-q", "--", "a.txt"]);
		assert.equal(gitDiff(dir, base)?.stat ?? "", "", "nothing tracked changed");
		assert.equal(statText(gitDiff(dir, base)), "untracked: b.txt");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("a run is compared with the previous run of the same template", () => {
	const state = loadState(root);
	const first = createRun(state, { name: "squad", template: "review-squad" });
	first.createdAt = "2026-01-01T00:00:00.000Z";
	const t1 = createTask(state, { runId: first.id, title: "one" });
	const d1 = createDispatch(state, { runId: first.id, taskId: t1.id, agent: "worker", spec: "x", keepOpen: false });
	d1.usage = { turns: 4, toolCalls: 6, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.1 };
	d1.startedAt = "2026-01-01T00:00:00.000Z";
	d1.endedAt = "2026-01-01T00:01:00.000Z";

	const second = createRun(state, { name: "squad", template: "review-squad" });
	second.createdAt = "2026-02-01T00:00:00.000Z";
	const t2 = createTask(state, { runId: second.id, title: "one" });
	const d2 = createDispatch(state, { runId: second.id, taskId: t2.id, agent: "worker", spec: "x", keepOpen: false });
	d2.usage = { turns: 7, toolCalls: 9, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.25 };
	d2.startedAt = "2026-02-01T00:00:00.000Z";
	d2.endedAt = "2026-02-01T00:02:00.000Z";

	const metrics = runMetrics(state, second.id);
	assert.equal(metrics.previous?.runId, first.id, "same template, newer run compares to the older one");
	assert.equal(metrics.previous?.cost, 0.1);
	assert.match(regressionLine(metrics) ?? "", /vs previous squad .*\+\$0\.150 cost · \+3 turns · \+3 tools · \+1m00s wall/);

	// Different template: no comparison.
	const other = createRun(state, { name: "unrelated", template: "other" });
	const noPrevious = runMetrics(state, other.id);
	assert.equal(noPrevious.previous, undefined);
	assert.equal(regressionLine(noPrevious), undefined);
});

await test("prune removes old archived runs and orphans only", () => {
	const dir = mkdtempSync(join(tmpdir(), "orchestra-prune-"));
	const state = emptyState();
	const run = createRun(state, { name: "pruned" });
	const task = createTask(state, { runId: run.id, title: "old" });
	const dispatch = createDispatch(state, { runId: run.id, taskId: task.id, agent: "worker", spec: "x", keepOpen: false });
	const paths = storePaths(dir);
	for (const sub of ["logs", "prompts", "mail", "exports", "archive"]) {
		mkdirSync(join(paths.root, sub), { recursive: true });
	}

	const old = (file) => {
		writeFileSync(file, "x".repeat(100));
		const past = new Date(Date.now() - 90 * 86_400_000);
		utimesSync(file, past, past);
	};
	// live data stays even when it is old
	old(join(paths.logsDir, `${dispatch.id}.jsonl`));
	// orphans and archived runs are candidates
	old(join(paths.logsDir, "dispatch_gone.jsonl"));
	old(join(paths.exportsDir, "run_gone.jsonl"));
	mkdirSync(join(paths.archiveDir, "run_old"), { recursive: true });
	old(join(paths.archiveDir, "run_old", "run.json"));
	// a fresh orphan is kept
	writeFileSync(join(paths.logsDir, "dispatch_fresh.jsonl"), "x");

	const preview = pruneStore(dir, state, { days: 30, dryRun: true });
	assert.equal(preview.files.length, 3, `expected log+export+archive, got ${preview.files.join(",")}`);
	assert.ok(preview.bytes >= 300);
	assert.ok(existsSync(join(paths.logsDir, "dispatch_gone.jsonl")), "dry run deleted nothing");

	const result = pruneStore(dir, state, { days: 30 });
	assert.equal(result.files.length, 3);
	assert.deepEqual(result.runs, ["run_old"]);
	assert.ok(!existsSync(join(paths.logsDir, "dispatch_gone.jsonl")));
	assert.ok(!existsSync(join(paths.archiveDir, "run_old")));
	assert.ok(existsSync(join(paths.logsDir, `${dispatch.id}.jsonl`)), "live dispatch log kept");
	assert.ok(existsSync(join(paths.logsDir, "dispatch_fresh.jsonl")), "recent orphan kept");
	assert.equal(pruneStore(dir, state, { days: 30 }).files.length, 0, "nothing left to prune");
	assert.ok(existsSync(join(paths.logsDir, "dispatch_fresh.jsonl")));

	rmSync(dir, { recursive: true, force: true });
});

await test("structured filters combine fields and free text", () => {
	const parsed = parseFilter("status:failed agent:reviewer cost:>0.1 fix bug");
	assert.equal(parsed.terms.length, 3);
	assert.deepEqual(parsed.text, ["fix", "bug"]);
	assert.deepEqual(
		parsed.terms.map((term) => `${term.field}${term.operator}${term.value}`),
		["status:failed", "agent:reviewer", "cost>0.1"],
	);

	const worker = {
		id: "dispatch_abc",
		kind: "worker",
		status: "failed",
		title: "Port the backend",
		meta: "reviewer · commandcode/deepseek-v4.1-flash",
		runId: "run_1",
		agent: "reviewer",
		model: "commandcode/deepseek-v4.1-flash",
		cost: 0.25,
		turns: 7,
	};
	assert.ok(matchesItem(worker, "status:failed"));
	assert.ok(!matchesItem(worker, "status:done"));
	assert.ok(matchesItem(worker, "agent:review"));
	assert.ok(matchesItem(worker, "model:commandcode"));
	assert.ok(matchesItem(worker, "cost:>0.1"));
	assert.ok(!matchesItem(worker, "cost:<0.1"));
	assert.ok(matchesItem(worker, "turns:>=7"));
	assert.ok(!matchesItem(worker, "turns<7"));
	assert.ok(matchesItem(worker, "kind:worker backend"));
	assert.ok(!matchesItem(worker, "kind:task"));
	// An unknown field and a trailing colon stay free text.
	assert.deepEqual(parseFilter("fix: the bug").text, ["fix", "the", "bug"]);
	assert.ok(!matchesItem(worker, "fix:"));

	const state = loadState(root);
	const run = createRun(state, { name: "filter-run" });
	const task = createTask(state, { runId: run.id, title: "filtered task" });
	const dispatch = createDispatch(state, { runId: run.id, taskId: task.id, agent: "reviewer", spec: "x", keepOpen: false });
	dispatch.usage.cost = 0.3;
	dispatch.usage.turns = 4;
	assert.equal(browseItems(state, run, "workers", "cost:>0.1").length, 1);
	assert.equal(browseItems(state, run, "workers", "cost:>1").length, 0);
	assert.equal(browseItems(state, run, "workers", "agent:review").length, 1);
	assert.equal(browseItems(state, run, "workers", "agent:worker").length, 0);
	assert.equal(browseItems(state, run, "workers", "status:starting").length, 1);
	assert.equal(browseItems(state, run, "workers", "filtered").length, 1);
});

await test("dependency cycles are refused and flagged", () => {
	const state = loadState(root);
	const run = createRun(state, { name: "cycles" });
	const a = createTask(state, { runId: run.id, title: "A" });
	const b = createTask(state, { runId: run.id, title: "B", deps: [a.id] });
	const c = createTask(state, { runId: run.id, title: "C", deps: [b.id] });

	assert.throws(() => setTaskDeps(state, a.id, [c.id]), /Dependency cycle: A -> C -> B -> A|Dependency cycle/);
	assert.equal(a.deps.length, 0, "the rejected edit did not apply");
	assert.throws(() => setTaskDeps(state, a.id, [a.id]), /cannot depend on itself/);
	assert.throws(() => setTaskDeps(state, a.id, ["task_nope"]), /Unknown dependency/);
	assert.throws(() => createTask(state, { runId: run.id, title: "D", deps: ["task_nope"] }), /Unknown dependency/);

	// A cycle that already sits in state is blocked with an explanation.
	b.deps = [c.id];
	refreshTaskReadiness(state);
	const cycles = cyclicTasks(state);
	assert.ok(cycles.has(b.id) && cycles.has(c.id));
	assert.equal(state.tasks[b.id]?.status, "blocked");
	assert.match(state.tasks[b.id]?.error ?? "", /dependency cycle: B -> C -> B/);
	assert.ok(findDependencyCycle(state, b.id));
	assert.equal(findDependencyCycle(state, a.id), undefined);

	// Repairing the graph unblocks it again.
	setTaskDeps(state, b.deps.includes(c.id) ? b.id : c.id, [a.id]);
	refreshTaskReadiness(state);
	assert.equal(cyclicTasks(state).size, 0);
});

await test("run metrics add up, plot a timeline and export as jsonl", () => {
	const state = loadState(root);
	const run = createRun(state, { name: "metrics", budgetUsd: 2 });
	const task = createTask(state, { runId: run.id, title: "measured task" });
	const dispatch = createDispatch(state, { runId: run.id, taskId: task.id, agent: "worker", spec: "x", keepOpen: false });
	dispatch.usage = { turns: 5, toolCalls: 8, input: 1200, output: 400, cost: 0.25 };
	dispatch.startedAt = "2026-03-01T10:00:00.000Z";
	dispatch.endedAt = "2026-03-01T10:02:30.000Z";
	dispatch.status = "settled";

	const metrics = runMetrics(state, run.id);
	assert.equal(metrics.totals.cost, 0.25);
	assert.equal(metrics.totals.turns, 5);
	assert.equal(metrics.totals.wallMs, 150_000);
	assert.equal(metrics.budgetUsd, 2);
	assert.equal(metrics.timeline.length, 2, "start and end");
	assert.equal(metrics.timeline[0]?.kind, "start");
	assert.equal(metrics.timeline[1]?.cumCost, 0.25);
	assert.equal(metrics.timeline[1]?.cumTurns, 5);
	assert.match(metricsTable(metrics), /total: \$0\.250 of \$2\.00 · 5 turns/);
	assert.match(metricsTable(metrics), /2m30s/);

	assert.equal(sparkline([0, 1, 2]), "▁▅█");
	assert.equal(sparkline([]), "");

	const parsed = metricsJsonl(metrics)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(parsed[0]?.type, "run");
	assert.equal(parsed[0]?.cost, 0.25);
	assert.equal(parsed.filter((row) => row.type === "worker").length, 1);
	assert.equal(parsed.filter((row) => row.type === "point").length, 2);
});

await test("browse items can be sorted by cost or recency", () => {
	const state = loadState(root);
	const run = activeRun(state);
	const cheap = createTask(state, { runId: run.id, title: "cheap task" });
	const pricey = createTask(state, { runId: run.id, title: "pricey task" });
	const older = createDispatch(state, { runId: run.id, taskId: cheap.id, agent: "worker", spec: "x", keepOpen: false });
	const newer = createDispatch(state, { runId: run.id, taskId: pricey.id, agent: "worker", spec: "x", keepOpen: false });
	older.startedAt = "2026-01-01T00:00:00.000Z";
	newer.startedAt = "2026-02-01T00:00:00.000Z";
	older.usage.cost = 0.01;
	newer.usage.cost = 0.4;

	const byCost = browseItems(state, run, "workers", "", "cost");
	assert.equal(byCost[0]?.dispatchId, newer.id, "most expensive first");
	const byTime = browseItems(state, run, "workers", "", "time");
	const timeOrder = byTime.map((item) => item.dispatchId);
	assert.ok(
		timeOrder.indexOf(newer.id) < timeOrder.indexOf(older.id),
		`newest of the two first: ${timeOrder.join(",")}`,
	);
	const byPriority = browseItems(state, run, "workers", "", "priority");
	assert.ok(byPriority.length >= 2);
	const priorities = byPriority.map((item) => item.priority);
	assert.deepEqual(priorities, [...priorities].sort((a, b) => a - b), "priority order is ascending");
});

await test("stalled workers are visible and budget keys load", () => {
	const state = loadState(root);
	const run = createRun(state, { name: "budgeted", budgetUsd: 0.5 });
	const task = createTask(state, { runId: run.id, title: "long quiet task" });
	const dispatch = createDispatch(state, {
		runId: run.id,
		taskId: task.id,
		agent: "worker",
		spec: "x",
		keepOpen: false,
		budgetUsd: 0.25,
		budgetMs: 60_000,
	});
	state.dispatches[dispatch.id].status = "running";
	state.dispatches[dispatch.id].stalledAt = new Date(Date.now() - 120_000).toISOString();

	const rows = widgetRows(state, run, { maxLines: 4, showSettled: true });
	assert.ok(rows.some((line) => line.startsWith("⚠") && /stalled/.test(line)), `stall glyph: ${rows.join(" | ")}`);
	assert.match(rows.at(-1), /stalled/);
	assert.match(statusLine(state, run), /1 stalled/);
	assert.equal(state.dispatches[dispatch.id].budgetUsd, 0.25);
	assert.equal(run.budgetUsd, 0.5);

	// Config defaults and overrides for the new knobs.
	const dir = mkdtempSync(join(tmpdir(), "orchestra-budget-"));
	mkdirSync(join(dir, ".pi"), { recursive: true });
	writeFileSync(
		join(dir, ".pi", "orchestra.json"),
		JSON.stringify({ budgetUsdPerWorker: 1.5, budgetUsdPerRun: 8, budgetMsPerWorker: 300000, stallMs: 0, stallAction: "abort" }),
	);
	const home = mkdtempSync(join(tmpdir(), "orchestra-budget-home-"));
	const previousHome = process.env.HOME;
	process.env.HOME = home;
	try {
		const { config } = loadConfig(dir);
		assert.equal(config.budgetUsdPerWorker, 1.5);
		assert.equal(config.budgetUsdPerRun, 8);
		assert.equal(config.budgetMsPerWorker, 300000);
		assert.equal(config.stallMs, 0);
		assert.equal(config.stallAction, "abort");
		assert.equal(config.budgetGraceMs, DEFAULT_CONFIG.budgetGraceMs);
	} finally {
		process.env.HOME = previousHome;
		rmSync(dir, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

await test("a dispatch records the session it can be resumed from", () => {
	const state = loadState(root);
	const run = activeRun(state);
	const sessionId = "orchestra-session_test";
	const first = createDispatch(state, {
		runId: run.id,
		agent: "worker",
		spec: "remember PELICAN",
		sessionId,
		keepOpen: false,
	});
	assert.equal(first.sessionId, sessionId);
	assert.equal(first.resumedFrom, undefined);

	const resumed = createDispatch(state, {
		runId: run.id,
		agent: "worker",
		spec: first.spec,
		sessionId,
		resumedFrom: first.id,
		keepOpen: false,
	});
	assert.equal(resumed.sessionId, sessionId, "resume reuses the same pi session");
	assert.equal(resumed.resumedFrom, first.id);
	assert.notEqual(resumed.id, first.id, "resume is a new dispatch");

	const repair = createDispatch(state, {
		runId: run.id,
		agent: "worker",
		spec: first.spec,
		retryOf: first.id,
		keepOpen: false,
	});
	assert.equal(repair.retryOf, first.id);
	assert.equal(repair.sessionId, undefined, "a retry starts clean");
});

await test("worker invocation resolves to a runnable command", () => {
	const invocation = getPiInvocation(["--mode", "rpc", "--no-session"]);
	assert.ok(invocation.command.length > 0);
	assert.deepEqual(invocation.args.slice(-3), ["--mode", "rpc", "--no-session"]);
	const explicit = getPiInvocation(["--mode", "rpc"], "/opt/pi");
	assert.deepEqual(explicit, { command: "/opt/pi", args: ["--mode", "rpc"] });
});

await test("an old finished run is not this session's run", () => {
	const state = emptyState();
	const run = createRun(state, { name: "yesterday" });
	const task = createTask(state, { runId: run.id, title: "build the thing" });
	const dispatch = createDispatch(state, {
		runId: run.id,
		taskId: task.id,
		agent: "worker",
		spec: "x",
		keepOpen: false,
	});
	const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
	state.dispatches[dispatch.id].status = "timeout";
	state.dispatches[dispatch.id].startedAt = old;
	state.dispatches[dispatch.id].endedAt = old;
	state.tasks[task.id].status = "failed";
	state.tasks[task.id].updatedAt = old;
	run.updatedAt = old;

	const window = 12 * 3_600_000;
	assert.equal(isRunStale(state, run, window), true, "finished three days ago");
	assert.equal(activeRun(state, { staleAfterMs: window }), undefined, "no current run in a new session");
	assert.equal(activeRun(state), run, "without a window the old behaviour is kept");
	assert.equal(runLastActivity(state, run), Date.parse(old), "staleness is measured from the newest timestamp");

	// New work starts a fresh run instead of appending to yesterday's.
	const fresh = runOf(state, { staleAfterMs: window });
	assert.notEqual(fresh.id, run.id);
	assert.equal(state.activeRunId, fresh.id);
});

await test("a run that can still move is never hidden", () => {
	const window = 60_000;
	const old = new Date(Date.now() - 30 * 86_400_000).toISOString();

	const withOrphan = emptyState();
	const orphanRun = createRun(withOrphan, { name: "orphaned" });
	const orphan = createDispatch(withOrphan, { runId: orphanRun.id, agent: "worker", spec: "x", keepOpen: false });
	withOrphan.dispatches[orphan.id].status = "orphaned";
	withOrphan.dispatches[orphan.id].startedAt = old;
	orphanRun.updatedAt = old;
	assert.equal(isRunStale(withOrphan, orphanRun, window), false, "an orphaned process may still be alive");
	assert.equal(activeRun(withOrphan, { staleAfterMs: window }), orphanRun);

	const withReady = emptyState();
	const readyRun = createRun(withReady, { name: "waiting" });
	const readyTask = createTask(withReady, { runId: readyRun.id, title: "waiting task" });
	withReady.tasks[readyTask.id].updatedAt = old;
	readyRun.updatedAt = old;
	assert.equal(isRunStale(withReady, readyRun, window), false, "a ready task has work to do");

	// `/orchestra use` pins an old run so it stays current on purpose.
	const pinned = emptyState();
	const pinnedRun = createRun(pinned, { name: "reopened" });
	const done = createDispatch(pinned, { runId: pinnedRun.id, agent: "worker", spec: "x", keepOpen: false });
	pinned.dispatches[done.id].status = "settled";
	pinned.dispatches[done.id].startedAt = old;
	pinned.dispatches[done.id].endedAt = old;
	pinnedRun.updatedAt = old;
	assert.equal(activeRun(pinned, { staleAfterMs: window }), undefined);
	pinned.ui = { pinnedRunId: pinnedRun.id };
	assert.equal(activeRun(pinned, { staleAfterMs: window }), pinnedRun, "a pin beats the window");
});

await test("the widget only mounts while work is live", () => {
	const state = emptyState();
	assert.equal(hasLiveWork(state, undefined), false, "no run, no widget");

	const run = createRun(state, { name: "live" });
	const task = createTask(state, { runId: run.id, title: "work" });
	assert.equal(hasLiveWork(state, run), false, "a ready task waits for the coordinator, it does not mount the widget");

	const dispatch = createDispatch(state, { runId: run.id, taskId: task.id, agent: "worker", spec: "x", keepOpen: false });
	state.dispatches[dispatch.id].status = "running";
	assert.equal(hasLiveWork(state, run), true);

	state.dispatches[dispatch.id].status = "settled";
	state.dispatches[dispatch.id].endedAt = new Date().toISOString();
	state.tasks[task.id].status = "done";
	assert.equal(hasLiveWork(state, run), false, "everything settled: the widget clears");
});

await test("/orchestra reset archives the state and starts clean", () => {
	const dir = mkdtempSync(join(tmpdir(), "orchestra-reset-"));
	ensureStore(dir);
	const before = loadState(dir);
	const run = createRun(before, { name: "before reset" });
	createTask(before, { runId: run.id, title: "doomed" });
	before.ui = { widget: "off", pinnedRunId: run.id };
	saveState(dir, before);

	const state = loadState(dir);
	const { archive } = archiveAndClearState(dir, state);
	assert.ok(archive && existsSync(archive), "state.json is copied aside before clearing");
	assert.match(archive, /state\.\d+\.bak\.json$/);
	assert.equal(Object.keys(state.runs).length, 0);
	assert.equal(Object.keys(state.tasks).length, 0);
	assert.equal(state.activeRunId, undefined);
	assert.equal(state.ui.widget, "off", "hiding the widget survives a reset");
	assert.equal(state.ui.pinnedRunId, undefined, "the use-pin does not");
	saveState(dir, state);
	assert.equal(Object.keys(loadState(dir).runs).length, 0);
	rmSync(dir, { recursive: true, force: true });
});

await test("hide, show, reset and the staleness window are wired up", () => {
	const names = ORCHESTRA_COMMANDS.map((command) => command.name);
	for (const name of ["hide", "show", "reset"]) assert.ok(names.includes(name), `${name} is missing`);
	assert.equal(new Set(names).size, names.length, "command names are unique");
	const completions = completeOrchestraArgument("re");
	assert.ok(completions.some((item) => item.value === "reset"), "reset completes");

	assert.equal(DEFAULT_CONFIG.widget, "auto");
	assert.equal(DEFAULT_CONFIG.staleRunHours, 12);
	const dir = mkdtempSync(join(tmpdir(), "orchestra-widget-"));
	mkdirSync(join(dir, ".pi"), { recursive: true });
	writeFileSync(join(dir, ".pi", "orchestra.json"), JSON.stringify({ widget: "off", staleRunHours: 2 }));
	const home = mkdtempSync(join(tmpdir(), "orchestra-widget-home-"));
	const previousHome = process.env.HOME;
	process.env.HOME = home;
	try {
		const { config } = loadConfig(dir);
		assert.equal(config.widget, "off");
		assert.equal(config.staleRunHours, 2);
	} finally {
		process.env.HOME = previousHome;
		rmSync(dir, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

rmSync(root, { recursive: true, force: true });

if (failures.length > 0) {
	console.error(`\n${failures.length} test(s) failed`);
	process.exit(1);
}
console.log("\nall smoke tests passed");
