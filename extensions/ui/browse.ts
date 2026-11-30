/**
 * Interactive browser for runs, tasks and workers.
 *
 * A pi widget cannot take keyboard focus, so navigation lives in
 * `ctx.ui.custom()`. This module owns only the components; the command in
 * `orchestra.ts` supplies items and performs the actions the component returns.
 */

import { getSelectListTheme } from "@earendil-works/pi-coding-agent";
import { Key, SelectList, type SelectListTheme, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { BrowseItem, BrowseScope, BrowseSort } from "../lib/format.ts";
import { shortId } from "../lib/format.ts";

export type BrowseResult =
	| { kind: "close" }
	| { kind: "open"; item: BrowseItem }
	| { kind: "message"; item: BrowseItem }
	| { kind: "stop"; item: BrowseItem }
	| { kind: "stopMany"; items: BrowseItem[] }
	| { kind: "retry"; items: BrowseItem[] }
	| { kind: "copy"; items: BrowseItem[] }
	| { kind: "follow"; item: BrowseItem }
	| { kind: "log"; item: BrowseItem }
	| { kind: "diff"; item: BrowseItem }
	| { kind: "join"; item: BrowseItem }
	| { kind: "useRun"; item: BrowseItem };

export interface BrowseSession {
	scope: BrowseScope;
	filter: string;
	selectedId?: string;
	sort?: BrowseSort;
	/** Ids ticked with space, for bulk actions. */
	marked?: string[];
}

export interface BrowseHooks {
	items: (scope: BrowseScope, filter: string, sort: BrowseSort) => BrowseItem[];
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

/**
 * Page/home/end keys, matched defensively: different terminals send different
 * sequences, and a user keybinding may have moved the default action.
 */
function navKey(
	data: string,
	keybindings: { matches(data: string, action: string): boolean },
): "pageUp" | "pageDown" | "home" | "end" | undefined {
	// CSI with modifiers: \x1b[5~, \x1b[5;2~, \x1b[5;5~ (ctrl), \x1b[[5~ …
	if (keybindings.matches(data, "tui.select.pageUp") || matchesKey(data, Key.pageUp) || /^\x1b\[\[?5[;0-9]*~$/.test(data)) {
		return "pageUp";
	}
	if (keybindings.matches(data, "tui.select.pageDown") || matchesKey(data, Key.pageDown) || /^\x1b\[\[?6[;0-9]*~$/.test(data)) {
		return "pageDown";
	}
	if (
		matchesKey(data, Key.home) ||
		/^\x1b\[(H|1~|7~|1;\d+H|7;\d+~)$/.test(data)
	) {
		return "home";
	}
	if (matchesKey(data, Key.end) || /^\x1b\[(F|4~|8~|1;\d+F|8;\d+~)$/.test(data)) {
		return "end";
	}
	return undefined;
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
		sort: hooks.initial?.sort ?? "priority",
		marked: hooks.initial?.marked ?? [],
	};
	let marked = new Set<string>(session.marked ?? []);
	const currentItems = () => hooks.items(session.scope, session.filter, session.sort ?? "priority");

	let searching = false;
	let list: SelectList | undefined;
	let pageSize = 10;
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
		const items = currentItems();
		const nextSignature = `${session.scope}|${session.filter}|${session.sort}|${[...marked].sort().join(",")}|${items
			.map((item) => `${item.id}:${item.status}`)
			.join(",")}`;
		if (list && !force && nextSignature === signature) return list;
		signature = nextSignature;

		const previous = list?.getSelectedItem()?.value ?? session.selectedId;
		const maxVisible = Math.max(5, Math.min(20, (tui.terminal?.rows ?? 30) - 10));
		pageSize = maxVisible;
		const next = new SelectList(
			items.map((item) => ({
				value: item.id,
				label: `${marked.has(item.id) ? "▣" : item.glyph} ${fitLabel(item.title)}`,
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
			: `↑↓ · ⏎ · j join · d log · D diff · space mark${marked.size ? `(${marked.size})` : ""} · x stop · r retry · c copy · s/t · tab · q`;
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
			const item = currentItems().find((candidate) => candidate.id === selected.value);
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
		if (data === "/") {
			searching = true;
			repaintSoon();
			return;
		}
		if (data === "s" || data === "t") {
			session.sort = data === "s" ? "cost" : "time";
			rebuild(true);
			repaintSoon();
			return;
		}
		if (keybindings.matches(data, "tui.select.up")) {
			active.handleInput(data);
			repaintSoon();
			return;
		}
		if (keybindings.matches(data, "tui.select.down")) {
			active.handleInput(data);
			repaintSoon();
			return;
		}
		// Movement is computed here rather than delegated, so page/home/end behave the
		// same whatever the terminal sends and whatever the keybinding is called.
		const nav = navKey(data, keybindings);
		if (nav) {
			const items = currentItems();
			if (items.length > 0) {
				const current = active.getSelectedItem();
				const index = current ? Math.max(0, items.findIndex((entry) => entry.id === current.value)) : 0;
				const step = pageSize;
				const target =
					nav === "home"
						? 0
						: nav === "end"
							? items.length - 1
							: nav === "pageUp"
								? index - step
								: index + step;
				active.setSelectedIndex(Math.max(0, Math.min(items.length - 1, target)));
			}
			repaintSoon();
			return;
		}
		if (data === "g" || data === "G") {
			const items = currentItems();
			if (items.length > 0) active.setSelectedIndex(data === "g" ? 0 : items.length - 1);
			repaintSoon();
			return;
		}
		if (data === "\u0004" || data === "\u0006") {
			// ctrl+d / ctrl+f: half page down / down a page
			const items = currentItems();
			const current = active.getSelectedItem();
			const index = current ? Math.max(0, items.findIndex((entry) => entry.id === current.value)) : 0;
			const step = data === "\u0004" ? Math.max(1, Math.floor(pageSize / 2)) : pageSize;
			active.setSelectedIndex(Math.max(0, Math.min(items.length - 1, index + step)));
			repaintSoon();
			return;
		}
		if (data === "\u0015" || data === "\u0002") {
			// ctrl+u / ctrl+b: half page up / up a page
			const items = currentItems();
			const current = active.getSelectedItem();
			const index = current ? Math.max(0, items.findIndex((entry) => entry.id === current.value)) : 0;
			const step = data === "\u0015" ? Math.max(1, Math.floor(pageSize / 2)) : pageSize;
			active.setSelectedIndex(Math.max(0, Math.min(items.length - 1, index - step)));
			repaintSoon();
			return;
		}

		const selected = active.getSelectedItem();
		const item = selected ? currentItems().find((candidate) => candidate.id === selected.value) : undefined;
		// Bulk actions use the marked set when there is one, otherwise the cursor row.
		const targets = (): BrowseItem[] => {
			const items = currentItems();
			const picked = items.filter((candidate) => marked.has(candidate.id));
			if (picked.length > 0) return picked;
			return item ? [item] : [];
		};

		switch (data) {
			case " ":
				if (!item) return;
				if (marked.has(item.id)) marked.delete(item.id);
				else marked.add(item.id);
				session.marked = [...marked];
				rebuild(true);
				repaintSoon();
				return;
			case "c": {
				const picked = targets();
				if (picked.length > 0) done({ kind: "copy", items: picked });
				return;
			}
			case "m": {
				if (marked.size === 0 && item) done({ kind: "message", item });
				else if (marked.size > 1) done({ kind: "message", item: targets()[0] as BrowseItem });
				else if (item) done({ kind: "message", item });
				return;
			}
			case "r": {
				const picked = targets();
				if (picked.length > 0) done({ kind: "retry", items: picked });
				return;
			}
			case "x": {
				const picked = targets();
				if (picked.length === 0) return;
				if (picked.length === 1) done({ kind: "stop", item: picked[0] as BrowseItem });
				else done({ kind: "stopMany", items: picked });
				return;
			}
			case "f":
				if (item) done({ kind: "follow", item });
				return;
			case "d":
				if (item) done({ kind: "log", item });
				return;
			case "D":
				if (item) done({ kind: "diff", item });
				return;
			case "j":
				if (item) done({ kind: "join", item });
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
				theme.fg("dim", "↑↓ scroll · pgup/pgdn · home/end · g/G · ctrl+d/u · f follow · esc back"),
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
			const nav = navKey(data, keybindings);
			if (keybindings.matches(data, "tui.select.up") || data === "k") {
				following = false;
				offset -= 1;
			} else if (keybindings.matches(data, "tui.select.down") || data === "j") {
				following = false;
				offset += 1;
			} else if (nav === "pageUp") {
				following = false;
				offset -= size;
			} else if (nav === "pageDown" || data === " ") {
				following = false;
				offset += size;
			} else if (nav === "home" || data === "g") {
				following = false;
				offset = 0;
			} else if (nav === "end" || data === "G") {
				following = true;
				offset = Number.MAX_SAFE_INTEGER;
			} else if (data === "\u0004" || data === "\u0006") {
				// ctrl+d / ctrl+f: half page down / page down
				following = false;
				offset += data === "\u0004" ? Math.max(1, Math.floor(size / 2)) : size;
			} else if (data === "\u0015" || data === "\u0002") {
				following = false;
				offset -= data === "\u0015" ? Math.max(1, Math.floor(size / 2)) : size;
			} else return;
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
