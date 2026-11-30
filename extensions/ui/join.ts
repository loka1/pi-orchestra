/**
 * Joined worker chat.
 *
 * A full-screen conversation with one worker: its messages, thinking and tool
 * calls, plus a composer that sends straight to that process. It is a view, not
 * a runtime: the worker, its task and the run are untouched by joining.
 */

import { Input, type KeybindingsManager, matchesKey, Key, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ChatBlock } from "../lib/chat.ts";
import { shortId } from "../lib/format.ts";

export type JoinExit = "orchestra" | "main";

export interface JoinHooks {
	/** Title, e.g. "joined dispatch_9c4e …". */
	title: () => string;
	/** Status lines under the title (status, model, usage). */
	header: () => string[];
	/** The whole conversation. */
	blocks: () => ChatBlock[];
	/** Send typed text to the worker; returns a note to show, or an error message. */
	send: (text: string) => Promise<string | undefined>;
	/** Handle a slash command typed in the composer; returns a note or undefined. */
	command: (
		command: string,
		argument: string,
		exit: (target: JoinExit) => void,
	) => Promise<string | undefined>;
	/** Open the full editor (ctrl+e) and return its content. */
	editor: (current: string) => Promise<string | undefined>;
	onMount?: (repaint: () => void) => void;
}

interface Theme {
	fg: (color: string, text: string) => string;
	bold: (text: string) => string;
}

function wrap(text: string, width: number): string[] {
	const lines: string[] = [];
	for (const paragraph of text.split("\n")) {
		if (paragraph.trim() === "") {
			lines.push("");
			continue;
		}
		lines.push(...wrapTextWithAnsi(paragraph, Math.max(10, width)));
	}
	return lines;
}

const TOOL_LINES = 6;

