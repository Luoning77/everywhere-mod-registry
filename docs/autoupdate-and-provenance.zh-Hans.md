[English](autoupdate-and-provenance.md) | 简体中文

# 可信自动更新与 SLSA 构建溯源指南

本文档说明 **SLSA 构建溯源（GitHub Artifact Attestations）** 在 Everywhere 官方模组仓库中的工作原理与真实安全边界，以及受信任的社区模组作者如何接入 **Scoop 式可信自动更新**。

---

## 1. 什么是 SLSA 构建溯源？

如果没有构建溯源，直接上传到 GitHub Release 的预编译 `.zip` 包存在**源码到产物（Source-to-Binary）的断层**：即使公开仓库里的源码看起来完全干净，攻击者（或开发者本机感染的恶意软件）仍可能手动往 Release 里上传经过篡改的 `.zip`。

GitHub **Artifact Attestations**（基于 Sigstore + SLSA Build Provenance v1）无需维护长期私钥，即可补齐这一环：
1. 在 GitHub Actions 构建过程中，GitHub 使用短效 OIDC 身份签发密码学溯源证明（Provenance Bundle），将 `.zip` 的 SHA-256 摘要强绑定到：
   - 具体的 GitHub 仓库（`owner/repo`）
   - 具体的 Git Commit SHA（`commit`）
   - 具体的工作流文件（`workflow`，例如 `.github/workflows/build-release.yml`）
   - 是否运行于 **GitHub 官方托管 Runner**（本仓库校验器会明确拒绝 self-hosted runner）
2. 在本仓库的验证与发布流水线（`pr-validate.yml`、`publish.yml`、`autoupdate.yml`）中，CI 会自动调用 `gh attestation verify` 进行校验，并将已验证的溯源记录写入 `index.json`（`format: 2`）以及签名伴随清单 `provenance.json`。

### 真实安全边界（Threat Model）

- **它能防住什么**：
  - 作者本机在手工打包时被恶意软件注入额外载荷；
  - 攻击者仅窃取了 Release 上传权限或 Token，事后偷偷替换 Release 中的 `.zip` 附件；
  - 宣称的上游 GitHub 仓库与实际编译来源不一致。
- **它防不住什么**：
  - 拥有仓库推送/打 Tag 权限的人把恶意代码**直接提交进公开源码并触发 CI**。不过，由于每个带溯源的二进制都与**公开 Git Commit** 及 **公开透明日志（Sigstore Rekor）** 密码学绑定，隐藏投毒的成本会大幅提高，且更容易在代码审计时按 Commit 追责。

---

## 2. 贡献者如何开启 SLSA 构建溯源

对于**公开（Public）** GitHub 仓库，GitHub Artifact Attestations **完全免费**且无需配置任何密钥。只需在**实际执行编译和打包 `.zip` 的同一个 Job** 中添加 `id-token: write` 和 `attestations: write` 权限并调用 `actions/attest-build-provenance@v4`：

```yaml
jobs:
  build:
    runs-on: windows-latest # 或 ubuntu-latest / macos-latest
    permissions:
      contents: read
      id-token: write       # 签发 Sigstore OIDC 短期凭证
      attestations: write   # 写入构建溯源证明
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false

      # ... 安装 .NET、准备 Everywhere 宿主并打包模组 ...
      - name: Pack mod
        run: dotnet build -c Release -t:EverywherePack

      - name: Attest mod package provenance
        uses: actions/attest-build-provenance@v4
        with:
          subject-path: 'bin/Release/**/*.zip'

      - name: Upload package artifact
        uses: actions/upload-artifact@v7
        with:
          name: release-package
          path: bin/Release/**/*.zip
```

> [!IMPORTANT]
> **必须放在 `build` job 中**：
> **切勿**把 `actions/attest-build-provenance` 放在下游只负责下载 Artifact 并上传 Release 的 `publish` job 里。放在 `build` job 中，才能证明溯源对应的是实际的编译与打包过程。

