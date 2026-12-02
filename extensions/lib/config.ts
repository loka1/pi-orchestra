/**
 * Configuration loading.
 *
 * Merge order (later wins):
 *   1. built-in defaults
 *   2. ~/.pi/agent/orchestra.json      (global)
 *   3. <project>/.pi/orchestra.json    (project-local)
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { WidgetMode } from "./types.ts";

export type SessionMode = "no-session" | "session";

export interface AgentOverride {
	model?: string;
	/** Provider that serves `model`, when the bare id is ambiguous. */
	provider?: string;
	thinking?: string;
	tools?: string[];
}

export interface OrchestraConfig {
	/** Maximum number of concurrently running workers. */
	maxConcurrency: number;
	/** Agent used when a dispatch does not name one. */
	defaultAgent: string;
	/** Let workers inherit the coordinator's model/thinking when the agent has none. */
	inheritModel: boolean;
	/** Hard limit for one worker before it is stopped (0 = no limit). */
	timeoutMs: number;
	/**
	 * How `timeoutMs` is measured: "total" from spawn (default), or "idle" — the
	 * timer restarts on every worker event, so only silence that long stops it.
	 */
	timeoutMode: "total" | "idle";
	/** Keep a settled worker's process alive so the user can keep chatting with it. */
	keepOpen: boolean;
	/** Wake the coordinator when a worker settles. */
	notifyOnSettle: boolean;
	/** Override the pi executable used to spawn workers. */
	workerCommand?: string;
	/** Where state, logs and mail live. Defaults to <cwd>/.pi/orchestra. */
	stateDir?: string;
	/** Give workers a persistent session so they can be resumed with `pi --resume`. */
	sessionMode: SessionMode;
	/**
	 * Start workers with `--no-extensions` plus this extension only. Keeps workers free of
	 * MCP servers, interactive gates and other extensions the coordinator has loaded.
	 */
	workerIsolation: boolean;
	/** Default cost ceiling per worker in USD (0 = off). */
	budgetUsdPerWorker: number;
	/** Cost ceiling for a whole run in USD; once reached, no new workers start (0 = off). */
	budgetUsdPerRun: number;
	/**
	 * What to do when a ceiling is reached: "stop" kills the workers, "ask" only
	 * pauses the run and waits for `orchestra action=budget usd=<n>`.
	 */
	budgetAction: "stop" | "ask";
	/** Wall-clock ceiling per worker: wrap up, then stop (0 = off, `timeoutMs` still applies). */
	budgetMsPerWorker: number;
	/** Extra attempts after a failed worker (0 = off). */
	retries: number;
	/** Delay before the first retry; doubles per attempt, capped at 5 minutes. */
	retryBackoffMs: number;
	/** Grace before a worker that exceeded `budgetMsPerWorker` is stopped. */
	budgetGraceMs: number;
	/** Silence (no events) before a worker is flagged as stalled; 0 = off. */
	stallMs: number;
	/** What to do about a stalled worker. */
	stallAction: "notify" | "abort";
	/** Maximum rows in the always-on widget (hint row excluded). */
	widgetMaxLines: number;
	/** Show settled/done rows in the widget instead of collapsing them into a counter. */
	widgetShowSettled: boolean;
	/**
	 * How much of the UI is mounted: `auto` (default) shows the widget only while
	 * work is live, `always` keeps it whenever there is a run, `off` removes both the
	 * widget and the status line. `/orchestra hide|show` overrides this per project.
	 */
	widget: WidgetMode;
	/**
	 * A run whose work is finished stops being the current run once nothing in it has
	 * moved for this many hours (0 = never). The run itself is kept — `/orchestra runs`
	 * and `/orchestra use <run>` still reach it.
	 */
	staleRunHours: number;
	/**
	 * Extra extension files (or `npm:`/`git:` package specs) an isolated worker
	 * should load — typically a provider package. Discovered automatically when
	 * possible; this list is for the rest.
	 */
	providerExtensions: string[];
	/** Per-agent overrides applied on top of the agent markdown frontmatter. */
	agents: Record<string, AgentOverride>;
}

export const DEFAULT_CONFIG: OrchestraConfig = {
	maxConcurrency: 4,
	defaultAgent: "worker",
	inheritModel: true,
	timeoutMs: 15 * 60 * 1000,
	timeoutMode: "total",
	keepOpen: false,
	notifyOnSettle: true,
	sessionMode: "no-session",
	workerIsolation: true,
	budgetUsdPerWorker: 0,
	budgetUsdPerRun: 0,
	budgetMsPerWorker: 0,
	budgetGraceMs: 60_000,
	stallMs: 600_000,
	stallAction: "notify",
	budgetAction: "stop",
	retries: 0,
	retryBackoffMs: 2000,
	widgetMaxLines: 8,
	widgetShowSettled: false,
	widget: "auto",
	staleRunHours: 12,
	providerExtensions: [],
	agents: {},
};

export interface ConfigSource {
	path: string;
	scope: "global" | "project";
}

