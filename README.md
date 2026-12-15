# Luoning's Everywhere Mod Registry

**English** | [简体中文](README.zh-Hans.md)

Self-hosted **`format: 2`** mod repository for [Everywhere](https://github.com/Sylinko/Everywhere), published directly via **GitHub Releases** with automated cold version sharding, externalized icons, and upstream release polling.

<p>
  <a href="https://everywhere.sylinko.com/mods/add-source?url=https%3A%2F%2Fgithub.com%2FLuoning77%2Feverywhere-mod-registry%2Freleases%2Fdownload%2Findex%2Findex.json&id=luoning.mods">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://everywhere.sylinko.com/badges/source.svg?theme=dark&lang=en" />
      <img alt="Add Source to Everywhere" src="https://everywhere.sylinko.com/badges/source.svg?theme=light&lang=en" height="42" />
    </picture>
  </a>
  <a href="https://everywhere.sylinko.com/mods/install/luoning.grok-oauth?sourceUrl=https%3A%2F%2Fgithub.com%2FLuoning77%2Feverywhere-mod-registry%2Freleases%2Fdownload%2Findex%2Findex.json">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://everywhere.sylinko.com/badges/mod.svg?theme=dark&lang=en" />
      <img alt="Install in Everywhere" src="https://everywhere.sylinko.com/badges/mod.svg?theme=light&lang=en" height="42" />
    </picture>
  </a>
</p>

## Subscribe in Everywhere

- **One-click badge**: Click **Add Source to Everywhere** above (or **Install in Everywhere** to jump straight to Grok OAuth).
- **Manual URL**: Open **Mods → Sources → Add Source** in Everywhere and paste:
  ```text
  https://github.com/Luoning77/everywhere-mod-registry/releases/download/index/index.json
  ```

## Included Mods

| Mod ID | Summary | Source Repo | One-Click Install |
| :--- | :--- | :--- | :--- |
| `luoning.grok-oauth` | Sign in with a SuperGrok or X Premium+ account via xAI OAuth and use the subscription quota in Everywhere. *(Unofficial mod — see upstream risk notice.)* | [Luoning77/grok-oauth-for-everywhere](https://github.com/Luoning77/grok-oauth-for-everywhere) | [Install in Everywhere](https://everywhere.sylinko.com/mods/install/luoning.grok-oauth?sourceUrl=https%3A%2F%2Fgithub.com%2FLuoning77%2Feverywhere-mod-registry%2Freleases%2Fdownload%2Findex%2Findex.json) |

## Maintainer Notes

- **GitHub-only by default**: `cnbRepo` and `mirrors` are intentionally omitted in [`registry.json`](registry.json). All assets are built and published strictly to GitHub Releases without needing CNB (`cnb.cool`) or `CNB_TOKEN`.
- **Optional ECDSA P-256 signing**: `requireSignature` is initially set to `false` so GitHub Actions publishes cleanly out of the box. Whenever you want TOFU public-key pinning (removing the unsigned-source warning in Everywhere), generate a key pair with `Everywhere.Modding.Sdk keygen`, add `MOD_REGISTRY_SIGNING_PRIVATE_KEY` to **Settings → Environments → `registry-publish`**, and remove `"requireSignature": false`.
- **Automated upstream sync**: [`.github/workflows/autoupdate.yml`](.github/workflows/autoupdate.yml) polls `Luoning77/grok-oauth-for-everywhere` every 4 hours and can be triggered manually via **Actions → Autoupdate Trusted Mods**.
- See [`docs/self-hosted-registry.md`](docs/self-hosted-registry.md) for the full self-hosting specification and [everywhere.sylinko.com/mods/badges](https://everywhere.sylinko.com/mods/badges) to generate additional README badges.
