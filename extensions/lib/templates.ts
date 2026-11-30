/**
 * Run templates: a run plus its tasks, written as markdown.
 *
 * Looked up in `.pi/orchestra/templates/*.md` (project) and
 * `~/.pi/agent/orchestra/templates/*.md` (global). Project files win.
 *
 *   # Review squad
 *   goal: Audit the storage layer before the release.
 *   agent: worker
 *
 *   ## Extract the storage interface
 *   spec: Read src/store.ts, extract the interface, keep the tests green.
 *
 *   ## Port the JSONL backend
 *   deps: Extract the storage interface
 *   agent: reviewer
 *
 * A `## Heading` starts a task; `spec:`, `agent:`, `model:`, `thinking:` and
 * `deps:` are read from its first lines, everything else becomes the spec.
 * `deps` names earlier task titles (comma separated).
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";

export interface TemplateTask {
	title: string;
	description?: string;
	agent?: string;
	model?: string;
	thinking?: string;
	/** Titles of tasks in the same template that must finish first. */
	deps: string[];
}

export interface RunTemplate {
	/** Template name: the `# Heading`, else the file name. */
	name: string;
	goal?: string;
	agent?: string;
	model?: string;
	thinking?: string;
	tasks: TemplateTask[];
	path: string;
}

/** Global first, project last: later entries win when names collide. */
export function templateDirs(cwd: string, agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")): string[] {
	return [join(agentDir, "orchestra", "templates"), join(cwd, ".pi", "orchestra", "templates")];
}

const KEY = /^([A-Za-z_-]+)\s*:\s*(.*)$/;

function splitDeps(value: string): string[] {
	return value
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

export function parseTemplate(raw: string, path: string): RunTemplate {
	const fallbackName = basename(path).replace(/\.md$/, "");
	const template: RunTemplate = { name: fallbackName, tasks: [], path };
	let task: TemplateTask | undefined;
	const body: string[] = [];

	const flush = () => {
		if (!task) return;
		const text = body.join("\n").trim();
		if (text) task.description = [task.description, text].filter(Boolean).join("\n\n");
		body.length = 0;
		template.tasks.push(task);
		task = undefined;
	};

	for (const line of raw.split(/\r?\n/)) {
		const heading = line.match(/^(#{1,2})\s+(.*)$/);
		if (heading) {
			const level = heading[1]?.length ?? 0;
			const title = (heading[2] ?? "").trim();
			if (level === 1) {
				flush();
				if (template.name === fallbackName) template.name = title;
				continue;
			}
			if (level === 2) {
				flush();
				task = { title, deps: [] };
				continue;
			}
		}

		if (task) {
			const key = line.match(KEY);
			if (key && body.join("").trim() === "" && key[1] && key[2] !== undefined) {
				const field = key[1].toLowerCase();
				const value = key[2].trim();
				if (field === "spec" || field === "description") task.description = value;
				else if (field === "agent") task.agent = value;
				else if (field === "model") task.model = value;
				else if (field === "thinking") task.thinking = value;
				else if (field === "deps" || field === "depends") task.deps = splitDeps(value);
				else body.push(line);
				continue;
			}
			body.push(line);
			continue;
		}

		const top = line.match(KEY);
		if (top && top[1] && top[2] !== undefined) {
			const field = top[1].toLowerCase();
			const value = top[2].trim();
			if (field === "goal") template.goal = value;
			else if (field === "agent") template.agent = value;
			else if (field === "model") template.model = value;
			else if (field === "thinking") template.thinking = value;
		}
	}
	flush();
	return template;
}

export function listTemplates(cwd: string): RunTemplate[] {
	const byName = new Map<string, RunTemplate>();
	for (const dir of templateDirs(cwd)) {
		if (!existsSync(dir)) continue;
		let files: string[];
		try {
			files = readdirSync(dir).filter((file) => file.endsWith(".md"));
		} catch {
			continue;
		}
		for (const file of files) {
			const path = join(dir, file);
			try {
				const parsed = parseTemplate(readFileSync(path, "utf8"), path);
				if (parsed.tasks.length > 0) byName.set(parsed.name, parsed);
			} catch {
				// A broken template must not break the run.
			}
		}
	}
	return [...byName.values()];
}

export function findTemplate(cwd: string, name: string): RunTemplate | undefined {
	const wanted = name.trim().toLowerCase();
	return listTemplates(cwd).find(
		(template) => template.name.toLowerCase() === wanted || basename(template.path, ".md").toLowerCase() === wanted,
	);
}
