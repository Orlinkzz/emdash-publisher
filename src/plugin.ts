/**
 * EmDash Publisher — sandboxed EmDash plugin.
 *
 * Lets a publishing app or client publish articles to this site
 * with scoped, revocable tokens instead of a broad personal access token.
 * Each token is limited to chosen collections and may or may not publish
 * directly or upload media. Only the token's SHA-256 hash is stored.
 *
 * Public routes (mounted under `/_emdash/api/plugins/<pluginId>/`, where
 * the registry pluginId is opaque — the admin page shows the real base):
 *   POST verify      {}                       -> site, token scope, collections + field mapping
 *   POST collections {}                       -> same payload as verify
 *   POST publish     {collection, title, body, excerpt?, slug?,
 *                     status: "draft"|"publish", image?, idempotencyKey, seo?}
 *   POST delete      {collection, id}         -> moves the entry to trash
 *   POST calendar    {from?,to?,limit?}      -> scheduled/published entries for calendar sync
 * Auth is the `x-emdash-publisher-token` header — `x-sosmedsuite-token` is
 * accepted as an alias because SosmedSuite sends that name (Authorization is stripped by
 * the host and reserved for EmDash's own bearer tokens). Expected failures
 * return `{ ok: false, code, message }`; the host wraps every return value
 * in its `{ success: true, data }` envelope.
 */

import type { SandboxedPlugin } from "emdash/plugin";

import {
	decideIdempotency,
	decideRateLimit,
	idempotencyStorageId,
	slugify,
	type IdempotencyRecord,
	type PublishResult,
	type RateLimitRecord,
} from "./lib/guards.js";
import {
	mergeMapping,
	type FieldMapping,
	type MappingOverride,
	type SchemaCollection,
} from "./lib/mapping.js";
import { filterCalendar, toCalendarItem } from "./lib/calendar.js";
import { filterActivity, groupActivity, paginate } from "./lib/activity.js";
import { excerptFrom, markdownToPortableText, stripMarkdown } from "./lib/markdown.js";
import {
	constantTimeEqual,
	generateToken,
	hashToken,
	isTokenUsable,
	parseExpiry,
	tokenState,
	type TokenRecord,
} from "./lib/tokens.js";

// ---------------------------------------------------------------------------
// Structural host-context types (the subset this plugin uses). Declaring them
// locally keeps handlers testable with a fake context under `bun test`.
// ---------------------------------------------------------------------------

interface StorageCollectionLike<T> {
	get(id: string): Promise<T | null>;
	put(id: string, data: T): Promise<void>;
	delete(id: string): Promise<boolean>;
	query(options?: {
		where?: Record<string, unknown>;
		orderBy?: Record<string, "asc" | "desc">;
		limit?: number;
	}): Promise<{ items: Array<{ id: string; data: T }>; hasMore: boolean }>;
	count(where?: Record<string, unknown>): Promise<number>;
}

interface ContentItemLike {
	id: string;
	slug: string | null;
	status: string;
	data: Record<string, unknown>;
}

interface Ctx {
	plugin: { id: string; version: string };
	site: { name: string; url: string; locale: string };
	log: {
		debug(message: string, data?: unknown): void;
		info(message: string, data?: unknown): void;
		warn(message: string, data?: unknown): void;
		error(message: string, data?: unknown): void;
	};
	storage: {
		tokens: StorageCollectionLike<TokenRecord>;
		audit_log: StorageCollectionLike<AuditRecord>;
		idempotency: StorageCollectionLike<IdempotencyRecord>;
		mappings: StorageCollectionLike<MappingRecord>;
		rate_limits: StorageCollectionLike<RateLimitRecord>;
	};
	schema?: {
		listCollections(): Promise<SchemaCollection[]>;
		getCollection(slug: string): Promise<SchemaCollection | null>;
	};
	content?: {
		create(collection: string, data: Record<string, unknown>): Promise<ContentItemLike>;
		update(
			collection: string,
			id: string,
			data: Record<string, unknown>,
		): Promise<ContentItemLike>;
		delete(collection: string, id: string): Promise<boolean>;
		getVersioned?(
			collection: string,
			id: string,
		): Promise<{ item: ContentItemLike; _rev: string } | null>;
		publish?(
			collection: string,
			id: string,
			options: { _rev: string },
		): Promise<{ item: ContentItemLike; _rev: string }>;
		getPublicUrl?(collection: string, id: string): Promise<string | null>;
		list?(
			collection: string,
			options?: { where?: { status?: string; locale?: string }; limit?: number; cursor?: string; orderBy?: Record<string, "asc" | "desc"> },
		): Promise<{ items: Array<Record<string, unknown>>; nextCursor?: string | null; hasMore?: boolean } | Array<Record<string, unknown>>>;
	};
	media?: {
		upload(
			filename: string,
			contentType: string,
			bytes: ArrayBuffer,
		): Promise<{ mediaId: string; storageKey: string; url: string }>;
	};
}

interface AuditRecord {
	at: string;
	tokenId: string | null;
	tokenLabel: string;
	action: string;
	collection: string | null;
	entryId: string | null;
	result: string;
}

interface MappingRecord {
	collection: string;
	override: MappingOverride;
	updatedAt: string;
}

interface RouteCtx {
	input: unknown;
	request: { url: string; method: string; headers: Record<string, string> };
	ui?: { locale?: string };
}

type ApiError = { ok: false; code: string; message: string };

