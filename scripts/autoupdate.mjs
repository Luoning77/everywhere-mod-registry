import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeWorkflowPath, verifyGitHubAttestation } from "./attestation.mjs";
import {
  findMatchingRevocation,
  loadAndValidateRevocations,
  parseAndNormalizeSemanticVersion,
} from "./build-registry.mjs";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_COOLDOWN_MINUTES = 60;
const DEFAULT_MAX_RETAINED_VERSIONS = 10;
const DEFAULT_GRAPHQL_BATCH_SIZE = 25;
const SEMANTIC_VERSION_PATTERN = /^([0-9]+)(?:\.([0-9]+)(?:\.([0-9]+)(?:\.([0-9]+))?)?)?(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/;

function parseArgs(argv) {
  const options = {
    repoRoot: process.cwd(),
    cacheDir: ".cache/packages",
    modId: null,
    dryRun: false,
    ignoreCooldown: false,
    strict: false,
    summaryPath: null,
    outputJsonPath: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--repo-root":
        options.repoRoot = argv[++i];
        break;
      case "--cache":
        options.cacheDir = argv[++i];
        break;
      case "--mod":
        options.modId = argv[++i]?.trim() || null;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--ignore-cooldown":
        options.ignoreCooldown = true;
        break;
      case "--strict":
        options.strict = true;
        break;
      case "--summary":
        options.summaryPath = argv[++i] || null;
        break;
      case "--output-json":
        options.outputJsonPath = argv[++i] || null;
        break;
      default:
        throw new Error(`Unknown argument '${arg}'.`);
    }
  }

  options.repoRoot = path.resolve(options.repoRoot);
  options.cacheDir = path.resolve(options.repoRoot, options.cacheDir);
  if (options.summaryPath) {
    options.summaryPath = path.resolve(options.repoRoot, options.summaryPath);
  }
  if (options.outputJsonPath) {
    options.outputJsonPath = path.resolve(options.repoRoot, options.outputJsonPath);
  }

  return options;
}

function compareOrdinal(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function parseSemanticVersionParts(rawVersion) {
  const normalized = parseAndNormalizeSemanticVersion(rawVersion);
  const match = SEMANTIC_VERSION_PATTERN.exec(normalized);
  if (!match) {
    throw new Error(`Invalid normalized SemanticVersion '${normalized}'.`);
  }

  const numbers = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    if (match[i + 1] !== undefined) {
      numbers[i] = Number(match[i + 1]);
    }
  }

  const prerelease = match[5] ? match[5].split(".") : [];
  return { normalized, numbers, prerelease };
}

/**
 * Compares two Everywhere SemanticVersion strings (`< 0`, `0`, or `> 0`).
 */
export function compareSemanticVersions(rawA, rawB) {
  const a = parseSemanticVersionParts(rawA);
  const b = parseSemanticVersionParts(rawB);

  for (let i = 0; i < 4; i++) {
    if (a.numbers[i] !== b.numbers[i]) {
      return a.numbers[i] < b.numbers[i] ? -1 : 1;
    }
  }

  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const la = a.prerelease[i];
    const lb = b.prerelease[i];
    if (la === lb) continue;

    const aNum = /^[0-9]+$/.test(la);
    const bNum = /^[0-9]+$/.test(lb);
    if (aNum && bNum) {
      const na = Number(la);
      const nb = Number(lb);
      if (na !== nb) return na < nb ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) {
      return aNum ? -1 : 1;
    }
    return compareOrdinal(la, lb);
  }

  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

function validateDownloadUrl(rawUrl, allowLocalhostHttp) {
  if (typeof rawUrl !== "string") {
    throw new Error("Asset download URL must be a string.");
  }

  const parsed = new URL(rawUrl);
  if (parsed.username || parsed.password) {
    throw new Error(`Asset download URL must not contain credentials: ${rawUrl}`);
  }
  if (parsed.protocol === "https:") {
    return parsed.toString();
  }
  if (
    allowLocalhostHttp
    && parsed.protocol === "http:"
    && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
  ) {
    return parsed.toString();
  }
  throw new Error(`Asset download URL must use HTTPS: ${rawUrl}`);
}

