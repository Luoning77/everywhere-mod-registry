English | [简体中文](autoupdate-and-provenance.zh-Hans.md)

# Trusted Autoupdate & SLSA Build Provenance Guide

This document explains how **SLSA Build Provenance (GitHub Artifact Attestations)** works in the Everywhere Official Mod Registry and how established community mod authors can opt into **Scoop-style Trusted Autoupdate**.

---

## 1. What Is SLSA Build Provenance?

Without build provenance, a pre-built `.zip` archive uploaded to a GitHub Release suffers from a **source-to-binary gap**: even if the public repository source code looks clean, an attacker (or malware on the developer's local PC) could manually upload a tampered `.zip` to the Release.

GitHub **Artifact Attestations** (powered by Sigstore + SLSA Build Provenance v1) close this gap **without managing any long-lived signing keys**:
1. Inside a GitHub Actions workflow, GitHub's OIDC identity signs a cryptographic provenance bundle binding the `.zip` SHA-256 digest to:
   - The exact GitHub repository (`owner/repo`)
   - The exact Git commit SHA (`commit`)
   - The exact workflow file (`workflow`, e.g. `.github/workflows/build-release.yml`)
   - Whether the build ran on a **GitHub-hosted runner** (self-hosted runners are rejected by our verifier)
2. During registry validation (`pr-validate.yml`, `publish.yml`, and `autoupdate.yml`), this repository runs `gh attestation verify` and publishes verified provenance records in `index.json` (`format: 2`) and the signed companion `provenance.json` manifest.

### Security Boundaries (Honest Threat Model)

- **What it DOES protect against**:
  - Malware on the author's local workstation injecting payloads during manual local builds;
  - Post-build tampering or replacing a `.zip` asset in a Release using a leaked release token;
  - Mismatches between a claimed GitHub repository and the actual build origin.
- **What it does NOT protect against**:
  - A maintainer (or an attacker who compromises the repository's push/tag permissions) committing malicious source code directly into the public repository and triggering CI. However, because every attested binary is cryptographically tied to a **public Git commit** and a **public transparency log (Sigstore Rekor)**, covert tampering becomes vastly harder to hide and trivial to audit across tags.

---

## 2. How Contributors Enable SLSA Provenance

For **public** GitHub repositories, GitHub Artifact Attestations are **free** and require no secrets. Add the `id-token: write` and `attestations: write` permissions and invoke `actions/attest-build-provenance@v2` **inside the same job that compiles and packs the `.zip`**:

```yaml
jobs:
  build:
    runs-on: windows-latest # or ubuntu-latest / macos-latest
    permissions:
      contents: read
      id-token: write       # Required for Sigstore OIDC token
      attestations: write   # Required to publish provenance bundle
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false

      # ... setup .NET, resolve Everywhere host, and pack your mod ...
      - name: Pack mod
        run: dotnet build -c Release -t:EverywherePack

      - name: Attest mod package provenance
        uses: actions/attest-build-provenance@v2
        with:
          subject-path: 'bin/Release/**/*.zip'

      - name: Upload package artifact
        uses: actions/upload-artifact@v4
        with:
          name: release-package
          path: bin/Release/**/*.zip
```

> [!IMPORTANT]
> **Must run in the `build` job**:
> Do **not** place `actions/attest-build-provenance` in a downstream `publish` job that merely downloads an artifact and uploads it to a Release. Placing it in the `build` job ensures the provenance cryptographically attests to the actual compilation and packing step.

### Verifying Locally

You can verify any attested `.zip` locally using the GitHub CLI (`gh`):

```bash
gh attestation verify path/to/your.mod-1.0.0.zip \
  --repo owner/repo \
  --signer-workflow owner/repo/.github/workflows/build-release.yml \
  --deny-self-hosted-runners \
  --format json
```

---

## 3. Scoop-Style Trusted Autoupdate

### Why Not Auto-Update Every Mod?

Even with SLSA Provenance, enabling unattended updates shifts per-release review to an automated pipeline. Therefore, `autoupdate` in `mods/<mod-id>/mod.json` is an **opt-in privilege** granted after a manual eligibility review.

### Eligibility Criteria

To request Trusted Autoupdate via the [Request Trusted Autoupdate](https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=autoupdate-request.yml) issue template:
1. **Published & Established**: The mod is already published in `mods/<mod-id>/mod.json` with a clean release history and active maintenance.
2. **Public Source & GitHub Actions**: Built publicly on GitHub-hosted runners from an inspectable workflow.
3. **SLSA Build Provenance Enabled**: Releases include valid `actions/attest-build-provenance` bundles matching the declared `workflow`.
4. **Policy Compliance**: Full compliance with the [Everywhere Mod Ecosystem and Acceptable Use Policy](https://github.com/Sylinko/Everywhere/blob/main/3rd/skills/skills/everywhere-mod/references/mod-policy-and-guidelines.md) (including accurate capability/telemetry disclosures and no reserved brand assets).

### Manifest Configuration (`mods/<mod-id>/mod.json`)

Only maintainers approve adding or changing `autoupdate` in `mod.json`:

```json
{
  "$schema": "../../schemas/mod.schema.json",
  "id": "io.github.alice.example",
  "category": "integrations",
  "autoupdate": {
    "provider": "github-release",
    "repo": "Alice/EverywhereMod-Example",
    "assetPattern": "^io\\.github\\.alice\\.example-([0-9]+\\.[0-9]+\\.[0-9]+(?:-[A-Za-z0-9.-]+)?)\\.zip$",
    "workflow": ".github/workflows/build-release.yml",
    "channel": "stable",
    "includePrerelease": false
  },
  "versions": [...]
}
```

- `provider`: Currently `"github-release"`.
- `repo`: Upstream `<owner>/<repo>` slug.
- `assetPattern`: Regex matched against Release `.zip` asset names. If capture group `1` is present, it is used as the SemVer string; otherwise the leading `v` of `release.tag_name` is stripped.
- `workflow` *(recommended)*: Expected relative workflow path; enforces `--signer-workflow` verification.
- `channel` *(optional, default `"stable"`)*: Channel reassigned to the newly synced version.
- `includePrerelease` *(optional, default `false`)*: Whether GitHub prereleases are considered.

### Global Safeguards (`registry.json` & `.github/workflows/autoupdate.yml`)

Global safety policy is controlled centrally in [`registry.json`](../registry.json), not per mod:
- **`cooldownMinutes` (default `60`)**: Newly published upstream releases are held for a cooldown window before being picked up, guarding against accidental bad releases or rapid account-compromise pushes.
- **`maxRetainedVersions` (default `10`)**: Historical versions are appended and retained (up to the retention cap, always keeping channeled versions) so users and maintainers can roll back immediately if needed.
- **Revocation Gate**: Any version or SHA-256 matched by [`revocations.json`](../revocations.json) is skipped automatically. See [Mod Revocations & Abuse Reporting](revocations.md).
- **Privilege Isolation**: The `check-and-update` job in [`.github/workflows/autoupdate.yml`](../.github/workflows/autoupdate.yml) has **no access** to `MOD_REGISTRY_SIGNING_PRIVATE_KEY` or `CNB_TOKEN`. It validates the updated catalog with `build-registry.mjs --verify-provenance`, commits only `mods/*/mod.json` to `main`, and delegates signing & mirroring to the protected `registry-publish` environment via `workflow_call`.
