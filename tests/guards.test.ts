import { describe, expect, test } from "bun:test";

import {
	decideIdempotency,
	decideRateLimit,
	idempotencyStorageId,
	slugify,
	type IdempotencyRecord,
} from "../src/lib/guards.js";

describe("idempotency", () => {
	const stored: IdempotencyRecord = {
		tokenId: "tok-1",
		key: "post-123",
		result: {
			ok: true,
			id: "entry-1",
			slug: "halo-dunia",
			status: "published",
			url: "https://example.com/blog/halo-dunia",
			collection: "posts",
		},
		createdAt: "2026-12-18T00:00:00.000Z",
	};

	test("no record means proceed", () => {
		expect(decideIdempotency(null)).toEqual({ action: "proceed" });
		expect(decideIdempotency(undefined)).toEqual({ action: "proceed" });
	});

	test("existing record replays the result flagged duplicate, without mutating it", () => {
		const decision = decideIdempotency(stored);
		expect(decision.action).toBe("duplicate");
		if (decision.action === "duplicate") {
			expect(decision.result.duplicate).toBe(true);
			expect(decision.result.id).toBe("entry-1");
			expect(decision.result.slug).toBe("halo-dunia");
		}
		expect(stored.result.duplicate).toBeUndefined();
	});

	test("storage id is scoped per token and escapes the key", () => {
		expect(idempotencyStorageId("tok-1", "post-123")).toBe("tok-1:post-123");
		expect(idempotencyStorageId("tok-1", "a/b c")).toBe("tok-1:a%2Fb%20c");
		expect(idempotencyStorageId("tok-2", "post-123")).not.toBe(
			idempotencyStorageId("tok-1", "post-123"),
		);
	});
});

describe("rate limit", () => {
	test("first request opens a window", () => {
		const decision = decideRateLimit(null, "tok-1", 1_000);
		expect(decision.allowed).toBe(true);
		expect(decision.next).toEqual({ tokenId: "tok-1", windowStart: 1_000, count: 1 });
	});

	test("requests up to the limit pass, the next is rejected with retry-after", () => {
		let record = decideRateLimit(null, "tok-1", 0, 3).next;
		record = decideRateLimit(record, "tok-1", 1_000, 3).next;
		record = decideRateLimit(record, "tok-1", 2_000, 3).next;
		expect(record.count).toBe(3);
		const rejected = decideRateLimit(record, "tok-1", 3_000, 3);
		expect(rejected.allowed).toBe(false);
		expect(rejected.retryAfterSeconds).toBe(57);
		expect(rejected.next.count).toBe(3);
	});

	test("a new window starts after a minute", () => {
		const old = { tokenId: "tok-1", windowStart: 0, count: 60 };
		const decision = decideRateLimit(old, "tok-1", 60_000);
		expect(decision.allowed).toBe(true);
		expect(decision.next).toEqual({ tokenId: "tok-1", windowStart: 60_000, count: 1 });
	});
});

describe("slugify", () => {
	test("normalises titles and requested slugs", () => {
		expect(slugify("Halo Dunia! Ini Judul Artikel")).toBe("halo-dunia-ini-judul-artikel");
		expect(slugify("  --Sudah--Ada--Slug--  ")).toBe("sudah-ada-slug");
		expect(slugify("Café & Resto")).toBe("cafe-resto");
		expect(slugify("!!!")).toBe("");
	});
});