function resolvePathInside(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Resolved path '${resolvedTarget}' escapes allowed root '${resolvedBase}'.`);
  }
  return resolvedTarget;
}

async function fetchGitHubReleases({ githubApiBase, repo, githubToken, fetchImpl }) {
  const url = `${githubApiBase}/repos/${repo}/releases?per_page=20`;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "everywhere-mod-registry-autoupdate",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const response = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`GitHub releases API returned ${response.status} for ${repo}: ${text}`);
  }

  const releases = await response.json();
  if (!Array.isArray(releases)) {
    throw new Error(`GitHub releases API returned unexpected payload for ${repo}.`);
  }
  return releases;
}

async function fetchGitHubReleasesBatchGraphQL({
  githubApiBase,
  repos,
  githubToken,
  fetchImpl,
  batchSize = DEFAULT_GRAPHQL_BATCH_SIZE,
}) {
  const uniqueByKey = new Map();
  for (const rawRepo of repos) {
    const trimmed = String(rawRepo ?? "").trim();
    const slashIndex = trimmed.indexOf("/");
    if (slashIndex <= 0 || slashIndex === trimmed.length - 1) continue;
    const owner = trimmed.slice(0, slashIndex);
    const name = trimmed.slice(slashIndex + 1);
    const repoKey = trimmed.toLowerCase();
    if (!uniqueByKey.has(repoKey)) {
      uniqueByKey.set(repoKey, { owner, name, repo: trimmed, repoKey });
    }
  }

  const releasesByRepo = new Map();
  const errorsByRepo = new Map();
  const entries = [...uniqueByKey.values()];
  if (entries.length === 0) {
    return { releasesByRepo, errorsByRepo };
  }

  const endpoint = `${githubApiBase}/graphql`;
  for (let start = 0; start < entries.length; start += batchSize) {
    const chunk = entries.slice(start, start + batchSize);
    const varDecls = [];
    const fieldDecls = [];
    const variables = {};
    const aliasToRepo = new Map();

    for (let i = 0; i < chunk.length; i++) {
      const info = chunk[i];
      const alias = `r${i}`;
      const ownerVar = `o${i}`;
      const nameVar = `n${i}`;
      aliasToRepo.set(alias, info);
      varDecls.push(`$${ownerVar}: String!`, `$${nameVar}: String!`);
      fieldDecls.push(
        `${alias}: repository(owner: $${ownerVar}, name: $${nameVar}) { releases(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { tagName isDraft isPrerelease publishedAt releaseAssets(first: 25) { nodes { name downloadUrl } } } } }`,
      );
      variables[ownerVar] = info.owner;
      variables[nameVar] = info.name;
    }

    const query = `query(${varDecls.join(", ")}) { ${fieldDecls.join(" ")} }`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${githubToken}`,
        "Content-Type": "application/json",
        "User-Agent": "everywhere-mod-registry-autoupdate",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`GitHub GraphQL API returned ${response.status}: ${text}`);
    }

    const payload = await response.json();
    const errors = Array.isArray(payload?.errors) ? payload.errors : [];
    const data = payload?.data;

    if (!data || typeof data !== "object") {
      const detail = errors.map((e) => e?.message).filter(Boolean).join("; ") || "missing data";
      throw new Error(`GitHub GraphQL API failed: ${detail}`);
    }

    let hasUnscopedError = false;
    for (const err of errors) {
      const alias = Array.isArray(err?.path) && typeof err.path[0] === "string" ? err.path[0] : null;
      const info = alias ? aliasToRepo.get(alias) : null;
      if (info) {
        if (!errorsByRepo.has(info.repoKey)) {
          errorsByRepo.set(info.repoKey, err.message || `GraphQL query failed for '${info.repo}'.`);
        }
      } else {
        hasUnscopedError = true;
      }
    }

    if (hasUnscopedError && Object.keys(data).length === 0) {
      const detail = errors.map((e) => e?.message).filter(Boolean).join("; ") || "unscoped GraphQL error";
      throw new Error(`GitHub GraphQL API failed: ${detail}`);
    }

    for (const [alias, info] of aliasToRepo) {
      if (errorsByRepo.has(info.repoKey)) {
        continue;
      }
      const repoData = data[alias];
      if (!repoData) {
        errorsByRepo.set(info.repoKey, `Repository '${info.repo}' was not found or is inaccessible via GraphQL.`);
        continue;
      }

      const nodes = Array.isArray(repoData.releases?.nodes) ? repoData.releases.nodes : [];
      const mapped = nodes
        .filter(Boolean)
        .map((node) => ({
          tag_name: node.tagName,
          draft: Boolean(node.isDraft),
          prerelease: Boolean(node.isPrerelease),
          published_at: node.publishedAt,
          assets: (Array.isArray(node.releaseAssets?.nodes) ? node.releaseAssets.nodes : [])
            .filter(Boolean)
            .map((asset) => ({
              name: asset.name,
              browser_download_url: asset.downloadUrl,
            })),
        }));
      releasesByRepo.set(info.repoKey, mapped);
    }
  }

  return { releasesByRepo, errorsByRepo };
}

