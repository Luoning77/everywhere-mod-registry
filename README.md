# Everywhere Official Mod Registry

**English** | [简体中文](README.zh-Hans.md)

Declarative catalog and release-mirror automation for the **Everywhere** official mod repository, served symmetrically over **GitHub Releases** and **CNB (`cnb.cool`)** with ECDSA P-256 index, artifact, provenance, and revocation signatures.

> [!NOTE]
> **Declarative Index Only**: This repository stores only published mod manifests (`mods/<mod-id>/mod.json`), the revocation list ([`revocations.json`](revocations.json)), and build/signing automation. It does **not** host mod source code or accept per-mod bug reports / feature requests.

## Three Ways to Distribute an Everywhere Mod

1. **Self-Hosted Repository (Full Independence)**
   - Build your mod packages and generate + sign your own `index.json` with `Everywhere.Modding.Sdk build-index` (for example deployed to GitHub Pages or GitHub Releases), **or** fork this repository as an automated GitHub Releases template (with optional CNB mirroring and autoupdate; see [Self-Hosting Guide](docs/self-hosted-registry.md)).
   - Host it over HTTPS anywhere; users add your repository URL directly from **Mods → Sources** or via an HTTPS / `sylinko-everywhere://` one-click badge generated at **[everywhere.sylinko.com/mods/badges](https://everywhere.sylinko.com/mods/badges)**—no PR or review required.
   - **GitHub discovery convention**: Tag individual mod repositories with [`everywhere-mod`](https://github.com/topics/everywhere-mod) and self-hosted repository index repos with [`everywhere-mod-registry`](https://github.com/topics/everywhere-mod-registry) so users can discover community feeds easily on GitHub without a central gatekeeper.
2. **Official Registry — Self-Built Package (`Sylinko/everywhere-mod-registry`, this repo)**
   - You build and release your `.zip` archive yourself (e.g. on GitHub Releases) and submit `mods/<mod-id>/mod.json` here via Pull Request.
   - **Standard path**: Open a PR for each new version (CI verifies archive integrity, SDK rules, and optional SLSA provenance; maintainers merge).
   - **Optional Trusted Autoupdate (Scoop-style)**: Established mods that meet stricter eligibility criteria (including public GitHub Actions builds with SLSA Build Provenance) can opt into automated polling via `.github/workflows/autoupdate.yml`, eliminating per-release PRs. See [Autoupdate & SLSA Provenance](docs/autoupdate-and-provenance.md).
3. **Managed Source Hosting (`Sylinko/everywhere-mods`)**
   - Submit source code under `community-mods/<mod-id>/` in [`Sylinko/everywhere-mods`](https://github.com/Sylinko/everywhere-mods); Sylinko CI builds, tests, packages, and opens the registry update PR automatically.

## Architecture & Supply-Chain Trust Model

- **Pure declarative Git repo**: Git tracks only [`registry.json`](registry.json), [`revocations.json`](revocations.json), and `mods/<mod-id>/mod.json`. Mod `.zip` archives and extracted documentation assets are never committed to Git.
- **Immutable official mirror + ECDSA P-256 signatures (post-publish integrity)**:
  - Each version `<mod-id>-<version>` is mirrored into immutable releases on both **GitHub Releases** and **CNB Releases** (`cnb.cool`, Tencent Cloud Native Build—a Git and artifact hosting platform in mainland China used here solely as a domestic download acceleration mirror; **CNB is completely optional** for self-hosted forks and can be disabled simply by omitting `cnbRepo` and `mirrors` in `registry.json`), verified by exact byte length, SHA-256 digest, and anonymous HTTP download before `index.json` is updated.
  - Once published, even if an upstream author deletes or alters their own release asset, the official mirror and Everywhere's `ModArtifactVerifier` enforce exact size, SHA-256, and ECDSA P-256 signatures.
  - `HttpModSource` races GitHub and CNB (Happy-Eyeballs) with `ETag` caching so overseas users hit GitHub while mainland China users hit CNB directly.
- **SLSA Build Provenance (`provenance.json`, pre-publish source-to-binary link)**:
  - When a package carries GitHub Artifact Attestations (`actions/attest-build-provenance`), CI runs `gh attestation verify` (GitHub-hosted runners only) and publishes the verified commit/repository/workflow bindings in signed [`provenance.json`](docs/autoupdate-and-provenance.md).
- **Signed Kill-Switch (`revocations.json`, incident response)**:
  - Compromised or policy-violating versions can be revoked in [`revocations.json`](revocations.json), blocked at build time, and published as signed `revocations.json` alongside `index.json`. See [Revocations & Abuse Reporting](docs/revocations.md).
- **Cold version sharding & external icons (`format: 2`)**:
  - `index.json` retains channel-assigned versions plus the newest `inlineVersionLimit` (default `1`), while full version histories are published as SHA-256-anchored shards (`../<mod-id>/versions.<sha8>.json`) under a dedicated per-mod metadata release `<mod-id>` (keeping `<mod-id>-<version>` releases strictly immutable), and icons are hosted as external release assets up to **256 KiB** (`../<latest-tag>/icon.<ext>`).

## Submitting or Updating a Mod (Pull Request)

1. Build and test your `.zip` mod archive using [`Everywhere.Modding.Sdk`](https://www.nuget.org/packages/Everywhere.Modding.Sdk).
   - Ensure the package `mod.json` has a non-empty localized description, valid compatibility range, and if `icon` is set, keep the icon file **≤ 256 KiB** (hosted as an external release asset in `format: 2`).
2. Publish your `.zip` archive on an immutable `https://` release URL (for example your own GitHub Release) and compute its lowercase SHA-256 digest. *(Recommended: attach SLSA Build Provenance in your build workflow.)*
3. Add or append to `mods/<your-mod-id>/mod.json` (keep safe historical versions in `versions[]` so users can roll back if needed):

   ```json
   {
     "$schema": "../../schemas/mod.schema.json",
     "id": "acme.hello-world",
     "category": "utilities",
     "labels": ["featured"],
     "keywords": ["hello", "demo", "示例"],
     "versions": [
       {
         "version": "1.0.0",
         "sourceUrl": "https://github.com/acme/hello-world/releases/download/v1.0.0/acme.hello-world-1.0.0.zip",
         "sha256": "<64-lowercase-hex-sha256>",
         "channels": ["stable"]
       }
     ]
   }
   ```

4. Respect [`TRADEMARK.md`](https://github.com/Sylinko/Everywhere/blob/main/TRADEMARK.md): third-party mods must not use `everywhere` (or any `everywhere.`, `everywhere-`, or `everywhere_` prefix) or any identifier containing `sylinko` in any position.
5. *(Optional)* Once merged, generate an adaptive **Install in Everywhere** README badge for your repository at **[everywhere.sylinko.com/mods/badges](https://everywhere.sylinko.com/mods/badges)**.

## Reporting Abuse or Compromised Mods

- **Public reports**: Use the [Report Abuse or Security Issue](https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=report-abuse.yml) issue form ([中文表单](https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=report-abuse-zh.yml)), or submit a PR adding an entry to [`revocations.json`](revocations.json).
- **Confidential reports** (active malware, credential leaks, zero-days): Submit a [Private Security Advisory](https://github.com/Sylinko/everywhere-mod-registry/security/advisories/new) or email `contact@sylinko.com`.

## Official Mod Registry Metadata

- **Public Key**: `ecdsa-p256:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAlgoMGN5pYww1yECXqjJWYUsrGzy+yKm8NzfQEVkpX+dbQEUjjXR7RQhXQ1edydLxSNZGs8QCuyliIbhPDpgdg==`
- **Primary Endpoints (GitHub Releases)**:
  - Index: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/index.json`
  - Revocations: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/revocations.json`
  - Provenance: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/provenance.json`
- **Mirror Endpoints (CNB)**:
  - Index: `https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/index.json`
  - Revocations: `https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/revocations.json`
  - Provenance: `https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/provenance.json`

## Maintainer Setup

1. Generate the signing key pair offline using `Everywhere.Modding.Sdk`:
   ```bash
   dotnet Everywhere.Modding.Sdk.dll keygen registry-signing.pem registry-signing.pub
   ```
2. In **GitHub** (`Sylinko/everywhere-mod-registry` → **Settings → Environments**):
   - Create **`registry-publish`** (deployment branch **`main`** only):
     - Secret `MOD_REGISTRY_SIGNING_PRIVATE_KEY`: full PEM contents of `registry-signing.pem`
     - Secret `CNB_TOKEN`: CNB token with release/tag write access on `sylinko/everywhere-mod-registry`
     - Disable **Required Reviewers** if `.github/workflows/autoupdate.yml` should sign & mirror automatically after a push.
   - Create **`registry-autoupdate`** (deployment branch **`main`** only):
     - Optional Secrets `AUTOUPDATE_APP_ID` and `AUTOUPDATE_APP_PRIVATE_KEY` for a dedicated minimal-privilege GitHub App (scoped only to this repo with `Contents: Read & Write`) so `autoupdate.yml` can push `mods/*/mod.json` under strict branch protection without exempting `github-actions[bot]`. If omitted, `autoupdate.yml` falls back to `github.token` + `workflow_call`.
     - **Governance**: Enforce PR + [`.github/CODEOWNERS`](.github/CODEOWNERS) reviews on `main` (protecting `registry.json`, `revocations.json`, `schemas/`, `scripts/`, `docs/`, `.github/`, and reserved namespaces), and bypass rules only for the dedicated autoupdate App.
3. Delete local plaintext copies of `registry-signing.pem` after storing it in a secure offline backup / GitHub Environment Secret.
4. In **`Sylinko/Everywhere`** repository variables (`vars`), set:
   - `OFFICIAL_MOD_SOURCE_URL`: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/index.json`
   - `OFFICIAL_MOD_SOURCE_MIRRORS`: `https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/index.json`
   - `OFFICIAL_MOD_SOURCE_PUBLIC_KEY`: contents of `registry-signing.pub` (`ecdsa-p256:...`)

## License

This registry repository configuration, schemas, and automation scripts are licensed under the **Apache License, Version 2.0** ([`LICENSE`](LICENSE)). Individual mods referenced in `mods/` remain licensed under their respective authors' terms declared inside each mod package.
