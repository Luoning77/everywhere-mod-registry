import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  extractGitHubRepoFromSourceUrl,
  normalizeWorkflowPath,
  verifyGitHubAttestation,
} from "./attestation.mjs";
import { resolveSdkDllPath, validateSdkVersion } from "./resolve-sdk.mjs";
import {
  PROVENANCE_SIGNING_DOMAIN,
  REVOCATIONS_SIGNING_DOMAIN,
  derivePublicKeyFromPem,
  signCanonicalDocument,
  verifyCanonicalDocument,
} from "./signing.mjs";

const IDENTIFIER_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const LANGUAGE_TAG_PATTERN = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const TAG_PATTERN = /^[A-Za-z0-9._-]+$/;
const REPO_SLUG_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const WORKFLOW_PATH_PATTERN = /^\.github\/workflows\/[A-Za-z0-9._-]+\.(?:yml|yaml)$/;
const REVOCATION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const INT32_MAX = 2_147_483_647;

// Matches Everywhere.Common.SemanticVersion.ParseRegex exactly.
const SEMANTIC_VERSION_PATTERN = /^([0-9]+)(?:\.([0-9]+)(?:\.([0-9]+)(?:\.([0-9]+))?)?)?(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/;

const ALLOWED_REGISTRY_KEYS = new Set([
  "$schema",
  "format",
  "id",
  "sdkVersion",
  "githubRepo",
  "cnbRepo",
  "requireSignature",
  "indexReleaseTag",
  "title",
  "description",
  "mirrors",
  "inlineVersionLimit",
  "abuseReportUrl",
  "autoupdate",
  "metadata",
]);

const ALLOWED_MOD_KEYS = new Set([
  "$schema",
  "id",
  "category",
  "labels",
  "keywords",
  "sortValues",
  "isDefaultEnabled",
  "autoupdate",
  "versions",
]);

const ALLOWED_VERSION_KEYS = new Set([
  "version",
  "sourceUrl",
  "sha256",
  "publishedAt",
  "channels",
  "provenance",
]);

const ALLOWED_AUTOUPDATE_KEYS = new Set([
  "provider",
  "repo",
  "assetPattern",
  "workflow",
  "channel",
  "includePrerelease",
]);

const ALLOWED_PROVENANCE_KEYS = new Set([
  "type",
  "repository",
  "commit",
  "workflow",
  "verifiedAt",
]);

const ALLOWED_REVOCATIONS_ROOT_KEYS = new Set([
  "$schema",
  "format",
  "id",
  "revocations",
]);

const ALLOWED_REVOCATION_ENTRY_KEYS = new Set([
  "id",
  "modId",
  "versions",
  "sha256",
  "severity",
  "action",
  "revokedAt",
  "reason",
  "advisoryUrl",
]);

function parseArgs(argv) {
  const options = {
    repoRoot: process.cwd(),
    outputDir: "dist",
    cacheDir: ".cache/packages",
    privateKeyPath: null,
    summaryPath: null,
    verifyProvenance: false,
    formatOverride: null,
    inlineVersionLimitOverride: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--repo-root":
        options.repoRoot = argv[++i];
        break;
      case "--output":
        options.outputDir = argv[++i];
        break;
      case "--cache":
        options.cacheDir = argv[++i];
        break;
      case "--private-key":
        options.privateKeyPath = argv[++i] || null;
        break;
      case "--summary":
        options.summaryPath = argv[++i] || null;
        break;
      case "--verify-provenance":
        options.verifyProvenance = true;
        break;
      case "--format": {
        const raw = Number(argv[++i]);
        if (raw !== 1 && raw !== 2) {
          throw new Error(`Invalid --format value '${raw}'; expected 1 or 2.`);
        }
        options.formatOverride = raw;
        break;
      }
      case "--inline-version-limit": {
        const raw = Number(argv[++i]);
        if (!Number.isSafeInteger(raw) || raw < 0) {
          throw new Error(`Invalid --inline-version-limit value '${raw}'; expected a non-negative integer.`);
        }
        options.inlineVersionLimitOverride = raw;
        break;
      }
      default:
        throw new Error(`Unknown argument '${arg}'.`);
    }
  }

  options.repoRoot = path.resolve(options.repoRoot);
  options.outputDir = path.resolve(options.repoRoot, options.outputDir);
  options.cacheDir = path.resolve(options.repoRoot, options.cacheDir);
  if (options.privateKeyPath) {
    options.privateKeyPath = path.resolve(options.privateKeyPath);
  }
  if (options.summaryPath) {
    options.summaryPath = path.resolve(options.repoRoot, options.summaryPath);
  }

  return options;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(obj, allowedKeys, label) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`${label} contains unsupported property '${key}'.`);
    }
  }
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

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} does not exist: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function compareOrdinal(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Parses and normalizes a version string using Everywhere's `SemanticVersion` rules
 * (`1..4` non-negative 32-bit components, optional `-prerelease`, optional `+metadata`).
 * Rejects any path separators, traversal tokens, whitespace, or malformed components before I/O.
 */
export function parseAndNormalizeSemanticVersion(rawVersion, contextLabel = "version") {
  if (typeof rawVersion !== "string" || rawVersion.length === 0) {
    throw new Error(`${contextLabel} must be a non-empty string.`);
  }
  if (/[\s/\\]/.test(rawVersion) || rawVersion.includes("..")) {
    throw new Error(`${contextLabel} '${rawVersion}' contains disallowed path or whitespace characters.`);
  }

  const match = SEMANTIC_VERSION_PATTERN.exec(rawVersion);
  if (!match) {
    throw new Error(`${contextLabel} '${rawVersion}' is not a valid Everywhere SemanticVersion.`);
  }

  const numbers = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const part = match[i + 1];
    if (part !== undefined) {
      const parsed = Number(part);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > INT32_MAX) {
        throw new Error(`${contextLabel} '${rawVersion}' has out-of-range numeric component '${part}'.`);
      }
      numbers[i] = parsed;
    }
  }

  const [major, minor, build, revision] = numbers;
  const baseNumbers = revision !== 0 ? `${major}.${minor}.${build}.${revision}` : `${major}.${minor}.${build}`;

  const suffix = match[5];
  if (!suffix) {
    return baseNumbers;
  }

  const normalizedLabels = suffix.split(".").map((label) => {
    if (/^[0-9]+$/.test(label)) {
      const trimmed = label.replace(/^0+/, "");
      return trimmed.length > 0 ? trimmed : "0";
    }
    return label.toLowerCase();
  });

  return `${baseNumbers}-${normalizedLabels.join(".")}`;
}

function validateReleaseTag(tag, contextLabel) {
  if (typeof tag !== "string" || !TAG_PATTERN.test(tag) || tag === "." || tag === ".." || tag.includes("..")) {
    throw new Error(`${contextLabel} has invalid release tag '${tag}'.`);
  }
}

