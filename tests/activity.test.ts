import { describe, expect, test } from "bun:test";
import { filterActivity, groupActivity, paginate } from "../src/lib/activity.js";

const row = (at: string, action = "calendar", result = "ok") => ({
	at, tokenLabel: "sosmedsuite", action, collection: null, entryId: null, result,
});

describe("activity", () => {
	test("groups repeated calendar calls", () => {
		const g = groupActivity([row("2026-12-28T02:00"), row("2026-12-28T01:59"), row("2026-12-28T01:58"), row("2026-12-28T01:00", "publish", "published")]);
		expect(g).toHaveLength(2);
		expect(g[0].count).toBe(3);
		expect(g[0].firstAt).toBe("2026-12-28T01:58");
		expect(g[0].lastAt).toBe("2026-12-28T02:00");
	});
	test("filters by query/action/result", () => {
		const rows = [row("a"), row("b", "publish", "published"), row("c", "publish", "UNAUTHORIZED")];
		expect(filterActivity(rows, { action: "publish" })).toHaveLength(2);
		expect(filterActivity(rows, { result: "error" })).toHaveLength(1);
		expect(filterActivity(rows, { query: "sosmed" })).toHaveLength(3);
		expect(filterActivity(rows, { query: "nope" })).toHaveLength(0);
	});
	test("paginates safely", () => {
		const p = paginate(Array.from({ length: 25 }, (_, i) => i), 99, 10);
		expect(p.page).toBe(3);
		expect(p.items).toHaveLength(5);
	});
});
