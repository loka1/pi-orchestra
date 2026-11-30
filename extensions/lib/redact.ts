/**
 * Secret scrubbing for anything that is persisted or rendered.
 *
 * Worker output is written to `.pi/orchestra/logs/*.jsonl`, then shown in
 * transcripts, reports and the browser. A worker that prints an env dump or a
 * curl command must not turn that into a plaintext credential on disk, so the
 * log writer redacts first and the renderers redact again on the way out.
 */

/** Applied in order; each pattern keeps enough shape to stay recognisable. */
const RULES: Array<{ pattern: RegExp; replace: string }> = [
	// OpenAI / Anthropic style keys, including `sk-proj-…` and `sk-ant-…`.
	{ pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g, replace: "sk-***REDACTED***" },
	// GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_.
	{ pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replace: "gh*_***REDACTED***" },
	// npm automation/publish tokens.
	{ pattern: /\bnpm_[A-Za-z0-9]{20,}/g, replace: "npm_***REDACTED***" },
	// Slack tokens.
	{ pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: "xox*-***REDACTED***" },
	// AWS access key ids.
	{ pattern: /\bAKIA[0-9A-Z]{16}\b/g, replace: "AKIA***REDACTED***" },
	// JWT-ish blobs.
	{ pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replace: "***JWT***" },
	// Authorization headers.
	{ pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, replace: "$1 ***REDACTED***" },
	// key=value / "key": "value" assignments.
	{
		pattern:
			/\b([A-Za-z0-9_-]*(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret|password|passwd|client[_-]?secret)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{12,})/gi,
		replace: "$1$2***REDACTED***",
	},
];

/** Larger inputs are truncated before redaction to keep the regexes bounded. */
const MAX_LENGTH = 400_000;

export function redact(text: string): string {
	if (!text) return text;
	let out = text.length > MAX_LENGTH ? text.slice(0, MAX_LENGTH) : text;
	for (const rule of RULES) out = out.replace(rule.pattern, rule.replace);
	return out;
}

/** Redact every string value of a JSON-ish record (used for log lines). */
export function redactRecord<T>(value: T): T {
	if (typeof value === "string") return redact(value) as unknown as T;
	if (Array.isArray(value)) return value.map((entry) => redactRecord(entry)) as unknown as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			// Never rewrite a key; only the values can carry a secret.
			out[key] = redactRecord(entry);
		}
		return out as T;
	}
	return value;
}
