/**
 * Worker log reading.
 *
 * Workers stream their JSONL events into `.pi/orchestra/logs/<dispatch>.jsonl`.
 * These helpers turn that stream into a compact, human-readable transcript.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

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
			return { kind: "tool", text: `${String(record.toolName ?? "tool")}${toolArgsSummary(args)}` };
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

/** One-line hint about a tool call's most interesting argument. */
export function toolArgsSummary(args: Record<string, unknown> | undefined): string {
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
/** Raw events from a worker log, newest `limit` only. */
export function readRecords(logPath: string, limit = 2000): Array<Record<string, unknown>> {
	if (!existsSync(logPath)) return [];
	let raw: string;
	try {
		raw = readFileSync(logPath, "utf8");
	} catch {
		return [];
	}
	const lines = raw.split("\n").filter((line) => line.trim());
	const recent = limit > 0 ? lines.slice(-limit) : lines;
	const records: Array<Record<string, unknown>> = [];
	for (const line of recent) {
		try {
			const record = JSON.parse(line) as Record<string, unknown>;
			if (record && typeof record === "object") records.push(record);
		} catch {
			// a partially written line at the tail is expected while a worker runs
		}
	}
	return records;
}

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


// ---------------------------------------------------------------------------
// search across transcripts
// ---------------------------------------------------------------------------

export interface SearchHit {
	dispatchId: string;
	/** 1-based line number in the JSONL file, so a hit can be traced back. */
	line: number;
	kind: LogEntry["kind"];
	text: string;
}

function matches(tokens: string[], text: string): boolean {
	const haystack = text.toLowerCase();
	return tokens.every((token) => haystack.includes(token));
}

/** Every rendered entry of one log that matches all tokens. */
export function searchTranscript(logPath: string, query: string, limit = 20): SearchHit[] {
	const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0 || limit <= 0) return [];
	let raw: string;
	try {
		raw = readFileSync(logPath, "utf8");
	} catch {
		return [];
	}
	const dispatchId = logPath.split("/").pop()?.replace(/\.jsonl$/, "") ?? logPath;
	const hits: SearchHit[] = [];
	const lines = raw.split("\n");
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (!line?.trim()) continue;
		const entry = renderLogLine(line);
		if (!entry) continue;
		const text = redact(entry.text);
		if (!matches(tokens, text)) continue;
		hits.push({ dispatchId, line: index + 1, kind: entry.kind, text });
		if (hits.length >= limit) break;
	}
	return hits;
}

/** Search every log in a store, newest dispatch files first. */
export function searchLogs(
	logsDir: string,
	query: string,
	options: { limit?: number; dispatches?: string[] } = {},
): SearchHit[] {
	if (!existsSync(logsDir)) return [];
	const limit = options.limit ?? 40;
	if (limit <= 0) return [];
	const wanted = options.dispatches ? new Set(options.dispatches) : undefined;
	let files: string[];
	try {
		files = readdirSync(logsDir).filter((file) => file.endsWith(".jsonl"));
	} catch {
		return [];
	}
	files.sort();
	const hits: SearchHit[] = [];
	for (const file of files) {
		const dispatchId = file.replace(/\.jsonl$/, "");
		if (wanted && !wanted.has(dispatchId)) continue;
		const found = searchTranscript(join(logsDir, file), query, limit - hits.length);
		hits.push(...found);
		if (hits.length >= limit) break;
	}
	return hits;
}
