import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildCnbAssetDownloadUrl,
  DEFAULT_CNB_API_BASE_URL,
  DEFAULT_CNB_WEB_BASE_URL,
  deleteCnbReleaseAsset,
  downloadAnonymousAssetBytes,
  ensureCnbRelease,
  prefetchCnbGitRefs,
  prefetchCnbReleases,
  pushTagToCnb,
  uploadAssetToCnbRelease,
  verifyAnonymousAssetSha256,
} from "./cnb-sync.mjs";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_GITHUB_WEB_BASE = "https://github.com";
const DEFAULT_GRAPHQL_RELEASE_BATCH_SIZE = 50;

function parseArgs(argv) {
  const options = {
    planPath: "dist/publish-plan.json",
    skipCnb: process.env.SKIP_CNB === "true",
    verifyCnbHashes: process.env.VERIFY_EXISTING_CNB_HASHES === "true",
  };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--plan":
        options.planPath = argv[++i];
        break;
      case "--skip-cnb":
        options.skipCnb = true;
        break;
      case "--verify-cnb-hashes":
        options.verifyCnbHashes = true;
        break;
      default:
        throw new Error(`Unknown argument '${argv[i]}'.`);
    }
  }

  options.planPath = path.resolve(options.planPath);
  return options;
}

function githubHeaders(token, extra = {}) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    ...extra,
  };
}

function buildGitHubAssetDownloadUrl(githubWebBase, repo, tagName, assetName) {
  const base = githubWebBase.replace(/\/+$/, "");
  return `${base}/${repo}/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(assetName)}`;
}

async function prefetchGitHubReleasesGraphQL({
  githubApiBase,
  repo,
  tagNames,
  githubToken,
  fetchImpl,
  batchSize = DEFAULT_GRAPHQL_RELEASE_BATCH_SIZE,
}) {
  const releasesByTag = new Map();
  const uniqueTags = [...new Set(tagNames.filter((t) => typeof t === "string" && t.length > 0))];
  const slashIndex = String(repo ?? "").indexOf("/");
  if (uniqueTags.length === 0 || slashIndex <= 0) {
    return releasesByTag;
  }

  const owner = repo.slice(0, slashIndex);
  const name = repo.slice(slashIndex + 1);
  const endpoint = `${githubApiBase}/graphql`;

  for (let start = 0; start < uniqueTags.length; start += batchSize) {
    const chunk = uniqueTags.slice(start, start + batchSize);
    const varDecls = ["$owner: String!", "$name: String!"];
    const releaseFields = [];
    const variables = { owner, name };

    for (let i = 0; i < chunk.length; i++) {
      const varName = `t${i}`;
      const alias = `r${i}`;
      varDecls.push(`$${varName}: String!`);
      variables[varName] = chunk[i];
      releaseFields.push(
        `${alias}: release(tagName: $${varName}) { databaseId tagName releaseAssets(first: 25) { nodes { name size digest downloadUrl } } }`,
      );
    }

    const query = `query(${varDecls.join(", ")}) { repository(owner: $owner, name: $name) { ${releaseFields.join(" ")} } }`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: githubHeaders(githubToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`GitHub GraphQL release lookup failed (${response.status}): ${text}`);
    }

    const payload = await response.json();
    const repoData = payload?.data?.repository;
    if (!repoData || (Array.isArray(payload?.errors) && payload.errors.length > 0)) {
      const detail = (payload?.errors ?? []).map((e) => e?.message).filter(Boolean).join("; ") || "missing repository data";
      throw new Error(`GitHub GraphQL release lookup error: ${detail}`);
    }

    for (let i = 0; i < chunk.length; i++) {
      const tag = chunk[i];
      const node = repoData[`r${i}`];
      if (!node) {
        releasesByTag.set(tag, null);
        continue;
      }
      releasesByTag.set(tag, {
        databaseId: node.databaseId,
        tagName: node.tagName,
        assets: (Array.isArray(node.releaseAssets?.nodes) ? node.releaseAssets.nodes : []).filter(Boolean),
      });
    }
  }

  return releasesByTag;
}

function allExpectedGitHubAssetsMatchPrefetch(ghPrefetch, repo, githubWebBase, tagName, expectedAssets) {
  if (!ghPrefetch || !Array.isArray(ghPrefetch.assets) || expectedAssets.length === 0) {
    return false;
  }

  for (const asset of expectedAssets) {
    const publicUrl = buildGitHubAssetDownloadUrl(githubWebBase, repo, tagName, asset.name);
    const match = ghPrefetch.assets.find((item) => item?.name === asset.name);
    if (!match) {
      return false;
    }
    if (Number(match.size) !== asset.size) {
      return false;
    }
    const digest = typeof match.digest === "string" ? match.digest.trim().toLowerCase() : "";
    if (digest !== `sha256:${asset.sha256}`) {
      return false;
    }
    if (match.downloadUrl && match.downloadUrl !== publicUrl) {
      return false;
    }
  }

  return true;
}

