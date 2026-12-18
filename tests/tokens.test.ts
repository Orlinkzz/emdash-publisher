import { describe, expect, test } from "bun:test";

import {
	TOKEN_PREFIX,
	constantTimeEqual,
	generateToken,
	hashToken,
	isTokenUsable,
	parseExpiry,
	tokenState,
	type TokenRecord,
} from "../src/lib/tokens.js";

function record(patch: Partial<TokenRecord> = {}): TokenRecord {
	return {
		id: "tok-1",
		label: "Publisher",
		hash: "abc",
		collections: ["posts"],
		allowPublish: true,
		allowMedia: true,
		createdAt: "2026-12-18T00:00:00.000Z",
		expiresAt: null,
		lastUsedAt: null,
		revokedAt: null,
		...patch,
	};
}

describe("generateToken", () => {
	test("has the sk_emd_ prefix and enough entropy", () => {
		const token = generateToken();
		expect(token.startsWith(TOKEN_PREFIX)).toBe(true);
		// 32 random bytes, base64url without padding = 43 chars.
		expect(token.length).toBe(TOKEN_PREFIX.length + 43);
		expect(token).toMatch(/^sk_emd_[A-Za-z0-9_-]+$/);
	});

	test("tokens are unique", () => {
		const seen = new Set(Array.from({ length: 100 }, () => generateToken()));
		expect(seen.size).toBe(100);
	});
});

describe("hashToken", () => {
	test("is a deterministic SHA-256 hex digest, never the raw token", async () => {
		const raw = generateToken();
		const hash = await hashToken(raw);
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(hash).not.toContain(raw);
		expect(await hashToken(raw)).toBe(hash);
		expect(await hashToken(generateToken())).not.toBe(hash);
	});

	test("verify flow: presented token hashes to the stored hash", async () => {
		const raw = generateToken();
		const stored = await hashToken(raw);
		expect(constantTimeEqual(await hashToken(raw), stored)).toBe(true);
		expect(constantTimeEqual(await hashToken(`${raw}x`), stored)).toBe(false);
	});
});

describe("constantTimeEqual", () => {
	test("equal, different, and different-length inputs", () => {
		expect(constantTimeEqual("abc", "abc")).toBe(true);
		expect(constantTimeEqual("abc", "abd")).toBe(false);
		expect(constantTimeEqual("abc", "abcd")).toBe(false);
		expect(constantTimeEqual("", "")).toBe(true);
	});
});

describe("tokenState / isTokenUsable", () => {
	const now = new Date("2026-12-18T12:00:00.000Z");

	test("active token is usable", () => {
		expect(tokenState(record(), now)).toBe("active");
		expect(isTokenUsable(record(), now)).toBe(true);
	});

	test("revoked token is not usable", () => {
		const revoked = record({ revokedAt: "2026-12-18T01:00:00.000Z" });
		expect(tokenState(revoked, now)).toBe("revoked");
		expect(isTokenUsable(revoked, now)).toBe(false);
	});

	test("expired token is not usable, future expiry is", () => {
		expect(tokenState(record({ expiresAt: "2026-12-18T11:59:59.000Z" }), now)).toBe("expired");
		expect(isTokenUsable(record({ expiresAt: "2027-01-01T00:00:00.000Z" }), now)).toBe(true);
	});
});

describe("parseExpiry", () => {
	test("empty means no expiry", () => {
		expect(parseExpiry("")).toBeNull();
		expect(parseExpiry(null)).toBeNull();
		expect(parseExpiry(undefined)).toBeNull();
	});

	test("date input becomes end of day", () => {
		expect(parseExpiry("2027-01-31")).toBe("2027-01-31T23:59:59.999Z");
	});

	test("garbage is rejected", () => {
		expect(parseExpiry("bukan tanggal")).toBeUndefined();
		expect(parseExpiry(42)).toBeUndefined();
	});
});