function validateLocalizedMap(map, label) {
  if (!isPlainObject(map) || Object.keys(map).length === 0) {
    throw new Error(`${label} must be a non-empty localization object.`);
  }
  const seenLower = new Set();
  for (const [lang, value] of Object.entries(map)) {
    if (!LANGUAGE_TAG_PATTERN.test(lang)) {
      throw new Error(`${label} contains invalid BCP-47 language tag '${lang}'.`);
    }
    const lower = lang.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`${label} contains duplicate language tag differing only by case: '${lang}'.`);
    }
    seenLower.add(lower);
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`${label}.${lang} must be a non-empty string.`);
    }
  }
}

function validateSourceUrl(rawUrl, contextLabel, allowLocalhostHttp) {
  if (typeof rawUrl !== "string") {
    throw new Error(`${contextLabel} URL must be a string.`);
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${contextLabel} has invalid URL '${rawUrl}'.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`${contextLabel} URL must not contain credentials.`);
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

  throw new Error(`${contextLabel} URL must use HTTPS (got '${parsed.protocol}'): ${rawUrl}`);
}

function hasReservedBrandNamespace(modId) {
  if (modId.includes("sylinko")) {
    return true;
  }

  return (
    modId === "everywhere"
    || modId.startsWith("everywhere.")
    || modId.startsWith("everywhere-")
    || modId.startsWith("everywhere_")
  );
}

function validateRegistryConfig(registry, allowLocalhostHttp) {
  if (!isPlainObject(registry)) {
    throw new Error("registry.json must be a JSON object.");
  }
  assertAllowedKeys(registry, ALLOWED_REGISTRY_KEYS, "registry.json");

  if (registry.format !== 1 && registry.format !== 2) {
    throw new Error(`Unsupported registry.json format '${registry.format}'; expected 1 or 2.`);
  }
  if (
    registry.inlineVersionLimit !== undefined
    && (!Number.isSafeInteger(registry.inlineVersionLimit) || registry.inlineVersionLimit < 0)
  ) {
    throw new Error("registry.json inlineVersionLimit must be a non-negative integer.");
  }
  if (registry.abuseReportUrl !== undefined) {
    validateSourceUrl(registry.abuseReportUrl, "registry.json abuseReportUrl", allowLocalhostHttp);
  }
  if (typeof registry.id !== "string" || !IDENTIFIER_PATTERN.test(registry.id)) {
    throw new Error(`Invalid registry id '${registry.id}'.`);
  }
  validateSdkVersion(registry.sdkVersion, "registry.json sdkVersion");
  if (typeof registry.githubRepo !== "string" || !REPO_SLUG_PATTERN.test(registry.githubRepo)) {
    throw new Error(`registry.json has invalid githubRepo '${registry.githubRepo}'.`);
  }
  if (
    registry.cnbRepo !== undefined
    && registry.cnbRepo !== null
    && registry.cnbRepo !== ""
    && (typeof registry.cnbRepo !== "string" || !REPO_SLUG_PATTERN.test(registry.cnbRepo))
  ) {
    throw new Error(`registry.json has invalid cnbRepo '${registry.cnbRepo}'.`);
  }
  if (registry.requireSignature !== undefined && typeof registry.requireSignature !== "boolean") {
    throw new Error("registry.json requireSignature must be a boolean when specified.");
  }
  validateReleaseTag(registry.indexReleaseTag, "registry.indexReleaseTag");

  validateLocalizedMap(registry.title, "registry.title");
  validateLocalizedMap(registry.description, "registry.description");

  if (registry.mirrors !== undefined) {
    if (!Array.isArray(registry.mirrors)) {
      throw new Error("registry.mirrors must be an array.");
    }
    for (const mirror of registry.mirrors) {
      validateSourceUrl(mirror, "registry.mirrors[]", allowLocalhostHttp);
    }
  }

  if (registry.autoupdate !== undefined) {
    if (!isPlainObject(registry.autoupdate)) {
      throw new Error("registry.json autoupdate must be an object.");
    }
    assertAllowedKeys(registry.autoupdate, new Set(["cooldownMinutes", "maxRetainedVersions"]), "registry.json autoupdate");
    if (
      registry.autoupdate.cooldownMinutes !== undefined
      && (!Number.isSafeInteger(registry.autoupdate.cooldownMinutes) || registry.autoupdate.cooldownMinutes < 0)
    ) {
      throw new Error("registry.json autoupdate.cooldownMinutes must be a non-negative integer.");
    }
    if (
      registry.autoupdate.maxRetainedVersions !== undefined
      && (!Number.isSafeInteger(registry.autoupdate.maxRetainedVersions) || registry.autoupdate.maxRetainedVersions < 1)
    ) {
      throw new Error("registry.json autoupdate.maxRetainedVersions must be a positive integer.");
    }
  }

  if (!isPlainObject(registry.metadata)) {
    throw new Error("registry.metadata must be an object.");
  }
  assertAllowedKeys(registry.metadata, new Set(["categories", "labels", "sortKeys"]), "registry.metadata");

  for (const section of ["categories", "labels", "sortKeys"]) {
    if (!isPlainObject(registry.metadata[section])) {
      throw new Error(`registry.metadata.${section} must be an object.`);
    }
  }

  for (const [catId, decl] of Object.entries(registry.metadata.categories)) {
    if (!isPlainObject(decl)) {
      throw new Error(`registry.metadata.categories.${catId} must be an object.`);
    }
    assertAllowedKeys(decl, new Set(["title"]), `registry.metadata.categories.${catId}`);
    validateLocalizedMap(decl.title, `registry.metadata.categories.${catId}.title`);
  }
  for (const [labelId, decl] of Object.entries(registry.metadata.labels)) {
    if (!isPlainObject(decl)) {
      throw new Error(`registry.metadata.labels.${labelId} must be an object.`);
    }
    assertAllowedKeys(decl, new Set(["title"]), `registry.metadata.labels.${labelId}`);
    validateLocalizedMap(decl.title, `registry.metadata.labels.${labelId}.title`);
  }
  for (const [sortId, decl] of Object.entries(registry.metadata.sortKeys)) {
    if (!isPlainObject(decl)) {
      throw new Error(`registry.metadata.sortKeys.${sortId} must be an object.`);
    }
    assertAllowedKeys(decl, new Set(["title", "order"]), `registry.metadata.sortKeys.${sortId}`);
    validateLocalizedMap(decl.title, `registry.metadata.sortKeys.${sortId}.title`);
    if (decl.order !== undefined && decl.order !== "asc" && decl.order !== "desc") {
      throw new Error(`registry.metadata.sortKeys.${sortId}.order must be 'asc' or 'desc'.`);
    }
  }
}

