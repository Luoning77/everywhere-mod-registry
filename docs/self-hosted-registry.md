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

Use the latest [`Everywhere.Modding.Sdk`](https://www.nuget.org/packages/Everywhere.Modding.Sdk) from NuGet.org (resolve the current version dynamically with `dotnet package search Everywhere.Modding.Sdk --source https://api.nuget.org/v3/index.json --prerelease --exact-match` or from `https://api.nuget.org/v3-flatcontainer/everywhere.modding.sdk/index.json`; run `dotnet <path-to>/Everywhere.Modding.Sdk.dll` without arguments to inspect the live CLI synopsis), and create an `index-spec.json` listing your packaged `.zip` archives:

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

### Option C: Forking `Sylinko/everywhere-mod-registry` (Automated Release Mirror & Autoupdate)

If you want Scoop-style multi-mod indexing, automated cold sharding, provenance verification, and `autoupdate.yml` polling without writing CI glue yourself, fork [`Sylinko/everywhere-mod-registry`](https://github.com/Sylinko/everywhere-mod-registry) and adapt it to your own namespace:

> [!NOTE]
> **What is CNB (`cnb.cool`)? Is it required?**  
> **CNB (Tencent Cloud Native Build, `cnb.cool`)** is a Git and release-asset hosting platform in mainland China that the official registry uses purely as a domestic acceleration mirror alongside GitHub Releases. **CNB is completely optional** for self-hosted sources—simply remove `"cnbRepo"` and clear `"mirrors": []` in `registry.json`. The publish workflow and `publish-registry.mjs` automatically skip all CNB operations and run exclusively on GitHub Releases with zero CNB account or `CNB_TOKEN`.

1. **Customize `registry.json`**:
   - Change `"id"` to your own reverse-domain/author ID (e.g. `"alice.mods"`, avoiding reserved `everywhere*` / `*sylinko*` names).
   - Set `"githubRepo"` to `"<your-user>/<your-repo>"`, delete `"cnbRepo"`, and set `"mirrors": []`.
   - Update `"title"`, `"description"`, and `"abuseReportUrl"` to point to your own repository.
   - *(Optional initial bring-up)* If you want Actions to publish an unsigned `index.json` immediately before creating a signing key, set `"requireSignature": false`.
2. **Update `revocations.json` and `.github/CODEOWNERS`**:
   - In `revocations.json`, set `"id"` to match your `registry.json` `id` and clear `"revocations": []`.
   - In `.github/CODEOWNERS`, replace `@DearVa` with your own `@<github-handle>`.
3. **Replace `mods/*` with your own mods**:
   - Remove upstream `mods/*` folders and keep only your own `mods/<your-mod-id>/mod.json` (optionally adding `"autoupdate"` pointing at your mod source repository).
4. **Configure optional ECDSA P-256 signing *(Recommended)***:
   - Run `Everywhere.Modding.Sdk keygen registry-signing.pem registry-signing.pub`, add the `.pem` contents as Secret `MOD_REGISTRY_SIGNING_PRIVATE_KEY` in **GitHub Settings → Environments → `registry-publish`**, and remove `"requireSignature": false`. Users will then get automatic TOFU public-key pinning instead of an unsigned-source warning.
5. **Add discovery metadata**:
   - Tag your source repo with GitHub Topic `everywhere-mod-registry` (and mod repos with `everywhere-mod`), and generate adaptive README badges at [everywhere.sylinko.com/mods/badges](https://everywhere.sylinko.com/mods/badges).

Your public index URL will be `https://github.com/<your-user>/<your-repo>/releases/download/index/index.json`.

---

## 4. Discovery, Deep Links & README Badges

### GitHub Repository Topics

There is no central registration required to appear in community searches—tag your GitHub repositories with:
- **`everywhere-mod`** on individual mod repositories ([Browse](https://github.com/topics/everywhere-mod))
- **`everywhere-mod-registry`** on self-hosted mod repository index repos ([Browse](https://github.com/topics/everywhere-mod-registry))

### Client Protocol Deep Links (`sylinko-everywhere://`)

Everywhere desktop handles the `sylinko-everywhere://` protocol scheme for source subscription and mod navigation:

```text
# 1. Prompt to subscribe to a custom HTTPS mod source
sylinko-everywhere://mods/add-source?url=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json&id=alice.mods

# 2. Open a mod and prompt installation (optional sourceUrl for third-party sources, optional version)
sylinko-everywhere://mods/install/alice.helper?sourceUrl=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json

# 3. Open a mod's detail page without auto-starting installation
sylinko-everywhere://mods/open/alice.helper?sourceUrl=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json
```

- Supported query parameters:
  - For `mods/add-source`: `url` *(required, HTTPS `index.json` URL)*, `id` *(optional lowercase source ID `[a-z0-9._-]`), `mirror` *(optional, repeatable or comma-separated HTTPS mirror URLs)*.
  - For `mods/install/<mod-id>` & `mods/open/<mod-id>`: `sourceUrl` *(optional HTTPS `index.json` URL; omit for mods in the built-in official registry)*, `version` *(optional target SemVer for `install`)*.
- **Safety guarantee**: Plain `http://`, local paths, and credential-bearing URLs are rejected. Clicking any deep link brings Everywhere to the foreground and requires **explicit user confirmation**—third-party sources and mods are never added or installed silently.

### Web Launch Pages & Adaptive README Badges (`everywhere.sylinko.com`)

Because GitHub strips custom URL schemes (`sylinko-everywhere://`) from Markdown links, Everywhere hosts official HTTPS launch pages and vector SVG badges on `everywhere.sylinko.com`, plus an interactive generator at **[everywhere.sylinko.com/mods/badges](https://everywhere.sylinko.com/mods/badges)**.

**Subscribe to a self-hosted source** (adaptive GitHub light/dark `<picture>` snippet):

```html
<a href="https://everywhere.sylinko.com/mods/add-source?url=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://everywhere.sylinko.com/badges/source.svg?theme=dark&lang=en" />
    <img alt="Add Source to Everywhere" src="https://everywhere.sylinko.com/badges/source.svg?theme=light&lang=en" height="42" />
  </picture>
</a>
```

**Install a specific mod** (omit `?sourceUrl=...` if the mod is published in the official registry):

```html
<a href="https://everywhere.sylinko.com/mods/install/alice.helper?sourceUrl=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://everywhere.sylinko.com/badges/mod.svg?theme=dark&lang=en" />
    <img alt="Install in Everywhere" src="https://everywhere.sylinko.com/badges/mod.svg?theme=light&lang=en" height="42" />
  </picture>
</a>
```

- Badge query parameters: `theme=light|dark` and `lang=en|zh`.
- Always verify the exact `https://` source URL shown in the Everywhere confirmation dialog before adding a third-party source.
