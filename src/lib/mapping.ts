/**
 * Automatic field mapping between a publishing client's article shape
 * (title / body / excerpt / image / slug) and an EmDash collection schema.
 *
 * Pure module: no host APIs, so it can be unit-tested outside the sandbox.
 * The mapping is recomputed from the live schema on every request, so new
 * collections and fields appear automatically — nothing is locked in.
 */

export interface SchemaField {
	slug: string;
	label: string;
	type: string;
	required: boolean;
}

export interface SchemaCollection {
	slug: string;
	label: string;
	titleField: string | null;
	hasSeo: boolean;
	urlPattern?: string | null;
	routable?: boolean;
	hidden?: boolean;
	fields: SchemaField[];
}

export interface FieldMapping {
	title: string | null;
	body: string | null;
	excerpt: string | null;
	image: string | null;
	slug: string | null;
}

/**
 * Manual override persisted by the admin page. A missing key means
 * "automatic", a string pins that field slug, and `null` means
 * "explicitly no field for this slot".
 */
export type MappingOverride = Partial<Record<keyof FieldMapping, string | null>>;

const TITLE_NAMES = ["title", "name", "headline", "heading", "judul"];
const BODY_NAMES = ["content", "body", "article", "isi", "konten", "description", "text"];
const EXCERPT_NAMES = ["excerpt", "summary", "ringkasan", "dek", "subtitle", "description"];
const IMAGE_NAMES = [
	"featured_image",
	"featuredImage",
	"cover_image",
	"hero_image",
	"image",
	"cover",
	"thumbnail",
	"foto",
	"gambar",
];

function byName(fields: SchemaField[], names: string[]): SchemaField | undefined {
	for (const name of names) {
		const hit = fields.find((f) => f.slug === name);
		if (hit) return hit;
	}
	return undefined;
}

function pickTitle(collection: SchemaCollection): string | null {
	const { fields } = collection;
	if (collection.titleField) {
		const declared = fields.find((f) => f.slug === collection.titleField);
		if (declared) return declared.slug;
	}
	const named = byName(
		fields.filter((f) => f.type === "string" || f.type === "text"),
		TITLE_NAMES,
	);
	if (named) return named.slug;
	const requiredString = fields.find((f) => f.required && f.type === "string");
	if (requiredString) return requiredString.slug;
	const firstString = fields.find((f) => f.type === "string" || f.type === "text");
	return firstString?.slug ?? null;
}

function pickBody(collection: SchemaCollection, exclude: Set<string>): string | null {
	const candidates = collection.fields.filter(
		(f) => !exclude.has(f.slug) && (f.type === "portableText" || f.type === "text"),
	);
	if (candidates.length === 0) return null;
	const scored = candidates.map((field, index) => {
		const nameRank = BODY_NAMES.indexOf(field.slug);
		return {
			field,
			// Named fields first (content/body/...), then Portable Text over
			// plain text, then schema order.
			score: (nameRank === -1 ? BODY_NAMES.length : nameRank) * 100 +
				(field.type === "portableText" ? 0 : 10) +
				index,
		};
	});
	scored.sort((a, b) => a.score - b.score);
	return scored[0]?.field.slug ?? null;
}

function pickExcerpt(collection: SchemaCollection, exclude: Set<string>): string | null {
	const candidates = collection.fields.filter(
		(f) => !exclude.has(f.slug) && (f.type === "string" || f.type === "text"),
	);
	const named = byName(candidates, EXCERPT_NAMES);
	return named?.slug ?? null;
}

function pickImage(collection: SchemaCollection): string | null {
	const images = collection.fields.filter((f) => f.type === "image");
	if (images.length === 0) return null;
	return byName(images, IMAGE_NAMES)?.slug ?? images[0]?.slug ?? null;
}

function pickSlug(collection: SchemaCollection): string | null {
	const slugFields = collection.fields.filter((f) => f.type === "slug");
	if (slugFields.length > 0) {
		return slugFields.find((f) => f.slug === "slug")?.slug ?? slugFields[0]?.slug ?? null;
	}
	// Some collections expose the system slug as a plain string field.
	const named = collection.fields.find((f) => f.slug === "slug" && f.type === "string");
	return named?.slug ?? null;
}

/** Derive the default mapping for a collection from its schema alone. */
export function autoMapping(collection: SchemaCollection): FieldMapping {
	const title = pickTitle(collection);
	const body = pickBody(collection, new Set(title ? [title] : []));
	const excerpt = pickExcerpt(
		collection,
		new Set([title, body].filter((v): v is string => v !== null)),
	);
	return {
		title,
		body,
		excerpt,
		image: pickImage(collection),
		slug: pickSlug(collection),
	};
}

/**
 * Apply a persisted manual override on top of the automatic mapping.
 * Overrides pointing at fields that no longer exist fall back to automatic,
 * so renaming or deleting a field never breaks publishing.
 */
export function mergeMapping(
	collection: SchemaCollection,
	override: MappingOverride | null | undefined,
): FieldMapping {
	const auto = autoMapping(collection);
	if (!override) return auto;
	const result: FieldMapping = { ...auto };
	(Object.keys(auto) as Array<keyof FieldMapping>).forEach((slot) => {
		if (!(slot in override)) return;
		const value = override[slot];
		if (value === null || value === undefined) {
			result[slot] = null;
		} else if (collection.fields.some((f) => f.slug === value)) {
			result[slot] = value;
		}
		// Unknown field slug: keep the automatic choice.
	});
	return result;
}