function validateModAutoupdate(autoupdate, label) {
  if (!isPlainObject(autoupdate)) {
    throw new Error(`${label} autoupdate must be an object.`);
  }
  assertAllowedKeys(autoupdate, ALLOWED_AUTOUPDATE_KEYS, `${label} autoupdate`);

  if (autoupdate.provider !== "github-release") {
    throw new Error(`${label} autoupdate.provider must be 'github-release'.`);
  }
  if (typeof autoupdate.repo !== "string" || !REPO_SLUG_PATTERN.test(autoupdate.repo)) {
    throw new Error(`${label} autoupdate.repo '${autoupdate.repo}' must be a valid '<owner>/<repo>' slug.`);
  }
  if (typeof autoupdate.assetPattern !== "string" || autoupdate.assetPattern.trim().length === 0) {
    throw new Error(`${label} autoupdate.assetPattern must be a non-empty regex string.`);
  }
  try {
    // Validate regex compiles cleanly before running autoupdate.
    new RegExp(autoupdate.assetPattern);
  } catch (error) {
    throw new Error(`${label} autoupdate.assetPattern is not a valid RegExp: ${error.message}`);
  }
  if (
    autoupdate.workflow !== undefined
    && (typeof autoupdate.workflow !== "string" || !WORKFLOW_PATH_PATTERN.test(autoupdate.workflow))
  ) {
    throw new Error(`${label} autoupdate.workflow '${autoupdate.workflow}' must match '.github/workflows/<name>.yml|yaml'.`);
  }
  if (autoupdate.channel !== undefined && (typeof autoupdate.channel !== "string" || autoupdate.channel.trim().length === 0)) {
    throw new Error(`${label} autoupdate.channel must be a non-empty string.`);
  }
  if (autoupdate.includePrerelease !== undefined && typeof autoupdate.includePrerelease !== "boolean") {
    throw new Error(`${label} autoupdate.includePrerelease must be a boolean.`);
  }
}

function validateVersionProvenance(provenance, versionEntry, autoupdateConfig, label) {
  if (!isPlainObject(provenance)) {
    throw new Error(`${label} provenance must be an object.`);
  }
  assertAllowedKeys(provenance, ALLOWED_PROVENANCE_KEYS, `${label} provenance`);

  if (provenance.type !== "github-attestation-slsa-v1") {
    throw new Error(`${label} provenance.type must be 'github-attestation-slsa-v1'.`);
  }
  if (typeof provenance.repository !== "string" || !REPO_SLUG_PATTERN.test(provenance.repository)) {
    throw new Error(`${label} provenance.repository '${provenance.repository}' must be '<owner>/<repo>'.`);
  }
  if (typeof provenance.commit !== "string" || !GIT_SHA_PATTERN.test(provenance.commit)) {
    throw new Error(`${label} provenance.commit must be a 40-character lowercase hex SHA.`);
  }
  if (typeof provenance.workflow !== "string" || provenance.workflow.trim().length === 0) {
    throw new Error(`${label} provenance.workflow must be a non-empty string.`);
  }
  if (!Number.isSafeInteger(provenance.verifiedAt) || provenance.verifiedAt < 0) {
    throw new Error(`${label} provenance.verifiedAt must be a non-negative integer.`);
  }

  const sourceRepo = extractGitHubRepoFromSourceUrl(versionEntry.sourceUrl);
  if (sourceRepo && sourceRepo.toLowerCase() !== provenance.repository.toLowerCase()) {
    throw new Error(
      `${label} provenance.repository '${provenance.repository}' does not match sourceUrl repository '${sourceRepo}'.`,
    );
  }

  if (autoupdateConfig?.workflow) {
    const normalizedDeclared = normalizeWorkflowPath(provenance.workflow, provenance.repository);
    if (normalizedDeclared !== autoupdateConfig.workflow) {
      throw new Error(
        `${label} provenance.workflow '${provenance.workflow}' does not match autoupdate.workflow '${autoupdateConfig.workflow}'.`,
      );
    }
  }
}

/**
 * Loads and validates `revocations.json` at the repository root (if present).
 */
export function loadAndValidateRevocations(repoRoot, registry, allowLocalhostHttp = false) {
  const revocationsPath = path.join(repoRoot, "revocations.json");
  if (!fs.existsSync(revocationsPath)) {
    return [];
  }

  const doc = readJsonFile(revocationsPath, "revocations.json");
  if (!isPlainObject(doc)) {
    throw new Error("revocations.json must be a JSON object.");
  }
  assertAllowedKeys(doc, ALLOWED_REVOCATIONS_ROOT_KEYS, "revocations.json");

  if (doc.format !== 1) {
    throw new Error(`Unsupported revocations.json format '${doc.format}'; expected 1.`);
  }
  if (doc.id !== registry.id) {
    throw new Error(`revocations.json id '${doc.id}' does not match registry.json id '${registry.id}'.`);
  }
  if (!Array.isArray(doc.revocations)) {
    throw new Error("revocations.json revocations must be an array.");
  }

  const seenIds = new Set();
  const validated = [];

  for (const entry of doc.revocations) {
    if (!isPlainObject(entry)) {
      throw new Error("revocations.json entries must be objects.");
    }
    assertAllowedKeys(entry, ALLOWED_REVOCATION_ENTRY_KEYS, `revocations.json entry '${entry.id ?? "(unknown)"}'`);

    if (typeof entry.id !== "string" || !REVOCATION_ID_PATTERN.test(entry.id)) {
      throw new Error(`revocations.json entry has invalid id '${entry.id}'.`);
    }
    if (seenIds.has(entry.id)) {
      throw new Error(`revocations.json contains duplicate revocation id '${entry.id}'.`);
    }
    seenIds.add(entry.id);

    const entryLabel = `revocations.json[${entry.id}]`;

    if (entry.modId !== undefined && (typeof entry.modId !== "string" || !IDENTIFIER_PATTERN.test(entry.modId))) {
      throw new Error(`${entryLabel} has invalid modId '${entry.modId}'.`);
    }

    let normalizedVersions;
    if (entry.versions !== undefined) {
      if (!Array.isArray(entry.versions)) {
        throw new Error(`${entryLabel}.versions must be an array.`);
      }
      const seenVersions = new Set();
      normalizedVersions = [];
      for (const rawVer of entry.versions) {
        const normalized = parseAndNormalizeSemanticVersion(rawVer, `${entryLabel}.versions`);
        if (seenVersions.has(normalized)) {
          throw new Error(`${entryLabel}.versions contains duplicate or equivalent version '${rawVer}'.`);
        }
        seenVersions.add(normalized);
        normalizedVersions.push(normalized);
      }
    }

    let normalizedSha256;
    if (entry.sha256 !== undefined) {
      if (!Array.isArray(entry.sha256)) {
        throw new Error(`${entryLabel}.sha256 must be an array.`);
      }
      const seenHashes = new Set();
      normalizedSha256 = [];
      for (const digest of entry.sha256) {
        if (typeof digest !== "string" || !SHA256_PATTERN.test(digest)) {
          throw new Error(`${entryLabel}.sha256 contains invalid 64-hex digest '${digest}'.`);
        }
        if (seenHashes.has(digest)) {
          throw new Error(`${entryLabel}.sha256 contains duplicate digest '${digest}'.`);
        }
        seenHashes.add(digest);
        normalizedSha256.push(digest);
      }
    }

    const hasModTarget = entry.modId !== undefined;
    const hasHashTarget = Boolean(normalizedSha256 && normalizedSha256.length > 0);
    if (!hasModTarget && !hasHashTarget) {
      throw new Error(`${entryLabel} must specify at least one of 'modId' or non-empty 'sha256'.`);
    }

    if (entry.severity !== "critical" && entry.severity !== "high" && entry.severity !== "moderate") {
      throw new Error(`${entryLabel}.severity must be 'critical', 'high', or 'moderate'.`);
    }
    if (entry.action !== "disable" && entry.action !== "warn") {
      throw new Error(`${entryLabel}.action must be 'disable' or 'warn'.`);
    }
    if (!Number.isSafeInteger(entry.revokedAt) || entry.revokedAt < 0) {
      throw new Error(`${entryLabel}.revokedAt must be a non-negative integer.`);
    }

    validateLocalizedMap(entry.reason, `${entryLabel}.reason`);

    if (entry.advisoryUrl !== undefined) {
      validateSourceUrl(entry.advisoryUrl, `${entryLabel}.advisoryUrl`, allowLocalhostHttp);
    }

    validated.push({
      id: entry.id,
      ...(entry.modId !== undefined ? { modId: entry.modId } : {}),
      ...(normalizedVersions !== undefined ? { versions: normalizedVersions } : {}),
      ...(normalizedSha256 !== undefined ? { sha256: normalizedSha256 } : {}),
      severity: entry.severity,
      action: entry.action,
      revokedAt: entry.revokedAt,
      reason: entry.reason,
      ...(entry.advisoryUrl !== undefined ? { advisoryUrl: entry.advisoryUrl } : {}),
    });
  }

  return validated;
}

