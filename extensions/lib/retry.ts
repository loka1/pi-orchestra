/**
 * Retry planning: a failed worker can be replaced automatically, with the same
 * brief and the failure prepended, up to a configured number of attempts.
 *
 * Kept pure so the decision can be tested without spawning anything.
 */

import type { Dispatch } from "./types.ts";

export interface RetryPolicy {
	/** Extra attempts after the first one. 0 disables retries. */
	retries: number;
	/** Wait before the first retry; doubles per attempt, capped. */
	retryBackoffMs: number;
}

export interface RetryDecision {
	retry: boolean;
	/** 1-based number the next attempt would carry. */
	nextAttempt: number;
	delayMs: number;
	reason: string;
}

const MAX_BACKOFF_MS = 300_000;

/** Statuses worth another go. A user stop or a budget/stall kill is deliberate. */
const RETRYABLE = new Set(["failed", "timeout", "lost"]);

/**
 * Decide whether `dispatch` should be retried. `attempt` counts attempts already
 * made (the first dispatch is attempt 1).
 */
export function planRetry(
	dispatch: Pick<Dispatch, "status" | "attempt" | "retries" | "stopReason" | "resumedFrom">,
	policy: RetryPolicy,
	options: { runExhausted?: boolean } = {},
): RetryDecision {
	const attempts = dispatch.attempt ?? 1;
	const allowed = dispatch.retries ?? policy.retries;
	const nextAttempt = attempts + 1;
	const deny = (reason: string): RetryDecision => ({ retry: false, nextAttempt, delayMs: 0, reason });

	if (!RETRYABLE.has(dispatch.status)) return deny(`status ${dispatch.status} is not retryable`);
	if (dispatch.stopReason) return deny(`stopped by policy (${dispatch.stopReason})`);
	if (dispatch.resumedFrom) return deny("resumed sessions are not retried automatically");
	if (allowed <= 0) return deny("retries are disabled");
	if (attempts > allowed) return deny(`attempt ${attempts} of ${allowed + 1} was the last`);
	if (options.runExhausted) return deny("run budget exhausted");

	const delayMs = Math.min(
		MAX_BACKOFF_MS,
		Math.round(Math.max(0, policy.retryBackoffMs) * 2 ** Math.max(0, attempts - 1)),
	);
	return {
		retry: true,
		nextAttempt,
		delayMs,
		reason: `attempt ${nextAttempt} of ${allowed + 1} in ${Math.round(delayMs / 1000)}s`,
	};
}