export function createJoinComponent(
	tui: { requestRender(force?: boolean): void; terminal: { rows: number; columns: number } },
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (exit: JoinExit) => void,
	hooks: JoinHooks,
) {
	const input = new Input({ placeholder: "message this worker — /help for commands" });
	input.focused = true;

	let offset = 0;
	let following = true;
	let showThinking = false;
	let expanded = new Set<number>();
	let note: string | undefined;
	let busy = false;
	let cachedWidth = -1;
	let cachedLines: string[] | undefined;

	const invalidate = () => {
		cachedWidth = -1;
		cachedLines = undefined;
	};
	const repaintSoon = () => {
		invalidate();
		tui.requestRender();
	};
	hooks.onMount?.(() => {
		// New worker output should not reset the scroll position unless we are following.
		repaintSoon();
	});

	const bodyRows = () => Math.max(6, (tui.terminal?.rows ?? 30) - 8);

	function blockLines(block: ChatBlock, width: number, index: number): string[] {
		const out: string[] = [];
		switch (block.kind) {
			case "user":
				out.push(theme.fg("accent", "▶ you"));
				out.push(...wrap(block.text, width - 2).map((line) => `  ${line}`));
				out.push("");
				break;
			case "assistant":
				out.push(theme.fg("success", "◆ worker"));
				out.push(...wrap(block.text, width - 2).map((line) => `  ${line}`));
				out.push("");
				break;
			case "thinking":
				if (!showThinking) break;
				out.push(theme.fg("dim", "  (thinking)"));
				out.push(...wrap(block.text, width - 4).map((line) => theme.fg("dim", `    ${line}`)));
				out.push("");
				break;
			case "tool": {
				const head = `${theme.fg("accent", "→")} ${theme.bold(block.name ?? "tool")}${block.text ? ` ${theme.fg("dim", block.text)}` : ""}`;
				out.push(`  ${truncateToWidth(head, width - 2)}`);
				break;
			}
			case "result": {
				const isExpanded = expanded.has(index);
				const lines = block.text.split("\n");
				const shown = isExpanded ? lines : lines.slice(0, TOOL_LINES);
				for (const line of shown) {
					const prefix = block.isError ? theme.fg("error", "    ✗ ") : theme.fg("dim", "    ");
					out.push(`${prefix}${truncateToWidth(line, Math.max(10, width - 6))}`);
				}
				if (!isExpanded && lines.length > TOOL_LINES) {
					out.push(theme.fg("dim", `    … ${lines.length - TOOL_LINES} more lines (ctrl+o expand)`));
				}
				if (isExpanded) out.push("");
				break;
			}
			case "error":
				out.push(...wrap(block.text, width - 2).map((line) => theme.fg("error", `✗ ${line}`)));
				out.push("");
				break;
			case "start":
			case "settle":
			case "note":
				out.push(theme.fg("dim", `— ${truncateToWidth(block.text, width - 4)} —`));
				break;
		}
		return out;
	}

	function body(width: number): string[] {
		const blocks = hooks.blocks();
		const lines: string[] = [];
		blocks.forEach((block, index) => {
			lines.push(...blockLines(block, width, index));
		});
		if (blocks.length === 0) lines.push(theme.fg("dim", "No messages yet. Type below to start the conversation."));
		return lines;
	}

	async function submit(): Promise<void> {
		const value = input.getValue().trim();
		if (!value) return;
		input.setValue("");
		if (value.startsWith("/")) {
			const [command, ...rest] = value.slice(1).split(/\s+/);
			if (!command) return;
			note = await hooks.command(command.toLowerCase(), rest.join(" "), done);
			repaintSoon();
			return;
		}
		busy = true;
		following = true;
		note = "sending…";
		repaintSoon();
		try {
			note = await hooks.send(value);
		} catch (error) {
			note = error instanceof Error ? error.message : String(error);
		} finally {
			busy = false;
			repaintSoon();
		}
	}

	input.onSubmit = () => {
		void submit();
	};
	input.onEscape = () => {
		if (input.getValue()) {
			input.setValue("");
			repaintSoon();
			return;
		}
		done("orchestra");
	};

	function scroll(delta: number): void {
		following = false;
		offset += delta;
		repaintSoon();
	}

	function handleInput(data: string): void {
		// Navigation and mode keys first; everything else belongs to the composer.
		if (matchesKey(data, Key.pageUp) || data === "\x1b[5~") return scroll(-(bodyRows() - 2));
		if (matchesKey(data, Key.pageDown) || data === "\x1b[6~") return scroll(bodyRows() - 2);
		if (matchesKey(data, Key.home)) {
			following = false;
			offset = 0;
			return repaintSoon();
		}
		if (matchesKey(data, Key.end)) {
			following = true;
			offset = Number.MAX_SAFE_INTEGER;
			return repaintSoon();
		}
		if (matchesKey(data, Key.up)) return scroll(-1);
		if (matchesKey(data, Key.down)) return scroll(1);
		if (data === "\u000F") {
			// ctrl+o: expand every tool result in view
			expanded = expanded.size > 0 ? new Set() : new Set(hooks.blocks().map((_block, index) => index));
			return repaintSoon();
		}
		if (data === "\u0014") {
			// ctrl+t: thinking blocks
			showThinking = !showThinking;
			return repaintSoon();
		}
		if (data === "\u0005") {
			// ctrl+e: full editor
			void (async () => {
				const text = await hooks.editor(input.getValue());
				if (typeof text === "string") {
					input.setValue(text.replace(/\n/g, " "));
					repaintSoon();
				}
			})();
			return;
		}
		if (data === "\u0007") {
			// ctrl+g: back to the main session
			done("main");
			return;
		}
		if (keybindings.matches(data, "tui.select.cancel") && !input.getValue()) {
			done("orchestra");
			return;
		}
		input.handleInput(data);
		repaintSoon();
	}

	return {
		render(width: number): string[] {
			if (cachedLines && cachedWidth === width) return cachedLines;
			const all = body(width);
			const size = bodyRows();
			if (following) offset = Math.max(0, all.length - size);
			offset = Math.max(0, Math.min(offset, Math.max(0, all.length - size)));
			const view = all.slice(offset, offset + size);

			const head = [truncateToWidth(theme.bold(hooks.title()), width), ...hooks.header().map((line) => truncateToWidth(line, width))];
			const scrollParts: string[] = [];
			if (all.length > size) scrollParts.push(`${offset + 1}-${offset + view.length}/${all.length}`);
			scrollParts.push(following ? "live" : "paused");
			if (showThinking) scrollParts.push("thinking on");
			const status = theme.fg("dim", scrollParts.join(" · "));

			const separator = theme.fg("dim", "─".repeat(Math.max(10, width)));
			const composer = input
				.render(width)
				.map((line) => truncateToWidth(line, width));
			const hints = theme.fg(
				"dim",
				"enter send · ctrl+e editor · ctrl+t think · ctrl+o tools · ctrl+g main · esc orchestra",
			);
			const noteLine = note ? truncateToWidth(theme.fg("accent", note), width) : undefined;

			const lines = [
				...head,
				status,
				separator,
				...view,
				separator,
				...composer,
				...(noteLine ? [noteLine] : []),
				hints,
			];
			cachedWidth = width;
			cachedLines = lines.map((line) => truncateToWidth(line, width));
			return cachedLines;
		},
		handleInput,
		invalidate,
	};
}

export function joinTitle(dispatch: { id: string; agent: string; status: string }): string {
	return `⤷ joined ${shortId(dispatch.id)} · ${dispatch.agent} · ${dispatch.status}`;
}
