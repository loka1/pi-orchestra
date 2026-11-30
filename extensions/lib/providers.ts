/**
 * Worker model resolution.
 *
 * A worker is a separate pi process, and with `workerIsolation` it starts with
 * `--no-extensions`, so a provider contributed by an *extension package* is not
 * registered there. Passing the bare model id then either fails (`Unknown
 * provider`) or silently resolves to a different model on a built-in provider.
 *
 * This module answers three questions, provider-agnostically and without
 * requiring any particular package:
 *
 *   1. what `{provider, id}` does a dispatch mean?  → `resolveModelChoice`
 *   2. which installed extension makes that provider available? → `providerExtensions`
 *   3. does the worker really see that model? → `probeModel`
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ModelRef {
	provider?: string;
	id: string;
}

export interface ModelRequest {
	model?: string;
	provider?: string;
}

export function formatModel(ref: { provider?: string; id?: string } | undefined): string {
	if (!ref?.id) return "default";
	return ref.provider ? `(${ref.provider}) ${ref.id}` : ref.id;
}

/**
 * Provider of a bare model id. `commandcode` and the built-in `deepseek` provider
 * both expose ids that look like `deepseek/...`, so a slash is not enough: ask the
 * registry, and prefer the provider the caller already uses when several match.
 */
export function providerOf(id: string, known: ModelRef[], preferred?: string): string | undefined {
	const matches = known.filter((model) => model.id === id);
	if (matches.length === 0) return undefined;
	if (preferred && matches.some((model) => model.provider === preferred)) return preferred;
	const providers = [...new Set(matches.map((model) => model.provider).filter(Boolean))] as string[];
	return providers.length === 1 ? providers[0] : undefined;
}

export interface ResolveInput {
	/** Tool parameters: `model` and optionally `provider`. */
	requested?: ModelRequest;
	/** Agent frontmatter / config override. */
	agent?: ModelRequest;
	/** The coordinator's own model. */
	inherited?: ModelRef;
	/** Every model the coordinator can see (provider + id). */
	known: ModelRef[];
	/** Whether `inheritModel` is on. */
	inherit: boolean;
}

/** Explicit beats agent beats config beats inherited. */
export function resolveModelChoice(input: ResolveInput): ModelRef | undefined {
	const preferred = input.inherited?.provider;
	for (const request of [input.requested, input.agent]) {
		if (!request?.model) continue;
		const provider = request.provider ?? providerOf(request.model, input.known, preferred);
		return { provider, id: request.model };
	}
	return input.inherit ? input.inherited : undefined;
}

export interface AvailabilityInput {
	/** The model the dispatch asked for (tool param, agent or config). */
	requested?: ModelRef;
	/** The coordinator's model, used when the requested one is unavailable. */
	inherited?: ModelRef;
	/** Whether the worker process can actually resolve this model. */
	sees: (model: ModelRef) => Promise<boolean>;
}

/**
 * Keep the requested model when the worker can see it; otherwise fall back to the
 * coordinator's model (never silently to a fuzzy match), and explain why.
 */
export async function pickAvailableModel(
	input: AvailabilityInput,
): Promise<{ model?: ModelRef; note?: string }> {
	const requested = input.requested;
	if (!requested?.id) return {};

	if (await input.sees(requested)) return { model: requested };

	const inherited = input.inherited;
	const same = inherited?.id === requested.id && inherited?.provider === requested.provider;
	if (inherited && !same && (await input.sees(inherited))) {
		return {
			model: inherited,
			note: `${formatModel(requested)} is not available in an isolated worker; using the coordinator model ${formatModel(inherited)}.`,
		};
	}
	return {
		model: requested,
		note: `${formatModel(requested)} is not available in an isolated worker; pi will resolve the nearest match. Enable the provider package for the worker (providerExtensions) to use it.`,
	};
}

// ---------------------------------------------------------------------------
// provider extensions among installed packages
// ---------------------------------------------------------------------------

