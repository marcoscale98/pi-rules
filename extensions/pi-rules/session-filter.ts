import type { Rule } from "./matching.ts";

/** Event bus channel on which an integration submits one session filter request. */
export const SESSION_FILTER_CHANNEL = "pi-rules:session-filter";

/** Session filter contract versions this package implements. Also declared in package.json (`piRules.sessionFilterContracts`). */
export const SESSION_FILTER_CONTRACTS: readonly number[] = [1];

export type SessionFilterRejection = "duplicate" | "unsupported-contract" | "invalid-request";

export type SessionFilterReply =
	| { status: "accepted"; contract: number }
	| { status: "rejected"; reason: SessionFilterRejection; supported: readonly number[]; message: string };

/**
 * Contract v1. The integration emits one request per session after every extension has loaded.
 * `filter` receives the normalized relative identities of the winning Rules in catalog order and returns the identities to keep.
 * `reply` is called synchronously, before `emit` returns. No reply means that no compatible pi-rules is listening.
 */
export interface SessionFilterRequest {
	contract: number;
	owner: string;
	filter(identities: readonly string[]): readonly string[];
	reply(reply: SessionFilterReply): void;
}

export function isSessionFilterRequest(value: unknown): value is SessionFilterRequest {
	if (!value || typeof value !== "object") return false;
	const request = value as Partial<SessionFilterRequest>;
	return typeof request.contract === "number" && typeof request.owner === "string" && request.owner !== ""
		&& typeof request.filter === "function" && typeof request.reply === "function";
}

export type FilterOutcome = { ok: true; rules: Rule[] } | { ok: false; message: string };

/** Keeps the Rules whose identities the filter returns, in the original catalog order. A filter can never add or substitute Rules. */
export function applySessionFilter(rules: readonly Rule[], filter: SessionFilterRequest["filter"]): FilterOutcome {
	const identities = rules.map((rule) => rule.identity);
	let kept: unknown;
	try {
		kept = filter([...identities]);
	} catch (error) {
		return { ok: false, message: `the filter threw: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!Array.isArray(kept) || kept.some((identity) => typeof identity !== "string")) {
		return { ok: false, message: "the filter must return an array of identity strings" };
	}
	const keep = new Set<string>(kept);
	return { ok: true, rules: rules.filter((rule) => keep.has(rule.identity)) };
}