/**
 * Finds the first revocation rule matching a given `(modId, normalizedVersion, sha256)` tuple.
 */
export function findMatchingRevocation(
  revocations,
  { modId = null, normalizedVersion = null, sha256 = null, actions = null } = {},
) {
  for (const entry of revocations ?? []) {
    if (actions && !actions.includes(entry.action)) {
      continue;
    }

    if (entry.modId !== undefined && entry.modId !== modId) {
      continue;
    }

    const hasHashTargets = Array.isArray(entry.sha256) && entry.sha256.length > 0;
    const hasVersionTargets = Array.isArray(entry.versions) && entry.versions.length > 0;

    if (hasHashTargets) {
      if (!sha256 || !entry.sha256.includes(sha256)) {
        continue;
      }
      if (hasVersionTargets && (!normalizedVersion || !entry.versions.includes(normalizedVersion))) {
        continue;
      }
      return entry;
    }

    // Without hash targets, entry.modId is guaranteed present by validation.
    if (hasVersionTargets) {
      if (normalizedVersion && entry.versions.includes(normalizedVersion)) {
        return entry;
      }
      continue;
    }

    return entry;
  }

  return null;
}

function loadAndValidateMods(repoRoot, registry, allowLocalhostHttp) {
  const modsDir = path.join(repoRoot, "mods");
  if (!fs.existsSync(modsDir)) {
    return [];
  }

  const categories = new Set(Object.keys(registry.metadata.categories));
  const labels = new Set(Object.keys(registry.metadata.labels));
  const sortKeys = new Set(Object.keys(registry.metadata.sortKeys));
  const seenGlobalTags = new Set();
  const indexTagLower = registry.indexReleaseTag.toLowerCase();

  const modFolders = fs
    .readdirSync(modsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const loaded = [];
  for (const folder of modFolders) {
    if (!IDENTIFIER_PATTERN.test(folder)) {
      throw new Error(`Mod folder 'mods/${folder}' does not match identifier rules.`);
    }

    const manifestPath = resolvePathInside(modsDir, folder, "mod.json");
    const mod = readJsonFile(manifestPath, `mods/${folder}/mod.json`);
    if (!isPlainObject(mod)) {
      throw new Error(`mods/${folder}/mod.json must be a JSON object.`);
    }
    assertAllowedKeys(mod, ALLOWED_MOD_KEYS, `mods/${folder}/mod.json`);

    if (mod.id !== folder) {
      throw new Error(`mods/${folder}/mod.json declares id '${mod.id}' which does not match folder name '${folder}'.`);
    }

    if (mod.category !== undefined) {
      if (typeof mod.category !== "string" || !categories.has(mod.category)) {
        throw new Error(`mods/${folder}/mod.json references undeclared category '${mod.category}'.`);
      }
    }

    if (mod.labels !== undefined) {
      if (!Array.isArray(mod.labels)) {
        throw new Error(`mods/${folder}/mod.json labels must be an array.`);
      }
      const seenLabels = new Set();
      for (const label of mod.labels) {
        if (typeof label !== "string" || !labels.has(label)) {
          throw new Error(`mods/${folder}/mod.json references undeclared label '${label}'.`);
        }
        if (seenLabels.has(label)) {
          throw new Error(`mods/${folder}/mod.json contains duplicate label '${label}'.`);
        }
        seenLabels.add(label);
      }
    }

    if (mod.keywords !== undefined) {
      if (!Array.isArray(mod.keywords)) {
        throw new Error(`mods/${folder}/mod.json keywords must be an array.`);
      }
      for (const kw of mod.keywords) {
        if (typeof kw !== "string" || kw.trim().length === 0) {
          throw new Error(`mods/${folder}/mod.json keywords must contain only non-empty strings.`);
        }
      }
    }

    if (mod.sortValues !== undefined) {
      if (!isPlainObject(mod.sortValues)) {
        throw new Error(`mods/${folder}/mod.json sortValues must be an object.`);
      }
      for (const [sortKey, metric] of Object.entries(mod.sortValues)) {
        if (!sortKeys.has(sortKey)) {
          throw new Error(`mods/${folder}/mod.json references undeclared sortValue '${sortKey}'.`);
        }
        if (metric !== null && (typeof metric !== "number" || !Number.isFinite(metric))) {
          throw new Error(`mods/${folder}/mod.json sortValues.${sortKey} must be a finite number or null.`);
        }
      }
    }

    if (mod.isDefaultEnabled !== undefined && typeof mod.isDefaultEnabled !== "boolean") {
      throw new Error(`mods/${folder}/mod.json isDefaultEnabled must be a boolean.`);
    }

    if (mod.autoupdate !== undefined) {
      validateModAutoupdate(mod.autoupdate, `mods/${folder}/mod.json`);
    }

    if (!Array.isArray(mod.versions) || mod.versions.length === 0) {
      throw new Error(`mods/${folder}/mod.json must declare at least one version.`);
    }

    const seenNormalizedVersions = new Set();
    const seenChannels = new Set();
    const normalizedVersions = [];

    for (const ver of mod.versions) {
      if (!isPlainObject(ver)) {
        throw new Error(`mods/${folder}/mod.json versions entries must be objects.`);
      }
      assertAllowedKeys(ver, ALLOWED_VERSION_KEYS, `mods/${folder}/mod.json version entry`);

      const normalizedVersion = parseAndNormalizeSemanticVersion(ver.version, `mods/${folder} version`);
      if (seenNormalizedVersions.has(normalizedVersion)) {
        throw new Error(`mods/${folder}/mod.json contains duplicate or equivalent version '${ver.version}' (normalized: '${normalizedVersion}').`);
      }
      seenNormalizedVersions.add(normalizedVersion);

      validateSourceUrl(ver.sourceUrl, `mods/${folder}@${ver.version}`, allowLocalhostHttp);
      if (typeof ver.sha256 !== "string" || !SHA256_PATTERN.test(ver.sha256)) {
        throw new Error(`mods/${folder}@${ver.version} must specify a 64-character lowercase hex sha256.`);
      }

      if (ver.publishedAt !== undefined && (!Number.isSafeInteger(ver.publishedAt) || ver.publishedAt < 0)) {
        throw new Error(`mods/${folder}@${ver.version} publishedAt must be a non-negative integer.`);
      }

      if (ver.channels !== undefined) {
        if (!Array.isArray(ver.channels)) {
          throw new Error(`mods/${folder}@${ver.version} channels must be an array.`);
        }
        for (const ch of ver.channels) {
          if (typeof ch !== "string" || ch.trim().length === 0) {
            throw new Error(`mods/${folder}@${ver.version} channels must contain non-empty strings.`);
          }
          if (seenChannels.has(ch)) {
            throw new Error(`mods/${folder}/mod.json assigns channel '${ch}' to multiple versions.`);
          }
          seenChannels.add(ch);
        }
      }

      if (ver.provenance !== undefined) {
        validateVersionProvenance(ver.provenance, ver, mod.autoupdate, `mods/${folder}@${ver.version}`);
      }

      // Official registry always derives immutable release tags deterministically.
      const releaseTag = `${mod.id}-${normalizedVersion}`;
      validateReleaseTag(releaseTag, `mods/${folder}@${normalizedVersion}`);
      const tagLower = releaseTag.toLowerCase();
      if (tagLower === indexTagLower) {
        throw new Error(`Derived release tag '${releaseTag}' conflicts with rolling indexReleaseTag '${registry.indexReleaseTag}'.`);
      }
      if (seenGlobalTags.has(tagLower)) {
        throw new Error(`Duplicate release tag '${releaseTag}' across registry mods.`);
      }
      seenGlobalTags.add(tagLower);

      normalizedVersions.push({
        ...ver,
        normalizedVersion,
        releaseTag,
      });
    }

    loaded.push({
      mod: {
        ...mod,
        versions: normalizedVersions,
      },
      isReservedNamespace: hasReservedBrandNamespace(mod.id),
    });
  }

  return loaded;
}

function sha256Hex(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

async function tryDownloadVerified(
  url,
  destinationPath,
  expectedSha256,
  { tolerateNotFound = false, timeoutMs = 120_000, fetchImpl = fetch } = {},
) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (tolerateNotFound && response.status === 404) {
    await response.body?.cancel?.().catch(() => {});
    return false;
  }

  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`Download failed (${response.status} ${response.statusText}) for ${url}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  const actualSha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  if (actualSha256 !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actualSha256}.`);
  }

  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  const tempPath = `${destinationPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, buffer);
    fs.renameSync(tempPath, destinationPath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return true;
}

async function resolvePackageArchive({ modId, versionSpec, registry, cacheDir, allowLocalhostHttp = false, fetchImpl = fetch }) {
  const tag = versionSpec.releaseTag;
  const normalizedVersion = versionSpec.normalizedVersion;
  const archiveName = `${modId}-${normalizedVersion}.zip`;
  const cachedPath = resolvePathInside(cacheDir, modId, normalizedVersion, archiveName);

  if (fs.existsSync(cachedPath)) {
    const cachedDigest = sha256Hex(cachedPath);
    if (cachedDigest === versionSpec.sha256) {
      return { path: cachedPath, tag, normalizedVersion, archiveName, source: "cache" };
    }
    fs.rmSync(cachedPath, { force: true });
  }

  // Fallback to self-hosted GitHub Release first so already-published historical versions
  // survive upstream author repo deletions or force-pushes.
  if (registry.githubRepo && !allowLocalhostHttp) {
    const mirrorUrl = `https://github.com/${registry.githubRepo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(archiveName)}`;
    try {
      const ok = await tryDownloadVerified(mirrorUrl, cachedPath, versionSpec.sha256, {
        tolerateNotFound: true,
        timeoutMs: 15_000,
        fetchImpl,
      });
      if (ok) {
        return { path: cachedPath, tag, normalizedVersion, archiveName, source: "registry-release" };
      }
    } catch {
      // Fall through to upstream sourceUrl on transient mirror errors or re-seeded assets.
    }
  }

  await tryDownloadVerified(versionSpec.sourceUrl, cachedPath, versionSpec.sha256, {
    tolerateNotFound: false,
    fetchImpl,
  });
  return { path: cachedPath, tag, normalizedVersion, archiveName, source: "upstream" };
}