async function downloadAndHashArchive({ url, destinationPath, fetchImpl, allowLocalhostHttp }) {
  const safeUrl = validateDownloadUrl(url, allowLocalhostHttp);
  const response = await fetchImpl(safeUrl, {
    headers: { "User-Agent": "everywhere-mod-registry-autoupdate" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`Download failed (${response.status} ${response.statusText}) for ${safeUrl}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");

  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  const tempPath = `${destinationPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, buffer);
    fs.renameSync(tempPath, destinationPath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }

  return { sha256, size: buffer.byteLength };
}

function retainModVersions(versions, maxRetainedVersions) {
  if (versions.length <= maxRetainedVersions) {
    return versions;
  }

  const kept = new Set();
  for (let i = 0; i < versions.length; i++) {
    if (Array.isArray(versions[i].channels) && versions[i].channels.length > 0) {
      kept.add(i);
    }
  }

  for (let i = 0; i < versions.length && kept.size < maxRetainedVersions; i++) {
    kept.add(i);
  }

  return versions.filter((_, index) => kept.has(index));
}

function buildUpdatedVersionsList({ existingVersions, newEntry, targetChannel, maxRetainedVersions }) {
  const strippedExisting = existingVersions.map((ver) => {
    if (!Array.isArray(ver.channels) || !ver.channels.includes(targetChannel)) {
      return ver;
    }
    const nextChannels = ver.channels.filter((ch) => ch !== targetChannel);
    const clone = { ...ver };
    if (nextChannels.length > 0) {
      clone.channels = nextChannels;
    } else {
      delete clone.channels;
    }
    return clone;
  });

  const combined = [newEntry, ...strippedExisting];
  combined.sort((a, b) => compareSemanticVersions(b.version, a.version));
  return retainModVersions(combined, maxRetainedVersions);
}

function formatAutoupdateSummary(result) {
  const lines = [
    `## Mod Registry Autoupdate${result.dryRun ? " (Dry-Run)" : ""}`,
    "",
    `- **Checked Mods**: ${result.checked}`,
    `- **Updated**: ${result.updated.length}`,
    `- **Skipped**: ${result.skipped.length}`,
    `- **Errors**: ${result.errors.length}`,
    "",
  ];

  if (result.updated.length > 0) {
    lines.push(
      "### Updated Mods",
      "",
      "| Mod | Previous | New Version | Provenance |",
      "| --- | --- | --- | --- |",
    );
    for (const item of result.updated) {
      const prov = item.provenance ? `SLSA (${item.provenance.commit.slice(0, 7)})` : "None";
      lines.push(`| \`${item.modId}\` | \`${item.previousVersion ?? "—"}\` | \`${item.version}\` | ${prov} |`);
    }
    lines.push("");
  }

  if (result.skipped.length > 0) {
    lines.push(
      "### Skipped",
      "",
      "| Mod | Reason |",
      "| --- | --- |",
    );
    for (const item of result.skipped) {
      lines.push(`| \`${item.modId}\` | ${item.reason} |`);
    }
    lines.push("");
  }

  if (result.errors.length > 0) {
    lines.push(
      "### Errors",
      "",
      "| Mod | Error |",
      "| --- | --- |",
    );
    for (const item of result.errors) {
      lines.push(`| \`${item.modId}\` | ${item.error} |`);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

export async function runAutoupdate(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const attestationVerifier = deps.attestationVerifier ?? verifyGitHubAttestation;
  const githubApiBase = (deps.githubApiBase ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, "");
  const githubToken = deps.githubToken ?? (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "");
  const nowMs = deps.nowMs ?? Date.now();
  const allowLocalhostHttp = deps.allowLocalhostHttp ?? (process.env.EVERYWHERE_REGISTRY_ALLOW_LOCALHOST_HTTP === "1");

  const registryPath = path.join(options.repoRoot, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const revocations = loadAndValidateRevocations(options.repoRoot, registry, allowLocalhostHttp);

  const cooldownMinutes = registry.autoupdate?.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES;
  const maxRetainedVersions = registry.autoupdate?.maxRetainedVersions ?? DEFAULT_MAX_RETAINED_VERSIONS;

  const modsDir = path.join(options.repoRoot, "mods");
  const modFolders = fs.existsSync(modsDir)
    ? fs
      .readdirSync(modsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareOrdinal)
    : [];

  const result = {
    dryRun: options.dryRun,
    checked: 0,
    updated: [],
    skipped: [],
    errors: [],
    commitMessage: "",
  };

  const loadedMods = [];
  const candidateRepos = [];

  for (const folder of modFolders) {
    if (options.modId && folder !== options.modId) {
      continue;
    }

    const manifestPath = resolvePathInside(modsDir, folder, "mod.json");
    if (!fs.existsSync(manifestPath)) {
      continue;
    }

    try {
      const mod = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (!mod.autoupdate) {
        continue;
      }

      result.checked++;
      const autoupdate = mod.autoupdate;
      if (autoupdate.provider !== "github-release") {
        throw new Error(`Unsupported autoupdate provider '${autoupdate.provider}'.`);
      }

      loadedMods.push({ folder, manifestPath, mod, autoupdate });
      if (typeof autoupdate.repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(autoupdate.repo.trim())) {
        candidateRepos.push(autoupdate.repo.trim());
      }
    } catch (error) {
      result.errors.push({
        modId: folder,
        error: error.message,
      });
    }
  }

  let prefetchedReleases = new Map();
  let prefetchedErrors = new Map();
  if (githubToken && candidateRepos.length > 0) {
    try {
      const batch = await fetchGitHubReleasesBatchGraphQL({
        githubApiBase,
        repos: candidateRepos,
        githubToken,
        fetchImpl,
      });
      prefetchedReleases = batch.releasesByRepo;
      prefetchedErrors = batch.errorsByRepo;
    } catch (error) {
      console.warn(`Warning: GraphQL batch release lookup failed (${error.message}); falling back to REST per repository.`);
    }
  }

  const restReleaseCache = new Map();

  for (const { folder, manifestPath, mod, autoupdate } of loadedMods) {
    try {
      const assetRegex = new RegExp(autoupdate.assetPattern);
      const targetChannel = autoupdate.channel ?? "stable";
      const includePrerelease = Boolean(autoupdate.includePrerelease);

      const existingNormalized = new Set(
        (mod.versions ?? []).map((v) => parseAndNormalizeSemanticVersion(v.version, `${mod.id} existing version`)),
      );
      let highestExisting = null;
      for (const verStr of existingNormalized) {
        if (!highestExisting || compareSemanticVersions(verStr, highestExisting) > 0) {
          highestExisting = verStr;
        }
      }

      const repoKey = String(autoupdate.repo ?? "").trim().toLowerCase();
      let releases;
      if (prefetchedErrors.has(repoKey)) {
        throw new Error(prefetchedErrors.get(repoKey));
      }
      if (prefetchedReleases.has(repoKey)) {
        releases = prefetchedReleases.get(repoKey);
      } else if (restReleaseCache.has(repoKey)) {
        releases = restReleaseCache.get(repoKey);
      } else {
        releases = await fetchGitHubReleases({
          githubApiBase,
          repo: autoupdate.repo,
          githubToken,
          fetchImpl,
        });
        restReleaseCache.set(repoKey, releases);
      }

      let bestCandidate = null;
      let newestCooldownCandidate = null;
      let revokedCandidateNote = null;

      for (const release of releases) {
        if (release.draft) continue;
        if (release.prerelease && !includePrerelease) continue;

        const matchingAsset = (release.assets ?? []).find((asset) => {
          if (typeof asset?.name !== "string" || !asset.name.toLowerCase().endsWith(".zip")) {
            return false;
          }
          if (typeof asset.browser_download_url !== "string") {
            return false;
          }
          return assetRegex.test(asset.name);
        });
        if (!matchingAsset) continue;

        const assetMatch = assetRegex.exec(matchingAsset.name);
        const rawVersion = assetMatch?.[1]?.trim()
          ? assetMatch[1].trim()
          : String(release.tag_name ?? "").replace(/^v/i, "");

        let normalizedVersion;
        try {
          normalizedVersion = parseAndNormalizeSemanticVersion(rawVersion, `${mod.id} release ${release.tag_name}`);
        } catch {
          continue;
        }

        if (existingNormalized.has(normalizedVersion)) {
          continue;
        }
        if (highestExisting && compareSemanticVersions(normalizedVersion, highestExisting) <= 0) {
          continue;
        }

        const publishedMs = Date.parse(release.published_at);
        if (!Number.isFinite(publishedMs)) {
          continue;
        }
        const ageMinutes = (nowMs - publishedMs) / 60_000;

        if (!options.ignoreCooldown && ageMinutes < cooldownMinutes) {
          if (!newestCooldownCandidate || compareSemanticVersions(normalizedVersion, newestCooldownCandidate.normalizedVersion) > 0) {
            newestCooldownCandidate = {
              normalizedVersion,
              ageMinutes: Math.max(0, Math.floor(ageMinutes)),
            };
          }
          continue;
        }

        const revocationByVersion = findMatchingRevocation(revocations, {
          modId: mod.id,
          normalizedVersion,
          actions: ["disable"],
        });
        if (revocationByVersion) {
          revokedCandidateNote = `Version '${normalizedVersion}' matches revocation '${revocationByVersion.id}'.`;
          continue;
        }

        if (!bestCandidate || compareSemanticVersions(normalizedVersion, bestCandidate.normalizedVersion) > 0) {
          bestCandidate = {
            normalizedVersion,
            sourceUrl: matchingAsset.browser_download_url,
            publishedAt: Math.floor(publishedMs / 1000),
            tagName: release.tag_name,
          };
        }
      }

      if (!bestCandidate) {
        if (revokedCandidateNote) {
          result.skipped.push({ modId: mod.id, reason: revokedCandidateNote });
        } else if (newestCooldownCandidate) {
          result.skipped.push({
            modId: mod.id,
            reason: `Candidate '${newestCooldownCandidate.normalizedVersion}' is within ${cooldownMinutes}m cooldown (${newestCooldownCandidate.ageMinutes}m old).`,
          });
        } else {
          result.skipped.push({ modId: mod.id, reason: "Up to date." });
        }
        continue;
      }

      const archiveName = `${mod.id}-${bestCandidate.normalizedVersion}.zip`;
      const cachedPath = resolvePathInside(
        options.cacheDir,
        mod.id,
        bestCandidate.normalizedVersion,
        archiveName,
      );

      const { sha256 } = await downloadAndHashArchive({
        url: bestCandidate.sourceUrl,
        destinationPath: cachedPath,
        fetchImpl,
        allowLocalhostHttp,
      });

      const revocationByHash = findMatchingRevocation(revocations, {
        modId: mod.id,
        normalizedVersion: bestCandidate.normalizedVersion,
        sha256,
        actions: ["disable"],
      });
      if (revocationByHash) {
        fs.rmSync(cachedPath, { force: true });
        result.skipped.push({
          modId: mod.id,
          reason: `Downloaded archive for '${bestCandidate.normalizedVersion}' matches revocation '${revocationByHash.id}' (sha256:${sha256.slice(0, 12)}...).`,
        });
        continue;
      }

      let provenance = null;
      const attResult = attestationVerifier({
        filePath: cachedPath,
        repo: autoupdate.repo,
        workflow: autoupdate.workflow ?? null,
        githubToken,
      });

      if (attResult.ok && attResult.provenance) {
        const expectedWorkflow = autoupdate.workflow
          ? normalizeWorkflowPath(autoupdate.workflow, autoupdate.repo)
          : null;
        const actualWorkflow = normalizeWorkflowPath(attResult.provenance.workflow, attResult.provenance.repository);
        if (
          attResult.provenance.repository.toLowerCase() === autoupdate.repo.toLowerCase()
          && (!expectedWorkflow || actualWorkflow === expectedWorkflow)
        ) {
          provenance = attResult.provenance;
        }
      }

      const newVersionEntry = {
        version: bestCandidate.normalizedVersion,
        sourceUrl: bestCandidate.sourceUrl,
        sha256,
        publishedAt: bestCandidate.publishedAt,
        channels: [targetChannel],
        ...(provenance ? { provenance } : {}),
      };

      const nextVersions = buildUpdatedVersionsList({
        existingVersions: mod.versions ?? [],
        newEntry: newVersionEntry,
        targetChannel,
        maxRetainedVersions,
      });

      const updatedManifest = {
        ...mod,
        versions: nextVersions,
      };

      if (!options.dryRun) {
        fs.writeFileSync(manifestPath, `${JSON.stringify(updatedManifest, null, 2)}\n`, "utf8");
      }

      result.updated.push({
        modId: mod.id,
        previousVersion: highestExisting,
        version: bestCandidate.normalizedVersion,
        sha256,
        sourceUrl: bestCandidate.sourceUrl,
        provenance,
      });
    } catch (error) {
      result.errors.push({
        modId: folder,
        error: error.message,
      });
    }
  }

  if (result.updated.length === 1) {
    result.commitMessage = `chore(autoupdate): update ${result.updated[0].modId} to ${result.updated[0].version}`;
  } else if (result.updated.length > 1) {
    const items = result.updated.map((u) => `${u.modId}@${u.version}`).join(", ");
    result.commitMessage = `chore(autoupdate): update ${result.updated.length} mods (${items})`;
  }

  if (options.summaryPath) {
    fs.mkdirSync(path.dirname(options.summaryPath), { recursive: true });
    fs.appendFileSync(options.summaryPath, formatAutoupdateSummary(result), "utf8");
  }

  if (options.outputJsonPath) {
    fs.mkdirSync(path.dirname(options.outputJsonPath), { recursive: true });
    fs.writeFileSync(options.outputJsonPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }

  if (options.strict && result.errors.length > 0) {
    throw new Error(`Autoupdate encountered ${result.errors.length} error(s).`);
  }

  return result;
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  runAutoupdate().then((result) => {
    console.log(
      `Autoupdate checked=${result.checked}, updated=${result.updated.length}, skipped=${result.skipped.length}, errors=${result.errors.length}`,
    );
    if (result.errors.length > 0 && result.updated.length === 0) {
      process.exitCode = 1;
    }
  }).catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
