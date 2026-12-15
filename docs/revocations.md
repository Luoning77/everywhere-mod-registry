English | [简体中文](revocations.zh-Hans.md)

# Mod Revocations (Kill-Switch) & Abuse Reporting

Because Everywhere mods execute inside the host application process, distribution security requires **fast incident response** in addition to pre-publish checks. [`revocations.json`](../revocations.json) provides a signed, registry-wide kill-switch.

---

## 1. How Revocations Work

1. **Declarative Source of Truth**: [`revocations.json`](../revocations.json) (validated by [`schemas/revocations.schema.json`](../schemas/revocations.schema.json)) lists revoked mod IDs, specific versions, or exact SHA-256 digests.
2. **Build-Time Blocking**: `scripts/build-registry.mjs` and `scripts/autoupdate.mjs` check every listed mod version against active `"action": "disable"` revocations. Matching versions **cannot** be built into `index.json` or synced by autoupdate.
3. **Signed Companion Distribution**: During publishing, `build-registry.mjs` emits `revocations.json` into the rolling `index` release on both GitHub Releases and CNB, signed with the same ECDSA P-256 registry key using the domain header:
   ```text
   everywhere-mod-revocations-v1\n
   ```
   Clients verify the signature against the pinned official public key, ensuring revocation entries cannot be forged or stripped by a MITM attacker.

### Entry Schema & Matching Rules

```json
{
  "id": "REV-2026-001",
  "modId": "acme.bad-mod",
  "versions": ["1.2.3"],
  "sha256": ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
  "severity": "critical",
  "action": "disable",
  "revokedAt": 1797160000,
  "reason": {
    "en": "Removed due to undeclared credential exfiltration.",
    "zh-Hans": "因存在未声明的凭据外传行为已被吊销。"
  },
  "advisoryUrl": "https://github.com/Sylinko/everywhere-mod-registry/security/advisories/GHSA-xxxx-xxxx-xxxx"
}
```

- **Target matching**:
  - `modId` + `versions`: Matches those exact normalized SemVer versions of `modId`.
  - `modId` without `versions` or `sha256`: Matches **all** versions of `modId`.
  - `sha256` (with or without `modId`): Matches archives whose SHA-256 equals any listed digest.
- **Actions**:
  - `"disable"`: Block publishing/autoupdate and instruct Everywhere clients to quarantine & refuse loading the affected version.
  - `"warn"`: Keep listed if appropriate while surfacing a security/compatibility notice to users.

---

## 2. How Users & Researchers Report Abuse

Anyone discovering suspicious behavior, malware, undeclared telemetry, host tampering, or trademark violations can report it through any of the following channels:

1. **Public Issue Form (Recommended for general reports)**:
   - Open [Report Abuse or Security Issue](https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=report-abuse.yml).
   - **Client Deep-Link Parameters** (for Everywhere's "Report Abuse" button):
     ```text
     https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=report-abuse.yml&mod_id=<modId>&version=<version>&source_url=<encodedSourceUrl>
     ```
2. **Pull Request to `revocations.json`**:
   - Maintainers or trusted contributors with verified evidence may open a PR adding an entry to [`revocations.json`](../revocations.json) and removing compromised versions from `mods/<mod-id>/mod.json`. (Changes to `revocations.json` require `CODEOWNERS` approval.)
3. **Confidential Disclosure**:
   - For active credential leaks, live exploit payloads, or high-impact vulnerabilities that should not be disclosed before a fix/revocation ships, use [GitHub Private Security Advisories](https://github.com/Sylinko/everywhere-mod-registry/security/advisories/new) or email `contact@sylinko.com`.

---

## 3. Maintainer Emergency Takedown Runbook

When a malicious or compromised mod version is confirmed:

1. **Add a Revocation Entry**:
   - Edit [`revocations.json`](../revocations.json) with a new unique `id` (e.g. `REV-2026-001`), target `modId` / `versions` / `sha256`, `"severity": "critical"`, `"action": "disable"`, current Unix timestamp `revokedAt`, localized `reason`, and `advisoryUrl`.
2. **Delist Compromised Version(s)**:
   - Edit `mods/<mod-id>/mod.json` to remove the compromised version entry (or delete the entire `mods/<mod-id>/` folder if the whole mod is malicious).
   - If a safe historical version remains, restore `"channels": ["stable"]` on the latest known-good version.
   - If the mod used `autoupdate`, remove or disable its `autoupdate` block until the upstream account/repository is confirmed clean.
3. **Sign & Publish Immediately**:
   - Push or merge to `main`. `.github/workflows/publish.yml` will build without the compromised version, sign the updated `index.json` + `revocations.json` + `provenance.json`, and cut over both CNB and GitHub Releases within minutes.
4. **Purge Mirrored Release Assets**:
   - Delete the immutable release tag `<mod-id>-<version>` and its `.zip` asset from **both**:
     - `Sylinko/everywhere-mod-registry` on GitHub (`gh release delete <tag> --yes --cleanup-tag`)
     - `sylinko/everywhere-mod-registry` on CNB Releases.
5. **Communicate & Document**:
   - Publish a brief Security Advisory or update the abuse report issue with affected versions, SHA-256 digests, and remediation steps for users.
