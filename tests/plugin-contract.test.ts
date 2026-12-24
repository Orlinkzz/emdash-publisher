import { describe, expect, test } from "bun:test";

import plugin from "../src/plugin.js";
import { generateToken, hashToken, type TokenRecord } from "../src/lib/tokens.js";
import type { SchemaCollection } from "../src/lib/mapping.js";

/**
 * Contract tests against a fake host context. These prove the route logic
 * and the client wire shapes; they do not replace a live sandbox run.
 */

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
		{ slug: "content", label: "Content", type: "portableText", required: true },
	],
};
const pages: SchemaCollection = {
	slug: "pages",
	label: "Pages",
	titleField: "title",
	hasSeo: false,
	urlPattern: "/{slug}",
	fields: [
		{ slug: "title", label: "Title", type: "string", required: true },
		{ slug: "body", label: "Body", type: "text", required: false },
	],
};

function fakeStorage<T extends Record<string, unknown>>() {
	const rows = new Map<string, T>();
	return {
		rows,
		async get(id: string) {
			return rows.get(id) ?? null;
		},
		async put(id: string, data: T) {
			rows.set(id, data);
		},
		async delete(id: string) {
			return rows.delete(id);
		},
		async query(options: {
			where?: Record<string, unknown>;
			orderBy?: Record<string, "asc" | "desc">;
			limit?: number;
		} = {}) {
			let items = [...rows.entries()].map(([id, data]) => ({ id, data }));
			for (const [field, value] of Object.entries(options.where ?? {})) {
				items = items.filter((item) => item.data[field] === value);
			}
			const order = Object.entries(options.orderBy ?? {})[0];
			if (order) {
				const [field, dir] = order;
				items.sort((a, b) =>
					String(a.data[field]) < String(b.data[field])
						? dir === "asc"
							? -1
							: 1
						: dir === "asc"
							? 1
							: -1,
				);
			}
			return { items: items.slice(0, options.limit ?? 50), hasMore: false };
		},
		async count() {
			return rows.size;
		},
	};
}

async function makeHost(tokenPatch: Partial<TokenRecord> = {}) {
	const rawToken = generateToken();
	const token: TokenRecord = {
		id: "tok-1",
		label: "Publisher test",
		hash: await hashToken(rawToken),
		collections: ["posts"],
		allowPublish: true,
		allowMedia: true,
		createdAt: "2026-12-18T00:00:00.000Z",
		expiresAt: null,
		lastUsedAt: null,
		revokedAt: null,
		...tokenPatch,
	};
	const entries = new Map<string, Record<string, unknown>>();
	let entrySeq = 0;
	const ctx = {
		plugin: { id: "r_testplugin1234", version: "0.1.0" },
		site: { name: "Contoh", url: "https://contoh.test", locale: "id" },
		log: { debug() {}, info() {}, warn() {}, error() {} },
		storage: {
			tokens: fakeStorage<TokenRecord & Record<string, unknown>>(),
			audit_log: fakeStorage(),
			idempotency: fakeStorage(),
			mappings: fakeStorage(),
			rate_limits: fakeStorage(),
		},
		schema: {
			async listCollections() {
				return [posts, pages];
			},
			async getCollection(slug: string) {
				return [posts, pages].find((c) => c.slug === slug) ?? null;
			},
		},
		content: {
			async create(collection: string, data: Record<string, unknown>) {
				entrySeq += 1;
				const item = {
					id: `entry-${entrySeq}`,
					slug: `auto-slug-${entrySeq}`,
					status: "draft",
					data,
					collection,
				};
				entries.set(item.id, item);
				return item;
			},
			async update(_collection: string, id: string, data: Record<string, unknown>) {
				const item = entries.get(id) as Record<string, unknown>;
				if (typeof data.slug === "string") item.slug = data.slug;
				return item;
			},
			async delete(_collection: string, id: string) {
				return entries.delete(id);
			},
			async getVersioned(_collection: string, id: string) {
				const item = entries.get(id);
				return item ? { item, _rev: "rev-1" } : null;
			},
			async publish(_collection: string, id: string) {
				const item = entries.get(id) as Record<string, unknown>;
				item.status = "published";
				return { item, _rev: "rev-2" };
			},
			async getPublicUrl(collection: string, id: string) {
				const item = entries.get(id);
				if (!item || item.status !== "published") return null;
				return `https://contoh.test/${collection}/${item.slug}`;
			},
		},
		media: {
			async upload(filename: string) {
				return { mediaId: "media-1", storageKey: `k/${filename}`, url: `/media/${filename}` };
			},
		},
	};
	await ctx.storage.tokens.put(token.id, token as TokenRecord & Record<string, unknown>);
	return { ctx, rawToken, entries, token };
}

