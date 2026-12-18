/**
 * Scoped access tokens for publishing clients.
 *
 * A token is shown to the site admin exactly once; only its SHA-256 hash is
 * stored. Verification hashes the presented token and compares hashes in
 * constant time. Web APIs only (WebCrypto), so this runs in the sandbox and
 * under `bun test` alike.
 */

export const TOKEN_PREFIX = "sk_emd_";

export interface TokenRecord {
	id: string;
	label: string;
	/** SHA-256 hex of the raw token. The raw token is never stored. */
	hash: string;
	collections: string[];
	allowPublish: boolean;
	allowMedia: boolean;
	createdAt: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	revokedAt: string | null;
}

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Generate a fresh raw token: `sk_emd_` + 32 random bytes, base64url. */
export function generateToken(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return TOKEN_PREFIX + base64Url(bytes);
}

/** SHA-256 hex digest of a raw token. */
export async function hashToken(rawToken: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawToken));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Length-checked constant-time string comparison. */
export function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i += 1) {
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return diff === 0;
}

export type TokenState = "active" | "revoked" | "expired";

export function tokenState(record: TokenRecord, now: Date = new Date()): TokenState {
	if (record.revokedAt) return "revoked";
	if (record.expiresAt && new Date(record.expiresAt).getTime() <= now.getTime()) return "expired";
	return "active";
}

export function isTokenUsable(record: TokenRecord, now: Date = new Date()): boolean {
	return tokenState(record, now) === "active";
}

/**
 * Parse the admin page's optional expiry date (`YYYY-MM-DD` from the date
 * input, or a full ISO timestamp) into an end-of-day ISO timestamp.
 * Returns `null` for empty input, `undefined` for unparseable input.
 */
export function parseExpiry(value: unknown): string | null | undefined {
	if (value === null || value === undefined || value === "") return null;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed === "") return null;
	if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
		const date = new Date(`${trimmed}T23:59:59.999Z`);
		return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
	}
	const date = new Date(trimmed);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
