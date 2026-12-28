export interface ActivityRecord {
	at: string;
	tokenLabel: string;
	action: string;
	collection: string | null;
	entryId: string | null;
	result: string;
}

export interface ActivityGroup extends ActivityRecord {
	count: number;
	firstAt: string;
	lastAt: string;
}

export interface ActivityFilter {
	query?: string;
	action?: string;
	result?: string;
}

export function filterActivity<T extends ActivityRecord>(rows: T[], filter: ActivityFilter): T[] {
	const q = filter.query?.trim().toLowerCase();
	return rows.filter((r) => {
		if (filter.action && filter.action !== "all" && r.action !== filter.action) return false;
		if (filter.result && filter.result !== "all") {
			const ok = r.result === "ok" || r.result === "published" || r.result === "draft" || r.result === "deleted";
			if (filter.result === "ok" && !ok) return false;
			if (filter.result === "error" && ok) return false;
		}
		if (!q) return true;
		return [r.at, r.tokenLabel, r.action, r.collection ?? "", r.entryId ?? "", r.result]
			.join(" ")
			.toLowerCase()
			.includes(q);
	});
}

/** Collapse repeated identical calls (e.g. calendar sync polling) into one row. */
export function groupActivity(rows: ActivityRecord[]): ActivityGroup[] {
	const groups: ActivityGroup[] = [];
	for (const row of rows) {
		const last = groups[groups.length - 1];
		if (
			last &&
			last.tokenLabel === row.tokenLabel &&
			last.action === row.action &&
			last.collection === row.collection &&
			last.entryId === row.entryId &&
			last.result === row.result
		) {
			last.count += 1;
			last.firstAt = row.at;
		} else {
			groups.push({ ...row, count: 1, firstAt: row.at, lastAt: row.at });
		}
	}
	return groups;
}

export function paginate<T>(rows: T[], page: number, perPage: number) {
	const totalPages = Math.max(1, Math.ceil(rows.length / perPage));
	const safePage = Math.min(Math.max(1, page), totalPages);
	return {
		page: safePage,
		totalPages,
		total: rows.length,
		items: rows.slice((safePage - 1) * perPage, safePage * perPage),
	};
}