function call(
	host: Awaited<ReturnType<typeof makeHost>>,
	route: string,
	input: unknown,
	token: string | null = host.rawToken,
) {
	const entry = plugin.routes?.[route] as {
		handler: (routeCtx: unknown, ctx: unknown) => Promise<Record<string, unknown>>;
	};
	return entry.handler(
		{
			input,
			request: {
				url: `https://contoh.test/_emdash/api/plugins/r_testplugin1234/${route}`,
				method: "POST",
				headers: token ? { "x-emdash-publisher-token": token } : {},
			},
		},
		host.ctx,
	);
}

describe("verify / collections contract", () => {
	test("bad or missing token is UNAUTHORIZED", async () => {
		const host = await makeHost();
		expect(await call(host, "verify", {}, null)).toMatchObject({
			ok: false,
			code: "UNAUTHORIZED",
		});
		expect(await call(host, "verify", {}, "sk_emd_salah")).toMatchObject({
			ok: false,
			code: "UNAUTHORIZED",
		});
	});

	test("verify accepts the x-sosmedsuite-token header SosmedSuite sends", async () => {
		const host = await makeHost();
		const entry = plugin.routes?.verify as {
			handler: (routeCtx: unknown, ctx: unknown) => Promise<Record<string, unknown>>;
			request?: { headers?: string[] };
		};
		expect(entry.request?.headers).toContain("x-sosmedsuite-token");
		const result = await entry.handler(
			{
				input: {},
				request: {
					url: "https://contoh.test/_emdash/api/plugins/r_testplugin1234/verify",
					method: "POST",
					headers: { "x-sosmedsuite-token": ` ${host.rawToken} ` },
				},
			},
			host.ctx,
		);
		expect(result.ok).toBe(true);
	});

	test("verify returns site, token scope and only in-scope collections with mapping", async () => {
		const host = await makeHost();
		const result = await call(host, "verify", {});
		expect(result.ok).toBe(true);
		expect(result.site).toEqual({ name: "Contoh", url: "https://contoh.test" });
		expect(result.token).toEqual({
			label: "Publisher test",
			collections: ["posts"],
			allowPublish: true,
			allowMedia: true,
		});
		const collections = result.collections as Array<Record<string, unknown>>;
		expect(collections.map((c) => c.slug)).toEqual(["posts"]);
		expect(collections[0]?.mapping).toEqual({
			title: "title",
			body: "content",
			excerpt: "excerpt",
			image: "featured_image",
			slug: "slug",
		});
		expect(collections[0]?.fields).toContainEqual({
			slug: "content",
			label: "Content",
			type: "portableText",
			required: true,
		});
	});

	test("collections returns the same collections payload", async () => {
		const host = await makeHost();
		const verify = await call(host, "verify", {});
		const collections = await call(host, "collections", {});
		expect(collections.collections).toEqual(verify.collections);
	});
});