function guessContentType(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case ".zip":
      return "application/zip";
    case ".json":
      return "application/json";
    case ".md":
      return "text/markdown; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    default:
      return "text/plain; charset=utf-8";
  }
}

function loadVersionCatalogsByModId({ builtIndex, siteDir }) {
  const releaseAssetsRoot = path.join(siteDir, "release-assets");
  const catalogsByModId = new Map();

  for (const modEntry of builtIndex.mods ?? []) {
    if (modEntry.versionsUrl) {
      const refMatch = /^\.\.\/([^/]+)\/([^/]+)$/.exec(modEntry.versionsUrl);
      if (!refMatch) {
        throw new Error(`Unexpected relative versionsUrl '${modEntry.versionsUrl}' for '${modEntry.id}'.`);
      }

      const shardTag = decodeURIComponent(refMatch[1]);
      const shardFileName = decodeURIComponent(refMatch[2]);
      if (shardTag !== modEntry.id) {
        throw new Error(
          `Cold version shard tag '${shardTag}' does not match mod ID '${modEntry.id}' in versionsUrl '${modEntry.versionsUrl}'.`,
        );
      }

      const shardPath = resolvePathInside(releaseAssetsRoot, shardTag, shardFileName);
      if (!fs.existsSync(shardPath)) {
        throw new Error(`Expected cold version shard does not exist: ${shardPath}`);
      }

      if (typeof modEntry.versionsSha256 !== "string" || !SHA256_PATTERN.test(modEntry.versionsSha256)) {
        throw new Error(`Mod '${modEntry.id}' with versionsUrl is missing valid versionsSha256.`);
      }

      const actualShardSha = sha256Hex(shardPath);
      if (actualShardSha !== modEntry.versionsSha256) {
        throw new Error(
          `Cold version shard SHA-256 mismatch for '${modEntry.id}': expected ${modEntry.versionsSha256}, got ${actualShardSha}.`,
        );
      }

      const shardDoc = readJsonFile(shardPath, `cold version shard for '${modEntry.id}'`);
      if (shardDoc.modId !== modEntry.id || !Array.isArray(shardDoc.versions)) {
        throw new Error(`Cold version shard '${shardFileName}' has invalid structure for '${modEntry.id}'.`);
      }

      catalogsByModId.set(modEntry.id, {
        versions: shardDoc.versions,
        shardRelease: {
          tag: shardTag,
          modId: modEntry.id,
          assets: [describeJsonAsset(shardFileName, shardPath)],
          prunePrefixes: ["versions."],
        },
      });
    } else {
      catalogsByModId.set(modEntry.id, {
        versions: modEntry.versions ?? [],
        shardRelease: null,
      });
    }
  }

  return catalogsByModId;
}

