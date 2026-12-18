# EmDash Publisher

Sandboxed EmDash plugin. Registry rules: https://emdashcms.com/blog/emdash-plugin-registry

- Manifest `emdash-plugin.jsonc` is the trust contract; new capabilities/hosts = major version.
- No Node built-ins in backend code; bundle caps 256 KB total / 128 KB per file / 20 files.
- Publisher DID in the manifest must be the real Atmosphere DID before publishing; never publish the placeholder.
- Validate with `pnpm exec emdash-plugin validate`, bundle with `pnpm exec emdash-plugin bundle`.