describe("publish contract", () => {
	const payload = {
		collection: "posts",
		title: "Halo Dunia",
		body: "Isi **artikel** pertama.\n\nParagraf kedua.",
		excerpt: "Ringkasan singkat",
		slug: "halo-dunia",
		status: "publish",
		idempotencyKey: "sosmed-1",
		seo: { title: "Halo Dunia — SEO", description: "Deskripsi SEO" },
	};

	test("publishes with portable text, slug, seo and public url", async () => {
		const host = await makeHost();
		const result = await call(host, "publish", payload);
		expect(result).toMatchObject({
			ok: true,
			id: "entry-1",
			slug: "halo-dunia",
			status: "published",
			url: "https://contoh.test/posts/halo-dunia",
			collection: "posts",
		});
		const entry = host.entries.get("entry-1") as { data: Record<string, unknown> };
		const content = entry.data.content as Array<Record<string, unknown>>;
		expect(Array.isArray(content)).toBe(true);
		expect(content[0]?._type).toBe("block");
		expect(entry.data.title).toBe("Halo Dunia");
		expect(entry.data.excerpt).toBe("Ringkasan singkat");
		expect(entry.data.seo).toEqual({ title: "Halo Dunia — SEO", description: "Deskripsi SEO" });
	});

	test("same idempotencyKey replays with duplicate:true and creates nothing new", async () => {
		const host = await makeHost();
		const first = await call(host, "publish", payload);
		const second = await call(host, "publish", payload);
		expect(second).toMatchObject({ ok: true, id: first.id, duplicate: true });
		expect(host.entries.size).toBe(1);
	});

	test("draft-only token cannot publish", async () => {
		const host = await makeHost({ allowPublish: false });
		expect(await call(host, "publish", payload)).toMatchObject({
			ok: false,
			code: "PUBLISH_NOT_ALLOWED",
		});
		const draft = await call(host, "publish", { ...payload, status: "draft" });
		expect(draft).toMatchObject({ ok: true, status: "draft" });
	});

	test("collection outside token scope is COLLECTION_NOT_ALLOWED", async () => {
		const host = await makeHost();
		expect(await call(host, "publish", { ...payload, collection: "pages" })).toMatchObject({
			ok: false,
			code: "COLLECTION_NOT_ALLOWED",
		});
	});

	test("featured image uploads when allowed, errors when media is off", async () => {
		const image = {
			filename: "sampul.jpg",
			contentType: "image/jpeg",
			dataBase64: Buffer.from("fake-jpeg-bytes").toString("base64"),
			alt: "Sampul",
		};
		const host = await makeHost();
		const ok = await call(host, "publish", { ...payload, image });
		expect(ok.ok).toBe(true);
		const entry = host.entries.get("entry-1") as { data: Record<string, unknown> };
		expect(entry.data.featured_image).toMatchObject({ id: "media-1", alt: "Sampul" });

		const noMedia = await makeHost({ allowMedia: false });
		expect(await call(noMedia, "publish", { ...payload, image })).toMatchObject({
			ok: false,
			code: "MEDIA_NOT_ALLOWED",
		});
	});

	test("revoked and expired tokens are UNAUTHORIZED", async () => {
		const revoked = await makeHost({ revokedAt: "2026-12-18T01:00:00.000Z" });
		expect(await call(revoked, "publish", payload)).toMatchObject({ code: "UNAUTHORIZED" });
		const expired = await makeHost({ expiresAt: "2020-01-01T00:00:00.000Z" });
		expect(await call(expired, "verify", {})).toMatchObject({ code: "UNAUTHORIZED" });
	});
});

describe("delete contract", () => {
	test("deletes in-scope entries and reports NOT_FOUND afterwards", async () => {
		const host = await makeHost();
		const created = await call(host, "publish", {
			collection: "posts",
			title: "Hapus Saya",
			body: "Isi",
			status: "draft",
			idempotencyKey: "del-1",
		});
		expect(await call(host, "delete", { collection: "posts", id: created.id })).toEqual({
			ok: true,
			deleted: true,
		});
		expect(await call(host, "delete", { collection: "posts", id: created.id })).toMatchObject({
			ok: false,
			code: "NOT_FOUND",
		});
		expect(await call(host, "delete", { collection: "pages", id: "x" })).toMatchObject({
			ok: false,
			code: "COLLECTION_NOT_ALLOWED",
		});
	});
});

