# Luoning 的 Everywhere 模组源

[English](README.md) | **简体中文**

面向 [Everywhere](https://github.com/Sylinko/Everywhere) 的 **`format: 2`** 个人自托管模组源，直接通过 **GitHub Releases** 自动构建发布（支持冷版本分片、外置图标提取与上游 Release 自动巡检同步）。

<p>
  <a href="https://everywhere.sylinko.com/mods/add-source?url=https%3A%2F%2Fgithub.com%2FLuoning77%2Feverywhere-mod-registry%2Freleases%2Fdownload%2Findex%2Findex.json&id=luoning.mods">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://everywhere.sylinko.com/badges/source.svg?theme=dark&lang=zh" />
      <img alt="订阅 Everywhere 模组源" src="https://everywhere.sylinko.com/badges/source.svg?theme=light&lang=zh" height="42" />
    </picture>
  </a>
  <a href="https://everywhere.sylinko.com/mods/install/luoning.grok-oauth?sourceUrl=https%3A%2F%2Fgithub.com%2FLuoning77%2Feverywhere-mod-registry%2Freleases%2Fdownload%2Findex%2Findex.json">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://everywhere.sylinko.com/badges/mod.svg?theme=dark&lang=zh" />
      <img alt="一键安装至 Everywhere" src="https://everywhere.sylinko.com/badges/mod.svg?theme=light&lang=zh" height="42" />
    </picture>
  </a>
</p>

## 在 Everywhere 中订阅

- **一键订阅 / 安装**：直接点击上方「订阅模组源」或「一键安装至 Everywhere」徽章即可唤起客户端。
- **手动添加地址**：在 Everywhere 中打开 **模组 → 扩展源管理 → 添加源**，填入以下索引地址：
  ```text
  https://github.com/Luoning77/everywhere-mod-registry/releases/download/index/index.json
  ```

## 已收录模组

| 模组 ID | 简介 | 源码仓库 | 一键安装 |
| :--- | :--- | :--- | :--- |
| `luoning.grok-oauth` | 通过 xAI OAuth 登录 SuperGrok 或 X Premium+ 账号，在 Everywhere 中使用订阅额度。*（非官方项目，使用前请阅读原仓库风险说明）* | [Luoning77/grok-oauth-for-everywhere](https://github.com/Luoning77/grok-oauth-for-everywhere) | [一键安装至 Everywhere](https://everywhere.sylinko.com/mods/install/luoning.grok-oauth?sourceUrl=https%3A%2F%2Fgithub.com%2FLuoning77%2Feverywhere-mod-registry%2Freleases%2Fdownload%2Findex%2Findex.json) |

## 维护者说明

- **纯 GitHub Releases 发布（无需 CNB）**：[`registry.json`](registry.json) 已移除 `cnbRepo` 并清空 `mirrors`。**CNB（`cnb.cool`）只是官方源用来做国内下载加速镜像的可选服务，个人自建源完全不需要**，发布脚本会自动跳过 CNB 同步，无需注册 CNB 账号或配置 `CNB_TOKEN`。
- **可选 ECDSA P-256 签名**：[`registry.json`](registry.json) 暂时设置了 `"requireSignature": false`，合并后 GitHub Actions 即可直接跑通发布；如希望开启 TOFU 公钥钉扎保护（消除客户端添加源时的未签名提示），只需用 `Everywhere.Modding.Sdk keygen` 生成密钥对，把私钥写入仓库 **Settings → Environments → `registry-publish`** 的 Secret `MOD_REGISTRY_SIGNING_PRIVATE_KEY`，再删掉 `"requireSignature": false` 即可。
- **自动同步新版本**：[`.github/workflows/autoupdate.yml`](.github/workflows/autoupdate.yml) 每 4 小时检查一次 `Luoning77/grok-oauth-for-everywhere` 的最新 Release，也可以在 **Actions → Autoupdate Trusted Mods** 手动触发。
- 完整自托管规范见 [`docs/self-hosted-registry.zh-Hans.md`](docs/self-hosted-registry.zh-Hans.md)；如需定制更多一键安装/订阅徽章，可访问 [everywhere.sylinko.com/zh/mods/badges](https://everywhere.sylinko.com/zh/mods/badges)。
