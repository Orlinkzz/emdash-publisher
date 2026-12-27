/** Pure calendar mapping for scheduled/published entries. */
import type { FieldMapping } from "./mapping.js";

export interface CalendarItem {
	id: string;
	collection: string;
	title: string;
	slug: string | null;
	locale: string | null;
	status: string;
	scheduledAt: string | null;
	publishedAt: string | null;
	url: string | null;
	cover: string | null;
}

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export function toCalendarItem(
	collection: string,
	raw: Raw,
	mapping: FieldMapping,
	siteUrl: string,
	urlPattern?: string | null,
): CalendarItem | null {
	const data = (raw.data ?? {}) as Raw;
	const scheduledAt = str(raw.scheduledAt) ?? str(data.scheduledAt);
	const publishedAt = str(raw.publishedAt) ?? str(data.publishedAt);
	const status = str(raw.status) ?? "draft";
	// Calendar = scheduled future entries + recently published; plain drafts excluded by caller filter.
	const title =
		(mapping.title ? str(data[mapping.title]) : null) ?? str(data.title) ?? str(raw.title) ?? "(untitled)";
	const slug = str(raw.slug) ?? (mapping.slug ? str(data[mapping.slug]) : null);
	const locale = str(raw.locale) ?? str(data.locale) ?? str(data._locale);
	let cover: string | null = null;
	if (mapping.image) {
		const img = data[mapping.image];
		if (typeof img === "string") cover = img;
		else if (img && typeof img === "object") {
			const o = img as Raw;
			cover = str(o.src) ?? str(o.url);
		}
	}
	let url = str(raw.url);
	if (!url && urlPattern && slug) {
		url = `${siteUrl.replace(/\/+$/, "")}${urlPattern.replace("{slug}", slug)}`;
		if (locale && locale !== "id" && !url.includes(`/${locale}/`)) {
			// senimankode pattern /blog/{slug} -> /en/blog/{slug}; generic: insert locale after origin
			try {
				const u = new URL(url);
				u.pathname = `/${locale}${u.pathname}`;
				url = u.toString();
			} catch { /* keep */ }
		}
	}
	return {
		id: String(raw.id ?? ""),
		collection,
		title,
		slug,
		locale,
		status,
		scheduledAt,
		publishedAt,
		url,
		cover,
	};
}

export function filterCalendar(
	items: CalendarItem[],
	from?: string,
	to?: string,
): CalendarItem[] {
	const fromMs = from ? Date.parse(from) : NaN;
	const toMs = to ? Date.parse(to) : NaN;
	const seen = new Set<string>();
	return items
		.filter((i) => i.scheduledAt || i.publishedAt)
		.filter((i) => {
			const t = Date.parse(i.scheduledAt ?? i.publishedAt ?? "");
			if (!Number.isNaN(fromMs) && t < fromMs) return false;
			if (!Number.isNaN(toMs) && t > toMs) return false;
			return true;
		})
		.filter((i) => {
			const key = `${i.collection}:${i.slug ?? i.id}:${i.locale ?? ""}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.sort((a, b) =>
			(a.scheduledAt ?? a.publishedAt ?? "").localeCompare(b.scheduledAt ?? b.publishedAt ?? ""),
		);
}