describe("admin route", () => {
	test("page_load renders endpoint base with the real plugin id and a create form", async () => {
		const host = await makeHost();
		const entry = plugin.routes?.admin as {
			handler: (routeCtx: unknown, ctx: unknown) => Promise<{ blocks: Array<Record<string, unknown>> }>;
		};
		const result = await entry.handler(
			{
				input: { type: "page_load", page: "/publisher" },
				request: { url: "https://contoh.test", method: "POST", headers: {} },
				ui: { locale: "id" },
			},
			host.ctx,
		);
		const serialized = JSON.stringify(result.blocks);
		expect(serialized).toContain("https://contoh.test/_emdash/api/plugins/r_testplugin1234");
		expect(serialized).toContain("create_token");
		expect(serialized).toContain("save_mapping:posts");
		// The raw token / its hash must never render in the token list.
		expect(serialized).not.toContain(host.rawToken);
		expect(serialized).not.toContain(host.token.hash);
	});

	test("creating a token shows the raw token once and stores only its hash", async () => {
		const host = await makeHost();
		const entry = plugin.routes?.admin as {
			handler: (routeCtx: unknown, ctx: unknown) => Promise<{ blocks: Array<Record<string, unknown>> }>;
		};
		const result = await entry.handler(
			{
				input: {
					type: "form_submit",
					action_id: "create_token",
					values: {
						label: "Baru",
						collections: ["posts", "pages"],
						allow_publish: false,
						allow_media: true,
						expires_at: "",
					},
				},
				request: { url: "https://contoh.test", method: "POST", headers: {} },
				ui: { locale: "en" },
			},
			host.ctx,
		);
		const serialized = JSON.stringify(result.blocks);
		const match = /sk_emd_[A-Za-z0-9_-]+/.exec(serialized);
		expect(match).not.toBeNull();
		const stored = [...host.ctx.storage.tokens.rows.values()];
		const created = stored.find((t) => t.label === "Baru") as TokenRecord;
		expect(created).toBeDefined();
		expect(created.hash).toBe(await hashToken(match?.[0] as string));
		expect(JSON.stringify(created)).not.toContain(match?.[0] as string);
		expect(created.allowPublish).toBe(false);
		expect(created.collections).toEqual(["posts", "pages"]);
	});

	test("endpoint renders once as one field, with no copy form or code block", async () => {
		const host = await makeHost();
		const entry = plugin.routes?.admin as {
			handler: (routeCtx: unknown, ctx: unknown) => Promise<{ blocks: Array<Record<string, unknown>> }>;
		};
		for (const locale of ["en", "id"]) {
			const result = await entry.handler(
				{
					input: { type: "page_load", page: "/publisher" },
					request: { url: "https://contoh.test", method: "POST", headers: {} },
					ui: { locale },
				},
				host.ctx,
			);
			const serialized = JSON.stringify(result.blocks);
			const base = "https://contoh.test/_emdash/api/plugins/r_testplugin1234";
			expect(serialized.split(base).length - 1).toBe(1);
			expect(serialized).not.toContain("copy_values");
			expect(serialized).not.toContain("Keep showing");
			expect(serialized).not.toContain("Tetap tampilkan");
			expect(result.blocks.some((b) => b.type === "code")).toBe(false);
			// The endpoint field lives in an actions block, never inside a form
			// (a form would force a submit button under it).
			const endpointFields = result.blocks.flatMap((b) =>
				b.type === "actions"
					? (b.elements as Array<Record<string, unknown>>).filter(
							(el) => el.action_id === "copy_endpoint",
						)
					: [],
			);
			expect(endpointFields).toEqual([
				{
					type: "text_input",
					action_id: "copy_endpoint",
					label: "Endpoint base",
					initial_value: base,
				},
			]);
			const forms = result.blocks.filter((b) => b.type === "form");
			expect(
				forms.every(
					(f) =>
						!(f.fields as Array<Record<string, unknown>>).some((field) =>
							String(field.action_id).startsWith("copy_"),
						),
				),
			).toBe(true);
		}
	});

	test("revoke is a per-row element-column button, only for active tokens", async () => {
		const host = await makeHost();
		const base = { ...host.token, hash: "hash-lain" };
		await host.ctx.storage.tokens.put("tok-revoked", {
			...base,
			id: "tok-revoked",
			label: "Sudah dicabut",
			createdAt: "2026-12-17T00:00:00.000Z",
			revokedAt: "2026-12-18T01:00:00.000Z",
		} as TokenRecord & Record<string, unknown>);
		await host.ctx.storage.tokens.put("tok-expired", {
			...base,
			id: "tok-expired",
			label: "Sudah kedaluwarsa",
			createdAt: "2026-12-16T00:00:00.000Z",
			expiresAt: "2020-01-01T00:00:00.000Z",
		} as TokenRecord & Record<string, unknown>);
		const entry = plugin.routes?.admin as {
			handler: (routeCtx: unknown, ctx: unknown) => Promise<{ blocks: Array<Record<string, unknown>> }>;
		};
		const result = await entry.handler(
			{
				input: { type: "page_load", page: "/publisher" },
				request: { url: "https://contoh.test", method: "POST", headers: {} },
				ui: { locale: "id" },
			},
			host.ctx,
		);
		const table = result.blocks.find(
			(b) => b.type === "table" && b.page_action_id === "tokens_table",
		) as Record<string, unknown>;
		const columns = table.columns as Array<Record<string, unknown>>;
		expect(columns[columns.length - 1]).toEqual({
			key: "action",
			label: "Aksi",
			format: "element",
		});
		const rows = table.rows as Array<Record<string, unknown>>;
		const byLabel = new Map(rows.map((r) => [r.label, r]));
		expect(byLabel.get("Publisher test")?.status).toBe("aktif");
		expect(byLabel.get("Publisher test")?.action).toMatchObject({
			type: "button",
			action_id: "revoke_token",
			label: "Cabut",
			style: "secondary",
			value: "tok-1",
			confirm: { style: "danger" },
		});
		expect(byLabel.get("Sudah dicabut")?.status).toBe("dicabut");
		expect(byLabel.get("Sudah dicabut")?.action).toBeNull();
		expect(byLabel.get("Sudah kedaluwarsa")?.status).toBe("kedaluwarsa");
		expect(byLabel.get("Sudah kedaluwarsa")?.action).toBeNull();
		// No standalone revoke buttons stacked under the table.
		const stacked = result.blocks.filter(
			(b) =>
				b.type === "actions" &&
				(b.elements as Array<Record<string, unknown>>).some(
					(el) => el.action_id === "revoke_token",
				),
		);
		expect(stacked).toEqual([]);
	});

	test("new token renders once as one field and survives the field blur", async () => {
		const host = await makeHost();
		const entry = plugin.routes?.admin as {
			handler: (routeCtx: unknown, ctx: unknown) => Promise<{ blocks: Array<Record<string, unknown>> }>;
		};
		const created = await entry.handler(
			{
				input: {
					type: "form_submit",
					action_id: "create_token",
					values: {
						label: "Baru",
						collections: ["posts"],
						allow_publish: true,
						allow_media: true,
						expires_at: "",
					},
				},
				request: { url: "https://contoh.test", method: "POST", headers: {} },
				ui: { locale: "en" },
			},
			host.ctx,
		);
		const serialized = JSON.stringify(created.blocks);
		const raw = /sk_emd_[A-Za-z0-9_-]+/.exec(serialized)?.[0] as string;
		expect(serialized.split(raw).length - 1).toBe(1);
		expect(created.blocks.some((b) => b.type === "code")).toBe(false);
		// Blurring the copy field dispatches block_action; the token stays.
		const blurred = await entry.handler(
			{
				input: { type: "block_action", action_id: "copy_token", value: raw },
				request: { url: "https://contoh.test", method: "POST", headers: {} },
				ui: { locale: "en" },
			},
			host.ctx,
		);
		expect(JSON.stringify(blurred.blocks)).toContain(raw);
	});
});
