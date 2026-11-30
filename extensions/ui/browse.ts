/**
 * Interactive browser for runs, tasks and workers.
 *
 * A pi widget cannot take keyboard focus, so navigation lives in
 * `ctx.ui.custom()`. This module owns only the components; the command in
 * `orchestra.ts` supplies items and performs the actions the component returns.
 */

import { getSelectListTheme } from "@earendil-works/pi-coding-agent";
import { Key, SelectList, type SelectListTheme, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { BrowseItem, BrowseScope } from "../lib/format.ts";
import { shortId } from "../lib/format.ts";

export type BrowseResult =
	| { kind: "close" }
	| { kind: "open"; item: BrowseItem }
	| { kind: "message"; item: BrowseItem }
	| { kind: "stop"; item: BrowseItem }
	| { kind: "follow"; item: BrowseItem }
	| { kind: "log"; item: BrowseItem }
	| { kind: "useRun"; item: BrowseItem };

export interface BrowseSession {
	scope: BrowseScope;
	filter: string;
	selectedId?: string;
}

export interface BrowseHooks {
	items: (scope: BrowseScope, filter: string) => BrowseItem[];
	title: () => string;
	initial?: Partial<BrowseSession>;
	/** Called once while mounted so the host can repaint the component on state changes. */
	onMount?: (repaint: () => void) => void;
}

const SCOPES: BrowseScope[] = ["tasks", "workers", "runs"];

interface Theme {
	fg: (color: string, text: string) => string;
	bold: (text: string) => string;
}

function statusColor(item: BrowseItem): string {
	if (item.status === "question") return "warning";
	if (item.status === "running" || item.status === "starting") return "accent";
	if (item.status === "timeout" || item.status === "failed" || item.status === "lost") return "error";
	if (item.status === "done" || item.status === "settled") return "success";
	return "muted";
}

export function createBrowseComponent(
	tui: { requestRender(force?: boolean): void; terminal: { rows: number; columns: number } },
	theme: Theme,
	keybindings: { matches(data: string, action: string): boolean },
	done: (result: BrowseResult) => void,
	hooks: BrowseHooks,
) {
	const session: BrowseSession = {
		scope: hooks.initial?.scope ?? "tasks",
		filter: hooks.initial?.filter ?? "",
		selectedId: hooks.initial?.selectedId,
	};

	let searching = false;
	let list: SelectList | undefined;
	let signature = "";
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

	hooks.onMount?.(repaintSoon);

	function rebuild(force = false): SelectList {
		const items = hooks.items(session.scope, session.filter);
		const nextSignature = `${session.scope}|${session.filter}|${items.map((item) => `${item.id}:${item.status}`).join(",")}`;
		if (list && !force && nextSignature === signature) return list;
		signature = nextSignature;

		const previous = list?.getSelectedItem()?.value ?? session.selectedId;
		const maxVisible = Math.max(5, Math.min(20, (tui.terminal?.rows ?? 30) - 10));
		const next = new SelectList(
			items.map((item) => ({
				value: item.id,
				label: `${item.glyph} ${fitLabel(item.title)}`,
				description: `${item.status}${item.meta ? ` · ${item.meta}` : ""}`,
			})),
			maxVisible,
			getSelectListTheme() as SelectListTheme,
		);
		next.onSelect = (selected) => {
			const item = items.find((candidate) => candidate.id === selected.value);
			if (item) done({ kind: "open", item });
		};
		next.onCancel = () => done({ kind: "close" });
		next.onSelectionChange = (selected) => {
			session.selectedId = selected.value;
		};
		if (previous) {
			const index = items.findIndex((item) => item.id === previous);
			if (index >= 0) next.setSelectedIndex(index);
		}
		list = next;
		return next;
	}

	function statusBar(): string {
		const scope = SCOPES.map((value) => (value === session.scope ? theme.bold(value) : theme.fg("dim", value))).join(
			theme.fg("dim", " · "),
		);
		const search = searching
			? theme.fg("accent", `search: ${session.filter || "…"}`)
			: session.filter
				? theme.fg("accent", `filter: ${session.filter}`)
				: theme.fg("dim", "/ search");
		return `${scope}    ${search}`;
	}

	function footer(): string {
		const keys = searching
			? "type to filter · enter keep · esc clear"
			: "↑↓ move · enter open · d log · tab scope · m message · x stop · f follow · o use run · q quit";
		return theme.fg("dim", keys);
	}

	function handleInput(data: string): void {
		const active = list ?? rebuild(true);

		// Search mode owns printable input and backspace.
		if (searching) {
			if (keybindings.matches(data, "tui.select.cancel")) {
				searching = false;
				session.filter = "";
				rebuild(true);
				repaintSoon();
				return;
			}
			if (keybindings.matches(data, "tui.select.confirm")) {
				searching = false;
				repaintSoon();
				return;
			}
			if (matchesKey(data, Key.backspace)) {
				session.filter = session.filter.slice(0, -1);
				rebuild(true);
				repaintSoon();
				return;
			}
			if (data.length === 1 && data >= " " && data !== "\u001b") {
				session.filter += data;
				rebuild(true);
				repaintSoon();
				return;
			}
			return;
		}

		if (keybindings.matches(data, "tui.select.cancel")) {
			if (session.filter) {
				session.filter = "";
				rebuild(true);
				repaintSoon();
				return;
			}
			done({ kind: "close" });
			return;
		}
		if (keybindings.matches(data, "tui.select.confirm")) {
			const selected = active.getSelectedItem();
			if (!selected) return;
			const item = hooks
				.items(session.scope, session.filter)
				.find((candidate) => candidate.id === selected.value);
			if (item) done({ kind: "open", item });
			return;
		}
		if (matchesKey(data, Key.tab)) {
			const index = SCOPES.indexOf(session.scope);
			session.scope = SCOPES[(index + 1) % SCOPES.length] as BrowseScope;
			rebuild(true);
			repaintSoon();
			return;
		}
		if (data === "/" || data === "s") {
			searching = true;
			repaintSoon();
			return;
		}
		if (keybindings.matches(data, "tui.select.up") || data === "k") {
			active.handleInput(data === "k" ? "\u001b[A" : data);
			repaintSoon();
			return;
		}
		if (keybindings.matches(data, "tui.select.down") || data === "j") {
			active.handleInput(data === "j" ? "\u001b[B" : data);
			repaintSoon();
			return;
		}
		if (keybindings.matches(data, "tui.select.pageUp") || keybindings.matches(data, "tui.select.pageDown")) {
			active.handleInput(data);
			repaintSoon();
			return;
		}

		const selected = active.getSelectedItem();
		const item = selected
			? hooks.items(session.scope, session.filter).find((candidate) => candidate.id === selected.value)
			: undefined;

		switch (data) {
			case "m":
				if (item) done({ kind: "message", item });
				return;
			case "x":
				if (item) done({ kind: "stop", item });
				return;
			case "f":
				if (item) done({ kind: "follow", item });
				return;
			case "d":
				if (item) done({ kind: "log", item });
				return;
			case "o":
				if (item) done({ kind: "useRun", item });
				return;
			case "q":
				done({ kind: "close" });
				return;
			default:
				return;
		}
	}

	return {
		render(width: number): string[] {
			if (cachedLines && cachedWidth === width) return cachedLines;
			const active = rebuild();
			const heading = truncateToWidth(theme.bold(hooks.title()), width);
			const body = active.render(Math.max(20, width));
			const lines = [heading, statusBar(), "", ...body, "", footer()];
			cachedWidth = width;
			cachedLines = lines.map((line) => truncateToWidth(line, width));
			return cachedLines;
		},
		handleInput,
		invalidate,
	};
}

// ---------------------------------------------------------------------------
// detail view
// ---------------------------------------------------------------------------

export interface DetailOptions {
	title: string;
	lines: () => string[];
	/** Start at the tail and keep following (used for the live log pager). */
	follow?: boolean;
	onMount?: (repaint: () => void) => void;
}

export function createDetailComponent(
	tui: { requestRender(force?: boolean): void; terminal: { rows: number; columns: number } },
	theme: Theme,
	keybindings: { matches(data: string, action: string): boolean },
	done: (result: { kind: "back" | "close" }) => void,
	options: DetailOptions,
) {
	let offset = 0;
	let following = options.follow ?? false;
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
	options.onMount?.(repaintSoon);

	const windowSize = () => Math.max(5, (tui.terminal?.rows ?? 30) - 6);

	return {
		render(width: number): string[] {
			if (cachedLines && cachedWidth === width) return cachedLines;
			const all = options.lines();
			const size = windowSize();
			if (following) offset = Math.max(0, all.length - size);
			offset = Math.max(0, Math.min(offset, Math.max(0, all.length - size)));
			const view = all.slice(offset, offset + size);
			const scrollParts: string[] = [];
			if (all.length > size) scrollParts.push(` ${offset + 1}-${offset + view.length}/${all.length}`);
			scrollParts.push(following ? "follow: on" : "follow: off");
			const scroll = theme.fg("dim", scrollParts.join(" · "));
			const lines = [
				truncateToWidth(theme.bold(options.title), width),
				scroll,
				"",
				...view.map((line) => truncateToWidth(line, width)),
				"",
				theme.fg("dim", "↑↓ scroll · pgup/pgdn page · f follow · esc back · q back"),
			];
			cachedWidth = width;
			cachedLines = lines;
			return lines;
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel") || data === "q" || data === "h") {
				done({ kind: "back" });
				return;
			}
			const size = windowSize();
			if (data === "f") {
				// Follow the tail (live) or freeze the view where it is.
				following = !following;
				if (following) offset = Number.MAX_SAFE_INTEGER;
				repaintSoon();
				return;
			}
			if (keybindings.matches(data, "tui.select.up") || data === "k") {
				following = false;
				offset -= 1;
			}
			else if (keybindings.matches(data, "tui.select.down") || data === "j") {
				following = false;
				offset += 1;
			}
			else if (keybindings.matches(data, "tui.select.pageUp")) {
				following = false;
				offset -= size;
			}
			else if (keybindings.matches(data, "tui.select.pageDown") || data === " ") offset += size;
			else if (matchesKey(data, Key.home)) {
				following = false;
				offset = 0;
			}
			else if (matchesKey(data, Key.end)) {
				following = true;
				offset = Number.MAX_SAFE_INTEGER;
			}
			else return;
			repaintSoon();
		},
		invalidate,
	};
}

function fitLabel(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > 64 ? `${flat.slice(0, 63)}…` : flat;
}

export function detailTitle(item: BrowseItem): string {
	return `${item.glyph} ${item.title}  [${shortId(item.id)} ${item.status}]`;
}
