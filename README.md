# EmDash Publisher

[English](README.md) · [Bahasa Indonesia](README.id.md)

Landing page: https://orlinkzz.github.io/emdash-publisher/

An EmDash sandboxed plugin that connects your publishing app to your EmDash
site with a **scoped, revocable token** instead of a broad personal access token.

Each token you create on the **Publisher** admin page can only:

- write to the collections you choose (e.g. only `posts`),
- create drafts only, or publish directly — your choice,
- upload featured images, or not at all,
- live until an expiry date you set (optional).

The token is shown **once** at creation; only its SHA-256 hash is stored.
Revoke it any time and the client app loses access immediately. On the
admin page the endpoint base and a new token each appear as a single
field — click it, select all, and copy.

Field mapping (title / body / excerpt / featured image / slug) is detected
from your collection schema automatically and can be overridden per
collection in the admin page. New collections appear automatically — nothing
is locked in. Article bodies from the client app (plain text / simple Markdown)
become Portable Text when your body field is Portable Text. Publishing is
idempotent (retries never duplicate), rate-limited to 60 requests/minute per
token, and recorded in the admin page's activity log.

Install: see [docs/INSTALL.md](docs/INSTALL.md).

## Submit to the EmDash plugin registry, step by step

Full guide: [docs/REGISTRY.md](docs/REGISTRY.md). In short:

1. Create an Atmosphere (atproto) account for the publisher, ideally with a
   `senimankode.com` handle verified by DNS. Note its DID (`did:plc:…`).
2. In `emdash-plugin.jsonc`, replace the `publisher` placeholder DID with the
   real DID or handle.
3. Keep this GitHub repository public — registry listings link to it and
   delegated releases require a canonical public repository.
4. Bump `version` in `package.json` for the release.
5. Validate locally: `bun install && bun run validate && bun run typecheck && bun test && bun run bundle`.
   The bundle must be ≤ 256 KB decompressed, ≤ 128 KB per file, ≤ 20 files.
6. Log in: `bun run login -- <handle>`.
7. Publish: `bun run publish`.
8. Watch the checks: `bunx emdash-plugin info <handle> emdash-publisher --version 0.1.2 --watch`.
9. Answer any manual-review questions. Be ready to explain the token model:
   scoped per collection, draft/publish and media switches, hash-only storage,
   revocation, rate limit, audit log, and no network access.
10. After approval, announce it in the EmDash Discord plugin showcase.
11. For later releases, run `bun run release:setup` once, then release by
    tagging `emdash-publisher@<version>` and pushing the tag.

## API (for publishing clients)

Base URL is shown on the plugin's admin page:
`{site}/_emdash/api/plugins/{pluginId}` — the registry plugin id is opaque,
so always copy the base from the admin page, never guess it.

All routes are `POST` with JSON bodies and the token in the
`x-emdash-publisher-token` header (alias `x-sosmedsuite-token` also accepted). EmDash wraps responses in
`{ success: true, data: … }`; the shapes below are the `data` payload.
Expected failures return `{ ok: false, code, message }`.

Any publishing app can connect through this same API.

| Route | Body | Result |
| --- | --- | --- |
| `POST /verify` | `{}` | `{ ok, site: {name, url}, token: {label, collections, allowPublish, allowMedia}, collections: [{slug, label, fields: [{slug, label, type, required}], mapping: {title, body, excerpt, image, slug}}] }` — only collections in the token's scope |
| `POST /collections` | `{}` | Same payload as `/verify` |
| `POST /publish` | `{collection, title, body, excerpt?, slug?, status: "draft"\|"publish", image?: {filename, contentType, dataBase64, alt?}, idempotencyKey, seo?: {title, description}}` | `{ ok, id, slug, status, url, collection, duplicate?, warnings? }` |
| `POST /calendar` | `{from?, to?, limit?}` | `{ ok, site, timezone, items: [{id, collection, title, slug, locale, status, scheduledAt, publishedAt, url, cover}] }` — scheduled + published entries in token scope, for calendar sync (read-only) |
| `POST /delete` | `{collection, id}` | `{ ok, deleted: true }` (entry moves to trash) |

Error codes: `UNAUTHORIZED`, `COLLECTION_NOT_ALLOWED`,
`COLLECTION_NOT_FOUND`, `PUBLISH_NOT_ALLOWED`, `MEDIA_NOT_ALLOWED`,
`MAPPING_INCOMPLETE`, `VALIDATION_ERROR`, `NOT_FOUND`, `RATE_LIMITED`,
`INTERNAL_ERROR`.

Notes:

- `status` in the publish result is the entry's actual EmDash status
  (`"draft"` or `"published"`). `url` is the public URL when published,
  otherwise the URL-pattern-based future URL, or `null` when the collection
  has no URL pattern.
- Re-sending the same `idempotencyKey` with the same token replays the
  original result with `duplicate: true` and creates nothing.
- `seo` is applied only when the collection has the SEO panel enabled.
- Featured images are capped at 6 MiB decoded; the publish route accepts
  bodies up to 8 MiB.

## Develop

```sh
bun install
bun run validate   # manifest check (offline)
bun run typecheck
bun test           # pure-module + contract tests (fake host context)
bun run build      # dist/ descriptor + sandbox bundle
bun run bundle     # registry tarball + size report
```

## License

MIT © SenimanKode. Security contact: support@senimankode.com.
