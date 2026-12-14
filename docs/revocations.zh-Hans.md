[English](revocations.md) | 简体中文

# 模组吊销（Kill-Switch）与滥用举报说明

由于 Everywhere 模组运行在宿主应用进程内，仅靠入库前人工与 CI 检查并不足以兜底，还必须具备**分钟级事后紧急止损能力**。[`revocations.json`](../revocations.json) 即是官方模组源全局的签名吊销清单。

---

## 1. 吊销机制原理

1. **声明式清单**：[`revocations.json`](../revocations.json)（由 [`schemas/revocations.schema.json`](../schemas/revocations.schema.json) 校验）记录被吊销的 Mod ID、特定版本号或精确 SHA-256 摘要。
2. **构建与自动更新门禁**：`scripts/build-registry.mjs` 与 `scripts/autoupdate.mjs` 会校验所有候选版本；凡命中 `"action": "disable"` 条目的版本，**均无法**构建进 `index.json`，也无法被自动更新同步。
3. **签名伴随下发**：发布时，`build-registry.mjs` 会将 `revocations.json` 一并发布至 GitHub Releases 与 CNB 的滚动 `index` Release，并使用官方源 ECDSA P-256 私钥及域分隔前缀签名：
   ```text
   everywhere-mod-revocations-v1\n
   ```
   客户端会使用内置固定的官方公钥验签并强制单调防回滚，确保中间人无法伪造吊销记录或通过返回空清单/旧清单剥离吊销保护。

### 条目格式与匹配规则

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

- **目标匹配规则**：
  - `modId` + `versions`：精确匹配 `modId` 下规范化后的 SemVer 版本。
  - 仅指定 `modId`（不填 `versions` 和 `sha256`）：匹配该模组的**所有版本**。
  - 指定 `sha256`（可配合或不配合 `modId`）：匹配所有 SHA-256 命中该集合的安装包。
- **处置动作（`action`）**：
  - `"disable"`：阻止继续发布与自动更新，并要求 Everywhere 客户端自动禁用/拦截安装、启用及回滚受影响版本。
  - `"warn"`：保留展示，但在客户端中向用户突出提示安全或兼容性警示。

---

## 2. 用户与安全研究者如何举报

如发现模组存在可疑行为、恶意代码、未声明的数据外传、宿主篡改或商标侵权，可通过以下任一渠道反馈：

1. **公开举报表单（推荐用于一般问题）**：
   - 前往提交 [报告滥用或安全问题](https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=report-abuse-zh.yml)。
   - **客户端一键跳转参数规范**（供 Everywhere「举报滥用」按钮拼接）：
     ```text
     https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=report-abuse.yml&mod_id=<modId>&version=<version>&source_url=<encodedSourceUrl>
     ```
2. **向 `revocations.json` 提交 PR**：
   - 维护者或持有完整技术证据的可信贡献者可直接发起 PR，向 [`revocations.json`](../revocations.json) 追加吊销条目并从 `mods/<mod-id>/mod.json` 下架受影响版本。（修改 `revocations.json` 需经过 `CODEOWNERS` 审批。）
3. **机密安全漏洞披露**：
   - 若涉及正在发生的凭据泄露、未公开的高危利用载荷等不宜立即公开的问题，请使用 [GitHub 私密安全公告](https://github.com/Sylinko/everywhere-mod-registry/security/advisories/new) 或发送邮件至 `contact@sylinko.com`。

---

## 3. 维护者紧急下架与止损手册

一旦确认某模组版本存在投毒或账号被盗风险：

1. **追加吊销条目**：
   - 编辑 [`revocations.json`](../revocations.json)，新增唯一 `id`（如 `REV-2026-001`）、目标 `modId` / `versions` / `sha256`、`"severity": "critical"`、`"action": "disable"`、当前 Unix 时间戳 `revokedAt`、多语言 `reason` 及可选 `advisoryUrl`。
2. **从目录移除受影响版本**：
   - 编辑 `mods/<mod-id>/mod.json` 移除投毒版本（若整个模组均为恶意模组，则删除整个 `mods/<mod-id>/` 目录）。
   - 若仍有已确认安全的历史版本，将 `"channels": ["stable"]` 恢复到最近一个安全版本上。
   - 若该模组启用了 `autoupdate`，先移除或禁用 `autoupdate` 配置，直至上游仓库与账号安全确认恢复。
3. **立即重签并切流发布**：
   - 推送或合并至 `main`。`.github/workflows/publish.yml` 会在几分钟内完成去毒构建、重签 `index.json` + `revocations.json` + `provenance.json` 并同步切流 CNB 与 GitHub Releases。
4. **清理双端镜像中的恶意包资产**：
   - 从 **GitHub**（`Sylinko/everywhere-mod-registry`，执行 `gh release delete <tag> --yes --cleanup-tag`）和 **CNB** 两个仓库的 Releases 中删除对应的 `<mod-id>-<version>` Tag 与 `.zip` 附件。
5. **发布安全通告**：
   - 发布简短的 Security Advisory 或在对应的举报 Issue 中回复受影响版本、SHA-256 摘要及用户排查建议。