function describeJsonAsset(fileName, filePath) {
  return {
    name: fileName,
    path: filePath,
    size: fs.statSync(filePath).size,
    sha256: sha256Hex(filePath),
    contentType: "application/json",
  };
}

function collectPublishPlan({ registry, effectiveFormat, builtIndex, catalogsByModId, siteDir, resolvedArchives, companionAssets }) {
  const archiveMap = new Map();
  for (const item of resolvedArchives) {
    archiveMap.set(`${item.modId}@${item.normalizedVersion}`, item);
  }

  const releaseAssetsRoot = path.join(siteDir, "release-assets");
  const versionReleases = [];
  const releaseByTag = new Map();
  const metadataReleases = [];
  const indexTagLower = (registry.indexReleaseTag || "index").toLowerCase();

  for (const modEntry of builtIndex.mods ?? []) {
    const catalogInfo = catalogsByModId.get(modEntry.id) ?? { versions: modEntry.versions ?? [], shardRelease: null };
    for (const verEntry of catalogInfo.versions) {
      const normalized = parseAndNormalizeSemanticVersion(verEntry.version, `${modEntry.id} index version`);
      const resolved = archiveMap.get(`${modEntry.id}@${normalized}`);
      if (!resolved) {
        throw new Error(`Internal error: missing resolved archive mapping for ${modEntry.id}@${verEntry.version}.`);
      }

      const tag = resolved.tag;
      const assets = [];
      const seenAssetNames = new Set();

      const addAsset = (filePath, assetName) => {
        if (seenAssetNames.has(assetName)) return;
        if (!fs.existsSync(filePath)) {
          throw new Error(`Expected release asset does not exist: ${filePath}`);
        }
        seenAssetNames.add(assetName);
        const stat = fs.statSync(filePath);
        assets.push({
          name: assetName,
          path: filePath,
          size: stat.size,
          sha256: sha256Hex(filePath),
          contentType: guessContentType(assetName),
        });
      };

      addAsset(resolved.path, resolved.archiveName);

      const docRefs = [
        ...Object.values(verEntry.readme ?? {}),
        ...(verEntry.licenseUrl ? [verEntry.licenseUrl] : []),
        ...(verEntry.thirdPartyLicenseUrls ?? []),
      ];

      for (const ref of docRefs) {
        const expectedPrefix = `../${encodeURIComponent(tag)}/`;
        if (!ref.startsWith(expectedPrefix)) {
          throw new Error(`Unexpected relative doc ref '${ref}' for tag '${tag}'.`);
        }
        const assetName = decodeURIComponent(ref.slice(expectedPrefix.length));
        const extractedPath = resolvePathInside(releaseAssetsRoot, tag, assetName);
        addAsset(extractedPath, assetName);
      }

      const releaseRecord = {
        tag,
        modId: modEntry.id,
        version: verEntry.version,
        normalizedVersion: normalized,
        hasProvenance: Boolean(resolved.provenance),
        assets,
        _addAsset: addAsset,
      };
      versionReleases.push(releaseRecord);
      releaseByTag.set(tag.toLowerCase(), releaseRecord);
    }

    if (typeof modEntry.icon === "string" && !modEntry.icon.startsWith("data:") && !/^https?:\/\//i.test(modEntry.icon)) {
      const iconMatch = /^\.\.\/([^/]+)\/([^/]+)$/.exec(modEntry.icon);
      if (!iconMatch) {
        throw new Error(`Unexpected relative icon ref '${modEntry.icon}' for '${modEntry.id}'.`);
      }
      const iconTag = decodeURIComponent(iconMatch[1]);
      const iconAssetName = decodeURIComponent(iconMatch[2]);
      const targetRelease = releaseByTag.get(iconTag.toLowerCase());
      if (!targetRelease) {
        throw new Error(`Icon '${modEntry.icon}' for '${modEntry.id}' references unknown release tag '${iconTag}'.`);
      }
      const iconPath = resolvePathInside(releaseAssetsRoot, iconTag, iconAssetName);
      targetRelease._addAsset(iconPath, iconAssetName);
    }

    if (catalogInfo.shardRelease) {
      const shardTagLower = catalogInfo.shardRelease.tag.toLowerCase();
      if (shardTagLower === indexTagLower || releaseByTag.has(shardTagLower)) {
        throw new Error(`Per-mod metadata tag '${catalogInfo.shardRelease.tag}' collides with an index or version release tag.`);
      }
      metadataReleases.push(catalogInfo.shardRelease);
    }
  }

  for (const rel of versionReleases) {
    delete rel._addAsset;
  }

  const indexPath = path.join(siteDir, "index.json");
  return {
    format: 1,
    indexFormat: effectiveFormat,
    githubRepo: registry.githubRepo,
    cnbRepo: registry.cnbRepo || null,
    indexReleaseTag: registry.indexReleaseTag,
    index: describeJsonAsset("index.json", indexPath),
    companions: companionAssets,
    metadataReleases,
    releases: versionReleases,
  };
}

