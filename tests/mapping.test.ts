import { describe, expect, test } from "bun:test";

import { autoMapping, mergeMapping, type SchemaCollection } from "../src/lib/mapping.js";

const posts: SchemaCollection = {
	slug: "posts",
	label: "Posts",
	titleField: "title",
	hasSeo: true,
	urlPattern: "/blog/{slug}",
	fields: [
		{ slug: "title", label: "Title", type: "string", required: true },
		{ slug: "slug", label: "Slug", type: "slug", required: false },
		{ slug: "excerpt", label: "Excerpt", type: "text", required: false },
		{ slug: "featured_image", label: "Featured image", type: "image", required: false },
		{ slug: "content", label: "Content", type: "portableText", required: false },
		{ slug: "reading_time", label: "Reading time", type: "number", required: false },
	],
};

describe("autoMapping", () => {
	test("maps a typical blog collection", () => {
		expect(autoMapping(posts)).toEqual({
			title: "title",
			body: "content",
			excerpt: "excerpt",
			image: "featured_image",
			slug: "slug",
		});
	});

	test("prefers a named body field over an unnamed portableText field", () => {
		const collection: SchemaCollection = {
			slug: "pages",
			label: "Pages",
			titleField: null,
			hasSeo: false,
			fields: [
				{ slug: "name", label: "Name", type: "string", required: true },
				{ slug: "blocks", label: "Blocks", type: "portableText", required: false },
				{ slug: "body", label: "Body", type: "text", required: false },
			],
		};
		const mapping = autoMapping(collection);
		expect(mapping.title).toBe("name");
		expect(mapping.body).toBe("body");
		expect(mapping.excerpt).toBeNull();
		expect(mapping.image).toBeNull();
		expect(mapping.slug).toBeNull();
	});

	test("description becomes body only when nothing better exists, else excerpt", () => {
		const withContent: SchemaCollection = {
			slug: "products",
			label: "Products",
			titleField: "name",
			hasSeo: false,
			fields: [
				{ slug: "name", label: "Name", type: "string", required: true },
				{ slug: "description", label: "Description", type: "text", required: false },
				{ slug: "content", label: "Content", type: "portableText", required: false },
			],
		};
		expect(autoMapping(withContent).body).toBe("content");
		expect(autoMapping(withContent).excerpt).toBe("description");

		const descriptionOnly: SchemaCollection = {
			...withContent,
			fields: withContent.fields.filter((f) => f.slug !== "content"),
		};
		expect(autoMapping(descriptionOnly).body).toBe("description");
		expect(autoMapping(descriptionOnly).excerpt).toBeNull();
	});

	test("a brand-new collection maps without any stored configuration", () => {
		const fresh: SchemaCollection = {
			slug: "catatan",
			label: "Catatan",
			titleField: null,
			hasSeo: false,
			fields: [
				{ slug: "judul", label: "Judul", type: "string", required: true },
				{ slug: "isi", label: "Isi", type: "portableText", required: false },
				{ slug: "ringkasan", label: "Ringkasan", type: "text", required: false },
				{ slug: "foto", label: "Foto", type: "image", required: false },
			],
		};
		expect(autoMapping(fresh)).toEqual({
			title: "judul",
			body: "isi",
			excerpt: "ringkasan",
			image: "foto",
			slug: null,
		});
	});
});

describe("mergeMapping", () => {
	test("manual override wins, null means explicitly none", () => {
		const merged = mergeMapping(posts, { excerpt: null, body: "excerpt" });
		expect(merged.body).toBe("excerpt");
		expect(merged.excerpt).toBeNull();
		expect(merged.title).toBe("title");
	});

	test("override pointing at a deleted field falls back to automatic", () => {
		const merged = mergeMapping(posts, { body: "old_field_that_is_gone" });
		expect(merged.body).toBe("content");
	});

	test("no override returns the automatic mapping", () => {
		expect(mergeMapping(posts, null)).toEqual(autoMapping(posts));
		expect(mergeMapping(posts, {})).toEqual(autoMapping(posts));
	});
});