async function fetchGitHubReleaseByTag({ githubApiBase, repo, tagName, githubToken, fetchImpl }) {
  const lookupUrl = `${githubApiBase}/repos/${repo}/releases/tags/${encodeURIComponent(tagName)}`;
  const lookup = await fetchImpl(lookupUrl, {
    headers: githubHeaders(githubToken),
    signal: AbortSignal.timeout(30_000),
  });

  if (lookup.status === 404) {
    await lookup.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!lookup.ok) {
    const text = await lookup.text();
    throw new Error(`GitHub release lookup failed (${lookup.status}): ${text}`);
  }

  return lookup.json();
}

async function ensureGitHubRelease({ githubApiBase, repo, tagName, name, body, prerelease, githubToken, fetchImpl }) {
  const existing = await fetchGitHubReleaseByTag({ githubApiBase, repo, tagName, githubToken, fetchImpl });
  if (existing) {
    return existing;
  }

  const createUrl = `${githubApiBase}/repos/${repo}/releases`;
  const created = await fetchImpl(createUrl, {
    method: "POST",
    headers: githubHeaders(githubToken, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      tag_name: tagName,
      name: name || tagName,
      body: body || "",
      draft: false,
      prerelease: Boolean(prerelease),
      make_latest: "false",
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!created.ok) {
    const text = await created.text();
    throw new Error(`GitHub release create failed (${created.status}): ${text}`);
  }

  return created.json();
}

async function deleteGitHubAsset({ githubApiBase, repo, assetId, assetName, githubToken, fetchImpl }) {
  const del = await fetchImpl(`${githubApiBase}/repos/${repo}/releases/assets/${assetId}`, {
    method: "DELETE",
    headers: githubHeaders(githubToken),
    signal: AbortSignal.timeout(30_000),
  });
  if (!del.ok && del.status !== 404) {
    const text = await del.text();
    throw new Error(`Failed deleting existing GitHub asset '${assetName}' (${del.status}): ${text}`);
  }
  await del.body?.cancel?.().catch(() => {});
}

async function postGitHubAssetBytes({ release, assetName, contentType, bytes, githubToken, fetchImpl }) {
  const uploadBase = String(release.upload_url).replace(/\{.*\}$/, "");
  const uploadUrl = `${uploadBase}?name=${encodeURIComponent(assetName)}`;
  const response = await fetchImpl(uploadUrl, {
    method: "POST",
    headers: githubHeaders(githubToken, {
      "Content-Type": contentType || "application/octet-stream",
      "Content-Length": String(bytes.byteLength),
    }),
    body: bytes,
    signal: AbortSignal.timeout(5 * 60_000),
  });

  if (!response.ok) {
    const text = await response.text();
    const error = new Error(`GitHub asset upload failed for '${assetName}' (${response.status}): ${text}`);
    error.httpStatus = response.status;
    throw error;
  }

  return response.json();
}

function isStarterGitHubAsset(asset) {
  return typeof asset?.state === "string" && asset.state.trim().toLowerCase() === "starter";
}

function verifyGitHubAssetMetadata(assetObj, { assetName, expectedSize, expectedSha256, expectedUrl }) {
  if (!assetObj || typeof assetObj !== "object") {
    return { ok: false, reason: `GitHub API returned an empty asset payload for '${assetName}'.` };
  }

  if (typeof assetObj.state === "string" && assetObj.state.trim().toLowerCase() !== "uploaded") {
    return { ok: false, reason: `GitHub asset '${assetName}' is in unexpected state '${assetObj.state}'.` };
  }

  if (Number(assetObj.size) !== expectedSize) {
    return {
      ok: false,
      reason: `GitHub asset '${assetName}' has conflicting size (${assetObj.size} != ${expectedSize}).`,
    };
  }

  if (typeof assetObj.digest === "string" && assetObj.digest.trim().length > 0) {
    const normalizedDigest = assetObj.digest.trim().toLowerCase();
    if (normalizedDigest !== `sha256:${expectedSha256}`) {
      return {
        ok: false,
        reason: `GitHub asset '${assetName}' has conflicting digest (${normalizedDigest} != sha256:${expectedSha256}).`,
      };
    }
  }

  if (
    expectedUrl
    && typeof assetObj.browser_download_url === "string"
    && assetObj.browser_download_url.trim().length > 0
    && assetObj.browser_download_url !== expectedUrl
  ) {
    return {
      ok: false,
      reason: `GitHub asset '${assetName}' URL mismatch (${assetObj.browser_download_url} != ${expectedUrl}).`,
    };
  }

  return { ok: true };
}

async function deleteStarterGitHubAssets({ githubApiBase, repo, starters, tagName, githubToken, fetchImpl }) {
  for (const starter of starters) {
    console.log(`  [GitHub] Removing incomplete starter asset '${starter.name}' (id=${starter.id}) from release '${tagName}'...`);
    await deleteGitHubAsset({
      githubApiBase,
      repo,
      assetId: starter.id,
      assetName: starter.name,
      githubToken,
      fetchImpl,
    });
  }
}

async function uploadGitHubRollingAssetWithRetry({
  githubApiBase,
  repo,
  release,
  tagName,
  assetName,
  contentType,
  bytes,
  expectedSha256,
  publicUrl,
  githubToken,
  fetchImpl,
  allowLocalhostHttp,
  retryDelayMs,
}) {
  let activeRelease = release;
  let lastUploadError = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const uploaded = await postGitHubAssetBytes({
        release: activeRelease,
        assetName,
        contentType,
        bytes,
        githubToken,
        fetchImpl,
      });
      const check = verifyGitHubAssetMetadata(uploaded, {
        assetName,
        expectedSize: bytes.byteLength,
        expectedSha256,
        expectedUrl: publicUrl,
      });
      if (!check.ok) {
        throw new Error(check.reason);
      }
      return { alreadyVerified: true };
    } catch (err) {
      lastUploadError = err;
      const latest = await fetchGitHubReleaseByTag({
        githubApiBase,
        repo,
        tagName,
        githubToken,
        fetchImpl,
      }).catch(() => null);

      if (latest) {
        activeRelease = latest;
        const residuals = (latest.assets ?? []).filter((item) => item.name === assetName);
        const completed = residuals.find((item) => !isStarterGitHubAsset(item));
        if (completed) {
          const hasDigest = typeof completed.digest === "string" && completed.digest.trim().length > 0;
          const check = hasDigest
            ? verifyGitHubAssetMetadata(completed, {
                assetName,
                expectedSize: bytes.byteLength,
                expectedSha256,
                expectedUrl: publicUrl,
              })
            : await verifyAnonymousAssetSha256(publicUrl, {
                expectedSha256,
                expectedSize: bytes.byteLength,
                fetchImpl,
                allowLocalhostHttp,
              });
          if (check.ok) {
            return { alreadyVerified: true };
          }
          await deleteGitHubAsset({
            githubApiBase,
            repo,
            assetId: completed.id,
            assetName,
            githubToken,
            fetchImpl,
          });
        }

        const starters = residuals.filter((item) => isStarterGitHubAsset(item));
        if (starters.length > 0) {
          await deleteStarterGitHubAssets({
            githubApiBase,
            repo,
            starters,
            tagName,
            githubToken,
            fetchImpl,
          });
        }
      }

      if (attempt < 3 && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }

  throw lastUploadError;
}

async function syncImmutableGitHubAsset({
  githubApiBase,
  githubWebBase,
  repo,
  release,
  tagName,
  asset,
  githubToken,
  fetchImpl,
  allowLocalhostHttp,
}) {
  const publicUrl = buildGitHubAssetDownloadUrl(githubWebBase, repo, tagName, asset.name);
  const matching = (release.assets ?? []).filter((item) => item.name === asset.name);
  const completed = matching.find((item) => !isStarterGitHubAsset(item));
  const starters = matching.filter((item) => isStarterGitHubAsset(item));

  if (completed) {
    const hasDigest = typeof completed.digest === "string" && completed.digest.trim().length > 0;
    const metaCheck = verifyGitHubAssetMetadata(completed, {
      assetName: asset.name,
      expectedSize: asset.size,
      expectedSha256: asset.sha256,
      expectedUrl: publicUrl,
    });
    if (!metaCheck.ok) {
      throw new Error(
        `Existing immutable GitHub asset '${asset.name}' in release '${tagName}' failed metadata verification (${metaCheck.reason}); refusing to skip or overwrite.`,
      );
    }

    if (!hasDigest) {
      // Fall back to anonymous download verification when GitHub did not supply a SHA-256 digest.
      const verified = await verifyAnonymousAssetSha256(publicUrl, {
        expectedSha256: asset.sha256,
        expectedSize: asset.size,
        fetchImpl,
        allowLocalhostHttp,
      });
      if (!verified.ok) {
        throw new Error(
          `Existing immutable GitHub asset '${asset.name}' in release '${tagName}' failed content verification (${verified.reason}); refusing to skip or overwrite.`,
        );
      }
    }

    return { status: "skipped-existing", url: publicUrl };
  }

  if (starters.length > 0) {
    await deleteStarterGitHubAssets({
      githubApiBase,
      repo,
      starters,
      tagName,
      githubToken,
      fetchImpl,
    });
  }

  const bytes = fs.readFileSync(asset.path);
  const uploaded = await postGitHubAssetBytes({
    release,
    assetName: asset.name,
    contentType: asset.contentType,
    bytes,
    githubToken,
    fetchImpl,
  });

  const metaCheck = verifyGitHubAssetMetadata(uploaded, {
    assetName: asset.name,
    expectedSize: asset.size,
    expectedSha256: asset.sha256,
    expectedUrl: publicUrl,
  });
  if (!metaCheck.ok) {
    throw new Error(`Uploaded GitHub asset '${asset.name}' failed metadata verification: ${metaCheck.reason}`);
  }

  return { status: "uploaded", url: publicUrl };
}

async function replaceGitHubRollingAsset({
  githubApiBase,
  githubWebBase,
  repo,
  indexTag,
  asset,
  candidateBytes,
  githubToken,
  fetchImpl,
  allowLocalhostHttp,
  retryDelayMs,
}) {
  if (!Buffer.isBuffer(candidateBytes)) {
    throw new Error(`replaceGitHubRollingAsset(${asset.name}) requires pre-validated candidateBytes Buffer.`);
  }

  const ghIndexRelease = await ensureGitHubRelease({
    githubApiBase,
    repo,
    tagName: indexTag,
    name: "Mod Registry Index",
    body: "Rolling signed mod repository index (`index.json`) and companion metadata. Do not edit manually.",
    prerelease: false,
    githubToken,
    fetchImpl,
  });

  const ghAssetUrl = buildGitHubAssetDownloadUrl(githubWebBase, repo, indexTag, asset.name);
  const matching = (ghIndexRelease.assets ?? []).filter((item) => item.name === asset.name);
  const completedExisting = matching.find((item) => !isStarterGitHubAsset(item));
  const starterAssets = matching.filter((item) => isStarterGitHubAsset(item));

  // Back up completed live asset bytes before any remote mutation so delete/upload/verify
  // failures (including ambiguous DELETE transport errors) can safely restore it.
  let previousAssetBytes = null;
  let previousAssetSha = null;
  if (completedExisting) {
    const backupUrl = completedExisting.browser_download_url || ghAssetUrl;
    const backup = await downloadAnonymousAssetBytes(backupUrl, {
      expectedSize: Number(completedExisting.size) > 0 ? Number(completedExisting.size) : undefined,
      fetchImpl,
      allowLocalhostHttp,
    });
    if (!backup.ok) {
      throw new Error(`Failed backing up current live GitHub ${asset.name} before cutover: ${backup.reason}`);
    }
    previousAssetBytes = backup.bytes;
    previousAssetSha = backup.sha256;
    console.log(
      `Backed up live GitHub ${asset.name} (${previousAssetBytes.byteLength} bytes, sha256:${previousAssetSha.slice(0, 12)}...).`,
    );

    if (
      previousAssetSha === asset.sha256
      && previousAssetBytes.byteLength === asset.size
      && starterAssets.length === 0
    ) {
      return ghAssetUrl;
    }
  }

  try {
    if (completedExisting) {
      await deleteGitHubAsset({
        githubApiBase,
        repo,
        assetId: completedExisting.id,
        assetName: asset.name,
        githubToken,
        fetchImpl,
      });
    }
    if (starterAssets.length > 0) {
      await deleteStarterGitHubAssets({
        githubApiBase,
        repo,
        starters: starterAssets,
        tagName: indexTag,
        githubToken,
        fetchImpl,
      });
    }

    await uploadGitHubRollingAssetWithRetry({
      githubApiBase,
      repo,
      release: ghIndexRelease,
      tagName: indexTag,
      assetName: asset.name,
      contentType: asset.contentType,
      bytes: candidateBytes,
      expectedSha256: asset.sha256,
      publicUrl: ghAssetUrl,
      githubToken,
      fetchImpl,
      allowLocalhostHttp,
      retryDelayMs,
    });
  } catch (cutoverError) {
    if (previousAssetBytes) {
      console.error(`GitHub ${asset.name} cutover failed (${cutoverError.message}); inspecting remote state for rollback...`);
      try {
        const latestRelease = await fetchGitHubReleaseByTag({
          githubApiBase,
          repo,
          tagName: indexTag,
          githubToken,
          fetchImpl,
        });
        const residuals = (latestRelease?.assets ?? []).filter((item) => item.name === asset.name);
        const residualStarters = residuals.filter((item) => isStarterGitHubAsset(item));
        if (residualStarters.length > 0) {
          await deleteStarterGitHubAssets({
            githubApiBase,
            repo,
            starters: residualStarters,
            tagName: indexTag,
            githubToken,
            fetchImpl,
          });
        }

        const completedResidual = residuals.find((item) => !isStarterGitHubAsset(item));
        let needsRestore = true;
        if (completedResidual) {
          const intactCheck = await verifyAnonymousAssetSha256(ghAssetUrl, {
            expectedSha256: previousAssetSha,
            expectedSize: previousAssetBytes.byteLength,
            fetchImpl,
            allowLocalhostHttp,
          });
          if (intactCheck.ok) {
            needsRestore = false;
            console.error(`Previous GitHub ${asset.name} is still intact remotely (sha256:${previousAssetSha}); skipping re-upload.`);
          } else {
            await deleteGitHubAsset({
              githubApiBase,
              repo,
              assetId: completedResidual.id,
              assetName: asset.name,
              githubToken,
              fetchImpl,
            });
          }
        }

        if (needsRestore) {
          await uploadGitHubRollingAssetWithRetry({
            githubApiBase,
            repo,
            release: latestRelease || ghIndexRelease,
            tagName: indexTag,
            assetName: asset.name,
            contentType: asset.contentType,
            bytes: previousAssetBytes,
            expectedSha256: previousAssetSha,
            publicUrl: ghAssetUrl,
            githubToken,
            fetchImpl,
            allowLocalhostHttp,
            retryDelayMs,
          });
          console.error(`Rollback succeeded: restored previous GitHub ${asset.name} (sha256:${previousAssetSha}).`);
        }
      } catch (rollbackError) {
        console.error(`CRITICAL: Failed restoring previous GitHub ${asset.name}: ${rollbackError.message}`);
      }
    } else {
      try {
        const latestRelease = await fetchGitHubReleaseByTag({
          githubApiBase,
          repo,
          tagName: indexTag,
          githubToken,
          fetchImpl,
        });
        const residualStarters = (latestRelease?.assets ?? []).filter(
          (item) => item.name === asset.name && isStarterGitHubAsset(item),
        );
        if (residualStarters.length > 0) {
          await deleteStarterGitHubAssets({
            githubApiBase,
            repo,
            starters: residualStarters,
            tagName: indexTag,
            githubToken,
            fetchImpl,
          });
        }
      } catch {
        // Best-effort cleanup on failed initial publish.
      }
    }
    throw cutoverError;
  }

  return ghAssetUrl;
}

function loadAndVerifyCandidateJsonAsset(asset, label) {
  if (!asset?.path || !fs.existsSync(asset.path)) {
    throw new Error(`Candidate ${label} not found: ${asset?.path}`);
  }
  const bytes = fs.readFileSync(asset.path);
  const localSha = crypto.createHash("sha256").update(bytes).digest("hex");
  if (localSha !== asset.sha256 || bytes.byteLength !== asset.size) {
    throw new Error(`Candidate ${label} digest or size does not match publish-plan.json.`);
  }
  JSON.parse(bytes.toString("utf8"));
  return bytes;
}

export async function runPublishRegistry(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv);
  if (!fs.existsSync(options.planPath)) {
    throw new Error(`Publish plan not found: ${options.planPath}`);
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const githubApiBase = (deps.githubApiBase ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, "");
  const githubWebBase = (deps.githubWebBase ?? DEFAULT_GITHUB_WEB_BASE).replace(/\/+$/, "");
  const cnbApiBase = (deps.cnbApiBase ?? DEFAULT_CNB_API_BASE_URL).replace(/\/+$/, "");
  const cnbWebBase = (deps.cnbWebBase ?? DEFAULT_CNB_WEB_BASE_URL).replace(/\/+$/, "");
  const pushTagFn = deps.pushTagFn ?? pushTagToCnb;
  const allowLocalhostHttp = deps.allowLocalhostHttp ?? (process.env.EVERYWHERE_REGISTRY_ALLOW_LOCALHOST_HTTP === "1");
  const retryDelayMs = deps.retryDelayMs ?? 1000;

  const plan = JSON.parse(fs.readFileSync(options.planPath, "utf8"));
  const githubToken = process.env.GITHUB_TOKEN?.trim();
  if (!githubToken) {
    throw new Error("GITHUB_TOKEN is required.");
  }

  const hasCnbMirror = typeof plan.cnbRepo === "string" && plan.cnbRepo.trim().length > 0;
  const effectiveSkipCnb = options.skipCnb || !hasCnbMirror;
  const cnbToken = process.env.CNB_TOKEN?.trim();
  if (!effectiveSkipCnb && !cnbToken) {
    throw new Error("CNB_TOKEN is required when cnbRepo is configured unless --skip-cnb is set.");
  }

  // Validate candidate index and companion JSON assets locally before mutating any remote releases.
  const indexBytes = loadAndVerifyCandidateJsonAsset(plan.index, "index.json");
  const companionAssets = Array.isArray(plan.companions) ? plan.companions : [];
  const validatedCompanions = companionAssets.map((asset) => ({
    asset,
    bytes: loadAndVerifyCandidateJsonAsset(asset, asset?.name || "companion"),
  }));

  // Batch-prefetch immutable GitHub and CNB release metadata before syncing versions and cold shards.
  const allImmutableTags = [
    ...(plan.releases ?? []).map((rel) => rel.tag),
    ...(plan.metadataReleases ?? []).map((metaRel) => metaRel.tag),
  ];

  let prefetchedGitHub = new Map();
  if (allImmutableTags.length > 0) {
    try {
      prefetchedGitHub = await prefetchGitHubReleasesGraphQL({
        githubApiBase,
        repo: plan.githubRepo,
        tagNames: allImmutableTags,
        githubToken,
        fetchImpl,
      });
    } catch (error) {
      console.warn(`Warning: GitHub GraphQL release prefetch failed (${error.message}); falling back to REST per release.`);
    }
  }

  let knownCnbRefs = null;
  let prefetchedCnbReleases = new Map();
  if (!effectiveSkipCnb) {
    if (pushTagFn === pushTagToCnb && allImmutableTags.length > 0) {
      try {
        knownCnbRefs = prefetchCnbGitRefs({ cnbRepo: plan.cnbRepo, cnbToken });
      } catch (error) {
        console.warn(`Warning: CNB git ls-remote prefetch failed (${error.message}); falling back to per-tag checks.`);
      }
    }

    if (allImmutableTags.length > 0) {
      try {
        prefetchedCnbReleases = await prefetchCnbReleases({
          apiBaseUrl: cnbApiBase,
          cnbRepo: plan.cnbRepo,
          cnbToken,
          fetchImpl,
        });
      } catch (error) {
        console.warn(`Warning: CNB release list prefetch failed (${error.message}); falling back to per-tag REST lookups.`);
      }
    }
  }

  // Phase 1: Ensure every immutable version release asset (ZIP + docs + icon) exists
  // on BOTH GitHub and CNB BEFORE updating index.json.
  for (const rel of plan.releases ?? []) {
    console.log(`Syncing immutable version release '${rel.tag}'...`);
    const ghPrefetch = prefetchedGitHub.get(rel.tag);
    if (allExpectedGitHubAssetsMatchPrefetch(ghPrefetch, plan.githubRepo, githubWebBase, rel.tag, rel.assets)) {
      for (const asset of rel.assets) {
        console.log(`  [GitHub] ${asset.name}: skipped-existing`);
      }
    } else {
      const ghRelease = await ensureGitHubRelease({
        githubApiBase,
        repo: plan.githubRepo,
        tagName: rel.tag,
        name: `${rel.modId} ${rel.version}`,
        body: `Immutable mod release for \`${rel.modId}\` v\`${rel.version}\`.`,
        prerelease: rel.version.includes("-"),
        githubToken,
        fetchImpl,
      });

      for (const asset of rel.assets) {
        const ghRes = await syncImmutableGitHubAsset({
          githubApiBase,
          githubWebBase,
          repo: plan.githubRepo,
          release: ghRelease,
          tagName: rel.tag,
          asset,
          githubToken,
          fetchImpl,
          allowLocalhostHttp,
        });
        console.log(`  [GitHub] ${asset.name}: ${ghRes.status}`);
      }
    }

    if (!effectiveSkipCnb) {
      if (!(knownCnbRefs?.hasMain && knownCnbRefs.tags.has(rel.tag))) {
        pushTagFn({
          tagName: rel.tag,
          cnbRepo: plan.cnbRepo,
          cnbToken,
          ...(knownCnbRefs ? { knownRefs: knownCnbRefs } : {}),
        });
      }
      const cnbRelease = prefetchedCnbReleases.get(rel.tag) ?? await ensureCnbRelease({
        tagName: rel.tag,
        name: `${rel.modId} ${rel.version}`,
        body: `Immutable mod release for \`${rel.modId}\` v\`${rel.version}\`.`,
        prerelease: rel.version.includes("-"),
        cnbRepo: plan.cnbRepo,
        cnbToken,
        apiBaseUrl: cnbApiBase,
        fetchImpl,
      });

      for (const asset of rel.assets) {
        const cnbRes = await uploadAssetToCnbRelease({
          cnbReleaseId: cnbRelease.id,
          tagName: rel.tag,
          assetName: asset.name,
          filePath: asset.path,
          size: asset.size,
          sha256: asset.sha256,
          contentType: asset.contentType,
          overwrite: false,
          cnbRepo: plan.cnbRepo,
          cnbToken,
          apiBaseUrl: cnbApiBase,
          webBaseUrl: cnbWebBase,
          existingAssets: cnbRelease.assets ?? [],
          fetchImpl,
          allowLocalhostHttp,
          retryDelayMs,
          verifyExistingContent: options.verifyCnbHashes,
        });
        console.log(`  [CNB]    ${asset.name}: ${cnbRes.status}`);
      }
    }
  }

  // Phase 1.5: Publish hash-anchored cold metadata shards (`<modId>` release) BEFORE `index.json`
  // cutover so index.json references resolve cleanly on both mirrors immediately on activation.
  const publishedMetaReleases = [];
  for (const metaRel of plan.metadataReleases ?? []) {
    console.log(`Syncing per-mod metadata release '${metaRel.tag}'...`);
    const metaAssets = metaRel.assets ?? [];
    const currentNames = new Set(metaAssets.map((item) => item.name));
    const prunePrefixes = Array.isArray(metaRel.prunePrefixes) ? metaRel.prunePrefixes : [];
    const ghMetaPrefetch = prefetchedGitHub.get(metaRel.tag);
    const hasPrefetchedStaleGhAssets = Boolean(
      ghMetaPrefetch
      && prunePrefixes.length > 0
      && (ghMetaPrefetch.assets ?? []).some(
        (item) =>
          !currentNames.has(item?.name)
          && prunePrefixes.some((prefix) => typeof item?.name === "string" && item.name.startsWith(prefix)),
      ),
    );

    let ghMetaRelease;
    if (
      !hasPrefetchedStaleGhAssets
      && allExpectedGitHubAssetsMatchPrefetch(ghMetaPrefetch, plan.githubRepo, githubWebBase, metaRel.tag, metaAssets)
    ) {
      ghMetaRelease = ghMetaPrefetch;
      for (const asset of metaAssets) {
        console.log(`  [GitHub] ${asset.name}: skipped-existing`);
      }
    } else {
      ghMetaRelease = await ensureGitHubRelease({
        githubApiBase,
        repo: plan.githubRepo,
        tagName: metaRel.tag,
        name: `${metaRel.modId} metadata`,
        body: `Cold version catalog shards for \`${metaRel.modId}\`. Managed automatically; do not edit manually.`,
        prerelease: false,
        githubToken,
        fetchImpl,
      });

      for (const asset of metaAssets) {
        const ghRes = await syncImmutableGitHubAsset({
          githubApiBase,
          githubWebBase,
          repo: plan.githubRepo,
          release: ghMetaRelease,
          tagName: metaRel.tag,
          asset,
          githubToken,
          fetchImpl,
          allowLocalhostHttp,
        });
        console.log(`  [GitHub] ${asset.name}: ${ghRes.status}`);
      }
    }

    let cnbMetaRelease = null;
    if (!effectiveSkipCnb) {
      if (!(knownCnbRefs?.hasMain && knownCnbRefs.tags.has(metaRel.tag))) {
        pushTagFn({
          tagName: metaRel.tag,
          cnbRepo: plan.cnbRepo,
          cnbToken,
          ...(knownCnbRefs ? { knownRefs: knownCnbRefs } : {}),
        });
      }
      cnbMetaRelease = prefetchedCnbReleases.get(metaRel.tag) ?? await ensureCnbRelease({
        tagName: metaRel.tag,
        name: `${metaRel.modId} metadata`,
        body: `Cold version catalog shards for \`${metaRel.modId}\`. Managed automatically; do not edit manually.`,
        prerelease: false,
        cnbRepo: plan.cnbRepo,
        cnbToken,
        apiBaseUrl: cnbApiBase,
        fetchImpl,
      });

      for (const asset of metaAssets) {
        const cnbRes = await uploadAssetToCnbRelease({
          cnbReleaseId: cnbMetaRelease.id,
          tagName: metaRel.tag,
          assetName: asset.name,
          filePath: asset.path,
          size: asset.size,
          sha256: asset.sha256,
          contentType: asset.contentType,
          overwrite: false,
          cnbRepo: plan.cnbRepo,
          cnbToken,
          apiBaseUrl: cnbApiBase,
          webBaseUrl: cnbWebBase,
          existingAssets: cnbMetaRelease.assets ?? [],
          fetchImpl,
          allowLocalhostHttp,
          retryDelayMs,
          verifyExistingContent: options.verifyCnbHashes,
        });
        console.log(`  [CNB]    ${asset.name}: ${cnbRes.status}`);
      }
    }

    publishedMetaReleases.push({ metaRel, ghMetaRelease, cnbMetaRelease });
  }

  // Phase 2: Sequential cutover of rolling `index` release (`revocations.json`, `provenance.json`, `index.json`).
  // All new version assets and cold shards are already verified live on both mirrors.
  // Publish companion metadata before `index.json`, updating CNB first (in-place overwrite)
  // and then GitHub with automatic backup/restore of each asset on failure.
  const indexTag = plan.indexReleaseTag || "index";
  console.log(`Updating rolling index release '${indexTag}'...`);

  if (!effectiveSkipCnb) {
    pushTagFn({ tagName: indexTag, cnbRepo: plan.cnbRepo, cnbToken });
    const cnbIndexRelease = await ensureCnbRelease({
      tagName: indexTag,
      name: "Mod Registry Index",
      body: "Rolling signed mod repository index (`index.json`) and companion metadata. Do not edit manually.",
      prerelease: false,
      cnbRepo: plan.cnbRepo,
      cnbToken,
      apiBaseUrl: cnbApiBase,
      fetchImpl,
    });

    for (const { asset } of validatedCompanions) {
      await uploadAssetToCnbRelease({
        cnbReleaseId: cnbIndexRelease.id,
        tagName: indexTag,
        assetName: asset.name,
        filePath: asset.path,
        size: asset.size,
        sha256: asset.sha256,
        contentType: asset.contentType,
        overwrite: true,
        cnbRepo: plan.cnbRepo,
        cnbToken,
        apiBaseUrl: cnbApiBase,
        webBaseUrl: cnbWebBase,
        existingAssets: cnbIndexRelease.assets ?? [],
        fetchImpl,
        allowLocalhostHttp,
        retryDelayMs,
      });

      const cnbCompanionUrl = buildCnbAssetDownloadUrl(indexTag, asset.name, {
        webBaseUrl: cnbWebBase,
        cnbRepo: plan.cnbRepo,
      });
      console.log(`Verified CNB ${asset.name}: ${cnbCompanionUrl}`);
    }

    await uploadAssetToCnbRelease({
      cnbReleaseId: cnbIndexRelease.id,
      tagName: indexTag,
      assetName: plan.index.name,
      filePath: plan.index.path,
      size: plan.index.size,
      sha256: plan.index.sha256,
      contentType: plan.index.contentType,
      overwrite: true,
      cnbRepo: plan.cnbRepo,
      cnbToken,
      apiBaseUrl: cnbApiBase,
      webBaseUrl: cnbWebBase,
      existingAssets: cnbIndexRelease.assets ?? [],
      fetchImpl,
      allowLocalhostHttp,
      retryDelayMs,
    });

    const cnbIndexUrl = buildCnbAssetDownloadUrl(indexTag, plan.index.name, {
      webBaseUrl: cnbWebBase,
      cnbRepo: plan.cnbRepo,
    });
    console.log(`Verified CNB index: ${cnbIndexUrl}`);
  }

  for (const { asset, bytes } of validatedCompanions) {
    const ghCompanionUrl = await replaceGitHubRollingAsset({
      githubApiBase,
      githubWebBase,
      repo: plan.githubRepo,
      indexTag,
      asset,
      candidateBytes: bytes,
      githubToken,
      fetchImpl,
      allowLocalhostHttp,
      retryDelayMs,
    });
    console.log(`Verified GitHub ${asset.name}: ${ghCompanionUrl}`);
  }

  const ghIndexUrl = await replaceGitHubRollingAsset({
    githubApiBase,
    githubWebBase,
    repo: plan.githubRepo,
    indexTag,
    asset: plan.index,
    candidateBytes: indexBytes,
    githubToken,
    fetchImpl,
    allowLocalhostHttp,
    retryDelayMs,
  });
  console.log(`Verified GitHub index: ${ghIndexUrl}`);

  // Phase 3: Post-cutover cleanup of superseded cold shard files on GitHub and CNB metadata releases.
  // Cleanup happens after index.json cutover succeeded, so failures emit warnings without failing the publish.
  for (const { metaRel, ghMetaRelease, cnbMetaRelease } of publishedMetaReleases) {
    const prunePrefixes = Array.isArray(metaRel.prunePrefixes) ? metaRel.prunePrefixes : [];
    if (prunePrefixes.length === 0) continue;

    const currentNames = new Set((metaRel.assets ?? []).map((item) => item.name));
    const staleAssets = (ghMetaRelease.assets ?? []).filter(
      (item) =>
        !currentNames.has(item.name)
        && prunePrefixes.some((prefix) => typeof item.name === "string" && item.name.startsWith(prefix)),
    );

    for (const stale of staleAssets) {
      try {
        await deleteGitHubAsset({
          githubApiBase,
          repo: plan.githubRepo,
          assetId: stale.id,
          assetName: stale.name,
          githubToken,
          fetchImpl,
        });
        console.log(`  [GitHub] Pruned superseded shard '${stale.name}' from '${metaRel.tag}'.`);
      } catch (error) {
        console.warn(`  [GitHub] Warning: failed pruning superseded shard '${stale.name}' from '${metaRel.tag}': ${error.message}`);
      }
    }

    if (cnbMetaRelease?.id) {
      const staleCnbAssets = (cnbMetaRelease.assets ?? []).filter(
        (item) =>
          item?.id
          && !currentNames.has(item.name)
          && prunePrefixes.some((prefix) => typeof item.name === "string" && item.name.startsWith(prefix)),
      );

      for (const stale of staleCnbAssets) {
        try {
          await deleteCnbReleaseAsset({
            cnbReleaseId: cnbMetaRelease.id,
            assetId: stale.id,
            assetName: stale.name,
            cnbRepo: plan.cnbRepo,
            cnbToken,
            apiBaseUrl: cnbApiBase,
            fetchImpl,
          });
          console.log(`  [CNB]    Pruned superseded shard '${stale.name}' from '${metaRel.tag}'.`);
        } catch (error) {
          console.warn(`  [CNB]    Warning: failed pruning superseded shard '${stale.name}' from '${metaRel.tag}': ${error.message}`);
        }
      }
    }
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  runPublishRegistry().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
