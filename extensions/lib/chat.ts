/**
 * Worker conversation blocks.
 *
 * The JSONL event stream is fine for a transcript, but joining a worker means
 * reading a conversation: who said what, which tool ran, what came back. This
 * module turns raw events into those blocks once, so the joined view, the log
 * pager and the text output all render the same thing.
 */

import { toolArgsSummary } from "./log.ts";

export type ChatBlockKind = "user" | "assistant" | "thinking" | "tool" | "result" | "error" | "start" | "settle" | "note";

export interface ChatBlock {
	kind: ChatBlockKind;
	text: string;
	/** Tool name, for `kind: "tool"`. */
	name?: string;
	/** Tool result that failed. */
	isError?: boolean;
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

/**
 * The dispatch preamble is long boilerplate; in a joined chat only its brief
 * matters, so keep the task/continuation section and drop the rules.
 */
function condensePreamble(text: string): string {
	if (!text.includes("You are worker ")) return text;
	for (const heading of ["## Task", "## Continue with"]) {
		const start = text.indexOf(heading);
		if (start === -1) continue;
		const body = text.slice(start + heading.length);
		const end = body.indexOf("\n## ");
		const section = (end === -1 ? body : body.slice(0, end)).trim();
		if (section) return section;
	}
	return text;
}

/** Text blocks and thinking blocks of one assistant message, in order. */
function assistantBlocks(content: unknown): ChatBlock[] {
	if (!Array.isArray(content)) {
		const text = blockText(content);
		return text ? [{ kind: "assistant", text }] : [];
	}
	const blocks: ChatBlock[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const typed = block as { type?: string; text?: string; thinking?: string };
		if (typed.type === "thinking" && typeof typed.thinking === "string" && typed.thinking.trim()) {
			blocks.push({ kind: "thinking", text: typed.thinking.trim() });
		} else if (typed.type === "text" && typeof typed.text === "string" && typed.text.trim()) {
			blocks.push({ kind: "assistant", text: typed.text.trim() });
		}
	}
	return blocks;
}

/** Map one RPC event to zero or more conversation blocks. */
export function chatBlockFromEvent(record: Record<string, unknown>): ChatBlock[] {
	switch (record.type) {
		case "agent_start":
			return [{ kind: "start", text: "worker started" }];
		case "agent_settled":
			return [{ kind: "settle", text: record.aborted === true ? "settled (aborted)" : "worker settled" }];
		case "tool_execution_start": {
			const args = record.args as Record<string, unknown> | undefined;
			return [
				{
					kind: "tool",
					name: String(record.toolName ?? "tool"),
					text: toolArgsSummary(args).trim(),
				},
			];
		}
		case "tool_execution_end": {
			const text = blockText((record.result as { content?: unknown } | undefined)?.content);
			return [
				{
					kind: "result",
					text: text || (record.isError === true ? "(tool failed)" : "(no output)"),
					isError: record.isError === true,
				},
			];
		}
		case "message_end": {
			const message = record.message as { role?: string; content?: unknown } | undefined;
			if (!message) return [];
			if (message.role === "assistant") return assistantBlocks(message.content);
			if (message.role === "user") {
				const text = blockText(message.content);
				return text ? [{ kind: "user", text: condensePreamble(text) }] : [];
			}
			// Tool results are already covered by tool_execution_end.
			return [];
		}
		case "error":
		case "agent_error": {
			const text = String(record.message ?? record.error ?? "worker error");
			return [{ kind: "error", text }];
		}
		default:
			return [];
	}
}

/** Conversation for a whole event stream, dropping the empty noise. */
export function chatBlocks(events: Array<Record<string, unknown>>): ChatBlock[] {
	const blocks: ChatBlock[] = [];
	for (const event of events) {
		for (const block of chatBlockFromEvent(event)) {
			const previous = blocks[blocks.length - 1];
			// Consecutive assistant paragraphs from the same message read as one block.
			if (block.kind === "assistant" && previous?.kind === "assistant") {
				previous.text = `${previous.text}\n\n${block.text}`;
				continue;
			}
			blocks.push(block);
		}
	}
	return blocks;
}

/** Plain-text form, used by `action=chat`, tests and non-TUI modes. */
export function chatText(blocks: ChatBlock[], options: { thinking?: boolean; tools?: boolean } = {}): string {
	const lines: string[] = [];
	const showThinking = options.thinking ?? false;
	const showTools = options.tools ?? true;
	for (const block of blocks) {
		switch (block.kind) {
			case "user":
				lines.push(`▶ you: ${block.text}`, "");
				break;
			case "assistant":
				lines.push(`◆ worker: ${block.text}`, "");
				break;
			case "thinking":
				if (showThinking) lines.push(`  (thinking) ${block.text}`, "");
				break;
			case "tool":
				if (showTools) lines.push(`  → ${block.name ?? "tool"} ${block.text}`.trimEnd());
				break;
			case "result":
				if (showTools) lines.push(`    ${block.isError ? "✗ " : ""}${block.text.split("\n")[0]}`, "");
				break;
			case "error":
				lines.push(`✗ ${block.text}`, "");
				break;
			case "start":
			case "settle":
				lines.push(`— ${block.text} —`, "");
				break;
			case "note":
				lines.push(`· ${block.text}`, "");
				break;
		}
	}
	return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
