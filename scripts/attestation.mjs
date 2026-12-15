import { execFileSync } from "node:child_process";

const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Extracts `<owner>/<repo>` from a standard GitHub Release download URL, or returns null.
 */
export function extractGitHubRepoFromSourceUrl(sourceUrl) {
  if (typeof sourceUrl !== "string") return null;

  let parsed;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") {
    return null;
  }

  const match = /^\/([^/]+)\/([^/]+)\/releases\/download\/[^/]+\/[^/]+$/.exec(parsed.pathname);
  if (!match) return null;

  const slug = `${match[1]}/${match[2]}`;
  return REPO_SLUG_PATTERN.test(slug) ? slug : null;
}

/**
 * Normalizes a workflow reference or URI (e.g. `https://github.com/owner/repo/.github/workflows/ci.yml@refs/tags/v1`)
 * into a repository-relative workflow path such as `.github/workflows/ci.yml`.
 */
export function normalizeWorkflowPath(rawPath, repo = null) {
  if (typeof rawPath !== "string") return "";

  let value = rawPath.trim();
  if (!value) return "";

  const atIndex = value.indexOf("@");
  if (atIndex !== -1) {
    value = value.slice(0, atIndex);
  }

  value = value.replace(/^https?:\/\/github\.com\//i, "");
  value = value.replace(/^\/+/, "");

  if (repo) {
    const prefix = `${repo.replace(/^\/+|\/+$/g, "")}/`;
    if (value.toLowerCase().startsWith(prefix.toLowerCase())) {
      value = value.slice(prefix.length);
    }
  } else {
    const wfMarker = "/.github/workflows/";
    const idx = value.indexOf(wfMarker);
    if (idx !== -1) {
      value = value.slice(idx + 1);
    }
  }

  return value.replace(/^\/+/, "");
}

function normalizeRepositorySlug(rawRepo, fallbackRepo) {
  if (typeof rawRepo === "string" && rawRepo.trim().length > 0) {
    const cleaned = rawRepo
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/^\/+|\/+$/g, "");
    if (REPO_SLUG_PATTERN.test(cleaned)) {
      return cleaned;
    }
  }
  return fallbackRepo ?? "";
}

function extractCommitSha(certificate, predicate) {
  const candidates = [
    certificate?.sourceRepositoryDigest,
    predicate?.invocation?.configSource?.digest?.sha1,
    predicate?.invocation?.configSource?.digest?.gitCommit,
  ];

  const resolvedDeps = predicate?.buildDefinition?.resolvedDependencies;
  if (Array.isArray(resolvedDeps)) {
    for (const dep of resolvedDeps) {
      if (dep?.digest?.gitCommit) {
        candidates.push(dep.digest.gitCommit);
      }
      if (dep?.digest?.sha1) {
        candidates.push(dep.digest.sha1);
      }
    }
  }

  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const normalized = candidate.trim().toLowerCase();
      if (GIT_SHA_PATTERN.test(normalized)) {
        return normalized;
      }
    }
  }

  return "";
}

/**
 * Parses JSON output from `gh attestation verify --format json` into a compact provenance object.
 */
export function parseGhAttestationVerifyOutput(stdout, fallbackRepo, { verifiedAt = Math.floor(Date.now() / 1000) } = {}) {
  const parsed = JSON.parse(stdout);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("gh attestation verify returned no attestation entries.");
  }

  const first = parsed[0];
  const verificationResult = first?.verificationResult ?? {};
  const certificate = verificationResult?.signature?.certificate ?? {};
  const statement = verificationResult?.statement ?? {};
  const predicate = statement?.predicate ?? {};

  const repository = normalizeRepositorySlug(
    certificate.sourceRepositoryURI
      || predicate?.buildDefinition?.externalParameters?.workflow?.repository
      || certificate.repository,
    fallbackRepo,
  );
  if (!REPO_SLUG_PATTERN.test(repository)) {
    throw new Error(`Unable to determine valid repository slug from attestation output (got '${repository}').`);
  }

  const commit = extractCommitSha(certificate, predicate);
  if (!GIT_SHA_PATTERN.test(commit)) {
    throw new Error("Attestation output did not include a valid 40-hex source commit SHA.");
  }

  const rawWorkflow =
    predicate?.buildDefinition?.externalParameters?.workflow?.path
    || certificate.buildSignerURI
    || certificate.workflowRef
    || certificate.subjectAlternativeName
    || "";
  const workflow = normalizeWorkflowPath(rawWorkflow, repository);
  if (!workflow) {
    throw new Error("Attestation output did not include a signer workflow path.");
  }

  return {
    type: "github-attestation-slsa-v1",
    repository,
    commit,
    workflow,
    verifiedAt,
  };
}

/**
 * Runs `gh attestation verify` on a downloaded archive to verify GitHub SLSA Build Provenance.
 */
export function verifyGitHubAttestation({
  filePath,
  repo,
  workflow = null,
  githubToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "",
  execFileSyncImpl = execFileSync,
  verifiedAt = Math.floor(Date.now() / 1000),
}) {
  if (!filePath || !repo) {
    return { ok: false, kind: "error", reason: "filePath and repo are required for attestation verification." };
  }

  const args = [
    "attestation",
    "verify",
    filePath,
    "--repo",
    repo,
    "--deny-self-hosted-runners",
    "--format",
    "json",
  ];

  if (workflow) {
    const normalizedWorkflow = normalizeWorkflowPath(workflow, repo);
    if (!normalizedWorkflow) {
      return { ok: false, kind: "error", reason: `Invalid signer workflow '${workflow}'.` };
    }
    args.push("--signer-workflow", `${repo}/${normalizedWorkflow}`);
  }

  const env = githubToken
    ? { ...process.env, GH_TOKEN: githubToken }
    : process.env;

  try {
    const stdout = execFileSyncImpl("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    const provenance = parseGhAttestationVerifyOutput(stdout, repo, { verifiedAt });
    return { ok: true, provenance };
  } catch (error) {
    const stderrText = Buffer.isBuffer(error?.stderr)
      ? error.stderr.toString("utf8")
      : (typeof error?.stderr === "string" ? error.stderr : "");
    const message = (stderrText || error?.message || "Unknown attestation verification error").trim();
    const isNotFound = /no attestations? found|no matching attestations?|HTTP 404|404 Not Found/i.test(message);

    return {
      ok: false,
      kind: isNotFound ? "not-found" : "error",
      reason: message,
    };
  }
}