function err(code: string, message: string): ApiError {
	return { ok: false, code, message };
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function endpointBase(ctx: Ctx): string {
	return `${ctx.site.url.replace(/\/+$/, "")}/_emdash/api/plugins/${ctx.plugin.id}`;
}

// ---------------------------------------------------------------------------
// Audit + auth + rate limit
// ---------------------------------------------------------------------------

async function audit(
	ctx: Ctx,
	entry: Omit<AuditRecord, "at">,
): Promise<void> {
	try {
		await ctx.storage.audit_log.put(crypto.randomUUID(), {
			...entry,
			at: new Date().toISOString(),
		});
	} catch (error) {
		ctx.log.warn("emdash-publisher: audit write failed", { error: String(error) });
	}
}

type AuthResult = { token: TokenRecord } | { error: ApiError };

async function authenticate(ctx: Ctx, routeCtx: RouteCtx, action: string): Promise<AuthResult> {
	const presented = (
		routeCtx.request.headers["x-emdash-publisher-token"] ??
		routeCtx.request.headers["x-sosmedsuite-token"]
	)?.trim();
	if (!presented) {
		await audit(ctx, {
			tokenId: null,
			tokenLabel: "unknown",
			action,
			collection: null,
			entryId: null,
			result: "UNAUTHORIZED",
		});
		return { error: err("UNAUTHORIZED", "Missing x-emdash-publisher-token header.") };
	}
	const hash = await hashToken(presented);
	const found = await ctx.storage.tokens.query({ where: { hash }, limit: 1 });
	const record = found.items[0]?.data;
	if (!record || !constantTimeEqual(record.hash, hash) || !isTokenUsable(record)) {
		await audit(ctx, {
			tokenId: record?.id ?? null,
			tokenLabel: record?.label ?? "unknown",
			action,
			collection: null,
			entryId: null,
			result: "UNAUTHORIZED",
		});
		const message =
			record && tokenState(record) === "expired"
				? "This token has expired. Create a new one in the Publisher admin page."
				: record && tokenState(record) === "revoked"
					? "This token has been revoked."
					: "Invalid token.";
		return { error: err("UNAUTHORIZED", message) };
	}

	// Rate limit per token, then a throttled last-used stamp.
	const now = Date.now();
	const existing = await ctx.storage.rate_limits.get(record.id);
	const decision = decideRateLimit(existing, record.id, now);
	if (!decision.allowed) {
		await audit(ctx, {
			tokenId: record.id,
			tokenLabel: record.label,
			action,
			collection: null,
			entryId: null,
			result: "RATE_LIMITED",
		});
		return {
			error: err(
				"RATE_LIMITED",
				`Too many requests for this token. Try again in ${decision.retryAfterSeconds} seconds.`,
			),
		};
	}
	await ctx.storage.rate_limits.put(record.id, decision.next);
	if (!record.lastUsedAt || now - new Date(record.lastUsedAt).getTime() > 60_000) {
		record.lastUsedAt = new Date(now).toISOString();
		await ctx.storage.tokens.put(record.id, record);
	}
	return { token: record };
}

// ---------------------------------------------------------------------------
// Collection payload (verify / collections)
// ---------------------------------------------------------------------------

async function mappingFor(ctx: Ctx, collection: SchemaCollection): Promise<FieldMapping> {
	const stored = await ctx.storage.mappings.get(collection.slug);
	return mergeMapping(collection, stored?.override);
}

async function collectionsPayload(ctx: Ctx, token: TokenRecord) {
	const all = (await ctx.schema?.listCollections()) ?? [];
	const allowed = all.filter((c) => token.collections.includes(c.slug));
	const collections = [];
	for (const collection of allowed) {
		collections.push({
			slug: collection.slug,
			label: collection.label,
			fields: collection.fields.map((f) => ({
				slug: f.slug,
				label: f.label,
				type: f.type,
				required: f.required,
			})),
			mapping: await mappingFor(ctx, collection),
		});
	}
	return {
		ok: true as const,
		site: { name: ctx.site.name, url: ctx.site.url },
		token: {
			label: token.label,
			collections: token.collections,
			allowPublish: token.allowPublish,
			allowMedia: token.allowMedia,
		},
		collections,
	};
}

async function handleVerify(ctx: Ctx, routeCtx: RouteCtx, action: string) {
	const auth = await authenticate(ctx, routeCtx, action);
	if ("error" in auth) return auth.error;
	const payload = await collectionsPayload(ctx, auth.token);
	await audit(ctx, {
		tokenId: auth.token.id,
		tokenLabel: auth.token.label,
		action,
		collection: null,
		entryId: null,
		result: "ok",
	});
	return payload;
}

// ---------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------

function fieldValue(fieldType: string | undefined, text: string, isBody: boolean): unknown {
	if (fieldType === "portableText") return markdownToPortableText(text);
	if (fieldType === "string") return stripMarkdown(text).replace(/\s+/g, " ").trim();
	// text and anything else: body keeps its Markdown, short fields are plain.
	return isBody ? text : stripMarkdown(text);
}

function decodeBase64(dataBase64: string): Uint8Array | null {
	try {
		const clean = dataBase64.replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
		const binary = atob(clean);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
		return bytes;
	} catch {
		return null;
	}
}

const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

async function handlePublish(ctx: Ctx, routeCtx: RouteCtx) {
	const action = "publish";
	const auth = await authenticate(ctx, routeCtx, action);
	if ("error" in auth) return auth.error;
	const token = auth.token;
	const input = asRecord(routeCtx.input);

	const fail = async (code: string, message: string, collection: string | null = null) => {
		await audit(ctx, {
			tokenId: token.id,
			tokenLabel: token.label,
			action,
			collection,
			entryId: null,
			result: code,
		});
		return err(code, message);
	};

	const collectionSlug = asString(input.collection);
	const title = asString(input.title);
	const body = typeof input.body === "string" ? input.body : undefined;
	const status = input.status === "publish" ? "publish" : "draft";
	if (!collectionSlug) return fail("VALIDATION_ERROR", "Field 'collection' is required.");
	if (!title) return fail("VALIDATION_ERROR", "Field 'title' is required.", collectionSlug);
	if (body === undefined || body.trim() === "") {
		return fail("VALIDATION_ERROR", "Field 'body' is required.", collectionSlug);
	}
	if (!token.collections.includes(collectionSlug)) {
		return fail(
			"COLLECTION_NOT_ALLOWED",
			`This token may not write to collection '${collectionSlug}'. Allowed: ${token.collections.join(", ") || "(none)"}.`,
			collectionSlug,
		);
	}
	if (status === "publish" && !token.allowPublish) {
		return fail(
			"PUBLISH_NOT_ALLOWED",
			"This token may only create drafts. Enable 'allow publish' for the token in the Publisher admin page, or send status 'draft'.",
			collectionSlug,
		);
	}

	const idempotencyKey = asString(input.idempotencyKey);
	if (idempotencyKey) {
		const existing = await ctx.storage.idempotency.get(
			idempotencyStorageId(token.id, idempotencyKey),
		);
		const decision = decideIdempotency(existing);
		if (decision.action === "duplicate") {
			await audit(ctx, {
				tokenId: token.id,
				tokenLabel: token.label,
				action,
				collection: collectionSlug,
				entryId: decision.result.id,
				result: "duplicate",
			});
			return decision.result;
		}
	}

	const collection = await ctx.schema?.getCollection(collectionSlug);
	if (!collection) {
		return fail("COLLECTION_NOT_FOUND", `Collection '${collectionSlug}' does not exist.`, collectionSlug);
	}
	const mapping = await mappingFor(ctx, collection);
	const fieldType = (slug: string | null) =>
		collection.fields.find((f) => f.slug === slug)?.type;
	if (!mapping.title) {
		return fail(
			"MAPPING_INCOMPLETE",
			`No title field could be mapped for '${collectionSlug}'. Set the field mapping in the Publisher admin page.`,
			collectionSlug,
		);
	}
	if (!mapping.body) {
		return fail(
			"MAPPING_INCOMPLETE",
			`No body field (Portable Text or text) could be mapped for '${collectionSlug}'. Set the field mapping in the Publisher admin page.`,
			collectionSlug,
		);
	}

	const warnings: string[] = [];
	const data: Record<string, unknown> = {};
	data[mapping.title] = fieldValue(fieldType(mapping.title), title, false);
	data[mapping.body] = fieldValue(fieldType(mapping.body), body, true);

	const excerptInput = asString(input.excerpt);
	if (mapping.excerpt) {
		const excerptField = collection.fields.find((f) => f.slug === mapping.excerpt);
		if (excerptInput) {
			data[mapping.excerpt] = fieldValue(fieldType(mapping.excerpt), excerptInput, false);
		} else if (excerptField?.required) {
			data[mapping.excerpt] = fieldValue(fieldType(mapping.excerpt), excerptFrom(body), false);
		}
	}

	const requestedSlug = asString(input.slug) ? slugify(asString(input.slug) as string) : "";
	if (mapping.slug && mapping.slug !== "slug" && requestedSlug) {
		data[mapping.slug] = requestedSlug;
	}
	if (mapping.slug) {
		const slugField = collection.fields.find((f) => f.slug === mapping.slug);
		if (slugField?.required && data[mapping.slug] === undefined && mapping.slug !== "slug") {
			data[mapping.slug] = requestedSlug || slugify(title);
		}
	}

	// Featured image.
	const image = asRecord(input.image);
	if (Object.keys(image).length > 0) {
		if (!token.allowMedia) {
			return fail(
				"MEDIA_NOT_ALLOWED",
				"This token may not upload media. Enable 'allow media' for the token in the Publisher admin page.",
				collectionSlug,
			);
		}
		if (!mapping.image) {
			warnings.push(`Collection '${collectionSlug}' has no image field; the image was skipped.`);
		} else {
			const filename = asString(image.filename) ?? "image.jpg";
			const contentType = asString(image.contentType) ?? "";
			const dataBase64 = asString(image.dataBase64);
			if (!contentType.startsWith("image/") || !dataBase64) {
				return fail(
					"VALIDATION_ERROR",
					"Image needs an image/* contentType and dataBase64.",
					collectionSlug,
				);
			}
			const bytes = decodeBase64(dataBase64);
			if (!bytes || bytes.length === 0) {
				return fail("VALIDATION_ERROR", "Image dataBase64 could not be decoded.", collectionSlug);
			}
			if (bytes.length > MAX_IMAGE_BYTES) {
				return fail(
					"VALIDATION_ERROR",
					`Image is too large (${bytes.length} bytes; max ${MAX_IMAGE_BYTES}).`,
					collectionSlug,
				);
			}
			if (!ctx.media?.upload) {
				return fail("MEDIA_UNAVAILABLE", "Media upload is not available on this site.", collectionSlug);
			}
			const uploaded = await ctx.media.upload(
				filename,
				contentType,
				bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
			);
			data[mapping.image] = {
				id: uploaded.mediaId,
				src: uploaded.url,
				filename,
				mimeType: contentType,
				alt: asString(image.alt) ?? title,
			};
		}
	}

	// SEO only when the collection supports it.
	const seo = asRecord(input.seo);
	if (Object.keys(seo).length > 0) {
		if (collection.hasSeo) {
			const seoData: Record<string, unknown> = {};
			if (asString(seo.title)) seoData.title = asString(seo.title);
			if (asString(seo.description)) seoData.description = asString(seo.description);
			if (Object.keys(seoData).length > 0) data.seo = seoData;
		} else {
			warnings.push(`Collection '${collectionSlug}' has no SEO panel; seo was ignored.`);
		}
	}

	// Required-field validation against what we are about to write.
	const missing = collection.fields
		.filter((f) => f.required && f.slug !== "slug")
		.filter((f) => {
			const value = data[f.slug];
			return value === undefined || value === null || value === "";
		})
		.map((f) => f.slug);
	if (missing.length > 0) {
		return fail(
			"VALIDATION_ERROR",
			`Required field(s) missing for '${collectionSlug}': ${missing.join(", ")}. Map them in the Publisher admin page or give them a default value.`,
			collectionSlug,
		);
	}

	if (!ctx.content?.create) {
		return fail("CONTENT_UNAVAILABLE", "Content writing is not available on this site.", collectionSlug);
	}
	let item = await ctx.content.create(collectionSlug, data);

	if (requestedSlug && item.slug !== requestedSlug) {
		try {
			item = await ctx.content.update(collectionSlug, item.id, { slug: requestedSlug });
		} catch (error) {
			warnings.push(
				`Slug '${requestedSlug}' could not be set (${error instanceof Error ? error.message : String(error)}); kept '${item.slug ?? ""}'.`,
			);
		}
	}

	let finalStatus = item.status;
	if (status === "publish") {
		if (!ctx.content.getVersioned || !ctx.content.publish) {
			warnings.push("Publishing is not available on this site; the entry stays a draft.");
		} else {
			const versioned = await ctx.content.getVersioned(collectionSlug, item.id);
			if (!versioned) throw new Error("Created entry could not be re-read for publishing.");
			const published = await ctx.content.publish(collectionSlug, item.id, {
				_rev: versioned._rev,
			});
			item = published.item;
			finalStatus = item.status;
		}
	}

	let url: string | null = null;
	if (ctx.content.getPublicUrl) {
		url = await ctx.content.getPublicUrl(collectionSlug, item.id).catch(() => null);
	}
	if (!url && collection.urlPattern && item.slug) {
		url = `${ctx.site.url.replace(/\/+$/, "")}${collection.urlPattern.replace("{slug}", item.slug)}`;
	}

	const result: PublishResult = {
		ok: true,
		id: item.id,
		slug: item.slug,
		status: finalStatus,
		url,
		collection: collectionSlug,
		...(warnings.length > 0 ? { warnings } : {}),
	};

	if (idempotencyKey) {
		await ctx.storage.idempotency.put(idempotencyStorageId(token.id, idempotencyKey), {
			tokenId: token.id,
			key: idempotencyKey,
			result,
			createdAt: new Date().toISOString(),
		});
	}
	await audit(ctx, {
		tokenId: token.id,
		tokenLabel: token.label,
		action,
		collection: collectionSlug,
		entryId: item.id,
		result: finalStatus,
	});
	return result;
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

async function handleDelete(ctx: Ctx, routeCtx: RouteCtx) {
	const action = "delete";
	const auth = await authenticate(ctx, routeCtx, action);
	if ("error" in auth) return auth.error;
	const token = auth.token;
	const input = asRecord(routeCtx.input);
	const collectionSlug = asString(input.collection);
	const id = asString(input.id);
	if (!collectionSlug || !id) {
		return err("VALIDATION_ERROR", "Fields 'collection' and 'id' are required.");
	}
	if (!token.collections.includes(collectionSlug)) {
		await audit(ctx, {
			tokenId: token.id,
			tokenLabel: token.label,
			action,
			collection: collectionSlug,
			entryId: id,
			result: "COLLECTION_NOT_ALLOWED",
		});
		return err(
			"COLLECTION_NOT_ALLOWED",
			`This token may not write to collection '${collectionSlug}'.`,
		);
	}
	const deleted = (await ctx.content?.delete(collectionSlug, id)) ?? false;
	await audit(ctx, {
		tokenId: token.id,
		tokenLabel: token.label,
		action,
		collection: collectionSlug,
		entryId: id,
		result: deleted ? "deleted" : "NOT_FOUND",
	});
	if (!deleted) return err("NOT_FOUND", `Entry '${id}' was not found in '${collectionSlug}'.`);
	return { ok: true as const, deleted: true as const };
}

// ---------------------------------------------------------------------------
// Calendar (read scheduled/published entries for sync)
// ---------------------------------------------------------------------------

async function handleCalendar(ctx: Ctx, routeCtx: RouteCtx) {
	const action = "calendar";
	const auth = await authenticate(ctx, routeCtx, action);
	if ("error" in auth) return auth.error;
	const input = asRecord(routeCtx.input);
	const from = asString(input.from);
	const to = asString(input.to);
	const limit = Math.min(Math.max(Number(input.limit) || 200, 1), 500);
	if (!ctx.content?.list) return err("CONTENT_UNAVAILABLE", "Content reading is not available on this site.");
	const items = [];
	for (const slug of auth.token.collections) {
		const collection = await ctx.schema?.getCollection(slug);
		if (!collection) continue;
		const mapping = await mappingFor(ctx, collection);
		for (const status of ["scheduled", "published"]) {
			let cursor: string | undefined;
			for (let page = 0; page < 5; page++) {
				const res: any = await ctx.content.list(slug, { where: { status }, limit: 100, cursor });
				const rows: any[] = Array.isArray(res) ? res : (res.items ?? []);
				for (const raw of rows) {
					const item = toCalendarItem(slug, raw, mapping, ctx.site.url, collection.urlPattern);
					if (item) items.push(item);
				}
				cursor = !Array.isArray(res) ? (res.nextCursor ?? undefined) : undefined;
				if (!cursor || rows.length === 0) break;
			}
		}
	}
	const filtered = filterCalendar(items, from, to).slice(0, limit);
	await audit(ctx, { tokenId: auth.token.id, tokenLabel: auth.token.label, action, collection: null, entryId: null, result: "ok" });
	return { ok: true as const, site: { name: ctx.site.name, url: ctx.site.url }, timezone: "Asia/Jakarta", items: filtered };
}

function guard(handler: (ctx: Ctx, routeCtx: RouteCtx) => Promise<unknown>) {
	return async (routeCtx: unknown, rawCtx: unknown) => {
		const ctx = rawCtx as Ctx;
		try {
			return await handler(ctx, routeCtx as RouteCtx);
		} catch (error) {
			ctx.log.error("emdash-publisher: unhandled route error", {
				error: error instanceof Error ? error.message : String(error),
			});
			return err(
				"INTERNAL_ERROR",
				"Something went wrong on the site while handling this request. Check the site logs.",
			);
		}
	};
}

// ---------------------------------------------------------------------------
// Admin page (Block Kit)
// ---------------------------------------------------------------------------

type Block = Record<string, unknown>;

const STRINGS = {
	en: {
		title: "EmDash Publisher",
		intro:
			"Connect a publishing app to this site with a scoped token. Each token can only write to the collections you choose, and can be revoked at any time. This is safer than a personal access token, which usually has broad access.",
		endpointLabel: "Endpoint base",
		tokenLabel: "Token",
		endpointHint:
			"Paste this into your publishing app. It calls /verify, /publish and /delete under this endpoint, with your token in the x-emdash-publisher-token header.",
		newTokenTitle: "Your new token (shown once)",
		newTokenHint:
			"Copy it now into your publishing app. Only a hash is stored here, so it cannot be shown again. If you lose it, revoke it and create a new one.",
		createTitle: "Create token",
		label: "Label",
		labelPlaceholder: "e.g. Production publisher",
		collections: "Collections this token may write to",
		allowPublish: "Allow publishing directly",
		allowPublishHint: "Off = the client app can only create drafts for you to review.",
		allowMedia: "Allow featured-image uploads",
		expiry: "Expires on (optional)",
		create: "Create token",
		noCollections:
			"This site has no collections yet. Create a collection first, then come back to make a token.",
		tokensTitle: "Tokens",
		noTokens: "No tokens yet. Create one above to connect a publishing app.",
		colLabel: "Label",
		colScope: "Collections",
		colAccess: "Access",
		colCreated: "Created",
		colLastUsed: "Last used",
		colStatus: "Status",
		statusActive: "active",
		statusRevoked: "revoked",
		statusExpired: "expired",
		never: "never",
		publish: "publish",
		draftOnly: "draft only",
		media: "media",
		noMedia: "no media",
		revoke: "Revoke",
		revokeConfirmTitle: "Revoke this token?",
		revokeConfirmText:
			"The client app will immediately lose access with this token. Entries it already created stay untouched.",
		revokeConfirm: "Revoke token",
		cancel: "Cancel",
		mappingTitle: "Field mapping",
		mappingIntro:
			"How the client app's title/body/excerpt/image/slug map to each collection's fields. Automatic detection is the default; override only when it picks the wrong field. New collections appear here automatically.",
		auto: "(automatic)",
		none: "(none)",
		slotTitle: "Title field",
		slotBody: "Body field",
		slotExcerpt: "Excerpt field",
		slotImage: "Featured image field",
		slotSlug: "Slug field",
		saveMapping: "Save mapping",
		effective: "Effective",
		auditTitle: "Recent activity",
		auditEmpty: "No API activity yet.",
		colTime: "Time",
		colToken: "Token",
		colAction: "Action",
		colCollection: "Collection",
		colEntry: "Entry",
		colResult: "Result",
		refresh: "Refresh",
		created: "Token created. Copy it now — it will not be shown again.",
		revoked: "Token revoked.",
		mappingSaved: "Field mapping saved.",
		needLabel: "Give the token a label.",
		needCollections: "Choose at least one collection.",
		badExpiry: "The expiry date could not be read, or it is in the past.",
		statActiveTokens: "Active tokens",
		statLastPublish: "Last publish",
		statCalendarSync: "Last calendar sync",
		statErrors: "Errors (recent)",
		testConnection: "Test connection",
		testOk: "Connection OK: plugin, collections and tokens are readable.",
		testFail: "Connection problem: no active token or no collection is available.",
		copyHint: "Select the full endpoint above to copy it.",
		viewGrouped: "Grouped",
		viewList: "List",
		viewTable: "Table",
		searchActivity: "Search activity",
		searchPlaceholder: "token, action, collection, entry…",
		filterAction: "Action",
		filterResult: "Result",
		all: "All",
		resultOk: "OK",
		resultError: "Errors",
		apply: "Apply",
		prev: "Previous",
		next: "Next",
		pageOf: "Page",
		of: "of",
		times: "×",
		noActivityMatch: "No activity matches this filter.",
		count: "Count",
	},
	id: {
		title: "EmDash Publisher",
		intro:
			"Hubungkan aplikasi penerbit ke situs ini dengan token terbatas. Setiap token hanya bisa menulis ke koleksi yang Anda pilih dan bisa dicabut kapan saja. Ini lebih aman daripada personal access token yang aksesnya biasanya luas.",
		endpointLabel: "Endpoint base",
		tokenLabel: "Token",
		endpointHint:
			"Tempel ini ke aplikasi penerbit Anda. Aplikasi itu memanggil /verify, /publish, dan /delete di bawah endpoint ini, dengan token Anda di header x-emdash-publisher-token.",
		newTokenTitle: "Token baru Anda (ditampilkan sekali)",
		newTokenHint:
			"Salin sekarang ke aplikasi penerbit Anda. Di sini hanya hash-nya yang disimpan, jadi token tidak bisa ditampilkan lagi. Kalau hilang, cabut dan buat yang baru.",
		createTitle: "Buat token",
		label: "Label",
		labelPlaceholder: "mis. Penerbit produksi",
		collections: "Koleksi yang boleh ditulis token ini",
		allowPublish: "Boleh publish langsung",
		allowPublishHint: "Mati = aplikasi klien hanya bisa membuat draft untuk Anda periksa.",
		allowMedia: "Boleh upload gambar unggulan",
		expiry: "Kedaluwarsa pada (opsional)",
		create: "Buat token",
		noCollections:
			"Situs ini belum punya koleksi. Buat koleksi dulu, lalu kembali untuk membuat token.",
		tokensTitle: "Token",
		noTokens: "Belum ada token. Buat satu di atas untuk menghubungkan aplikasi penerbit.",
		colLabel: "Label",
		colScope: "Koleksi",
		colAccess: "Akses",
		colCreated: "Dibuat",
		colLastUsed: "Terakhir dipakai",
		colStatus: "Status",
		statusActive: "aktif",
		statusRevoked: "dicabut",
		statusExpired: "kedaluwarsa",
		never: "belum pernah",
		publish: "publish",
		draftOnly: "draft saja",
		media: "media",
		noMedia: "tanpa media",
		revoke: "Cabut",
		revokeConfirmTitle: "Cabut token ini?",
		revokeConfirmText:
			"Aplikasi klien langsung kehilangan akses dengan token ini. Konten yang sudah dibuat tidak berubah.",
		revokeConfirm: "Cabut token",
		cancel: "Batal",
		mappingTitle: "Pemetaan field",
		mappingIntro:
			"Cara title/body/excerpt/image/slug dari aplikasi klien dipetakan ke field tiap koleksi. Deteksi otomatis adalah bawaan; ubah hanya bila pilihannya keliru. Koleksi baru muncul di sini otomatis.",
		auto: "(otomatis)",
		none: "(tidak ada)",
		slotTitle: "Field judul",
		slotBody: "Field isi",
		slotExcerpt: "Field ringkasan",
		slotImage: "Field gambar unggulan",
		slotSlug: "Field slug",
		saveMapping: "Simpan pemetaan",
		effective: "Efektif",
		auditTitle: "Aktivitas terakhir",
		auditEmpty: "Belum ada aktivitas API.",
		colTime: "Waktu",
		colToken: "Token",
		colAction: "Aksi",
		colCollection: "Koleksi",
		colEntry: "Konten",
		colResult: "Hasil",
		refresh: "Muat ulang",
		created: "Token dibuat. Salin sekarang — tidak akan ditampilkan lagi.",
		revoked: "Token dicabut.",
		mappingSaved: "Pemetaan field disimpan.",
		needLabel: "Beri label untuk token.",
		needCollections: "Pilih minimal satu koleksi.",
		badExpiry: "Tanggal kedaluwarsa tidak terbaca, atau sudah lewat.",
		statActiveTokens: "Token aktif",
		statLastPublish: "Publish terakhir",
		statCalendarSync: "Sinkron kalender terakhir",
		statErrors: "Error (terbaru)",
		testConnection: "Tes koneksi",
		testOk: "Koneksi OK: plugin, koleksi, dan token terbaca.",
		testFail: "Koneksi bermasalah: tidak ada token aktif atau koleksi tersedia.",
		copyHint: "Pilih seluruh endpoint di atas untuk menyalinnya.",
		viewGrouped: "Terkelompok",
		viewList: "Daftar",
		viewTable: "Tabel",
		searchActivity: "Cari aktivitas",
		searchPlaceholder: "token, aksi, koleksi, konten…",
		filterAction: "Aksi",
		filterResult: "Hasil",
		all: "Semua",
		resultOk: "OK",
		resultError: "Error",
		apply: "Terapkan",
		prev: "Sebelumnya",
		next: "Berikutnya",
		pageOf: "Halaman",
		of: "dari",
		times: "×",
		noActivityMatch: "Tidak ada aktivitas yang cocok dengan filter ini.",
		count: "Jumlah",
	},
} as const;

type Strings = Record<keyof (typeof STRINGS)["en"], string>;

function strings(locale: string | undefined): Strings {
	return locale?.toLowerCase().startsWith("id") ? STRINGS.id : STRINGS.en;
}

const SLOT_FIELD_TYPES: Record<keyof FieldMapping, string[]> = {
	title: ["string", "text"],
	body: ["portableText", "text", "string"],
	excerpt: ["string", "text"],
	image: ["image"],
	slug: ["slug", "string"],
};

interface ActivityState { view: "grouped" | "list" | "table"; page: number; query: string; action: string; result: string; }
const DEFAULT_ACTIVITY: ActivityState = { view: "grouped", page: 1, query: "", action: "all", result: "all" };
function activityState(value: unknown): ActivityState {
	const v = asRecord(value);
	return {
		view: v.view === "list" || v.view === "table" ? v.view : "grouped",
		page: Math.max(1, Number(v.page) || 1),
		query: typeof v.query === "string" ? v.query : "",
		action: typeof v.action === "string" ? v.action : "all",
		result: typeof v.result === "string" ? v.result : "all",
	};
}

async function renderAdmin(
	ctx: Ctx,
	t: Strings,
	extra: { newToken?: { raw: string; label: string }; toast?: { message: string; type: string }; activity?: ActivityState } = {},
): Promise<{ blocks: Block[]; toast?: { message: string; type: string } }> {
	const collections = ((await ctx.schema?.listCollections()) ?? []).filter((c) => !c.hidden);
	const tokenRows = await ctx.storage.tokens.query({ orderBy: { createdAt: "desc" }, limit: 100 });
	const tokens = tokenRows.items.map((item) => item.data);
	const auditRows = await ctx.storage.audit_log.query({ orderBy: { at: "desc" }, limit: 500 });
	const auditAll = auditRows.items.map((i) => i.data);
	const fmtTime = (at?: string | null) => at ? at.slice(0, 16).replace("T", " ") : t.never;
	const lastPublish = auditAll.find((a) => a.action === "publish" && (a.result === "published" || a.result === "draft"));
	const lastCalendar = auditAll.find((a) => a.action === "calendar" && a.result === "ok");
	const errorCount = auditAll.filter((a) => !["ok","published","draft","deleted","duplicate"].includes(a.result)).length;
	const base = endpointBase(ctx);

	// Block Kit has no clipboard button, and a form always renders its
	// submit button (FormBlock.submit is required and validated). An
	// actions block may hold a text_input directly (ActionElement includes
	// TextInputElement, and the renderer renders it there), so the endpoint
	// — and a just-created token — each appear exactly once, as one field
	// the admin can select-all and copy, with no submit button at all.
	// Blurring such a field dispatches a block_action; handleAdmin answers
	// copy_endpoint/copy_token by re-rendering (keeping a new token shown).
	const blocks: Block[] = [
		{ type: "header", text: t.title },
		{ type: "section", text: t.intro },
		{
			type: "stats",
			items: [
				{ label: t.statActiveTokens, value: tokens.filter((x) => tokenState(x) === "active").length },
				{ label: t.statLastPublish, value: fmtTime(lastPublish?.at) },
				{ label: t.statCalendarSync, value: fmtTime(lastCalendar?.at) },
				{ label: t.statErrors, value: errorCount, trend: errorCount > 0 ? "down" : "neutral" },
			],
		},
		{ type: "header", text: t.endpointLabel },
		{ type: "code", code: base, language: "bash" },
		{ type: "context", text: `${t.copyHint} ${t.endpointHint}` },
		{
			type: "actions",
			elements: [
				{ type: "button", action_id: "test_connection", label: t.testConnection, style: "primary" },
				{ type: "button", action_id: "refresh", label: t.refresh },
			],
		},
	];

	if (extra.newToken) {
		blocks.push(
			{
				type: "banner",
				title: extra.newToken.label
					? `${t.newTokenTitle}: ${extra.newToken.label}`
					: t.newTokenTitle,
				description: t.newTokenHint,
				variant: "alert",
			},
			{ type: "code", code: extra.newToken.raw, language: "bash" },
		);
	}

	blocks.push({ type: "header", text: t.createTitle });
	if (collections.length === 0) {
		blocks.push({ type: "banner", title: t.noCollections, variant: "alert" });
	} else {
		blocks.push({
			type: "form",
			block_id: "create_token",
			fields: [
				{
					type: "text_input",
					action_id: "label",
					label: t.label,
					placeholder: t.labelPlaceholder,
				},
				{
					type: "checkbox",
					action_id: "collections",
					label: t.collections,
					options: collections.map((c) => ({
						label: `${c.label} (${c.slug})`,
						value: c.slug,
					})),
					initial_value: collections[0] ? [collections[0].slug] : [],
				},
				{
					type: "toggle",
					action_id: "allow_publish",
					label: t.allowPublish,
					description: t.allowPublishHint,
					initial_value: true,
				},
				{
					type: "toggle",
					action_id: "allow_media",
					label: t.allowMedia,
					initial_value: true,
				},
				{ type: "date_input", action_id: "expires_at", label: t.expiry },
			],
			submit: { label: t.create, action_id: "create_token" },
		});
	}

	blocks.push({ type: "header", text: t.tokensTitle });
	if (tokens.length === 0) {
		blocks.push({ type: "empty", title: t.noTokens });
	} else {
		const statusLabel = (token: TokenRecord) =>
			tokenState(token) === "active"
				? t.statusActive
				: tokenState(token) === "revoked"
					? t.statusRevoked
					: t.statusExpired;
		blocks.push({
			type: "table",
			columns: [
				{ key: "label", label: t.colLabel },
				{ key: "scope", label: t.colScope },
				{ key: "access", label: t.colAccess },
				{ key: "created", label: t.colCreated },
				{ key: "lastUsed", label: t.colLastUsed },
				{ key: "status", label: t.colStatus, format: "badge" },
				{ key: "action", label: t.colAction, format: "element" },
			],
			rows: tokens.map((token) => ({
				label: token.label,
				scope: token.collections.join(", "),
				access: `${token.allowPublish ? t.publish : t.draftOnly} · ${token.allowMedia ? t.media : t.noMedia}`,
				created: token.createdAt.slice(0, 10),
				lastUsed: token.lastUsedAt ? token.lastUsedAt.slice(0, 16).replace("T", " ") : t.never,
				status: statusLabel(token),
				// Revoke lives in its own row; non-active tokens get no button
				// (a null element cell renders empty).
				action:
					tokenState(token) === "active"
						? {
								type: "button",
								action_id: "revoke_token",
								label: t.revoke,
								style: "secondary",
								value: token.id,
								confirm: {
									title: t.revokeConfirmTitle,
									text: t.revokeConfirmText,
									confirm: t.revokeConfirm,
									deny: t.cancel,
									style: "danger",
								},
							}
						: null,
			})),
			page_action_id: "tokens_table",
			empty_text: t.noTokens,
		});
	}

	blocks.push(
		{ type: "header", text: t.mappingTitle },
		{ type: "section", text: t.mappingIntro },
	);
	const slotLabels: Record<keyof FieldMapping, string> = {
		title: t.slotTitle,
		body: t.slotBody,
		excerpt: t.slotExcerpt,
		image: t.slotImage,
		slug: t.slotSlug,
	};
	for (const collection of collections) {
		const stored = await ctx.storage.mappings.get(collection.slug);
		const override = stored?.override ?? {};
		const effective = mergeMapping(collection, override);
		const fields = (Object.keys(slotLabels) as Array<keyof FieldMapping>).map((slot) => {
			const options = [
				{ label: t.auto, value: "" },
				{ label: t.none, value: "__none__" },
				...collection.fields
					.filter((f) => SLOT_FIELD_TYPES[slot].includes(f.type))
					.map((f) => ({ label: `${f.label} (${f.slug}, ${f.type})`, value: f.slug })),
			];
			const current = override[slot];
			return {
				type: "select",
				action_id: slot,
				label: slotLabels[slot],
				options,
				initial_value: current === undefined ? "" : current === null ? "__none__" : current,
			};
		});
		blocks.push({
			type: "accordion",
			label: `${collection.label} (${collection.slug})`,
			default_open: false,
			blocks: [
				{
					type: "context",
					text: `${t.effective}: title=${effective.title ?? "—"}, body=${effective.body ?? "—"}, excerpt=${effective.excerpt ?? "—"}, image=${effective.image ?? "—"}, slug=${effective.slug ?? "—"}`,
				},
				{
					type: "form",
					block_id: `mapping_${collection.slug}`,
					fields,
					submit: { label: t.saveMapping, action_id: `save_mapping:${collection.slug}` },
				},
			],
		});
	}

	// --- Recent activity: grouped (default) / list / table, filtered + paged
	const act = extra.activity ?? DEFAULT_ACTIVITY;
	const filtered = filterActivity(auditAll, act);
	const grouped = groupActivity(filtered);
	const sourceRows = act.view === "grouped" ? grouped : filtered.map((r) => ({ ...r, count: 1, firstAt: r.at, lastAt: r.at }));
	const perPage = act.view === "table" ? 15 : 10;
	const page = paginate(sourceRows, act.page, perPage);
	const stateValue = (patch: Partial<ActivityState>) => ({ ...act, ...patch });
	blocks.push({ type: "header", text: t.auditTitle });
	blocks.push({
		type: "actions",
		elements: (["grouped", "list", "table"] as const).map((view) => ({
			type: "button",
			action_id: "activity_view",
			label: view === "grouped" ? t.viewGrouped : view === "list" ? t.viewList : t.viewTable,
			style: act.view === view ? "primary" : "secondary",
			value: stateValue({ view, page: 1 }),
		})),
	});
	const actionOptions = ["all", ...new Set(auditAll.map((a) => a.action))];
	blocks.push({
		type: "form",
		block_id: "activity_filter",
		fields: [
			{ type: "text_input", action_id: "query", label: t.searchActivity, placeholder: t.searchPlaceholder, initial_value: act.query },
			{ type: "select", action_id: "action", label: t.filterAction, initial_value: act.action,
			  options: actionOptions.map((a) => ({ label: a === "all" ? t.all : a, value: a })) },
			{ type: "select", action_id: "result", label: t.filterResult, initial_value: act.result,
			  options: [{ label: t.all, value: "all" }, { label: t.resultOk, value: "ok" }, { label: t.resultError, value: "error" }] },
			{ type: "select", action_id: "view", label: t.viewTable, initial_value: act.view,
			  options: [{ label: t.viewGrouped, value: "grouped" }, { label: t.viewList, value: "list" }, { label: t.viewTable, value: "table" }] },
		],
		submit: { label: t.apply, action_id: "activity_filter" },
	});
	if (page.items.length === 0) {
		blocks.push({ type: "empty", title: auditAll.length === 0 ? t.auditEmpty : t.noActivityMatch });
	} else if (act.view === "table" || act.view === "grouped") {
		blocks.push({
			type: "table",
			columns: [
				{ key: "at", label: t.colTime },
				{ key: "token", label: t.colToken },
				{ key: "action", label: t.colAction },
				{ key: "collection", label: t.colCollection },
				{ key: "entry", label: t.colEntry },
				{ key: "result", label: t.colResult, format: "badge" },
				...(act.view === "grouped" ? [{ key: "count", label: t.count }] : []),
			],
			rows: page.items.map((r) => ({
				at: r.count > 1 ? `${fmtTime(r.firstAt)} – ${fmtTime(r.lastAt)}` : fmtTime(r.at),
				token: r.tokenLabel,
				action: r.action,
				collection: r.collection ?? "—",
				entry: r.entryId ?? "—",
				result: r.result,
				count: r.count > 1 ? `${t.times}${r.count}` : "1",
			})),
			page_action_id: "audit_table",
			empty_text: t.noActivityMatch,
		});
	} else {
		for (const r of page.items) {
			blocks.push({
				type: "section",
				text: `${fmtTime(r.at)} · ${r.tokenLabel} · ${r.action}${r.collection ? ` · ${r.collection}` : ""}${r.entryId ? ` · ${r.entryId}` : ""} · ${r.result}`,
			});
		}
	}
	blocks.push({ type: "context", text: `${t.pageOf} ${page.page} ${t.of} ${page.totalPages} · ${page.total}` });
	blocks.push({
		type: "actions",
		elements: [
			...(page.page > 1 ? [{ type: "button", action_id: "activity_page", label: t.prev, value: stateValue({ page: page.page - 1 }) }] : []),
			...(page.page < page.totalPages ? [{ type: "button", action_id: "activity_page", label: t.next, value: stateValue({ page: page.page + 1 }) }] : []),
			{ type: "button", action_id: "refresh", label: t.refresh },
		],
	});

	return extra.toast ? { blocks, toast: extra.toast } : { blocks };
}

async function handleAdmin(ctx: Ctx, routeCtx: RouteCtx) {
	const t = strings(routeCtx.ui?.locale);
	const input = asRecord(routeCtx.input);
	const type = asString(input.type);

	if (
		type === "block_action" &&
		(input.action_id === "copy_endpoint" || input.action_id === "copy_token")
	) {
		// The copy fields sit outside any form; blurring one dispatches this
		// action. Nothing changed — re-render, keeping a just-created token
		// visible so copying it and clicking away does not lose it.
		const raw = asString(input.value)?.trim();
		return renderAdmin(
			ctx,
			t,
			input.action_id === "copy_token" && raw && raw.startsWith("sk_emd_")
				? { newToken: { raw, label: "" } }
				: {},
		);
	}

	if (type === "block_action" && input.action_id === "test_connection") {
		const collections = ((await ctx.schema?.listCollections()) ?? []).filter((c) => !c.hidden);
		const tokenRows = await ctx.storage.tokens.query({ limit: 100 });
		const ok = collections.length > 0 && tokenRows.items.some((i) => tokenState(i.data) === "active");
		return renderAdmin(ctx, t, { toast: { message: ok ? t.testOk : t.testFail, type: ok ? "success" : "error" } });
	}
	if (type === "block_action" && (input.action_id === "activity_view" || input.action_id === "activity_page")) {
		return renderAdmin(ctx, t, { activity: activityState(input.value) });
	}
	if (type === "form_submit" && input.action_id === "activity_filter") {
		const v = asRecord(input.values);
		return renderAdmin(ctx, t, { activity: activityState({ view: v.view, page: 1, query: v.query, action: v.action, result: v.result }) });
	}

	if (type === "form_submit" && input.action_id === "create_token") {
		const values = asRecord(input.values);
		const label = asString(values.label)?.trim().slice(0, 80);
		const collections = ((await ctx.schema?.listCollections()) ?? []).filter((c) => !c.hidden);
		const known = new Set(collections.map((c) => c.slug));
		const chosen = Array.isArray(values.collections)
			? values.collections.filter(
					(v): v is string => typeof v === "string" && known.has(v),
				)
			: [];
		if (!label) return renderAdmin(ctx, t, { toast: { message: t.needLabel, type: "error" } });
		if (chosen.length === 0) {
			return renderAdmin(ctx, t, { toast: { message: t.needCollections, type: "error" } });
		}
		const expiresAt = parseExpiry(values.expires_at);
		if (expiresAt === undefined || (expiresAt && new Date(expiresAt).getTime() <= Date.now())) {
			return renderAdmin(ctx, t, { toast: { message: t.badExpiry, type: "error" } });
		}
		const raw = generateToken();
		const record: TokenRecord = {
			id: crypto.randomUUID(),
			label,
			hash: await hashToken(raw),
			collections: chosen,
			allowPublish: values.allow_publish === true,
			allowMedia: values.allow_media === true,
			createdAt: new Date().toISOString(),
			expiresAt,
			lastUsedAt: null,
			revokedAt: null,
		};
		await ctx.storage.tokens.put(record.id, record);
		return renderAdmin(ctx, t, {
			newToken: { raw, label },
			toast: { message: t.created, type: "success" },
		});
	}

	if (
		type === "form_submit" &&
		typeof input.action_id === "string" &&
		input.action_id.startsWith("save_mapping:")
	) {
		const slug = input.action_id.slice("save_mapping:".length);
		const values = asRecord(input.values);
		const override: MappingOverride = {};
		for (const slot of ["title", "body", "excerpt", "image", "slug"] as const) {
			const value = values[slot];
			if (value === "__none__") override[slot] = null;
			else if (typeof value === "string" && value !== "") override[slot] = value;
		}
		await ctx.storage.mappings.put(slug, {
			collection: slug,
			override,
			updatedAt: new Date().toISOString(),
		});
		return renderAdmin(ctx, t, { toast: { message: t.mappingSaved, type: "success" } });
	}

	if (type === "block_action" && input.action_id === "revoke_token") {
		const id = asString(input.value);
		if (id) {
			const record = await ctx.storage.tokens.get(id);
			if (record && !record.revokedAt) {
				record.revokedAt = new Date().toISOString();
				await ctx.storage.tokens.put(id, record);
			}
		}
		return renderAdmin(ctx, t, { toast: { message: t.revoked, type: "success" } });
	}

	// page_load, refresh, table paging/sorting, anything else: just render.
	return renderAdmin(ctx, t);
}

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

const publicRoute = (handler: (ctx: Ctx, routeCtx: RouteCtx) => Promise<unknown>, maxBytes: number) => ({
	public: true,
	methods: ["POST"] as Array<"POST">,
	request: {
		body: "json" as const,
		headers: ["x-emdash-publisher-token", "x-sosmedsuite-token"],
		maxBytes,
	},
	handler: guard(handler),
});

const plugin: SandboxedPlugin = {
	routes: {
		admin: {
			permission: "plugins:manage",
			methods: ["POST"],
			request: { body: "json" },
			handler: async (routeCtx, ctx) =>
				handleAdmin(ctx as unknown as Ctx, routeCtx as unknown as RouteCtx),
		},
		verify: publicRoute((ctx, routeCtx) => handleVerify(ctx, routeCtx, "verify"), 65_536),
		collections: publicRoute(
			(ctx, routeCtx) => handleVerify(ctx, routeCtx, "collections"),
			65_536,
		),
		publish: publicRoute(handlePublish, 8 * 1024 * 1024),
		delete: publicRoute(handleDelete, 65_536),
		calendar: publicRoute(handleCalendar, 65_536),
	},
};

export default plugin;
