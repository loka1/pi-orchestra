/**
 * The small bit of git the coordinator needs: which commit a dispatch started
 * from, and what changed since. Everything degrades to a message when the
 * working directory is not a repository.
 */

import { execFileSync } from "node:child_process";

export interface DiffSummary {
	/** Short stat lines plus the file count. */
	stat: string;
	/** Full patch, possibly clipped. */
	diff: string;
	/** Changed files, parsed from --numstat, plus untracked ones. */
	files: string[];
	/** Files git does not track yet (they are not in the patch). */
	untracked: string[];
	base: string;
	head: string;
	clipNote?: string;
}

function git(cwd: string, args: string[]): string | undefined {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 8 * 1024 * 1024,
		}).trim();
	} catch {
		return undefined;
	}
}

/** Current HEAD, or undefined outside a git repository. */
export function gitHead(cwd: string): string | undefined {
	return git(cwd, ["rev-parse", "HEAD"]);
}

/** True when `base` is still a commit in this repository. */
export function isCommit(cwd: string, base: string | undefined): boolean {
	if (!base) return false;
	return git(cwd, ["cat-file", "-e", `${base}^{commit}`]) !== undefined;
}

/**
 * Diff from `base` to the working tree (tracked files only), clipped to
 * `maxLines`. Returns undefined when git or the base commit is unavailable.
 */
export function gitDiff(cwd: string, base: string | undefined, options: { maxLines?: number } = {}): DiffSummary | undefined {
	if (!base || !isCommit(cwd, base)) return undefined;
	const head = gitHead(cwd);
	const stat = git(cwd, ["diff", "--stat", base]) ?? "";
	const patch = git(cwd, ["diff", base]) ?? "";
	const numstat = git(cwd, ["diff", "--numstat", base]) ?? "";
	const files = numstat
		.split("\n")
		.map((line) => line.split("\t")[2])
		.filter((name): name is string => Boolean(name));
	const untracked = (git(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "")
		.split("\n")
		.filter(Boolean);
	const maxLines = options.maxLines ?? 600;
	const lines = patch.split("\n");
	const clipped = lines.slice(0, maxLines);
	return {
		base,
		head: head ?? "",
		stat,
		diff: clipped.join("\n"),
		files: [...files, ...untracked],
		untracked,
		clipNote: lines.length > maxLines ? `… ${lines.length - maxLines} more diff lines (raise maxLines or use git diff)` : undefined,
	};
}

/** Compact change summary: tracked stats plus a list of untracked files. */
export function statText(summary: DiffSummary | undefined): string {
	if (!summary) return "(no diff available)";
	const parts: string[] = [];
	if (summary.stat) parts.push(summary.stat);
	if (summary.untracked.length > 0) parts.push(`untracked: ${summary.untracked.join(", ")}`);
	return parts.join("\n") || "(no changes)";
}

/** Text form for the tool and the browser pager. */
export function diffReport(summary: DiffSummary | undefined, header: string): string {
	if (!summary) return `${header}\n(no diff available: not a git repository, or the recorded base commit is gone)`;
	const lines = [header, `base ${summary.base.slice(0, 12)}${summary.head ? ` → working tree (HEAD ${summary.head.slice(0, 12)})` : ""}`];
	if (summary.files.length === 0) {
		lines.push("", "No changed files.");
		return lines.join("\n");
	}
	lines.push("", statText(summary));
	lines.push("", summary.diff || "(no tracked changes to show; untracked files are listed above)");
	if (summary.clipNote) lines.push(summary.clipNote);
	return lines.join("\n");
}
