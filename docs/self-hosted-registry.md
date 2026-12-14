English | [简体中文](self-hosted-registry.zh-Hans.md)

# Self-Hosting an Everywhere Mod Repository

Everywhere supports adding any HTTPS mod repository directly in the desktop client (**Mods → Sources → Add Source**). Self-hosting gives you full control over release cadence, custom binaries, internal distribution, and optional ECDSA P-256 signing without submitting a Pull Request to `Sylinko/everywhere-mod-registry`.

---

## 1. Self-Hosted vs Official Registry

| Aspect | Self-Hosted Repository | Official Registry (`everywhere-mod-registry`) |
| :--- | :--- | :--- |
| **Approval / Gatekeeping** | None — publish whenever you push or release | PR review + automated validation required |
| **Discovery** | Direct URL, README subscribe badge, or GitHub Topics | Built into Everywhere by default |
| **Signing** | Optional (TOFU pinning on first add, or unsigned HTTPS confirmation) | Mandatory pinned ECDSA P-256 key + GitHub/CNB dual mirrors |
| **Tooling** | `Everywhere.Modding.Sdk build-index` (standalone) | Declarative `mods/<id>/mod.json` + registry scripts |

---

## 2. Building a `format: 2` Index with `Everywhere.Modding.Sdk`

Install or reference `Everywhere.Modding.Sdk` (`1.0.0-beta.4` or later) and create an `index-spec.json` listing your packaged `.zip` archives:

```json
{
  "format": 2,
  "id": "alice.mods",
  "title": {
    "en": "Alice's Everywhere Mods",
    "zh-Hans": "Alice 的 Everywhere 模组源"
  },
  "description": {
    "en": "Community utilities and integrations.",
    "zh-Hans": "社区实用工具与第三方集成。"
  },
  "mirrors": [],
  "layout": "directory",
  "inlineVersionLimit": 1,
  "abuseReportUrl": "https://github.com/alice/everywhere-mods/issues/new?mod_id={modId}&version={version}",
  "metadata": {
    "categories": {
      "utilities": {
        "title": { "en": "Utilities", "zh-Hans": "实用工具" }
      }
    }
  },
  "packages": [
    {
      "path": "./artifacts/alice.helper-1.2.0.zip",
      "category": "utilities",
      "channels": ["stable"]
    },
    {
      "path": "./artifacts/alice.helper-1.1.0.zip",
      "category": "utilities"
    }
  ]
}
```

Key `format: 2` defaults:
- **`inlineVersionLimit` (default `1`)**: Keeps channel-assigned versions and the newest `1` version inline inside `index.json`, and shards full version histories into `versions/<modId>.json` (`directory` layout) or `../<modId>/versions.<sha8>.json` (`release` layout).
- **External icons (up to 256 KiB)**: Package icons (`.svg`, `.png`, `.jpg`, `.jpeg`, `.webp`) are extracted automatically as `icons/<modId><ext>` (`directory`) or `../<latestTag>/icon<ext>` (`release`).

### Signing Your Repository (Optional but Recommended)

Generating an ECDSA P-256 key pair lets users subscribe via **TOFU (Trust On First Use)** without an untrusted-source warning and protects users against tampering on intermediate hosts/CDNs:

```bash
# 1. Generate keys locally (commit ONLY registry-signing.pub; store .pem in CI Secrets)
dotnet Everywhere.Modding.Sdk.dll keygen registry-signing.pem registry-signing.pub

# 2. Build and sign index.json into ./site
dotnet Everywhere.Modding.Sdk.dll build-index ./index-spec.json ./site/index.json ./registry-signing.pem

# (Or omit the private key argument to generate an unsigned index.json)
dotnet Everywhere.Modding.Sdk.dll build-index ./index-spec.json ./site/index.json
```

---

## 3. Minimal Hosting Templates

### Option A: GitHub Pages (`layout: "directory"`, Simplest)