function readJson(path: string): Record<string, unknown> | undefined {
	try {
		if (!existsSync(path)) return undefined;
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

function coerce(base: OrchestraConfig, patch: Record<string, unknown>): OrchestraConfig {
	const next: OrchestraConfig = { ...base, agents: { ...base.agents } };

	if (typeof patch.maxConcurrency === "number" && patch.maxConcurrency > 0) {
		next.maxConcurrency = Math.floor(patch.maxConcurrency);
	}
	if (typeof patch.defaultAgent === "string" && patch.defaultAgent.trim()) next.defaultAgent = patch.defaultAgent.trim();
	if (typeof patch.inheritModel === "boolean") next.inheritModel = patch.inheritModel;
	if (typeof patch.timeoutMs === "number" && patch.timeoutMs >= 0) next.timeoutMs = patch.timeoutMs;
	if (patch.timeoutMode === "total" || patch.timeoutMode === "idle") next.timeoutMode = patch.timeoutMode;
	if (typeof patch.keepOpen === "boolean") next.keepOpen = patch.keepOpen;
	if (typeof patch.notifyOnSettle === "boolean") next.notifyOnSettle = patch.notifyOnSettle;
	if (typeof patch.workerCommand === "string" && patch.workerCommand.trim()) {
		next.workerCommand = patch.workerCommand.trim();
	}
	if (typeof patch.stateDir === "string" && patch.stateDir.trim()) next.stateDir = patch.stateDir.trim();
	if (patch.sessionMode === "no-session" || patch.sessionMode === "session") next.sessionMode = patch.sessionMode;
	if (typeof patch.workerIsolation === "boolean") next.workerIsolation = patch.workerIsolation;
	if (typeof patch.budgetUsdPerWorker === "number" && patch.budgetUsdPerWorker >= 0) {
		next.budgetUsdPerWorker = patch.budgetUsdPerWorker;
	}
	if (typeof patch.budgetUsdPerRun === "number" && patch.budgetUsdPerRun >= 0) {
		next.budgetUsdPerRun = patch.budgetUsdPerRun;
	}
	if (typeof patch.budgetMsPerWorker === "number" && patch.budgetMsPerWorker >= 0) {
		next.budgetMsPerWorker = patch.budgetMsPerWorker;
	}
	if (typeof patch.budgetGraceMs === "number" && patch.budgetGraceMs >= 0) {
		next.budgetGraceMs = patch.budgetGraceMs;
	}
	if (typeof patch.stallMs === "number" && patch.stallMs >= 0) next.stallMs = patch.stallMs;
	if (patch.stallAction === "notify" || patch.stallAction === "abort") next.stallAction = patch.stallAction;
	if (patch.budgetAction === "stop" || patch.budgetAction === "ask") next.budgetAction = patch.budgetAction;
	if (typeof patch.retries === "number" && patch.retries >= 0) next.retries = Math.floor(patch.retries);
	if (typeof patch.retryBackoffMs === "number" && patch.retryBackoffMs >= 0) next.retryBackoffMs = Math.floor(patch.retryBackoffMs);
	if (typeof patch.widgetMaxLines === "number" && patch.widgetMaxLines > 0) {
		next.widgetMaxLines = Math.floor(patch.widgetMaxLines);
	}
	if (typeof patch.widgetShowSettled === "boolean") next.widgetShowSettled = patch.widgetShowSettled;
	if (patch.widget === "auto" || patch.widget === "always" || patch.widget === "off") next.widget = patch.widget;
	if (typeof patch.staleRunHours === "number" && patch.staleRunHours >= 0) next.staleRunHours = patch.staleRunHours;
	if (Array.isArray(patch.providerExtensions)) {
		next.providerExtensions = patch.providerExtensions.filter((entry): entry is string => typeof entry === "string");
	}

	if (patch.agents && typeof patch.agents === "object" && !Array.isArray(patch.agents)) {
		for (const [name, value] of Object.entries(patch.agents as Record<string, unknown>)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			const entry = value as Record<string, unknown>;
			const override: AgentOverride = { ...(next.agents[name] ?? {}) };
			if (typeof entry.model === "string") override.model = entry.model;
			if (typeof entry.thinking === "string") override.thinking = entry.thinking;
			if (typeof entry.tools === "string") {
				override.tools = entry.tools
					.split(",")
					.map((tool) => tool.trim())
					.filter(Boolean);
			} else if (Array.isArray(entry.tools)) {
				override.tools = entry.tools.filter((tool): tool is string => typeof tool === "string");
			}
			next.agents[name] = override;
		}
	}

	return next;
}

export function configPaths(cwd: string): ConfigSource[] {
	return [
		{ path: join(homedir(), ".pi", "agent", "orchestra.json"), scope: "global" },
		{ path: join(resolve(cwd), ".pi", "orchestra.json"), scope: "project" },
	];
}

export function loadConfig(cwd: string): { config: OrchestraConfig; sources: string[] } {
	let config = DEFAULT_CONFIG;
	const sources: string[] = [];

	for (const source of configPaths(cwd)) {
		const patch = readJson(source.path);
		if (!patch) continue;
		config = coerce(config, patch);
		sources.push(source.path);
	}

	return { config, sources };
}

export function resolveStateDir(cwd: string, config: OrchestraConfig): string {
	const dir = config.stateDir ? resolve(cwd, config.stateDir) : join(resolve(cwd), ".pi", "orchestra");
	return dir;
}
