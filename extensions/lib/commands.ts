/**
 * `/orchestra` argument completion.
 *
 * Lives here rather than in the extension so the command table is one list that
 * the help text, the completer and the tests all read.
 */

import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { fit } from "./format.ts";
import { shortId } from "./format.ts";
import type { OrchestraState } from "./types.ts";

export interface OrchestraCommand {
	name: string;
	description: string;
	/** What the argument is, so the completer knows what to suggest. */
	takes: "none" | "dispatch" | "task" | "run" | "either" | "template" | "free";
}

export const ORCHESTRA_COMMANDS: OrchestraCommand[] = [
	{ name: "browse", description: "Interactive list of tasks, workers and runs", takes: "free" },
	{ name: "join", description: "Open a worker's conversation and type into it", takes: "dispatch" },
	{ name: "chat", description: "The same conversation as text", takes: "dispatch" },
	{ name: "open", description: "Detail of one task, worker or run", takes: "either" },
	{ name: "status", description: "Run summary, tasks and workers", takes: "none" },
	{ name: "tasks", description: "Task table for the active run", takes: "none" },
	{ name: "workers", description: "Worker table for the active run", takes: "none" },
	{ name: "read", description: "Worker transcript (tail)", takes: "dispatch" },
	{ name: "watch", description: "Pin a worker's transcript into the widget", takes: "dispatch" },
	{ name: "unwatch", description: "Unpin the transcript", takes: "none" },
	{ name: "hide", description: "Hide the widget and status line in this project", takes: "none" },
	{ name: "show", description: "Bring the widget back (or force it with always/off)", takes: "free" },
	{ name: "stop", description: "Stop a worker", takes: "dispatch" },
	{ name: "retry", description: "Repair dispatch seeded with the failure", takes: "dispatch" },
	{ name: "resume", description: "Continue a worker in its own session", takes: "dispatch" },
	{ name: "diff", description: "git diff since that worker started", takes: "dispatch" },
	{ name: "find", description: "Filter tasks, workers and runs", takes: "free" },
	{ name: "grep", description: "Search every worker transcript", takes: "free" },
	{ name: "runs", description: "List runs, newest first", takes: "none" },
	{ name: "use", description: "Make a run the active one", takes: "run" },
	{ name: "templates", description: "List run templates", takes: "none" },
	{ name: "template", description: "Start a run from a template", takes: "template" },
	{ name: "broadcast", description: "Message every live worker", takes: "free" },
	{ name: "metrics", description: "Cost and turns for the active run", takes: "none" },
	{ name: "report", description: "Write exports/<runId>.md", takes: "none" },
	{ name: "export", description: "Export the run as JSONL or JSON", takes: "free" },
	{ name: "budget", description: "Lift a pause and set the run budget", takes: "free" },
	{ name: "prune", description: "Delete old runs, logs and archives", takes: "free" },
	{ name: "reset", description: "Archive and clear this project's runs, tasks and workers", takes: "none" },
	{ name: "archive", description: "Archive finished runs", takes: "free" },
	{ name: "questions", description: "Pending gates", takes: "none" },
	{ name: "config", description: "Show the resolved configuration", takes: "none" },
	{ name: "back", description: "Return to the coordinator session", takes: "none" },
];


export interface CompletionContext {
	state?: OrchestraState;
	templates?: Array<{ name: string; tasks: number }>;
}

/** Tab-completion for `/orchestra …`: commands, then live ids for the argument. */
export function completeOrchestraArgument(prefix: string, context: CompletionContext = {}): AutocompleteItem[] | null {
	const match = /^(\S*)(?:\s+(.*))?$/.exec(prefix);
	const head = match?.[1] ?? "";
	const rest = match?.[2];

	if (rest === undefined) {
		const items = ORCHESTRA_COMMANDS.filter((command) => command.name.startsWith(head)).map((command) => ({
			value: command.name,
			label: command.name,
			description: command.description,
		}));
		return items.length > 0 ? items : null;
	}

	const command = ORCHESTRA_COMMANDS.find((entry) => entry.name === head);
	if (!command || command.takes === "none" || command.takes === "free") return null;
	const state = context.state;
	if (!state && command.takes !== "template") return null;

	const partial = rest.trim().toLowerCase();
	const items: AutocompleteItem[] = [];
	const add = (id: string, label: string, description: string) => {
		// Match the id, the status/model part of the label and the title, so both
		// "dispatch_9c4e" and "port" find the same row.
		const haystack = `${id} ${label} ${description}`.toLowerCase();
		if (partial && !haystack.includes(partial)) return;
		items.push({ value: id, label, description });
	};

	if (state && (command.takes === "dispatch" || command.takes === "either")) {
		for (const dispatch of Object.values(state.dispatches)) {
			const task = dispatch.taskId ? state.tasks[dispatch.taskId] : undefined;
			add(
				dispatch.id,
				`${shortId(dispatch.id)} ${dispatch.agent} ${dispatch.status}`,
				task?.title ?? fit(dispatch.spec.split("\n")[0] ?? "", 60),
			);
		}
	}
	if (state && (command.takes === "task" || command.takes === "either")) {
		for (const task of Object.values(state.tasks)) {
			add(task.id, `${shortId(task.id)} ${task.status}`, task.title);
		}
	}
	if (state && command.takes === "run") {
		for (const run of Object.values(state.runs)) {
			add(run.id, `${shortId(run.id)} ${run.status}`, run.name ?? run.goal ?? "");
		}
	}
	if (command.takes === "template") {
		for (const template of context.templates ?? []) {
			add(template.name, template.name, `${template.tasks} task(s)`);
		}
	}
	return items.length > 0 ? items : null;
}