export interface InstalledPackage {
	name: string;
	dir: string;
}

interface SettingsFile {
	path: string;
	base: string;
}

function readSettings(file: string, base: string): SettingsFile | undefined {
	if (!existsSync(file)) return undefined;
	try {
		JSON.parse(readFileSync(file, "utf8"));
		return { path: file, base };
	} catch {
		return undefined;
	}
}

function packageSpecs(file: string): string[] {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as { packages?: unknown };
		const entries = Array.isArray(parsed.packages) ? parsed.packages : [];
		return entries
			.map((entry) =>
				typeof entry === "string"
					? entry
					: entry && typeof entry === "object" && typeof (entry as { source?: unknown }).source === "string"
						? (entry as { source: string }).source
						: undefined,
			)
			.filter((entry): entry is string => Boolean(entry));
	} catch {
		return [];
	}
}

function resolveSpec(spec: string, base: string): string | undefined {
	if (spec.startsWith("npm:")) return join(base, "npm", "node_modules", spec.slice(4));
	if (spec.startsWith("git:")) return join(base, "git", spec.slice(4));
	if (spec.startsWith("file:")) return resolve(base, spec.slice(5));
	if (spec.startsWith("/") || spec.startsWith("./") || spec.startsWith("../")) return resolve(base, spec);
	return undefined;
}

/**
 * Packages the user already installed, resolved to directories. Nothing here is
 * pi-orchestra-specific: whatever provides a model can be reused by a worker.
 */
/** pi's global config dir, honouring `--agent-dir` / `PI_CODING_AGENT_DIR`. */
export function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function installedPackages(cwd: string, agentDir = defaultAgentDir()): InstalledPackage[] {
	const files = [
		readSettings(join(agentDir, "settings.json"), agentDir),
		readSettings(join(cwd, ".pi", "settings.json"), join(cwd, ".pi")),
	].filter((file): file is SettingsFile => Boolean(file));

	const seen = new Set<string>();
	const packages: InstalledPackage[] = [];
	for (const file of files) {
		for (const spec of packageSpecs(file.path)) {
			const dir = resolveSpec(spec, file.base);
			if (!dir || seen.has(dir) || !existsSync(join(dir, "package.json"))) continue;
			seen.add(dir);
			packages.push({ name: spec, dir });
		}
	}
	return packages;
}

/** Entry files a pi package declares under its `pi.extensions` manifest. */
export function extensionFiles(dir: string): string[] {
	try {
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
			pi?: unknown;
			main?: string;
		};
		const declared =
			manifest.pi && typeof manifest.pi === "object" && Array.isArray((manifest.pi as { extensions?: unknown }).extensions)
				? ((manifest.pi as { extensions: unknown[] }).extensions.filter(
						(entry): entry is string => typeof entry === "string",
					) as string[])
				: [];
		const files = declared.map((entry) => resolve(dir, entry));
		if (files.length === 0 && typeof manifest.main === "string") files.push(resolve(dir, manifest.main));
		return files.filter((file) => existsSync(file));
	} catch {
		return [];
	}
}

function readCapped(file: string, cap = 400_000): string {
	try {
		return readFileSync(file, "utf8").slice(0, cap);
	} catch {
		return "";
	}
}

/**
 * A provider registration is an id next to `registerProvider`; requiring both
 * keeps unrelated packages (that merely mention the provider in prose) out.
 */
export function mentionsProvider(file: string, provider: string): boolean {
	const text = readCapped(file);
	if (!text.includes("registerProvider")) return false;
	const quoted = `["'\`]${provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`;
	const after = new RegExp(`registerProvider[\\s\\S]{0,400}${quoted}`);
	const before = new RegExp(`${quoted}[\\s\\S]{0,400}registerProvider`);
	return after.test(text) || before.test(text);
}