function writeSummary({ summaryPath, builtIndex, mods, publishPlan, revocations, provenanceEntries, signed }) {
  if (!summaryPath) return;

  const lines = [
    `## Everywhere Mod Registry Build (${signed ? "Signed" : "Unsigned Dry-Run"})`,
    "",
    `- **Index ID**: \`${builtIndex.id}\``,
    `- **Mods**: ${builtIndex.mods?.length ?? 0}`,
    `- **Version Releases**: ${publishPlan.releases.length}`,
    `- **Provenance Verified**: ${provenanceEntries.length} / ${publishPlan.releases.length}`,
    `- **Active Revocations**: ${revocations.length}`,
    `- **Mirrors**: ${(builtIndex.mirrors ?? []).map((m) => `\`${m}\``).join(", ") || "(none)"}`,
    "",
  ];

  const reserved = mods.filter((m) => m.isReservedNamespace).map((m) => m.mod.id);
  if (reserved.length > 0) {
    lines.push(
      `> [!IMPORTANT]`,
      `> Reserved brand namespace mods included: ${reserved.map((id) => `\`${id}\``).join(", ")}`,
      "",
    );
  }

  if (revocations.length > 0) {
    lines.push(
      `> [!WARNING]`,
      `> ${revocations.length} active revocation entry/entries in \`revocations.json\`:`,
      "",
      "| ID | Target | Action | Severity | Reason (en) |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const entry of revocations) {
      const targetParts = [];
      if (entry.modId) targetParts.push(`\`${entry.modId}\``);
      if (Array.isArray(entry.versions) && entry.versions.length > 0) {
        targetParts.push(`v${entry.versions.join(", ")}`);
      }
      if (Array.isArray(entry.sha256) && entry.sha256.length > 0) {
        targetParts.push(`${entry.sha256.length} sha256`);
      }
      const target = targetParts.join(" ") || "—";
      const reasonEn = String(entry.reason?.en ?? Object.values(entry.reason ?? {})[0] ?? "").replace(/\|/g, "\\|");
      lines.push(`| \`${entry.id}\` | ${target} | \`${entry.action}\` | \`${entry.severity}\` | ${reasonEn} |`);
    }
    lines.push("");
  }

  if (publishPlan.releases.length > 0) {
    lines.push(
      "| Mod | Version | Release Tag | Provenance | Assets |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const rel of publishPlan.releases) {
      const provBadge = rel.hasProvenance ? "SLSA" : "—";
      lines.push(`| \`${rel.modId}\` | \`${rel.version}\` | \`${rel.tag}\` | ${provBadge} | ${rel.assets.length} |`);
    }
    lines.push("");
  }

  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
  fs.appendFileSync(summaryPath, `${lines.join("\n")}\n`, "utf8");
}

function buildCompanionDocuments({ registry, builtIndex, catalogsByModId, mods, revocations, siteDir, privateKeyPem, expectedPublicKey }) {
  const generatedAt = typeof builtIndex.generatedAt === "number"
    ? builtIndex.generatedAt
    : Math.floor(Date.now() / 1000);

  const versionSpecMap = new Map();
  for (const { mod } of mods) {
    for (const versionSpec of mod.versions) {
      versionSpecMap.set(`${mod.id}@${versionSpec.normalizedVersion}`, versionSpec);
    }
  }

  const provenanceEntries = [];
  for (const modEntry of builtIndex.mods ?? []) {
    const versions = catalogsByModId.get(modEntry.id)?.versions ?? modEntry.versions ?? [];
    for (const verEntry of versions) {
      const normalized = parseAndNormalizeSemanticVersion(verEntry.version, `${modEntry.id} index version`);
      const spec = versionSpecMap.get(`${modEntry.id}@${normalized}`);
      if (spec?.provenance) {
        provenanceEntries.push({
          modId: modEntry.id,
          version: verEntry.version,
          sha256: verEntry.artifact.sha256,
          provenance: spec.provenance,
        });
      }
    }
  }

  provenanceEntries.sort((a, b) => compareOrdinal(a.modId, b.modId) || compareOrdinal(a.version, b.version));

  let revocationsDoc = {
    format: 1,
    id: registry.id,
    generatedAt,
    revocations,
  };
  let provenanceDoc = {
    format: 1,
    id: registry.id,
    generatedAt,
    entries: provenanceEntries,
  };

  if (privateKeyPem) {
    revocationsDoc = signCanonicalDocument(REVOCATIONS_SIGNING_DOMAIN, revocationsDoc, privateKeyPem);
    if (!verifyCanonicalDocument(REVOCATIONS_SIGNING_DOMAIN, revocationsDoc, expectedPublicKey)) {
      throw new Error("Self-verification failed for signed revocations.json.");
    }

    provenanceDoc = signCanonicalDocument(PROVENANCE_SIGNING_DOMAIN, provenanceDoc, privateKeyPem);
    if (!verifyCanonicalDocument(PROVENANCE_SIGNING_DOMAIN, provenanceDoc, expectedPublicKey)) {
      throw new Error("Self-verification failed for signed provenance.json.");
    }
  }

  const revocationsPath = path.join(siteDir, "revocations.json");
  const provenancePath = path.join(siteDir, "provenance.json");
  fs.writeFileSync(revocationsPath, `${JSON.stringify(revocationsDoc, null, 2)}\n`, "utf8");
  fs.writeFileSync(provenancePath, `${JSON.stringify(provenanceDoc, null, 2)}\n`, "utf8");

  return {
    provenanceEntries,
    companionAssets: [
      describeJsonAsset("revocations.json", revocationsPath),
      describeJsonAsset("provenance.json", provenancePath),
    ],
  };
}

