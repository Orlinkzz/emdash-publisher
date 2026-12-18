/**
 * Idempotency and rate-limit decisions, plus slug normalisation.
 * Pure functions over plain records so the policy is unit-testable;
 * `src/plugin.ts` owns the actual storage reads/writes.
 */

export interface PublishResult {
	ok: true;
	id: string;
	slug: string | null;
	status: string;
	url: string | null;
	collection: string;
	duplicate?: boolean;
	warnings?: string[];
}

export interface IdempotencyRecord {
	tokenId: string;
	key: string;
	result: PublishResult;
	createdAt: string;
}

/** Storage id for one (token, idempotencyKey) pair. */
export function idempotencyStorageId(tokenId: string, key: string): string {
	return `${tokenId}:${encodeURIComponent(key)}`;
}

export type IdempotencyDecision =
	| { action: "proceed" }
	| { action: "duplicate"; result: PublishResult };

/**
 * A stored record for the same token + key means this publish already
 * happened: replay the original result flagged `duplicate: true` instead
 * of creating a second entry.
 */
export function decideIdempotency(
	existing: IdempotencyRecord | null | undefined,
): IdempotencyDecision {
	if (!existing) return { action: "proceed" };
	return { action: "duplicate", result: { ...existing.result, duplicate: true } };
}

export interface RateLimitRecord {
	tokenId: string;
	windowStart: number;
	count: number;
}

export interface RateLimitDecision {
	allowed: boolean;
	next: RateLimitRecord;
	retryAfterSeconds: number;
}

export const RATE_LIMIT_PER_MINUTE = 60;
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Fixed-window counter: at most `limit` requests per token per minute. */
export function decideRateLimit(
	existing: RateLimitRecord | null | undefined,
	tokenId: string,
	nowMs: number,
	limit: number = RATE_LIMIT_PER_MINUTE,
	windowMs: number = RATE_LIMIT_WINDOW_MS,
): RateLimitDecision {
	if (!existing || nowMs - existing.windowStart >= windowMs) {
		return {
			allowed: true,
			next: { tokenId, windowStart: nowMs, count: 1 },
			retryAfterSeconds: 0,
		};
	}
	if (existing.count >= limit) {
		return {
			allowed: false,
			next: existing,
			retryAfterSeconds: Math.max(
				1,
				Math.ceil((existing.windowStart + windowMs - nowMs) / 1000),
			),
		};
	}
	return {
		allowed: true,
		next: { ...existing, count: existing.count + 1 },
		retryAfterSeconds: 0,
	};
}

/** Normalise a requested slug to EmDash's `^[a-z0-9]+(?:-[a-z0-9]+)*$`. */
export function slugify(value: string): string {
	return value
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 200)
		.replace(/-+$/, "");
}
