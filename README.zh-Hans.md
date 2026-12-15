# Everywhere 官方模组仓库

[English](README.md) | **简体中文**

**Everywhere** 官方模组源的声明式目录与发布镜像自动化仓库，通过 **GitHub Releases** 与 **CNB（`cnb.cool`）** 对称分发，并对索引、产物、构建溯源和吊销清单提供 ECDSA P-256 签名保障。

> [!NOTE]
> **仅维护声明式索引**：本仓库只保存已发布模组的清单（`mods/<mod-id>/mod.json`）、吊销清单（[`revocations.json`](revocations.json)）以及构建签名脚本，**不**托管模组源码，也不接收单个模组的 Bug 反馈或功能请求。

## 分发 Everywhere 模组的三条路径

1. **自托管模组源（完全独立）**
   - 自行构建模组包并用 `Everywhere.Modding.Sdk build-index` 生成并签名 `index.json`（部署至 GitHub Pages 或 GitHub Releases），**或者**直接 Fork 本仓库作为自动化 GitHub Releases 模组源模板（按需开启自动更新；详见 [自托管模组源指南](docs/self-hosted-registry.zh-Hans.md)）。
   - 部署在任意 HTTPS 地址上，用户即可在 Everywhere **模组 → 扩展源管理** 或通过 **[everywhere.sylinko.com/zh/mods/badges](https://everywhere.sylinko.com/zh/mods/badges)** 生成的一键订阅 / 安装徽章直接唤起添加——无需提 PR 或经过官方审核。
   - **GitHub Topics 发现约定**：建议为单个模组源码仓库添加 [`everywhere-mod`](https://github.com/topics/everywhere-mod) Topic，为自托管索引源仓库添加 [`everywhere-mod-registry`](https://github.com/topics/everywhere-mod-registry) Topic，便于社区无需中心登记即可通过 GitHub Topic 发现彼此的模组与源。
2. **自建模组包、收录入官方源（`Sylinko/everywhere-mod-registry`，本仓库）**
   - 作者自行编译并发布 `.zip` 模组包（例如发布在自己的 GitHub Releases），再通过 PR 向本仓库提交 `mods/<mod-id>/mod.json`。
   - **默认方式**：每次发版提 PR，CI 校验格式、哈希与可选 SLSA 溯源，由维护者审核合入。
   - **可选：可信自动更新（Scoop 模式）**：满足更严格准入门槛（例如使用 GitHub Actions 公开构建并生成 SLSA Build Provenance）的成熟模组，可申请启用 `.github/workflows/autoupdate.yml` 定时自动同步，无需每次提 PR。详见 [自动更新与 SLSA 构建溯源指南](docs/autoupdate-and-provenance.zh-Hans.md)。
3. **托管源码提交（`Sylinko/everywhere-mods`）**
   - 将源码提交至 [`Sylinko/everywhere-mods`](https://github.com/Sylinko/everywhere-mods) 的 `community-mods/<mod-id>/` 目录，由 Sylinko CI 统一构建、测试、打包并自动向本仓库发起更新 PR。

## 架构与供应链信任模型

- **纯声明式 Git 仓库**：Git 仅跟踪 [`registry.json`](registry.json)、[`revocations.json`](revocations.json) 和 `mods/<mod-id>/mod.json`，绝不将 `.zip` 产物或提取出的文档提交进 Git。
- **官方不可变镜像 + ECDSA P-256 签名（入库后防篡改）**：
  - 每个版本 `<mod-id>-<version>` 都会被镜像到 **GitHub Releases** 与 **CNB Releases**（即 `cnb.cool`，腾讯云原生构建平台，官方源将其作为中国大陆直连下载加速镜像；**CNB 对个人/第三方自建源完全非必须**，在 `registry.json` 中省略 `cnbRepo` 与 `mirrors` 即可纯走 GitHub Releases，无需注册 CNB 或配置 `CNB_TOKEN`），并在切换 `index.json` 前完成大小、SHA-256 摘要与匿名 HTTP 下载验证。
  - 发布完成后，即便上游作者删除仓库或事后替换自己 Release 中的 `.zip`，官方镜像与客户端 `ModArtifactVerifier` 也会严格校验体积、SHA-256 与 ECDSA P-256 签名，确保无法被静默掉包。
  - 客户端 `HttpModSource` 通过 Happy-Eyeballs 竞速与 `ETag` 缓存，使海外用户直连 GitHub、中国大陆用户直连 CNB 加速。
- **SLSA 构建溯源（`provenance.json`，入库前源码-产物强绑定）**：
  - 当模组包带有 GitHub Artifact Attestations（`actions/attest-build-provenance`）时，CI 会自动调用 `gh attestation verify`（拒绝 self-hosted runner）验证该 `.zip` 确实由公开仓库的指定 Commit 和 Workflow 编译产出，并将结果写入带签名的 `provenance.json`。
- **签名吊销清单 / Kill-Switch（`revocations.json`，事后快速止损）**：
  - 一旦发现投毒、账号被盗或严重违规版本，可通过 [`revocations.json`](revocations.json) 立即在构建阶段拦截并下发带签名的吊销清单，客户端将强制隔离禁用对应版本。详见 [模组吊销与滥用举报说明](docs/revocations.zh-Hans.md)。
- **冷版本分片与外置图标（`format: 2`）**：
  - `index.json` 默认仅内联带频道版本与最新 `inlineVersionLimit`（默认 `1`）个版本，完整版本历史会写入按模组 ID 发布的独立元数据 Release（`<mod-id>` Tag，文件名 `../<mod-id>/versions.<sha8>.json` 并以 `versionsSha256` 锚定），从而保持 `<mod-id>-<version>` 发版严格不可变；图标以外置为最大 **256 KiB** 的 Release 资产托管（`../<latest-tag>/icon.<ext>`）。
- **信任边界声明**：官方源签名证明“分发的二进制与本仓库发布的镜像完全一致且未被中间人篡改”，但**不**代表第三方社区模组等同于 Sylinko 官方第一方代码。模组在 Everywhere 宿主进程内运行，安装前请始终确认作者信誉、源码溯源状态及行为声明。

## 提交或更新模组（Pull Request）

1. 使用 [`Everywhere.Modding.Sdk`](https://www.nuget.org/packages/Everywhere.Modding.Sdk) 打包并本地测试你的 `.zip` 模组包。
   - 确保包内 `mod.json` 拥有非空本地化描述、合法的兼容版本范围；若设置了 `icon`，外置图标文件需 **≤ 256 KiB**（`format: 2` 以独立 Release 资产托管）。
2. 将 `.zip` 发布到不可变的 `https://` 地址（例如你自己的 GitHub Release），并计算小写 64 位十六进制 SHA-256。*（强烈建议同时在工作流中开启 SLSA Build Provenance，详见[溯源指南](docs/autoupdate-and-provenance.zh-Hans.md)。）*
3. 新增或追加更新 `mods/<your-mod-id>/mod.json`（建议保留历史安全版本在 `versions[]` 中，方便用户在意外情况下回滚）：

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

4. 遵守 [`TRADEMARK.md`](https://github.com/Sylinko/Everywhere/blob/main/TRADEMARK.md)：第三方模组禁止使用 `everywhere`（或 `everywhere.`、`everywhere-`、`everywhere_` 前缀）以及任何位置包含 `sylinko` 的标识符或官方品牌视觉素材。
5. *（可选）* 收录合并后，可前往 **[everywhere.sylinko.com/zh/mods/badges](https://everywhere.sylinko.com/zh/mods/badges)** 为你的仓库生成自适应明暗主题的「一键安装至 Everywhere」README 徽章。

## 举报滥用或安全问题

- **公开举报**：填写 [报告滥用或安全问题](https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=report-abuse-zh.yml) Issue 表单，或直接提交向 [`revocations.json`](revocations.json) 追加吊销条目的 PR。
- **机密安全报告**（在野恶意软件、凭据泄露、高危漏洞）：请使用 [Private Security Advisory](https://github.com/Sylinko/everywhere-mod-registry/security/advisories/new) 或发送邮件至 `contact@sylinko.com`。

## 官方模组源元数据

- **公钥**：`ecdsa-p256:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAlgoMGN5pYww1yECXqjJWYUsrGzy+yKm8NzfQEVkpX+dbQEUjjXR7RQhXQ1edydLxSNZGs8QCuyliIbhPDpgdg==`
- **主端点（GitHub Releases）**：
  - 索引：`https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/index.json`
  - 吊销清单：`https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/revocations.json`
  - 构建溯源：`https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/provenance.json`
- **镜像端点（CNB）**：
  - 索引：`https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/index.json`
  - 吊销清单：`https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/revocations.json`
  - 构建溯源：`https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/provenance.json`

## 维护者配置说明

1. 离线生成 ECDSA P-256 密钥对：
   ```bash
   dotnet Everywhere.Modding.Sdk.dll keygen registry-signing.pem registry-signing.pub
   ```
2. 在 GitHub 仓库的 **Settings → Environments** 中配置两个仅限 **`main`** 分支的部署环境：
   - **`registry-publish`**（仅限 `main`）：
     - Secret `MOD_REGISTRY_SIGNING_PRIVATE_KEY`：`registry-signing.pem` 完整内容
     - Secret `CNB_TOKEN`：具有 `sylinko/everywhere-mod-registry` Release/Tag 写权限的 CNB Token
     - 若需 `.github/workflows/autoupdate.yml` 在合入后自动端到端签名发布，请在确认权限边界后关闭该环境的 **Required Reviewers**。
   - **`registry-autoupdate`**（仅限 `main`）：
     - 可选 Secrets `AUTOUPDATE_APP_ID` 与 `AUTOUPDATE_APP_PRIVATE_KEY`：配置专用最小权限 GitHub App（仅安装于本仓库且只授 `Contents: Read & Write`），使 `autoupdate.yml` 能在严格分支保护下推送 `mods/*/mod.json`，无需豁免通用的 `github-actions[bot]`。未配置时自动回退至 `github.token` + `workflow_call`。
     - **治理建议**：对 `main` 开启 PR 审核 + [`.github/CODEOWNERS`](.github/CODEOWNERS) 保护（锁定基础设施、脚本、文档、吊销清单及保留命名空间），Ruleset 的推送豁免列表仅放行该专用自动更新 App。
3. 妥善离线备份后删除本地明文 `registry-signing.pem`。
4. 在 `Sylinko/Everywhere` 仓库变量中配置 `OFFICIAL_MOD_SOURCE_URL`、`OFFICIAL_MOD_SOURCE_MIRRORS` 与 `OFFICIAL_MOD_SOURCE_PUBLIC_KEY`。

## 开源协议

本仓库的配置文件、Schema 与自动化脚本采用 **Apache License 2.0**（[`LICENSE`](LICENSE)）开源；`mods/` 中引用的各模组仍遵循各自包内声明的协议。
