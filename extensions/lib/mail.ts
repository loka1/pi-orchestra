/**
 * File-based mail between a worker and its coordinator.
 *
 * A worker calls the `orchestra_ask` tool, which writes `mail/<dispatch>/q-<id>.json`
 * and waits for `mail/<dispatch>/q-<id>.answer.json`. The coordinator polls the
 * mail directory, surfaces pending questions to the model/user, and answers with
 * the `orchestra_answer` tool (or `orchestra` action `answer`).
 *
 * Files are the transport on purpose: both sides are separate processes and
 * neither needs a network port or a shared runtime.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { nowIso } from "./state.ts";

export interface Question {
	id: string;
	dispatchId: string;
	question: string;
	options?: string[];
	createdAt: string;
}

export function mailDir(root: string, dispatchId: string): string {
	return join(root, "mail", dispatchId);
}

function ensureMailDir(root: string, dispatchId: string): string {
	const dir = mailDir(root, dispatchId);
	mkdirSync(dir, { recursive: true });
	return dir;
}

export function postQuestion(
	root: string,
	dispatchId: string,
	question: string,
	options?: string[],
): Question {
	const dir = ensureMailDir(root, dispatchId);
	const entry: Question = {
		id: `q_${randomUUID().replace(/-/g, "").slice(0, 8)}`,
		dispatchId,
		question,
		options,
		createdAt: nowIso(),
	};
	writeFileSync(join(dir, `${entry.id}.json`), JSON.stringify(entry), "utf8");
	return entry;
}

export function readAnswer(root: string, dispatchId: string, questionId: string): string | undefined {
	const path = join(mailDir(root, dispatchId), `${questionId}.answer.json`);
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { answer?: string };
		return parsed.answer;
	} catch {
		return undefined;
	}
}

export function writeAnswer(root: string, dispatchId: string, questionId: string, answer: string): void {
	const dir = ensureMailDir(root, dispatchId);
	writeFileSync(join(dir, `${questionId}.answer.json`), JSON.stringify({ answer, answeredAt: nowIso() }), "utf8");
}

/** Pending (unanswered) questions across every dispatch. */
export function pendingQuestions(root: string): Question[] {
	const base = join(root, "mail");
	if (!existsSync(base)) return [];
	const questions: Question[] = [];
	for (const entry of readdirSync(base, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dir = join(base, entry.name);
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".json") || file.endsWith(".answer.json")) continue;
			if (existsSync(join(dir, `${file.slice(0, -5)}.answer.json`))) continue;
			try {
				const parsed = JSON.parse(readFileSync(join(dir, file), "utf8")) as Question;
				if (parsed?.id && parsed?.question) questions.push(parsed);
			} catch {
				// Ignore a partially written file; the next poll picks it up.
			}
		}
	}
	return questions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export interface WaitOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	pollMs?: number;
}

/** Block until the coordinator answers, the timeout fires, or the tool call is aborted. */
export async function waitForAnswer(
	root: string,
	dispatchId: string,
	questionId: string,
	options: WaitOptions,
): Promise<{ answer: string } | { reason: "timeout" | "aborted" }> {
	const deadline = Date.now() + Math.max(1000, options.timeoutMs);
	const pollMs = options.pollMs ?? 400;

	while (Date.now() < deadline) {
		if (options.signal?.aborted) return { reason: "aborted" };
		const answer = readAnswer(root, dispatchId, questionId);
		if (answer !== undefined) return { answer };
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
	return { reason: "timeout" };
}