### 本地手动验证

你可以使用 GitHub CLI（`gh`）在本地验证任意带溯源的 `.zip`：

```bash
gh attestation verify path/to/your.mod-1.0.0.zip \
  --repo owner/repo \
  --signer-workflow owner/repo/.github/workflows/build-release.yml \
  --deny-self-hosted-runners \
  --format json
```

---

## 3. Scoop 式可信自动更新机制

### 为什么不对所有模组盲目开启？

即使开启了 SLSA 构建溯源，启用无人值守自动同步也意味着把“每次发版人工审查”转移为“信任一条自动化发布链路”。因此，`mods/<mod-id>/mod.json` 中的 `autoupdate` 是一项**需经人工评估后才启用的白名单权限（Opt-in）**。

### 准入条件

若希望接入，请通过 [申请启用可信自动更新](https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=autoupdate-request-zh.yml) Issue 模板提交申请，并满足以下条件：
1. **已收录且发布记录稳定**：模组已收录于 `mods/<mod-id>/mod.json`，具备清晰的版本维护历史。
2. **公开源码与 GitHub Actions 构建**：在 GitHub 官方托管 Runner 上由可审计的公开工作流构建。
3. **开启 SLSA 构建溯源**：每次 Release 均通过 `actions/attest-build-provenance` 附带与声明 `workflow` 一致的溯源证明。
4. **遵守生态政策**：完全遵守[《Everywhere 模组生态与可接受使用政策》](https://github.com/Sylinko/Everywhere/blob/main/3rd/skills/skills/everywhere-mod/references/mod-policy-and-guidelines.md)（包括如实披露敏感能力与遥测行为、不使用保留品牌资源）。

### 配置结构（`mods/<mod-id>/mod.json`）

仅仓库维护者可通过审核为 `mod.json` 添加或变更 `autoupdate` 配置：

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

- `provider`：目前仅支持 `"github-release"`。
- `repo`：上游 GitHub 仓库（`<owner>/<repo>`）。
- `assetPattern`：用于匹配 Release `.zip` 附件名的正则表达式；若包含第 1 捕获组，则将其提取为 SemVer 版本号，否则会自动剥离 `release.tag_name` 开头的 `v`。
- `workflow` *（推荐）*：期望的工作流相对路径，用于强制约束 `--signer-workflow` 校验。
- `channel` *（可选，默认 `"stable"`）*：新同步版本自动接管的发行频道。
- `includePrerelease` *（可选，默认 `false`）*：是否同步 GitHub Prerelease。

### 全局安全护栏（`registry.json` 与 `.github/workflows/autoupdate.yml`）

全局风控策略由 [`registry.json`](../registry.json) 统一控制，单模组无法覆写：
- **`cooldownMinutes`（默认 `60` 分钟）**：上游新发布的 Release 必须经过冷却期才会被自动更新脚本拾取，防止刚发错包或账号瞬间被盗时立刻传播给用户。
- **`maxRetainedVersions`（默认 `10` 个版本）**：自动追加新版本并保留最近历史版本（始终保留各频道指向的版本），方便客户端和用户随时一键回滚。
- **吊销拦截门禁**：命中 [`revocations.json`](../revocations.json) 的版本或 SHA-256 会被自动跳过。详见[《模组吊销与滥用举报说明》](revocations.zh-Hans.md)。
- **权限最小化隔离**：[`.github/workflows/autoupdate.yml`](../.github/workflows/autoupdate.yml) 中的 `check-and-update` Job **完全无权读取** `MOD_REGISTRY_SIGNING_PRIVATE_KEY` 或 `CNB_TOKEN`。它仅执行 `build-registry.mjs --verify-provenance` 校验、提交 `mods/*/mod.json` 变更到 `main`，随后通过 `workflow_call` 交由受保护的 `registry-publish` 环境完成签名与双源发布。