GitHub Pages deploys the entire `./site` folder atomically (covering `index.json`, `packages/`, `icons/`, `details/`, and `versions/`):

```yaml
name: Publish Mod Repository (GitHub Pages)

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-dotnet@v6
        with:
          dotnet-version: '11.0.x'

      # Pack your mods and write index-spec.json (layout: "directory") here...
      - name: Build and sign repository site
        env:
          SIGNING_PEM: ${{ secrets.MOD_INDEX_SIGNING_PRIVATE_KEY }}
        run: |
          SDK_DLL="$(find ~/.nuget/packages/everywhere.modding.sdk -name 'Everywhere.Modding.Sdk.dll' | sort -V | tail -n1)"
          if [[ -n "$SIGNING_PEM" ]]; then
            printf '%s\n' "$SIGNING_PEM" > signing.pem
            dotnet "$SDK_DLL" build-index index-spec.json site/index.json signing.pem
            rm -f signing.pem
          else
            dotnet "$SDK_DLL" build-index index-spec.json site/index.json
          fi

      - uses: actions/upload-pages-artifact@v5
        with:
          path: ./site

      - id: deployment
        uses: actions/deploy-pages@v5
```

Your public index URL will be `https://<owner>.github.io/<repo>/index.json`.

### Option B: GitHub Releases (`layout: "release"`)

If you prefer hosting `.zip` archives on GitHub Releases:
1. Set `"layout": "release"` in `index-spec.json` and pass each package's `"releaseTag"` (or let the SDK default to `<modId>-<version>`).
2. `build-index` emits:
   - `site/index.json`
   - `site/release-assets/<tag>/*` (icon, READMEs, licenses matching `../<tag>/<asset>`)
   - `site/release-assets/<modId>/versions.<sha8>.json` (cold shards matching `../<modId>/versions.<sha8>.json`)
3. Upload `release-assets/<tag>/*` to each immutable `<tag>` release, upload `release-assets/<modId>/*` to the `<modId>` release before replacing `index.json` in the `index` release, and prune superseded `versions.*.json` assets afterward.

Your public index URL will be `https://github.com/<owner>/<repo>/releases/download/index/index.json`.

---

## 4. Discovery & One-Click Subscription

### GitHub Repository Topics

There is no central registration required to appear in community searches—tag your GitHub repositories with:
- **`everywhere-mod`** on individual mod repositories ([Browse](https://github.com/topics/everywhere-mod))
- **`everywhere-mod-registry`** on self-hosted mod repository index repos ([Browse](https://github.com/topics/everywhere-mod-registry))

### One-Click Subscription URL (`sylinko-everywhere://`)

Everywhere desktop (`Mods → Sources`) handles the `sylinko-everywhere://` protocol scheme:

```text
sylinko-everywhere://mods/add-source?url=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json&id=alice.mods
```

- Supported query parameters:
  - `url` *(required)*: HTTPS `index.json` URL (local paths and plain `http://` URLs are rejected).
  - `id` *(optional)*: Suggested lowercase source ID (`[a-z0-9._-]`).
  - `mirror` *(optional, repeatable or comma-separated)*: Additional HTTPS mirror `index.json` URLs.
- **Safety guarantee**: Clicking a deep link opens the Everywhere main window and pre-fills the **Add Source** confirmation dialog—sources are **never** added silently without user confirmation.

### Web Redirect & README Badge *(Coming to `everywhere.sylinko.com`)*

Because GitHub strips custom URL schemes (`sylinko-everywhere://`) from README Markdown links, use the HTTPS web handoff endpoint once live on `everywhere.sylinko.com`:

```markdown
[![Add Everywhere Mod Source](https://everywhere.sylinko.com/mods/badge/source.svg)](https://everywhere.sylinko.com/mods/add-source?url=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json)
```

- English / Chinese badges: `?lang=en` / `?lang=zh`.
- Always verify the exact `https://` `url` shown in the confirmation dialog before confirming a third-party source.
