[English](self-hosted-registry.md) | 简体中文

# 自托管 Everywhere 模组源指南

Everywhere 客户端支持直接添加任意 HTTPS 模组仓库（**模组 → 扩展源管理 → 添加源**）。采用自托管源时，你可以完全自主控制发布节奏、内部分发策略与 ECDSA P-256 签名，无需向 `Sylinko/everywhere-mod-registry` 提交 PR 审核。

---

## 1. 自托管源 vs 官方源对比

| 维度 | 自托管模组源 | 官方模组源（`everywhere-mod-registry`） |
| :--- | :--- | :--- |
| **审核门槛** | 无 — 自行推送即可发布生效 | 需提 PR 审查并通过自动化校验 |
| **用户发现方式** | 分享源 URL、README 一键订阅徽章或 GitHub Topics | Everywhere 客户端内置默认源 |
| **签名机制** | 可选（首次添加自动 TOFU 钉扎公钥，或经未签名风险确认后添加） | 强制内置官方公钥验签 + GitHub/CNB 双源镜像 |
| **构建工具** | 独立运行 `Everywhere.Modding.Sdk build-index` | 声明式 `mods/<id>/mod.json` + 仓库自动化脚本 |

---

## 2. 使用 `Everywhere.Modding.Sdk` 生成 `format: 2` 索引

