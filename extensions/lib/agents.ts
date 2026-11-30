/**
 * Agent discovery.
 *
 * Same convention as pi's built-in `subagent` example: markdown files with YAML
 * frontmatter under `~/.pi/agent/agents/` and (trusted) `.pi/agents/`.
 *
 *   ---
 *   name: worker
 *   description: General purpose implementation agent
 *   tools: read, grep, find, ls, bash, edit, write
 *   model: claude-sonnet-4-5
 *   provider: anthropic
 *   thinking: medium
 *   ---
 *   System prompt...
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type AgentScope = "user" | "project" | "both";

export interface AgentConfig {
	name: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	model?: string;
	provider?: string;
	thinking?: string;
	path: string;
	source: "user" | "project";
}

function parseFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return { frontmatter: {}, body: raw };
	const frontmatter: Record<string, string> = {};
	for (const line of (match[1] ?? "").split(/\r?\n/)) {
		const idx = line.indexOf(":");
		if (idx === -1) continue;
		const key = line.slice(0, idx).trim();
		let value = line.slice(idx + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		if (key) frontmatter[key] = value;
	}
	return { frontmatter, body: match[2] ?? "" };
}

function readAgentsIn(dir: string, source: "user" | "project"): AgentConfig[] {
	if (!existsSync(dir)) return [];
	const agents: AgentConfig[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const filePath = join(dir, entry.name);
		let raw: string;
		try {
			raw = readFileSync(filePath, "utf8");
		} catch {
			continue;
		}
		const { frontmatter, body } = parseFrontmatter(raw);
		const name = (frontmatter.name || entry.name.replace(/\.md$/, "")).trim();
		if (!name) continue;
		const tools = (frontmatter.tools ?? "")
			.split(",")
			.map((tool) => tool.trim())
			.filter(Boolean);
		agents.push({
			name,
			description: (frontmatter.description ?? "").trim(),
			systemPrompt: body.trim(),
			tools: tools.length > 0 ? tools : undefined,
			model: frontmatter.model?.trim() || undefined,
			provider: frontmatter.provider?.trim() || undefined,
			thinking: frontmatter.thinking?.trim() || undefined,
			path: filePath,
			source,
		});
	}
	return agents;
}

/** User agents win over project agents only when scopes do not overlap; project overrides by name. */
export function discoverAgents(cwd: string, scope: AgentScope = "both"): AgentConfig[] {
	const byName = new Map<string, AgentConfig>();

	if (scope === "user" || scope === "both") {
		for (const agent of readAgentsIn(join(homedir(), ".pi", "agent", "agents"), "user")) {
			byName.set(agent.name, agent);
		}
	}
	if (scope === "project" || scope === "both") {
		for (const agent of readAgentsIn(join(resolve(cwd), ".pi", "agents"), "project")) {
			byName.set(agent.name, agent);
		}
	}

	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function findAgent(cwd: string, name: string, scope: AgentScope = "both"): AgentConfig | undefined {
	return discoverAgents(cwd, scope).find((agent) => agent.name === name);
}