export async function runBuildRegistry(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv);
  const allowLocalhostHttp = deps.allowLocalhostHttp ?? (process.env.EVERYWHERE_REGISTRY_ALLOW_LOCALHOST_HTTP === "1");
  const fetchImpl = deps.fetchImpl ?? fetch;
  const attestationVerifier = deps.attestationVerifier ?? verifyGitHubAttestation;
  const execFileSyncImpl = deps.execFileSyncImpl ?? execFileSync;

  const registryPath = path.join(options.repoRoot, "registry.json");
  const registry = readJsonFile(registryPath, "registry.json");
  validateRegistryConfig(registry, allowLocalhostHttp);

  const effectiveFormat = options.formatOverride ?? registry.format;
  const effectiveInlineVersionLimit = effectiveFormat >= 2
    ? (options.inlineVersionLimitOverride ?? registry.inlineVersionLimit ?? 1)
    : undefined;

  const revocations = loadAndValidateRevocations(options.repoRoot, registry, allowLocalhostHttp);
  const mods = loadAndValidateMods(options.repoRoot, registry, allowLocalhostHttp);

  // Enforce active disable revocations at build time so compromised packages can never be published.
  for (const { mod } of mods) {
    for (const versionSpec of mod.versions) {
      const hit = findMatchingRevocation(revocations, {
        modId: mod.id,
        normalizedVersion: versionSpec.normalizedVersion,
        sha256: versionSpec.sha256,
        actions: ["disable"],
      });
      if (hit) {
        throw new Error(
          `Mod '${mod.id}@${versionSpec.version}' (sha256:${versionSpec.sha256}) matches active revocation '${hit.id}'; remove it from mods/${mod.id}/mod.json before building.`,
        );
      }
    }
  }

  const sdkDllPath = await resolveSdkDllPath({
    repoRoot: options.repoRoot,
    sdkVersion: registry.sdkVersion,
    fetchImpl,
  });

  const resolvedArchives = [];
  const specPackages = [];

  for (const { mod } of mods) {
    for (const versionSpec of mod.versions) {
      const resolved = await resolvePackageArchive({
        modId: mod.id,
        versionSpec,
        registry,
        cacheDir: options.cacheDir,
        allowLocalhostHttp,
        fetchImpl,
      });

      if (options.verifyProvenance && versionSpec.provenance) {
        const result = attestationVerifier({
          filePath: resolved.path,
          repo: versionSpec.provenance.repository,
          workflow: versionSpec.provenance.workflow,
        });
        if (!result.ok) {
          throw new Error(
            `SLSA attestation verification failed for '${mod.id}@${versionSpec.version}': ${result.reason}`,
          );
        }

        const verified = result.provenance;
        const expectedWorkflow = normalizeWorkflowPath(versionSpec.provenance.workflow, versionSpec.provenance.repository);
        const actualWorkflow = normalizeWorkflowPath(verified.workflow, verified.repository);
        if (
          verified.repository.toLowerCase() !== versionSpec.provenance.repository.toLowerCase()
          || verified.commit !== versionSpec.provenance.commit
          || actualWorkflow !== expectedWorkflow
        ) {
          throw new Error(
            `Declared provenance for '${mod.id}@${versionSpec.version}' does not match verified attestation (${verified.repository}@${verified.commit} via ${actualWorkflow}).`,
          );
        }
      }

      resolvedArchives.push({
        modId: mod.id,
        version: versionSpec.version,
        provenance: versionSpec.provenance ?? null,
        ...resolved,
      });

      const pkgEntry = {
        path: resolved.path,
        ...(versionSpec.publishedAt !== undefined ? { publishedAt: versionSpec.publishedAt } : {}),
        releaseTag: versionSpec.releaseTag,
        ...(mod.category !== undefined ? { category: mod.category } : {}),
        labels: mod.labels ?? [],
        keywords: mod.keywords ?? [],
        sortValues: mod.sortValues ?? {},
        isDefaultEnabled: Boolean(mod.isDefaultEnabled),
        channels: versionSpec.channels ?? [],
        ...(effectiveFormat >= 2 && versionSpec.provenance ? { provenance: versionSpec.provenance } : {}),
      };
      specPackages.push(pkgEntry);
    }
  }

  let privateKeyPem = null;
  let expectedPublicKey = null;
  if (options.privateKeyPath) {
    if (!fs.existsSync(options.privateKeyPath)) {
      throw new Error(`Signing private key file does not exist: ${options.privateKeyPath}`);
    }
    privateKeyPem = fs.readFileSync(options.privateKeyPath, "utf8");
    expectedPublicKey = derivePublicKeyFromPem(privateKeyPem);
  }

  const siteDir = path.join(options.outputDir, "site");
  fs.rmSync(options.outputDir, { recursive: true, force: true });
  fs.mkdirSync(siteDir, { recursive: true });

  const generatedAt = Math.floor(Date.now() / 1000);
  const indexSpec = {
    format: effectiveFormat,
    id: registry.id,
    title: registry.title,
    description: registry.description,
    mirrors: registry.mirrors ?? [],
    ...(effectiveFormat >= 2
      ? {
          generatedAt,
          inlineVersionLimit: effectiveInlineVersionLimit,
          revocations: {
            url: "revocations.json",
            minGeneratedAt: generatedAt,
          },
          ...(registry.abuseReportUrl ? { abuseReportUrl: registry.abuseReportUrl } : {}),
        }
      : {}),
    metadata: {
      categories: registry.metadata.categories,
      labels: registry.metadata.labels,
      sortKeys: registry.metadata.sortKeys,
    },
    layout: "release",
    packages: specPackages,
  };

  const specPath = path.join(options.outputDir, "index-spec.json");
  const indexOutputPath = path.join(siteDir, "index.json");
  fs.writeFileSync(specPath, `${JSON.stringify(indexSpec, null, 2)}\n`, "utf8");

  const cliArgs = [sdkDllPath, "build-index", specPath, indexOutputPath];
  if (options.privateKeyPath) {
    cliArgs.push(options.privateKeyPath);
  }

  execFileSyncImpl("dotnet", cliArgs, { stdio: "inherit" });

  const builtIndex = readJsonFile(indexOutputPath, "generated index.json");
  if (options.privateKeyPath && (!builtIndex.publicKey || !builtIndex.signature)) {
    throw new Error("Signed build did not emit publicKey/signature in index.json.");
  }
  if (expectedPublicKey && builtIndex.publicKey !== expectedPublicKey) {
    throw new Error("Signed index.json publicKey does not match derived key from private key.");
  }

  const catalogsByModId = loadVersionCatalogsByModId({ builtIndex, siteDir });

  const { provenanceEntries, companionAssets } = buildCompanionDocuments({
    registry,
    builtIndex,
    catalogsByModId,
    mods,
    revocations,
    siteDir,
    privateKeyPem,
    expectedPublicKey,
  });

  const publishPlan = collectPublishPlan({
    registry,
    effectiveFormat,
    builtIndex,
    catalogsByModId,
    siteDir,
    resolvedArchives,
    companionAssets,
  });

  const planPath = path.join(options.outputDir, "publish-plan.json");
  fs.writeFileSync(planPath, `${JSON.stringify(publishPlan, null, 2)}\n`, "utf8");

  writeSummary({
    summaryPath: options.summaryPath,
    builtIndex,
    mods,
    publishPlan,
    revocations,
    provenanceEntries,
    signed: Boolean(options.privateKeyPath),
  });

  console.log(`Built ${publishPlan.releases.length} version release(s) -> ${indexOutputPath}`);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  runBuildRegistry().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
