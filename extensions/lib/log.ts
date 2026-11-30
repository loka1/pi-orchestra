/**
 * Worker log reading.
 *
 * Workers stream their JSONL events into `.pi/orchestra/logs/<dispatch>.jsonl`.
 * These helpers turn that stream into a compact, human-readable transcript.
 */

import { existsSync, readFileSync } from "node:fs";

import { redact } from "./redact.ts";

export interface LogEntry {
	kind: "text" | "tool" | "result" | "error" | "start" | "settle";
	text: string;
}

function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const typed = block as { type?: string; text?: string };
		if (typed.type === "text" && typeof typed.text === "string") parts.push(typed.text);
	}
	return parts.join("\n").trim();
}

export function renderLogLine(line: string): LogEntry | undefined {
	let record: Record<string, unknown>;
	try {
		record = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return undefined;
	}

	switch (record.type) {
		case "agent_start":
			return { kind: "start", text: "started" };
		case "agent_settled":
			return { kind: "settle", text: record.aborted === true ? "settled (aborted)" : "settled" };
		case "tool_execution_start": {
			const args = record.args as Record<string, unknown> | undefined;
			return { kind: "tool", text: `${String(record.toolName ?? "tool")}${summarizeArgs(args)}` };
		}
		case "tool_execution_end": {
			const isError = record.isError === true;
			const text = blockText((record.result as { content?: unknown } | undefined)?.content);
			const firstLine = text.split("\n")[0] ?? "";
			return {
				kind: isError ? "error" : "result",
				text: firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine,
			};
		}
		case "message_end": {
			const message = record.message as { role?: string; content?: unknown } | undefined;
			if (!message) return undefined;
			if (message.role === "assistant") {
				const text = blockText(message.content);
				if (text) return { kind: "text", text };
			}
			if (message.role === "toolResult") {
				const text = blockText(message.content);
				const firstLine = text.split("\n")[0] ?? "";
				return {
					kind: message.isError ? "error" : "result",
					text: firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine,
				};
			}
			return undefined;
		}
		case "turn_end":
			return undefined;
		default:
			return undefined;
	}
}

function summarizeArgs(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	const interesting = ["command", "path", "file_path", "pattern", "query", "url", "message"];
	for (const key of interesting) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) {
			const flat = value.replace(/\s+/g, " ").trim();
			return ` ${flat.length > 100 ? `${flat.slice(0, 100)}…` : flat}`;
		}
	}
	return "";
}

/** Parse a whole log file into at most `maxEntries` compact entries (tail). */
export function readTranscript(logPath: string, maxEntries = 40): LogEntry[] {
	if (!existsSync(logPath)) return [];
	let raw: string;
	try {
		raw = readFileSync(logPath, "utf8");
	} catch {
		return [];
	}
	const lines = raw.split("\n");
	const entries: LogEntry[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		const entry = renderLogLine(line);
		if (!entry) continue;
		if (entry.kind === "text" && entries.length > 0) {
			const last = entries[entries.length - 1];
			// Collapse a repeated identical text block (streamed then finalized).
			if (last?.kind === "text" && last.text === entry.text) continue;
		}
		entries.push(entry);
	}
	return entries.slice(-maxEntries);
}

export function transcriptText(entries: LogEntry[]): string {
	return redact(entries
		.map((entry) => {
			switch (entry.kind) {
				case "tool":
					return `→ ${entry.text}`;
				case "result":
					return `  ${entry.text}`;
				case "error":
					return `  ✗ ${entry.text}`;
				case "start":
					return "▶ started";
				case "settle":
					return `■ ${entry.text}`;
				default:
					return entry.text;
			}
		})
		.join("\n"));
}
