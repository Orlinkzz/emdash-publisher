# Publishing to the EmDash plugin registry

Registry: <https://plugins.emdashcms.com> · CLI: `@emdash-cms/plugin-cli`
(already a devDependency of this package; run it via `pnpm exec emdash-plugin …`
(the `bun run …` script wrappers in package.json call the same CLI)).

The package profile and release records belong to the **Atmosphere
(atproto) account** named by `publisher` in `emdash-plugin.jsonc`. Nothing
is published until the steps below are done by the account owner — this
repository deliberately ships with a placeholder publisher.

## 0. One-time prerequisites

1. **Atmosphere account.** Create an atproto account for the publisher
   (e.g. a Bluesky account, ideally with the `senimankode.com` handle via
   DNS verification so the identity is durable and brand-owned). Note its
   **DID** (`did:plc:…`) — DIDs are recommended over handles because handles
   are mutable.
2. **Fill in the manifest.** In `emdash-plugin.jsonc`, replace the
   `publisher` placeholder (`did:plc:todo0000000000000000000`, marked with a
   `TODO(publisher)` comment) with the real DID or handle. The slug
   (`emdash-publisher`), MIT license, author
   (SenimanKode), security contact (support@senimankode.com),
   and repo URL are already set.
3. **Make the GitHub repository public.** The manifest `repo` URL is shown
   in registry listings, and delegated (automated) releases require a
   canonical public GitHub repository. The repository is public:
   https://github.com/Orlinkzz/emdash-publisher
4. **Version.** `package.json` is the single source of truth (`0.1.0`).
   Bump it for every release (published versions are immutable):
   **major** when the trust contract broadens (new `capabilities` or
   `allowedHosts` — installed sites must re-approve), **minor** for new
   hooks/routes, **patch** for fixes.

## 1. Validate locally (offline)

```sh
bun install
bun run validate     # emdash-plugin validate — manifest schema check
bun run typecheck
bun test
bun run bundle       # builds + validates the tarball, prints size and SHA-256
```

Bundle limits enforced by the registry: **≤ 256 KB decompressed total,
≤ 128 KB per file, ≤ 20 files**. Listing images are declared in `release.artifacts` (icon 256×256,
banner, screenshot in `images/` so screenshots are not packed into the
tarball; the conventional `icon.png` is packed and counts toward caps).

## 2. Log in and publish (manual release)

```sh
pnpm exec emdash-plugin login <handle>
pnpm exec emdash-plugin publish
```

`publish` rebuilds and validates the bundle, uploads its files to the
publisher's personal data server (PDS), and creates the package profile +
release records. Success output shows the registry identifier
`@<publisher-handle>/emdash-publisher`, the eventual plugin-page URL,
and a status command:

```sh
pnpm exec emdash-plugin info <handle> emdash-publisher --version 0.1.0 --watch
```

Before approval, `info` reads the labeler's current checks; unapproved
package metadata is not returned by the aggregator yet.

Test on Cloudflare Workers before publishing if possible: both runners
stop a call after 30 s, but only Cloudflare enforces the 50 ms CPU
limit and 10 subrequests per invocation.

## 3. Registry checks and review

After publishing, the release goes through the registry's automated checks
(bundle integrity, manifest identity, declared access vs. implementation,
metadata moderation). A **manual review** may follow, especially for a
first release or one requesting public routes / write capabilities — this
plugin has both (four public POST routes guarded by its own scoped tokens,
plus `content:write` / `content:publish` / `media:write`), so be ready to
explain the token model: scoped per collection, publish/media switches,
hash-only storage, revocation, rate limit, audit log, no network access.

Installation on a site additionally requires the site admin to consent to
the declared access, and the site needs a sandbox runner
(`@emdash-cms/sandbox-workerd` or Cloudflare Worker Loader) — see
[INSTALL.md](INSTALL.md).

## 4. Announce (optional)

Post in the EmDash Discord (plugin showcase channel) with the registry
link once the listing is approved. Optional, but it is how early adopters
find new plugins.

## 5. Automated releases from GitHub (after the first publish)

Once the package profile exists, set up delegated releases so future
versions publish from CI with provenance attestation:

```sh
pnpm exec emdash-plugin release setup
```

This prepares the signed package profile and writes
`.github/workflows/emdash-release.yml` at the repository root (shared by
all plugin packages in the repo; no Actions secret required). It does not
push the file — review, commit, and push it yourself.

Then release by tagging:

```sh
# bump "version" in package.json first, commit, then:
git tag emdash-publisher@0.2.0
git push origin emdash-publisher@0.2.0
```

The workflow builds the package whose manifest slug matches the tag
(manifest/package version must match the tag), and the first run requests a
repository connection via GitHub OIDC. The publisher approves the
repository, workflow file, ref scope, and environment in the release
dashboard; later releases reuse the approved scope. Release confirmation
can be `escalation-only` (approval only when declared access increases) or
`always`.

For an additional package in the same repo later:
`pnpm exec emdash-plugin profile setup --dir <package-dir>`, then tag as above.

## Updating listing metadata without a release

License, authors, security contacts, and name/description/keywords can be
updated on the published record without cutting a new version:

```sh
pnpm exec emdash-plugin update-package --help
```