function sourceFiles(dir: string, limit = 60): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (out.length >= limit) break;
		if (!entry.isFile()) continue;
		if (!/\.(ts|js|mjs|cjs)$/.test(entry.name)) continue;
		out.push(join(dir, entry.name));
	}
	return out;
}

/**
 * Extension entry files that register `provider`, taken from packages the user
 * already has installed. Empty when nothing matches — never a hard requirement.
 */
export function providerExtensions(provider: string, cwd: string, agentDir?: string): string[] {
	const found: string[] = [];
	for (const pkg of installedPackages(cwd, agentDir)) {
		const entries = extensionFiles(pkg.dir);
		if (entries.length === 0) continue;
		const direct = entries.some((file) => mentionsProvider(file, provider));
		const viaSources = direct || sourceFiles(join(pkg.dir, "src")).some((file) => mentionsProvider(file, provider));
		if (viaSources) {
			for (const file of entries) if (!found.includes(file)) found.push(file);
		}
	}
	return found;
}

/** Resolve `npm:`/`git:`/path entries from the `providerExtensions` config. */
export function resolveExtensions(specs: string[], cwd: string, agentDir?: string): string[] {
	const out: string[] = [];
	for (const spec of specs) {
		const direct = resolve(spec);
		if (existsSync(direct)) {
			out.push(direct);
			continue;
		}
		const pkg = installedPackages(cwd, agentDir).find((candidate) => candidate.dir.endsWith(spec.replace(/^npm:/, "")));
		if (pkg) {
			for (const file of extensionFiles(pkg.dir)) if (!out.includes(file)) out.push(file);
			continue;
		}
		const resolved = resolveSpec(spec, agentDir ?? defaultAgentDir());
		if (resolved) {
			for (const file of extensionFiles(resolved)) if (!out.includes(file)) out.push(file);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// probe: does the worker's own model list contain this pair?
// ---------------------------------------------------------------------------

const probes = new Map<string, Promise<boolean>>();

export function clearProbeCache(): void {
	probes.clear();
}

/** Rows of `pi --list-models` output as `{provider, id}`. */
export function parseModelList(stdout: string): ModelRef[] {
	const rows: ModelRef[] = [];
	for (const line of stdout.split("\n")) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 2) continue;
		const [provider, id] = fields;
		if (!provider || !id || provider === "provider") continue;
		if (!/^[a-z0-9._-]+$/i.test(provider)) continue;
		rows.push({ provider, id });
	}
	return rows;
}

export interface ProbeInput {
	/** The pi invocation without the probe flags. */
	command: string;
	args: string[];
	cwd: string;
	provider?: string;
	id: string;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
}

/**
 * Ask a throwaway pi process for its model list. This is the only trustworthy
 * check: it applies the same flags the worker will get, including `-e` extras.
 */
export function probeModel(input: ProbeInput): Promise<boolean> {
	const key = [input.command, ...input.args, input.provider ?? "", input.id].join("\u0000");
	const cached = probes.get(key);
	if (cached) return cached;

	const search = input.provider ? `${input.provider}/${input.id}` : input.id;
	const promise = new Promise<boolean>((resolvePromise) => {
		execFile(
			input.command,
			[...input.args, "--offline", "--list-models", search],
			{ cwd: input.cwd, timeout: input.timeoutMs ?? 20_000, env: input.env ?? process.env, maxBuffer: 4 * 1024 * 1024 },
			(error, stdout) => {
				if (error) {
					resolvePromise(false);
					return;
				}
				const rows = parseModelList(stdout);
				resolvePromise(
					rows.some(
						(row) => row.id === input.id && (input.provider === undefined || row.provider === input.provider),
					),
				);
			},
		);
	});
	probes.set(key, promise);
	return promise;
}

/** Arguments that reproduce the worker's model environment for a probe. */
export function probeArgs(options: { isolated: boolean; extensions: string[] }): string[] {
	if (!options.isolated) return [];
	const args = ["--no-extensions"];
	for (const file of options.extensions) args.push("-e", file);
	return args;
}