使用来自 NuGet.org 的最新版 [`Everywhere.Modding.Sdk`](https://www.nuget.org/packages/Everywhere.Modding.Sdk)（可通过 `dotnet package search Everywhere.Modding.Sdk --source https://api.nuget.org/v3/index.json --prerelease --exact-match` 或 `https://api.nuget.org/v3-flatcontainer/everywhere.modding.sdk/index.json` 动态查询最新版本；不带参数运行 `dotnet <路径>/Everywhere.Modding.Sdk.dll` 即可查看最新 CLI 命令摘要），编写如下 `index-spec.json` 指向已打包的 `.zip` 产物：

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

`format: 2` 关键特性：
- **`inlineVersionLimit`（默认 `1`）**：`index.json` 中仅保留各频道指向的版本及最新 `1` 个版本，完整历史自动拆分写入冷版本目录：`versions/<modId>.json`（`directory` 布局）或 `../<modId>/versions.<sha8>.json`（`release` 布局）。
- **外置图标（上限 256 KiB）**：包内声明的图标（`.svg`、`.png`、`.jpg`、`.jpeg`、`.webp`）会自动导出为外置资源 `icons/<modId><ext>`（`directory` 布局）或 `../<latestTag>/icon<ext>`（`release` 布局）。

### 为自建源启用签名（可选，推荐）

配置 ECDSA P-256 密钥对后，用户添加你的源时可通过 **TOFU（首次信任）** 自动钉扎公钥、免除“未签名源”警告，并防止托管节点或 CDN 篡改产物：

```bash
# 1. 本地生成密钥对（只公开 .pub，.pem 私钥仅存入 CI Secrets）
dotnet Everywhere.Modding.Sdk.dll keygen registry-signing.pem registry-signing.pub

# 2. 构建并签名 ./site/index.json
dotnet Everywhere.Modding.Sdk.dll build-index ./index-spec.json ./site/index.json ./registry-signing.pem

# （若暂不启用签名，省略第三个私钥参数即可生成未签名索引）
dotnet Everywhere.Modding.Sdk.dll build-index ./index-spec.json ./site/index.json
```

---

## 3. 最小托管模板

### 方案 A：GitHub Pages（`layout: "directory"`，最简单推荐）

GitHub Pages 每次部署会原子级覆盖整个 `./site` 目录（包含 `index.json`、`packages/`、`icons/`、`details/` 与 `versions/`）：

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

      # 在此先打包模组并生成 layout: "directory" 的 index-spec.json ...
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

生成后的订阅地址即为 `https://<owner>.github.io/<repo>/index.json`。

### 方案 B：GitHub Releases（`layout: "release"`）

如果希望继续将 `.zip` 产物挂在 GitHub Releases：
1. 在 `index-spec.json` 中设置 `"layout": "release"` 并为每个版本指定 `"releaseTag"`（不填则默认为 `<modId>-<version>`）。
2. `build-index` 会输出：
   - `site/index.json`
   - `site/release-assets/<tag>/*`（图标、README、License，对应索引中的 `../<tag>/<asset>`）
   - `site/release-assets/<modId>/versions.<sha8>.json`（冷分片，对应 `../<modId>/versions.<sha8>.json`）
3. 发布脚本先将 `release-assets/<tag>/*` 与 `release-assets/<modId>/*` 上传到对应 Release，再替换 `index` Release 下的 `index.json`，最后清理 `<modId>` 下的旧 `versions.*.json` 文件即可。

生成后的订阅地址为 `https://github.com/<owner>/<repo>/releases/download/index/index.json`。

### 方案 C：Fork 本仓库作为个人/团队多模组源（自带自动化镜像与 Autoupdate）

如果你希望省去自己编写打包发布脚本的成本，直接复用冷分片、`format: 2` 图标外置、SLSA 校验以及 `autoupdate.yml` 定时巡检能力，可以直接 Fork [`Sylinko/everywhere-mod-registry`](https://github.com/Sylinko/everywhere-mod-registry) 改成你自己的源：

> [!NOTE]
> **什么是 CNB（`cnb.cool`）？自建源必须要用吗？**  
> **CNB（腾讯云原生构建平台，`cnb.cool`）** 是中国大陆的代码与 Release 制品托管平台，官方源将其作为国内用户的直连加速镜像（海外走 GitHub Releases，国内自动竞速走 CNB）。**个人/第三方自建源完全不需要 CNB**：只要在 `registry.json` 中删除 `"cnbRepo"` 并将 `"mirrors"` 设为空数组 `[]`，发布脚本和工作流会自动跳过全部 CNB 同步步骤，无需注册 CNB 账号，也无需配置 `CNB_TOKEN`。

1. **修改 `registry.json`**：
   - 将 `"id"` 改为你自己的标识符（例如 `"alice.mods"`，避免使用保留前缀 `everywhere*` / `*sylinko*`）。
   - 将 `"githubRepo"` 改为 `"<你的用户名>/<你的仓库名>"`，删除 `"cnbRepo"` 并将 `"mirrors"` 设为 `[]`。
   - 更新 `"title"`、`"description"` 与 `"abuseReportUrl"` 指向你的仓库。
   - *（可选：先跑通流程）* 若暂时不想配置签名私钥，可先加上 `"requireSignature": false`，CI 会自动降级发布未签名 `index.json`。
2. **同步修改 `revocations.json` 与 `.github/CODEOWNERS`**：
   - 将 `revocations.json` 的 `"id"` 改为与 `registry.json` 一致，并清空 `"revocations": []`。
   - 将 `.github/CODEOWNERS` 中的 `@DearVa` 替换为你的 `@<GitHub 用户名>`。
3. **清理上游 `mods/*`，只保留你自己的模组清单**：
   - 删掉上游自带的 `mods/*` 目录，保留你自己的 `mods/<your-mod-id>/mod.json`（可选开启 `"autoupdate"` 自动跟踪你的模组仓库新版本）。
4. **配置 ECDSA P-256 签名私钥*（推荐，完成后可删除 `requireSignature: false`）***：
   - 用 `Everywhere.Modding.Sdk keygen` 生成密钥对后，在 GitHub 仓库的 **Settings → Environments → `registry-publish`** 中添加 Secret `MOD_REGISTRY_SIGNING_PRIVATE_KEY`；之后用户在客户端首次添加你的源即可享受 TOFU 公钥钉扎保护且不再弹出未签名警告。
5. **完善发现信息**：
   - 给你的模组源码仓库打上 Topic `everywhere-mod`，给这个自建源仓库打上 Topic `everywhere-mod-registry`，并到 [everywhere.sylinko.com/zh/mods/badges](https://everywhere.sylinko.com/zh/mods/badges) 生成自适应明暗主题的一键订阅/安装徽章。

生成后的订阅地址为 `https://github.com/<你的用户名>/<你的仓库名>/releases/download/index/index.json`。

---

## 4. 社区发现、协议唤起与 README 徽章

### GitHub Topics 约定

自托管源无需向中心仓库登记，只需给 GitHub 仓库打上对应 Topic 即可方便用户检索发现：
- **`everywhere-mod`**：单个模组源码仓库（[查看话题](https://github.com/topics/everywhere-mod)）
- **`everywhere-mod-registry`**：自托管模组源索引仓库（[查看话题](https://github.com/topics/everywhere-mod-registry)）

### 客户端协议深度链接（`sylinko-everywhere://`）

Everywhere 桌面客户端原生支持通过 `sylinko-everywhere://` 协议唤起扩展源订阅与模组安装：

```text
# 1. 唤起「添加扩展源」确认对话框
sylinko-everywhere://mods/add-source?url=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json&id=alice.mods

# 2. 定位模组并唤起安装确认（第三方源附带 sourceUrl，可选指定 version）
sylinko-everywhere://mods/install/alice.helper?sourceUrl=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json

# 3. 仅打开对应模组详情页
sylinko-everywhere://mods/open/alice.helper?sourceUrl=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json
```

- 支持的查询参数：
  - `mods/add-source`：`url` *（必填，HTTPS 协议的 `index.json` 地址）*、`id` *（可选，建议的小写源标识符 `[a-z0-9._-]`）*、`mirror` *（可选，可重复或逗号分隔的 HTTPS 镜像地址）*。
  - `mods/install/<mod-id>` 与 `mods/open/<mod-id>`：`sourceUrl` *（可选，第三方源 `index.json` 的 HTTPS 地址；官方内置源模组省略即可）*、`version` *（可选，`install` 指定的目标语义化版本号）*。
- **安全边界**：协议严格拒绝明文 `http://`、本地文件路径与内嵌凭据 URL；所有链接均只会唤醒 Everywhere 主窗口并弹出确认界面，**绝不会静默添加未知源或静默安装模组**。

### 网页中转页与自适应 README 徽章（`everywhere.sylinko.com`）

由于 GitHub 会过滤 Markdown 中的非 `http(s)://` 自定义协议链接，官网 `everywhere.sylinko.com` 提供了统一的 HTTPS 中转页、矢量 SVG 徽章接口以及可视化代码生成器 **[everywhere.sylinko.com/zh/mods/badges](https://everywhere.sylinko.com/zh/mods/badges)**。

**订阅自托管模组源**（自动适配 GitHub 明暗主题的 `<picture>` 写法）：

```html
<a href="https://everywhere.sylinko.com/mods/add-source?url=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://everywhere.sylinko.com/badges/source.svg?theme=dark&lang=zh" />
    <img alt="订阅 Everywhere 模组源" src="https://everywhere.sylinko.com/badges/source.svg?theme=light&lang=zh" height="42" />
  </picture>
</a>
```

**一键安装指定模组**（已收录至官方源的模组省略 `?sourceUrl=...` 即可）：

```html
<a href="https://everywhere.sylinko.com/mods/install/alice.helper?sourceUrl=https%3A%2F%2Falice.github.io%2Fmods%2Findex.json">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://everywhere.sylinko.com/badges/mod.svg?theme=dark&lang=zh" />
    <img alt="一键安装至 Everywhere" src="https://everywhere.sylinko.com/badges/mod.svg?theme=light&lang=zh" height="42" />
  </picture>
</a>
```

- 徽章参数支持：`theme=light|dark` 与 `lang=en|zh`。
- 提示：在客户端点击确认前，请务必核对弹窗中展示的实际 `https://` 源地址。
