import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractGitHubRepoFromSourceUrl,
  normalizeWorkflowPath,
  parseGhAttestationVerifyOutput,
  verifyGitHubAttestation,
} from "../scripts/attestation.mjs";
import { compareSemanticVersions, runAutoupdate } from "../scripts/autoupdate.mjs";
import {
  findMatchingRevocation,
  loadAndValidateRevocations,
  runBuildRegistry,
} from "../scripts/build-registry.mjs";
import { runPublishRegistry } from "../scripts/publish-registry.mjs";
import {
  PROVENANCE_SIGNING_DOMAIN,
  REVOCATIONS_SIGNING_DOMAIN,
  canonicalizeJsonValue,
  createCanonicalSigningPayload,
  derivePublicKeyFromPem,
  signCanonicalDocument,
  verifyCanonicalDocument,
} from "../scripts/signing.mjs";

function makeTempDir(prefix = "everywhere-registry-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function generateP256KeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicKeyStr: `ecdsa-p256:${publicKey.export({ type: "spki", format: "der" }).toString("base64")}`,
  };
}

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function createBaseRegistryConfig(overrides = {}) {
  return {
    format: 1,
    id: "everywhere.test",
    sdkVersion: "1.0.0-beta.2",
    githubRepo: "Sylinko/everywhere-mod-registry",
    cnbRepo: "sylinko/everywhere-mod-registry",
    indexReleaseTag: "index",
    title: { en: "Test Registry" },
    description: { en: "Test Description" },
    mirrors: [],
    autoupdate: {
      cooldownMinutes: 60,
      maxRetainedVersions: 3,
    },
    metadata: {
      categories: { utilities: { title: { en: "Utilities" } } },
      labels: { featured: { title: { en: "Featured" } } },
      sortKeys: {},
    },
    ...overrides,
  };
}

test("signing: canonicalizes ordinally, preserves UTF-8, omits nulls, and verifies ECDSA P-256 signatures", () => {
  const { privateKeyPem, publicKeyStr } = generateP256KeyPair();
  assert.equal(derivePublicKeyFromPem(privateKeyPem), publicKeyStr);

  const canonicalOmitNulls = canonicalizeJsonValue({
    b: 1,
    a: "中文原因",
    omittedNull: null,
    omittedUndef: undefined,
    nested: { z: 2, y: null, x: 3 },
  }, { omitNulls: true });
  assert.deepEqual(Object.keys(canonicalOmitNulls), ["a", "b", "nested"]);
  assert.deepEqual(Object.keys(canonicalOmitNulls.nested), ["x", "z"]);

  const canonicalPreserveNulls = canonicalizeJsonValue({
    b: 1,
    keptNull: null,
    omittedUndef: undefined,
  });
  assert.deepEqual(Object.keys(canonicalPreserveNulls), ["b", "keptNull"]);
  assert.equal(canonicalPreserveNulls.keptNull, null);

  const payload = createCanonicalSigningPayload(REVOCATIONS_SIGNING_DOMAIN, {
    format: 1,
    id: "everywhere.test",
    reason: "中文原因",
    ignored: null,
    signature: "old-sig",
  }, { omitNulls: true });
  const payloadText = payload.toString("utf8");
  assert.ok(payloadText.startsWith("everywhere-mod-revocations-v1\n"));
  assert.ok(payloadText.includes('"reason":"中文原因"'));
  assert.ok(!payloadText.includes("ignored"));
  assert.ok(!payloadText.includes("old-sig"));

  const doc = {
    format: 1,
    id: "everywhere.test",
    generatedAt: 1797000000,
    revocations: [
      {
        id: "REV-1",
        modId: "acme.demo",
        severity: "critical",
        action: "disable",
        revokedAt: 1797000000,
        reason: { en: "Bad", "zh-Hans": "违规" },
      },
    ],
  };

  const signed = signCanonicalDocument(REVOCATIONS_SIGNING_DOMAIN, doc, privateKeyPem);
  assert.equal(signed.publicKey, publicKeyStr);
  assert.ok(signed.signature.startsWith("ecdsa-p256:"));
  assert.equal(verifyCanonicalDocument(REVOCATIONS_SIGNING_DOMAIN, signed, publicKeyStr), true);

  // Wrong domain fails
  assert.equal(verifyCanonicalDocument(PROVENANCE_SIGNING_DOMAIN, signed, publicKeyStr), false);

  // Tampered payload fails
  const tampered = { ...signed, generatedAt: 1797000001 };
  assert.equal(verifyCanonicalDocument(REVOCATIONS_SIGNING_DOMAIN, tampered, publicKeyStr), false);

  // Non-P256 key rejected
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  assert.throws(() => derivePublicKeyFromPem(rsa.privateKey.export({ type: "pkcs8", format: "pem" })), /P-256/);
});

test("attestation: parses GitHub release URLs, normalizes workflows, and parses gh attestation output", () => {
  assert.equal(
    extractGitHubRepoFromSourceUrl("https://github.com/Requiem-OvO/EverywhereMod-Outlook/releases/download/v1.0.8/a.zip"),
    "Requiem-OvO/EverywhereMod-Outlook",
  );
  assert.equal(extractGitHubRepoFromSourceUrl("https://example.com/a.zip"), null);

  assert.equal(
    normalizeWorkflowPath(
      "https://github.com/Requiem-OvO/EverywhereMod-Outlook/.github/workflows/build-release.yml@refs/tags/v1.0.8",
      "Requiem-OvO/EverywhereMod-Outlook",
    ),
    ".github/workflows/build-release.yml",
  );

  const sampleGhOutput = JSON.stringify([
    {
      verificationResult: {
        signature: {
          certificate: {
            sourceRepositoryURI: "https://github.com/Requiem-OvO/EverywhereMod-Outlook",
            sourceRepositoryDigest: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
            buildSignerURI:
              "https://github.com/Requiem-OvO/EverywhereMod-Outlook/.github/workflows/build-release.yml@refs/tags/v1.0.8",
          },
        },
        statement: {
          predicate: {
            buildDefinition: {
              externalParameters: {
                workflow: {
                  repository: "https://github.com/Requiem-OvO/EverywhereMod-Outlook",
                  path: ".github/workflows/build-release.yml",
                },
              },
            },
          },
        },
      },
    },
  ]);

  const parsed = parseGhAttestationVerifyOutput(sampleGhOutput, "Requiem-OvO/EverywhereMod-Outlook", {
    verifiedAt: 1797160000,
  });
  assert.deepEqual(parsed, {
    type: "github-attestation-slsa-v1",
    repository: "Requiem-OvO/EverywhereMod-Outlook",
    commit: "abcdef0123456789abcdef0123456789abcdef01",
    workflow: ".github/workflows/build-release.yml",
    verifiedAt: 1797160000,
  });

  const okRes = verifyGitHubAttestation({
    filePath: "dummy.zip",
    repo: "Requiem-OvO/EverywhereMod-Outlook",
    workflow: ".github/workflows/build-release.yml",
    execFileSyncImpl: (_cmd, args) => {
      assert.ok(args.includes("--deny-self-hosted-runners"));
      assert.ok(args.includes("--signer-workflow"));
      assert.ok(args.includes("Requiem-OvO/EverywhereMod-Outlook/.github/workflows/build-release.yml"));
      return sampleGhOutput;
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.provenance.commit, "abcdef0123456789abcdef0123456789abcdef01");

  const notFoundRes = verifyGitHubAttestation({
    filePath: "dummy.zip",
    repo: "Requiem-OvO/EverywhereMod-Outlook",
    execFileSyncImpl: () => {
      const err = new Error("no attestations found");
      err.stderr = "no attestations found for subject";
      throw err;
    },
  });
  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.kind, "not-found");
});

test("build-registry: blocks revoked versions and emits signed revocations.json and provenance.json companions", async (t) => {
  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const { privateKeyPem, publicKeyStr } = generateP256KeyPair();
  const keyPath = path.join(tempRoot, "key.pem");
  fs.writeFileSync(keyPath, privateKeyPem, "utf8");

  const fakeSdkPath = path.join(tempRoot, "Everywhere.Modding.Sdk.dll");
  fs.writeFileSync(fakeSdkPath, "stub", "utf8");
  const prevOverride = process.env.EVERYWHERE_MODDING_SDK_DLL;
  process.env.EVERYWHERE_MODDING_SDK_DLL = fakeSdkPath;
  t.after(() => {
    if (prevOverride === undefined) delete process.env.EVERYWHERE_MODDING_SDK_DLL;
    else process.env.EVERYWHERE_MODDING_SDK_DLL = prevOverride;
  });

  const zipBytes = Buffer.from("PK\x03\x04fake-zip-content", "utf8");
  const zipSha = sha256Buffer(zipBytes);
  const commitSha = "1111111111111111111111111111111111111111";

  writeJson(path.join(tempRoot, "registry.json"), createBaseRegistryConfig());
  writeJson(path.join(tempRoot, "revocations.json"), {
    $schema: "./schemas/revocations.schema.json",
    format: 1,
    id: "everywhere.test",
    revocations: [
      {
        id: "REV-BLOCKED",
        modId: "acme.demo",
        versions: ["1.0.0"],
        severity: "critical",
        action: "disable",
        revokedAt: 1797160000,
        reason: { en: "Compromised version" },
      },
    ],
  });
  writeJson(path.join(tempRoot, "mods", "acme.demo", "mod.json"), {
    id: "acme.demo",
    category: "utilities",
    versions: [
      {
        version: "1.0.0",
        sourceUrl: "https://github.com/Acme/Demo/releases/download/v1.0.0/acme.demo-1.0.0.zip",
        sha256: zipSha,
        channels: ["stable"],
      },
    ],
  });

  // Validate matching logic directly
  const loadedRevocations = loadAndValidateRevocations(tempRoot, createBaseRegistryConfig());
  assert.ok(findMatchingRevocation(loadedRevocations, { modId: "acme.demo", normalizedVersion: "1.0.0", sha256: zipSha }));
  assert.equal(findMatchingRevocation(loadedRevocations, { modId: "acme.demo", normalizedVersion: "1.0.1", sha256: zipSha }), null);

  // Build must reject revoked active mod version
  await assert.rejects(
    () => runBuildRegistry(["--repo-root", tempRoot, "--output", "dist"]),
    /matches active revocation 'REV-BLOCKED'/,
  );

  // Now switch revocation to a historical version not in mod.json, and add provenance to 1.0.1
  writeJson(path.join(tempRoot, "mods", "acme.demo", "mod.json"), {
    id: "acme.demo",
    category: "utilities",
    autoupdate: {
      provider: "github-release",
      repo: "Acme/Demo",
      assetPattern: "^acme\\.demo-([0-9.]+)\\.zip$",
      workflow: ".github/workflows/build.yml",
    },
    versions: [
      {
        version: "1.0.1",
        sourceUrl: "https://github.com/Acme/Demo/releases/download/v1.0.1/acme.demo-1.0.1.zip",
        sha256: zipSha,
        channels: ["stable"],
        provenance: {
          type: "github-attestation-slsa-v1",
          repository: "Acme/Demo",
          commit: commitSha,
          workflow: ".github/workflows/build.yml",
          verifiedAt: 1797160100,
        },
      },
    ],
  });

  const mockFetch = async (url) => {
    if (url === "https://github.com/Acme/Demo/releases/download/v1.0.1/acme.demo-1.0.1.zip") {
      return new Response(zipBytes, { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  const mockExecSdk = (_cmd, args) => {
    const outputIndexPath = args[3];
    const generatedIndex = {
      format: 1,
      id: "everywhere.test",
      generatedAt: 1797160200,
      publicKey: publicKeyStr,
      signature: "ecdsa-p256:" + Buffer.alloc(64, 1).toString("base64"),
      mods: [
        {
          id: "acme.demo",
          versions: [
            {
              version: "1.0.1",
              artifact: {
                url: "../acme.demo-1.0.1/acme.demo-1.0.1.zip",
                size: zipBytes.byteLength,
                sha256: zipSha,
              },
            },
          ],
        },
      ],
    };
    writeJson(outputIndexPath, generatedIndex);
  };

  // Mismatched attestation commit must fail when --verify-provenance is active
  await assert.rejects(
    () =>
      runBuildRegistry(
        ["--repo-root", tempRoot, "--output", "dist", "--verify-provenance", "--private-key", keyPath],
        {
          fetchImpl: mockFetch,
          execFileSyncImpl: mockExecSdk,
          attestationVerifier: () => ({
            ok: true,
            provenance: {
              type: "github-attestation-slsa-v1",
              repository: "Acme/Demo",
              commit: "2222222222222222222222222222222222222222",
              workflow: ".github/workflows/build.yml",
              verifiedAt: 1797160100,
            },
          }),
        },
      ),
    /does not match verified attestation/,
  );

  // Matching attestation succeeds and writes signed companion documents
  const summaryPath = path.join(tempRoot, "dist", "summary.md");
  writeJson(path.join(tempRoot, "dist", "autoupdate-result.json"), {
    commitMessage: "chore(autoupdate): should not survive dist wipe",
  });
  await runBuildRegistry(
    ["--repo-root", tempRoot, "--output", "dist", "--verify-provenance", "--private-key", keyPath, "--summary", summaryPath],
    {
      fetchImpl: mockFetch,
      execFileSyncImpl: mockExecSdk,
      attestationVerifier: () => ({
        ok: true,
        provenance: {
          type: "github-attestation-slsa-v1",
          repository: "Acme/Demo",
          commit: commitSha,
          workflow: ".github/workflows/build.yml",
          verifiedAt: 1797160100,
        },
      }),
    },
  );

  const summaryContent = fs.readFileSync(summaryPath, "utf8");
  assert.match(summaryContent, /REV-BLOCKED/);
  assert.equal(fs.existsSync(path.join(tempRoot, "dist", "autoupdate-result.json")), false);

  const signedRevocations = JSON.parse(fs.readFileSync(path.join(tempRoot, "dist", "site", "revocations.json"), "utf8"));
  const signedProvenance = JSON.parse(fs.readFileSync(path.join(tempRoot, "dist", "site", "provenance.json"), "utf8"));
  const publishPlan = JSON.parse(fs.readFileSync(path.join(tempRoot, "dist", "publish-plan.json"), "utf8"));

  assert.equal(verifyCanonicalDocument(REVOCATIONS_SIGNING_DOMAIN, signedRevocations, publicKeyStr), true);
  assert.equal(verifyCanonicalDocument(PROVENANCE_SIGNING_DOMAIN, signedProvenance, publicKeyStr), true);
  assert.equal(signedRevocations.revocations.length, 1);
  assert.equal(signedProvenance.entries.length, 1);
  assert.equal(signedProvenance.entries[0].provenance.commit, commitSha);
  assert.deepEqual(
    publishPlan.companions.map((c) => c.name),
    ["revocations.json", "provenance.json"],
  );
});

test("autoupdate: enforces cooldown, prereleases, revocations, retention cap, and provenance probing", async (t) => {
  assert.equal(compareSemanticVersions("1.0.0-alpha", "1.0.0") < 0, true);
  assert.equal(compareSemanticVersions("1.0.8", "1.0.7") > 0, true);
  assert.equal(compareSemanticVersions("1.0.0.1", "1.0.0") > 0, true);

  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const v108Bytes = Buffer.from("PK\x03\x04v108", "utf8");
  const v108Sha = sha256Buffer(v108Bytes);
  const v109RevokedBytes = Buffer.from("PK\x03\x04v109-bad", "utf8");
  const v109RevokedSha = sha256Buffer(v109RevokedBytes);

  writeJson(path.join(tempRoot, "registry.json"), createBaseRegistryConfig());
  writeJson(path.join(tempRoot, "revocations.json"), {
    format: 1,
    id: "everywhere.test",
    revocations: [
      {
        id: "REV-109",
        modId: "acme.demo",
        sha256: [v109RevokedSha],
        severity: "critical",
        action: "disable",
        revokedAt: 1797160000,
        reason: { en: "Bad hash" },
      },
    ],
  });

  writeJson(path.join(tempRoot, "mods", "acme.demo", "mod.json"), {
    id: "acme.demo",
    category: "utilities",
    autoupdate: {
      provider: "github-release",
      repo: "Acme/Demo",
      assetPattern: "^acme\\.demo-([0-9]+\\.[0-9]+\\.[0-9]+)\\.zip$",
      workflow: ".github/workflows/build.yml",
    },
    versions: [
      { version: "1.0.7", sourceUrl: "https://github.com/Acme/Demo/releases/download/v1.0.7/acme.demo-1.0.7.zip", sha256: "0".repeat(64), channels: ["stable"] },
      { version: "1.0.6", sourceUrl: "https://github.com/Acme/Demo/releases/download/v1.0.6/acme.demo-1.0.6.zip", sha256: "1".repeat(64) },
      { version: "1.0.5", sourceUrl: "https://github.com/Acme/Demo/releases/download/v1.0.5/acme.demo-1.0.5.zip", sha256: "2".repeat(64) },
    ],
  });

  const nowMs = Date.parse("2026-12-13T12:00:00Z");
  const releasesPayload = [
    {
      tag_name: "v1.1.0-beta.1",
      draft: false,
      prerelease: true,
      published_at: "2026-12-13T09:00:00Z",
      assets: [
        {
          name: "acme.demo-1.1.0-beta.1.zip",
          browser_download_url: "https://github.com/Acme/Demo/releases/download/v1.1.0-beta.1/acme.demo-1.1.0-beta.1.zip",
        },
      ],
    },
    {
      tag_name: "v1.0.8",
      draft: false,
      prerelease: false,
      published_at: "2026-12-13T11:45:00Z", // 15m old -> within 60m cooldown
      assets: [
        {
          name: "acme.demo-1.0.8.zip",
          browser_download_url: "https://github.com/Acme/Demo/releases/download/v1.0.8/acme.demo-1.0.8.zip",
        },
      ],
    },
  ];

  const mockFetch = async (url) => {
    if (url.includes("/releases?per_page=20")) {
      return new Response(JSON.stringify(releasesPayload), { status: 200 });
    }
    if (url.endsWith("acme.demo-1.0.8.zip")) {
      return new Response(v108Bytes, { status: 200 });
    }
    if (url.endsWith("acme.demo-1.0.9.zip")) {
      return new Response(v109RevokedBytes, { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  // 1. Respects 60m cooldown
  const cooldownRes = await runAutoupdate(["--repo-root", tempRoot], { fetchImpl: mockFetch, nowMs });
  assert.equal(cooldownRes.updated.length, 0);
  assert.match(cooldownRes.skipped[0].reason, /cooldown/);

  // 2. With --ignore-cooldown, picks 1.0.8, updates channel, caps retained versions to 3, and attaches provenance
  const commitSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const updateRes = await runAutoupdate(["--repo-root", tempRoot, "--ignore-cooldown"], {
    fetchImpl: mockFetch,
    nowMs,
    attestationVerifier: () => ({
      ok: true,
      provenance: {
        type: "github-attestation-slsa-v1",
        repository: "Acme/Demo",
        commit: commitSha,
        workflow: ".github/workflows/build.yml",
        verifiedAt: 1797160000,
      },
    }),
  });
  assert.equal(updateRes.updated.length, 1);
  assert.equal(updateRes.updated[0].version, "1.0.8");
  assert.equal(updateRes.commitMessage, "chore(autoupdate): update acme.demo to 1.0.8");

  const updatedMod = JSON.parse(fs.readFileSync(path.join(tempRoot, "mods", "acme.demo", "mod.json"), "utf8"));
  assert.equal(updatedMod.versions.length, 3);
  assert.deepEqual(
    updatedMod.versions.map((v) => v.version),
    ["1.0.8", "1.0.7", "1.0.6"],
  );
  assert.deepEqual(updatedMod.versions[0].channels, ["stable"]);
  assert.equal(updatedMod.versions[1].channels, undefined);
  assert.equal(updatedMod.versions[0].provenance.commit, commitSha);

  // 3. New release matching a revoked SHA-256 is skipped after download and not written
  releasesPayload.unshift({
    tag_name: "v1.0.9",
    draft: false,
    prerelease: false,
    published_at: "2026-12-13T10:00:00Z",
    assets: [
      {
        name: "acme.demo-1.0.9.zip",
        browser_download_url: "https://github.com/Acme/Demo/releases/download/v1.0.9/acme.demo-1.0.9.zip",
      },
    ],
  });

  const revokedRes = await runAutoupdate(["--repo-root", tempRoot], { fetchImpl: mockFetch, nowMs });
  assert.equal(revokedRes.updated.length, 0);
  assert.match(revokedRes.skipped[0].reason, /REV-109/);
});

test("autoupdate: batches GitHub releases via GraphQL, isolates per-repo errors, and falls back to REST", async (t) => {
  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const alphaBytes = Buffer.from("PK\x03\x04alpha-1.1.0", "utf8");
  const alphaSha = sha256Buffer(alphaBytes);

  writeJson(path.join(tempRoot, "registry.json"), createBaseRegistryConfig());
  writeJson(path.join(tempRoot, "revocations.json"), {
    format: 1,
    id: "everywhere.test",
    revocations: [],
  });

  writeJson(path.join(tempRoot, "mods", "acme.alpha", "mod.json"), {
    id: "acme.alpha",
    category: "utilities",
    autoupdate: {
      provider: "github-release",
      repo: "Acme/Alpha",
      assetPattern: "^acme\\.alpha-([0-9]+\\.[0-9]+\\.[0-9]+)\\.zip$",
    },
    versions: [
      {
        version: "1.0.0",
        sourceUrl: "https://github.com/Acme/Alpha/releases/download/v1.0.0/acme.alpha-1.0.0.zip",
        sha256: "0".repeat(64),
        channels: ["stable"],
      },
    ],
  });

  writeJson(path.join(tempRoot, "mods", "acme.broken", "mod.json"), {
    id: "acme.broken",
    category: "utilities",
    autoupdate: {
      provider: "github-release",
      repo: "Acme/Broken",
      assetPattern: "^acme\\.broken-([0-9]+\\.[0-9]+\\.[0-9]+)\\.zip$",
    },
    versions: [
      {
        version: "1.0.0",
        sourceUrl: "https://github.com/Acme/Broken/releases/download/v1.0.0/acme.broken-1.0.0.zip",
        sha256: "1".repeat(64),
        channels: ["stable"],
      },
    ],
  });

  const nowMs = Date.parse("2026-12-13T12:00:00Z");
  let graphqlCalls = 0;
  let restCalls = 0;
  let graphqlMode = "ok";

  const mockFetch = async (url, init = {}) => {
    if (url.endsWith("/graphql")) {
      graphqlCalls++;
      if (graphqlMode === "down") {
        return new Response("Service Unavailable", { status: 503 });
      }
      const body = JSON.parse(init.body);
      assert.equal(body.variables.o0, "Acme");
      assert.equal(body.variables.n0, "Alpha");
      assert.equal(body.variables.o1, "Acme");
      assert.equal(body.variables.n1, "Broken");
      return new Response(
        JSON.stringify({
          data: {
            r0: {
              releases: {
                nodes: [
                  {
                    tagName: "v1.1.0",
                    isDraft: false,
                    isPrerelease: false,
                    publishedAt: "2026-12-13T09:00:00Z",
                    releaseAssets: {
                      nodes: [
                        {
                          name: "acme.alpha-1.1.0.zip",
                          downloadUrl: "https://github.com/Acme/Alpha/releases/download/v1.1.0/acme.alpha-1.1.0.zip",
                        },
                      ],
                    },
                  },
                ],
              },
            },
            r1: null,
          },
          errors: [
            {
              path: ["r1"],
              message: "Could not resolve to a Repository with the name 'Acme/Broken'.",
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (url.includes("/repos/Acme/Alpha/releases")) {
      restCalls++;
      return new Response(
        JSON.stringify([
          {
            tag_name: "v1.2.0",
            draft: false,
            prerelease: false,
            published_at: "2026-12-13T10:00:00Z",
            assets: [
              {
                name: "acme.alpha-1.2.0.zip",
                browser_download_url: "https://github.com/Acme/Alpha/releases/download/v1.2.0/acme.alpha-1.2.0.zip",
              },
            ],
          },
        ]),
        { status: 200 },
      );
    }

    if (url.includes("/repos/Acme/Broken/releases")) {
      restCalls++;
      return new Response("Not Found", { status: 404 });
    }

    if (url.endsWith("acme.alpha-1.1.0.zip") || url.endsWith("acme.alpha-1.2.0.zip")) {
      return new Response(alphaBytes, { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  };

  // 1. Single batched GraphQL call updates acme.alpha while isolating acme.broken error.
  const gqlRes = await runAutoupdate(["--repo-root", tempRoot], {
    fetchImpl: mockFetch,
    nowMs,
    githubToken: "test-token",
    attestationVerifier: () => ({ ok: false }),
  });
  assert.equal(graphqlCalls, 1);
  assert.equal(restCalls, 0);
  assert.equal(gqlRes.checked, 2);
  assert.equal(gqlRes.updated.length, 1);
  assert.equal(gqlRes.updated[0].modId, "acme.alpha");
  assert.equal(gqlRes.updated[0].version, "1.1.0");
  assert.equal(gqlRes.updated[0].sha256, alphaSha);
  assert.equal(gqlRes.errors.length, 1);
  assert.equal(gqlRes.errors[0].modId, "acme.broken");
  assert.match(gqlRes.errors[0].error, /Acme\/Broken/);

  // 2. When GraphQL endpoint fails globally, falls back cleanly to REST.
  graphqlMode = "down";
  const restRes = await runAutoupdate(["--repo-root", tempRoot], {
    fetchImpl: mockFetch,
    nowMs,
    githubToken: "test-token",
    attestationVerifier: () => ({ ok: false }),
  });
  assert.equal(graphqlCalls, 2);
  assert.equal(restCalls, 2);
  assert.equal(restRes.updated.length, 1);
  assert.equal(restRes.updated[0].modId, "acme.alpha");
  assert.equal(restRes.updated[0].version, "1.2.0");
  assert.equal(restRes.errors.length, 1);
  assert.equal(restRes.errors[0].modId, "acme.broken");
});

test("publish-registry: cuts over companion revocations.json and provenance.json alongside index.json on CNB and GitHub", async (t) => {
  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const siteDir = path.join(tempRoot, "site");
  fs.mkdirSync(siteDir, { recursive: true });

  const makeAsset = (name, obj) => {
    const filePath = path.join(siteDir, name);
    const bytes = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, "utf8");
    fs.writeFileSync(filePath, bytes);
    return {
      name,
      path: filePath,
      size: bytes.byteLength,
      sha256: sha256Buffer(bytes),
      contentType: "application/json",
    };
  };

  const planPath = path.join(tempRoot, "publish-plan.json");
  writeJson(planPath, {
    format: 1,
    githubRepo: "Sylinko/everywhere-mod-registry",
    cnbRepo: "sylinko/everywhere-mod-registry",
    indexReleaseTag: "index",
    index: makeAsset("index.json", { format: 1, id: "everywhere.test", mods: [] }),
    companions: [
      makeAsset("revocations.json", { format: 1, id: "everywhere.test", revocations: [] }),
      makeAsset("provenance.json", { format: 1, id: "everywhere.test", entries: [] }),
    ],
    releases: [],
  });

  const uploaded = [];
  const prevGh = process.env.GITHUB_TOKEN;
  const prevCnb = process.env.CNB_TOKEN;
  process.env.GITHUB_TOKEN = "test-gh-token";
  process.env.CNB_TOKEN = "test-cnb-token";
  t.after(() => {
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
    if (prevCnb === undefined) delete process.env.CNB_TOKEN;
    else process.env.CNB_TOKEN = prevCnb;
  });

  const cnbUploadedAssets = [];
  const ghUploadedAssets = [];
  const mockFetch = async (url, init = {}) => {
    const method = init.method ?? "GET";

    // CNB API
    if (url.startsWith("https://api.cnb.cool/")) {
      if (method === "GET" && url.endsWith("/-/releases/tags/index")) {
        return new Response(JSON.stringify({ id: "cnb-rel-1", assets: [] }), { status: 200 });
      }
      if (method === "POST" && url.includes("/-/releases/cnb-rel-1/asset-upload-url")) {
        const body = JSON.parse(init.body);
        cnbUploadedAssets.push(body.asset_name);
        return new Response(
          JSON.stringify({
            upload_url: `https://upload.cnb.test/${body.asset_name}`,
            verify_url: `https://verify.cnb.test/${body.asset_name}`,
          }),
          { status: 200 },
        );
      }
    }
    if (url.startsWith("https://upload.cnb.test/")) {
      return new Response("", { status: 200 });
    }
    if (url.startsWith("https://verify.cnb.test/")) {
      return new Response("", { status: 200 });
    }
    if (url.startsWith("https://cnb.cool/")) {
      const name = decodeURIComponent(url.split("/").pop());
      const bytes = fs.readFileSync(path.join(siteDir, name));
      return new Response(bytes, { status: 200 });
    }

    // GitHub API
    if (url.startsWith("https://api.github.com/")) {
      if (method === "GET" && url.endsWith("/releases/tags/index")) {
        return new Response(
          JSON.stringify({
            id: 1,
            upload_url: "https://uploads.github.com/repos/Sylinko/everywhere-mod-registry/releases/1/assets{?name,label}",
            assets: [],
          }),
          { status: 200 },
        );
      }
    }
    if (url.startsWith("https://uploads.github.com/")) {
      const parsed = new URL(url);
      const name = parsed.searchParams.get("name");
      ghUploadedAssets.push(name);
      const bodyBuf = Buffer.from(init.body);
      uploaded.push(name);
      return new Response(
        JSON.stringify({
          id: uploaded.length,
          name,
          state: "uploaded",
          size: bodyBuf.byteLength,
          digest: `sha256:${sha256Buffer(bodyBuf)}`,
          browser_download_url: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/${name}`,
        }),
        { status: 201 },
      );
    }

    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  await runPublishRegistry(["--plan", planPath], {
    fetchImpl: mockFetch,
    pushTagFn: () => {},
    retryDelayMs: 0,
  });

  assert.deepEqual(cnbUploadedAssets, ["revocations.json", "provenance.json", "index.json"]);
  assert.deepEqual(ghUploadedAssets, ["revocations.json", "provenance.json", "index.json"]);
});

test("build-registry format=2: emits cold shards, external icons, revocations anchor, abuseReportUrl, and provenance in publish-plan", async (t) => {
  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const { privateKeyPem, publicKeyStr } = generateP256KeyPair();
  const keyPath = path.join(tempRoot, "key.pem");
  fs.writeFileSync(keyPath, privateKeyPem, "utf8");

  const fakeSdkPath = path.join(tempRoot, "Everywhere.Modding.Sdk.dll");
  fs.writeFileSync(fakeSdkPath, "stub", "utf8");
  const prevOverride = process.env.EVERYWHERE_MODDING_SDK_DLL;
  process.env.EVERYWHERE_MODDING_SDK_DLL = fakeSdkPath;
  t.after(() => {
    if (prevOverride === undefined) delete process.env.EVERYWHERE_MODDING_SDK_DLL;
    else process.env.EVERYWHERE_MODDING_SDK_DLL = prevOverride;
  });

  const v1Zip = Buffer.from("PK\x03\x04v1", "utf8");
  const v2Zip = Buffer.from("PK\x03\x04v2", "utf8");
  const v1Sha = sha256Buffer(v1Zip);
  const v2Sha = sha256Buffer(v2Zip);
  const commitSha = "abcdef0123456789abcdef0123456789abcdef01";

  writeJson(path.join(tempRoot, "registry.json"), createBaseRegistryConfig({
    format: 2,
    inlineVersionLimit: 1,
    abuseReportUrl: "https://github.com/Sylinko/everywhere-mod-registry/issues/new?template=report-abuse.yml&mod_id={modId}&version={version}&source_url={sourceUrl}",
  }));
  writeJson(path.join(tempRoot, "revocations.json"), {
    format: 1,
    id: "everywhere.test",
    revocations: [],
  });
  writeJson(path.join(tempRoot, "mods", "acme.sharded", "mod.json"), {
    id: "acme.sharded",
    category: "utilities",
    versions: [
      {
        version: "2.0.0",
        sourceUrl: "https://github.com/Acme/Sharded/releases/download/v2.0.0/acme.sharded-2.0.0.zip",
        sha256: v2Sha,
        channels: ["stable"],
        provenance: {
          type: "github-attestation-slsa-v1",
          repository: "Acme/Sharded",
          commit: commitSha,
          workflow: ".github/workflows/release.yml",
          verifiedAt: 1797200000,
        },
      },
      {
        version: "1.0.0",
        sourceUrl: "https://github.com/Acme/Sharded/releases/download/v1.0.0/acme.sharded-1.0.0.zip",
        sha256: v1Sha,
      },
    ],
  });

  const mockFetch = async (url) => {
    if (url.endsWith("2.0.0.zip")) return new Response(v2Zip, { status: 200 });
    if (url.endsWith("1.0.0.zip")) return new Response(v1Zip, { status: 200 });
    return new Response("Not found", { status: 404 });
  };

  let capturedSpec = null;
  const mockExecSdk = (_cmd, args) => {
    const specPath = args[2];
    const outputIndexPath = args[3];
    const siteDir = path.dirname(outputIndexPath);
    capturedSpec = JSON.parse(fs.readFileSync(specPath, "utf8"));

    const iconBytes = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"/>", "utf8");
    const iconFile = path.join(siteDir, "release-assets", "acme.sharded-2.0.0", "icon.svg");
    fs.mkdirSync(path.dirname(iconFile), { recursive: true });
    fs.writeFileSync(iconFile, iconBytes);

    const shardObj = {
      format: 2,
      modId: "acme.sharded",
      versions: [
        {
          version: "2.0.0",
          provenance: capturedSpec.packages.find((p) => p.releaseTag === "acme.sharded-2.0.0").provenance,
          artifact: { url: "../acme.sharded-2.0.0/acme.sharded-2.0.0.zip", size: v2Zip.byteLength, sha256: v2Sha },
        },
        {
          version: "1.0.0",
          artifact: { url: "../acme.sharded-1.0.0/acme.sharded-1.0.0.zip", size: v1Zip.byteLength, sha256: v1Sha },
        },
      ],
    };
    const shardBytes = Buffer.from(`${JSON.stringify(shardObj, null, 2)}\n`, "utf8");
    const shardSha = sha256Buffer(shardBytes);
    const shardName = `versions.${shardSha.slice(0, 8)}.json`;
    const shardFile = path.join(siteDir, "release-assets", "acme.sharded", shardName);
    fs.mkdirSync(path.dirname(shardFile), { recursive: true });
    fs.writeFileSync(shardFile, shardBytes);

    writeJson(outputIndexPath, {
      format: 2,
      id: "everywhere.test",
      generatedAt: capturedSpec.generatedAt,
      revocations: capturedSpec.revocations,
      abuseReportUrl: capturedSpec.abuseReportUrl,
      publicKey: publicKeyStr,
      signature: "ecdsa-p256:" + Buffer.alloc(64, 2).toString("base64"),
      mods: [
        {
          id: "acme.sharded",
          icon: "../acme.sharded-2.0.0/icon.svg",
          versionsUrl: `../acme.sharded/${shardName}`,
          versionsSha256: shardSha,
          totalVersionCount: 2,
          versions: [shardObj.versions[0]],
        },
      ],
    });
  };

  await runBuildRegistry(["--repo-root", tempRoot, "--output", "dist", "--private-key", keyPath], {
    fetchImpl: mockFetch,
    execFileSyncImpl: mockExecSdk,
  });

  assert.equal(capturedSpec.format, 2);
  assert.equal(capturedSpec.inlineVersionLimit, 1);
  assert.equal(capturedSpec.revocations.url, "revocations.json");
  assert.ok(capturedSpec.abuseReportUrl.includes("{modId}"));
  assert.equal(capturedSpec.packages[0].provenance.commit, commitSha);

  const plan = JSON.parse(fs.readFileSync(path.join(tempRoot, "dist", "publish-plan.json"), "utf8"));
  assert.equal(plan.indexFormat, 2);
  assert.equal(plan.metadataReleases.length, 1);
  assert.equal(plan.metadataReleases[0].tag, "acme.sharded");
  assert.match(plan.metadataReleases[0].assets[0].name, /^versions\.[0-9a-f]{8}\.json$/);
  assert.equal(plan.releases.length, 2);
  const rel200 = plan.releases.find((r) => r.tag === "acme.sharded-2.0.0");
  assert.ok(rel200.assets.some((a) => a.name === "icon.svg" && a.contentType === "image/svg+xml"));

  const provenanceDoc = JSON.parse(fs.readFileSync(path.join(tempRoot, "dist", "site", "provenance.json"), "utf8"));
  assert.equal(provenanceDoc.entries.length, 1);
  assert.equal(provenanceDoc.entries[0].provenance.commit, commitSha);
});

test("publish-registry: uploads cold shard metadataReleases before index cutover and prunes superseded shards afterwards", async (t) => {
  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const siteDir = path.join(tempRoot, "site");
  fs.mkdirSync(siteDir, { recursive: true });
  const makeAsset = (name, obj) => {
    const filePath = path.join(siteDir, name);
    const bytes = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, "utf8");
    fs.writeFileSync(filePath, bytes);
    return {
      name,
      path: filePath,
      size: bytes.byteLength,
      sha256: sha256Buffer(bytes),
      contentType: "application/json",
    };
  };

  const planPath = path.join(tempRoot, "publish-plan.json");
  writeJson(planPath, {
    format: 1,
    indexFormat: 2,
    githubRepo: "Sylinko/everywhere-mod-registry",
    cnbRepo: "sylinko/everywhere-mod-registry",
    indexReleaseTag: "index",
    index: makeAsset("index.json", { format: 2, id: "everywhere.test", mods: [] }),
    companions: [makeAsset("revocations.json", { format: 1, id: "everywhere.test", revocations: [] })],
    metadataReleases: [
      {
        tag: "acme.sharded",
        modId: "acme.sharded",
        assets: [makeAsset("versions.newsha88.json", { format: 2, modId: "acme.sharded", versions: [] })],
        prunePrefixes: ["versions."],
      },
    ],
    releases: [],
  });

  const prevGh = process.env.GITHUB_TOKEN;
  const prevCnb = process.env.CNB_TOKEN;
  process.env.GITHUB_TOKEN = "test-gh-token";
  process.env.CNB_TOKEN = "test-cnb-token";
  t.after(() => {
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
    if (prevCnb === undefined) delete process.env.CNB_TOKEN;
    else process.env.CNB_TOKEN = prevCnb;
  });

  const events = [];
  const mockFetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    if (url.startsWith("https://api.cnb.cool/")) {
      if (method === "GET" && url.includes("/-/releases/tags/")) {
        const tag = url.split("/").pop();
        const assets = tag === "acme.sharded"
          ? [
              { id: "cnb-asset-901", name: "versions.oldsha00.json" },
              { id: "cnb-asset-902", name: "keep-other.json" },
            ]
          : [];
        return new Response(JSON.stringify({ id: `cnb-${tag}`, assets }), { status: 200 });
      }
      if (method === "POST" && url.includes("/asset-upload-url")) {
        const body = JSON.parse(init.body);
        events.push(`cnb-upload:${body.asset_name}`);
        return new Response(JSON.stringify({ upload_url: `https://upload.cnb.test/${body.asset_name}`, verify_url: `https://verify.cnb.test/${body.asset_name}` }), { status: 200 });
      }
      if (method === "DELETE" && url.endsWith("/-/releases/cnb-acme.sharded/assets/cnb-asset-901")) {
        events.push("cnb-delete:versions.oldsha00.json");
        return new Response(null, { status: 204 });
      }
    }
    if (url.startsWith("https://upload.cnb.test/") || url.startsWith("https://verify.cnb.test/")) {
      return new Response("", { status: 200 });
    }
    if (url.startsWith("https://cnb.cool/")) {
      const name = decodeURIComponent(url.split("/").pop());
      return new Response(fs.readFileSync(path.join(siteDir, name)), { status: 200 });
    }
    if (url.startsWith("https://api.github.com/")) {
      if (method === "GET" && url.endsWith("/releases/tags/acme.sharded")) {
        return new Response(JSON.stringify({
          id: 10,
          upload_url: "https://uploads.github.com/repos/Sylinko/everywhere-mod-registry/releases/10/assets{?name,label}",
          assets: [
            { id: 901, name: "versions.oldsha00.json", state: "uploaded" },
            { id: 902, name: "keep-other.json", state: "uploaded" },
          ],
        }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/releases/tags/index")) {
        return new Response(JSON.stringify({
          id: 11,
          upload_url: "https://uploads.github.com/repos/Sylinko/everywhere-mod-registry/releases/11/assets{?name,label}",
          assets: [],
        }), { status: 200 });
      }
      if (method === "DELETE" && url.endsWith("/releases/assets/901")) {
        events.push("gh-delete:versions.oldsha00.json");
        return new Response(null, { status: 204 });
      }
    }
    if (url.startsWith("https://uploads.github.com/")) {
      const name = new URL(url).searchParams.get("name");
      const isMeta = url.includes("/releases/10/");
      const releaseTag = isMeta ? "acme.sharded" : "index";
      const bodyBuf = Buffer.from(init.body);
      events.push(`gh-upload-${isMeta ? "meta" : "index"}:${name}`);
      return new Response(JSON.stringify({
        id: 200,
        name,
        state: "uploaded",
        size: bodyBuf.byteLength,
        digest: `sha256:${sha256Buffer(bodyBuf)}`,
        browser_download_url: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/${releaseTag}/${name}`,
      }), { status: 201 });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  await runPublishRegistry(["--plan", planPath], { fetchImpl: mockFetch, pushTagFn: () => {}, retryDelayMs: 0 });

  assert.ok(events.indexOf("gh-upload-meta:versions.newsha88.json") < events.indexOf("gh-upload-index:index.json"));
  assert.ok(events.indexOf("cnb-upload:versions.newsha88.json") < events.indexOf("cnb-upload:index.json"));
  assert.ok(events.indexOf("gh-upload-index:index.json") < events.indexOf("gh-delete:versions.oldsha00.json"));
  assert.ok(events.indexOf("gh-upload-index:index.json") < events.indexOf("cnb-delete:versions.oldsha00.json"));
  assert.ok(!events.some((e) => e.includes("keep-other.json")));
});

test("publish-registry: logs warning instead of failing publish when Phase 3 stale shard cleanup fails", async (t) => {
  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const siteDir = path.join(tempRoot, "site");
  fs.mkdirSync(siteDir, { recursive: true });
  const makeAsset = (name, obj) => {
    const filePath = path.join(siteDir, name);
    const bytes = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, "utf8");
    fs.writeFileSync(filePath, bytes);
    return {
      name,
      path: filePath,
      size: bytes.byteLength,
      sha256: sha256Buffer(bytes),
      contentType: "application/json",
    };
  };

  const planPath = path.join(tempRoot, "publish-plan.json");
  writeJson(planPath, {
    format: 1,
    indexFormat: 2,
    githubRepo: "Sylinko/everywhere-mod-registry",
    cnbRepo: "sylinko/everywhere-mod-registry",
    indexReleaseTag: "index",
    index: makeAsset("index.json", { format: 2, id: "everywhere.test", mods: [] }),
    companions: [],
    metadataReleases: [
      {
        tag: "acme.sharded",
        modId: "acme.sharded",
        assets: [makeAsset("versions.newsha88.json", { format: 2, modId: "acme.sharded", versions: [] })],
        prunePrefixes: ["versions."],
      },
    ],
    releases: [],
  });

  const prevGh = process.env.GITHUB_TOKEN;
  const prevCnb = process.env.CNB_TOKEN;
  process.env.GITHUB_TOKEN = "test-gh-token";
  process.env.CNB_TOKEN = "test-cnb-token";
  t.after(() => {
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
    if (prevCnb === undefined) delete process.env.CNB_TOKEN;
    else process.env.CNB_TOKEN = prevCnb;
  });

  const mockFetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    if (url.startsWith("https://api.cnb.cool/")) {
      if (method === "GET" && url.includes("/-/releases/tags/")) {
        const tag = url.split("/").pop();
        const assets = tag === "acme.sharded" ? [{ id: "cnb-asset-901", name: "versions.oldsha00.json" }] : [];
        return new Response(JSON.stringify({ id: `cnb-${tag}`, assets }), { status: 200 });
      }
      if (method === "POST" && url.includes("/asset-upload-url")) {
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify({ upload_url: `https://upload.cnb.test/${body.asset_name}`, verify_url: `https://verify.cnb.test/${body.asset_name}` }), { status: 200 });
      }
      if (method === "DELETE") {
        return new Response("cnb internal error", { status: 500 });
      }
    }
    if (url.startsWith("https://upload.cnb.test/") || url.startsWith("https://verify.cnb.test/")) {
      return new Response("", { status: 200 });
    }
    if (url.startsWith("https://cnb.cool/")) {
      const name = decodeURIComponent(url.split("/").pop());
      return new Response(fs.readFileSync(path.join(siteDir, name)), { status: 200 });
    }
    if (url.startsWith("https://api.github.com/")) {
      if (method === "GET" && url.endsWith("/releases/tags/acme.sharded")) {
        return new Response(JSON.stringify({
          id: 10,
          upload_url: "https://uploads.github.com/repos/Sylinko/everywhere-mod-registry/releases/10/assets{?name,label}",
          assets: [{ id: 901, name: "versions.oldsha00.json", state: "uploaded" }],
        }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/releases/tags/index")) {
        return new Response(JSON.stringify({
          id: 11,
          upload_url: "https://uploads.github.com/repos/Sylinko/everywhere-mod-registry/releases/11/assets{?name,label}",
          assets: [],
        }), { status: 200 });
      }
      if (method === "DELETE") {
        return new Response("gh internal error", { status: 500 });
      }
    }
    if (url.startsWith("https://uploads.github.com/")) {
      const name = new URL(url).searchParams.get("name");
      const isMeta = url.includes("/releases/10/");
      const releaseTag = isMeta ? "acme.sharded" : "index";
      const bodyBuf = Buffer.from(init.body);
      return new Response(JSON.stringify({
        id: 200,
        name,
        state: "uploaded",
        size: bodyBuf.byteLength,
        digest: `sha256:${sha256Buffer(bodyBuf)}`,
        browser_download_url: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/${releaseTag}/${name}`,
      }), { status: 201 });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  await assert.doesNotReject(runPublishRegistry(["--plan", planPath], { fetchImpl: mockFetch, pushTagFn: () => {}, retryDelayMs: 0 }));
});

test("publish-registry: prefetches GitHub via GraphQL and CNB via paginated list to skip existing immutable assets without re-downloading", async (t) => {
  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const siteDir = path.join(tempRoot, "site");
  fs.mkdirSync(siteDir, { recursive: true });
  const makeFile = (relName, content, contentType = "application/octet-stream") => {
    const filePath = path.join(siteDir, relName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const bytes = Buffer.from(content, "utf8");
    fs.writeFileSync(filePath, bytes);
    return {
      name: path.basename(relName),
      path: filePath,
      size: bytes.byteLength,
      sha256: sha256Buffer(bytes),
      contentType,
    };
  };

  const oldZip = makeFile("old/acme.old-1.0.0.zip", "PK\x03\x04old-zip");
  const newZip = makeFile("new/acme.new-1.1.0.zip", "PK\x03\x04new-zip");
  const indexAsset = makeFile("index.json", `${JSON.stringify({ format: 2, id: "everywhere.test", mods: [] })}\n`, "application/json");

  const planPath = path.join(tempRoot, "publish-plan.json");
  writeJson(planPath, {
    format: 1,
    indexFormat: 2,
    githubRepo: "Sylinko/everywhere-mod-registry",
    cnbRepo: "sylinko/everywhere-mod-registry",
    indexReleaseTag: "index",
    index: indexAsset,
    companions: [],
    metadataReleases: [],
    releases: [
      {
        tag: "acme.old-1.0.0",
        modId: "acme.old",
        version: "1.0.0",
        assets: [oldZip],
      },
      {
        tag: "acme.new-1.1.0",
        modId: "acme.new",
        version: "1.1.0",
        assets: [newZip],
      },
    ],
  });

  const prevGh = process.env.GITHUB_TOKEN;
  const prevCnb = process.env.CNB_TOKEN;
  process.env.GITHUB_TOKEN = "test-gh-token";
  process.env.CNB_TOKEN = "test-cnb-token";
  t.after(() => {
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
    if (prevCnb === undefined) delete process.env.CNB_TOKEN;
    else process.env.CNB_TOKEN = prevCnb;
  });

  let ghGraphqlCalls = 0;
  let ghRestTagLookups = 0;
  let cnbListCalls = 0;
  let cnbSingleTagLookups = 0;
  const downloadedUrls = [];
  const uploadedAssets = [];

  const mockFetch = async (url, init = {}) => {
    const method = init.method ?? "GET";

    if (url === "https://api.github.com/graphql" && method === "POST") {
      ghGraphqlCalls++;
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              r0: {
                databaseId: 1001,
                tagName: "acme.old-1.0.0",
                releaseAssets: {
                  nodes: [
                    {
                      name: oldZip.name,
                      size: oldZip.size,
                      digest: `sha256:${oldZip.sha256}`,
                      downloadUrl: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/acme.old-1.0.0/${oldZip.name}`,
                    },
                  ],
                },
              },
              r1: null,
            },
          },
        }),
        { status: 200 },
      );
    }

    if (url.startsWith("https://api.github.com/")) {
      if (method === "GET" && url.includes("/releases/tags/")) {
        ghRestTagLookups++;
        const tag = decodeURIComponent(url.split("/").pop());
        if (tag === "acme.new-1.1.0") {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(
          JSON.stringify({
            id: 2000,
            upload_url: "https://uploads.github.com/repos/Sylinko/everywhere-mod-registry/releases/2000/assets{?name,label}",
            assets: [],
          }),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith("/releases")) {
        return new Response(
          JSON.stringify({
            id: 1002,
            upload_url: "https://uploads.github.com/repos/Sylinko/everywhere-mod-registry/releases/1002/assets{?name,label}",
            assets: [],
          }),
          { status: 201 },
        );
      }
    }

    if (url.startsWith("https://uploads.github.com/")) {
      const name = new URL(url).searchParams.get("name");
      const isIndex = url.includes("/releases/2000/");
      const releaseTag = isIndex ? "index" : "acme.new-1.1.0";
      const bodyBuf = Buffer.from(init.body);
      uploadedAssets.push(`gh:${releaseTag}/${name}`);
      return new Response(
        JSON.stringify({
          id: 300,
          name,
          state: "uploaded",
          size: bodyBuf.byteLength,
          digest: `sha256:${sha256Buffer(bodyBuf)}`,
          browser_download_url: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/${releaseTag}/${name}`,
        }),
        { status: 201 },
      );
    }

    if (url.startsWith("https://api.cnb.cool/")) {
      if (method === "GET" && url.includes("/-/releases?page=")) {
        cnbListCalls++;
        return new Response(
          JSON.stringify([
            {
              id: "cnb-old",
              tag_name: "acme.old-1.0.0",
              assets: [{ id: "a1", name: oldZip.name, size: oldZip.size }],
            },
          ]),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/-/releases/tags/")) {
        cnbSingleTagLookups++;
        return new Response("Not Found", { status: 404 });
      }
      if (method === "POST" && url.endsWith("/-/releases")) {
        return new Response(JSON.stringify({ id: "cnb-new-rel", assets: [] }), { status: 201 });
      }
      if (method === "POST" && url.includes("/asset-upload-url")) {
        const body = JSON.parse(init.body);
        uploadedAssets.push(`cnb:${body.asset_name}`);
        return new Response(
          JSON.stringify({
            upload_url: `https://upload.cnb.test/${body.asset_name}`,
            verify_url: `https://verify.cnb.test/${body.asset_name}`,
          }),
          { status: 200 },
        );
      }
    }

    if (url.startsWith("https://upload.cnb.test/") || url.startsWith("https://verify.cnb.test/")) {
      return new Response("", { status: 200 });
    }

    if (url.startsWith("https://cnb.cool/")) {
      downloadedUrls.push(url);
      if (url.endsWith(`/${newZip.name}`)) {
        return new Response(fs.readFileSync(newZip.path), { status: 200 });
      }
      if (url.endsWith("/index.json")) {
        return new Response(fs.readFileSync(indexAsset.path), { status: 200 });
      }
    }

    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  await runPublishRegistry(["--plan", planPath], { fetchImpl: mockFetch, pushTagFn: () => {}, retryDelayMs: 0 });

  assert.equal(ghGraphqlCalls, 1);
  // acme.old-1.0.0 was skipped purely via GraphQL; only acme.new-1.1.0 and index hit REST tag lookup.
  assert.equal(ghRestTagLookups, 2);
  assert.equal(cnbListCalls, 1);
  // Existing acme.old-1.0.0 was satisfied by CNB paginated prefetch; only acme.new-1.1.0 + index hit single-tag lookup.
  assert.equal(cnbSingleTagLookups, 2);
  // Existing oldZip on CNB was NOT re-downloaded; newZip & index.json were still verified via anonymous download.
  assert.ok(!downloadedUrls.some((u) => u.includes(oldZip.name)));
  assert.ok(downloadedUrls.some((u) => u.includes(newZip.name)));
  assert.deepEqual(uploadedAssets.sort(), [
    "cnb:acme.new-1.1.0.zip",
    "cnb:index.json",
    "gh:acme.new-1.1.0/acme.new-1.1.0.zip",
    "gh:index/index.json",
  ]);
});

test("build-registry & publish-registry: supports GitHub-only self-hosted registry with omitted cnbRepo, mirrors, and unsigned index", async (t) => {
  const tempRoot = makeTempDir();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const v1Zip = Buffer.from("zip-github-only-v1", "utf8");
  const v1Sha = sha256Buffer(v1Zip);

  const fakeSdkPath = path.join(tempRoot, "Everywhere.Modding.Sdk.dll");
  fs.writeFileSync(fakeSdkPath, "stub", "utf8");
  const prevOverride = process.env.EVERYWHERE_MODDING_SDK_DLL;
  process.env.EVERYWHERE_MODDING_SDK_DLL = fakeSdkPath;
  t.after(() => {
    if (prevOverride === undefined) delete process.env.EVERYWHERE_MODDING_SDK_DLL;
    else process.env.EVERYWHERE_MODDING_SDK_DLL = prevOverride;
  });

  const selfHostedConfig = createBaseRegistryConfig({
    format: 2,
    id: "alice.mods",
    sdkVersion: "1.0.0-beta.4",
    githubRepo: "Alice/everywhere-mod-registry",
    requireSignature: false,
  });
  delete selfHostedConfig.cnbRepo;
  delete selfHostedConfig.mirrors;

  writeJson(path.join(tempRoot, "registry.json"), selfHostedConfig);
  writeJson(path.join(tempRoot, "revocations.json"), {
    format: 1,
    id: "alice.mods",
    revocations: [],
  });
  writeJson(path.join(tempRoot, "mods", "alice.tool", "mod.json"), {
    id: "alice.tool",
    category: "utilities",
    versions: [
      {
        version: "1.0.0",
        sourceUrl: "https://github.com/Alice/Tool/releases/download/v1.0.0/alice.tool-1.0.0.zip",
        sha256: v1Sha,
        channels: ["stable"],
      },
    ],
  });

  const buildFetch = async (url) => {
    if (url.endsWith("alice.tool-1.0.0.zip")) return new Response(v1Zip, { status: 200 });
    return new Response("Not found", { status: 404 });
  };

  let sdkCliArgs = null;
  const mockExecSdk = (_cmd, args) => {
    sdkCliArgs = args;
    const specPath = args[2];
    const outputIndexPath = args[3];
    const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
    writeJson(outputIndexPath, {
      format: 2,
      id: "alice.mods",
      generatedAt: spec.generatedAt,
      revocations: spec.revocations,
      mods: [
        {
          id: "alice.tool",
          totalVersionCount: 1,
          versions: [
            {
              version: "1.0.0",
              artifact: { url: "../alice.tool-1.0.0/alice.tool-1.0.0.zip", size: v1Zip.byteLength, sha256: v1Sha },
            },
          ],
        },
      ],
    });
  };

  await runBuildRegistry(["--repo-root", tempRoot, "--output", path.join(tempRoot, "dist")], {
    fetchImpl: buildFetch,
    execFileSyncImpl: mockExecSdk,
  });

  // Unsigned self-hosted builds omit the private key CLI arg cleanly.
  assert.equal(sdkCliArgs.length, 4);
  const planPath = path.join(tempRoot, "dist", "publish-plan.json");
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  assert.equal(plan.cnbRepo, null);

  const prevGh = process.env.GITHUB_TOKEN;
  const prevCnb = process.env.CNB_TOKEN;
  process.env.GITHUB_TOKEN = "test-gh-token";
  delete process.env.CNB_TOKEN;
  t.after(() => {
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
    if (prevCnb === undefined) delete process.env.CNB_TOKEN;
    else process.env.CNB_TOKEN = prevCnb;
  });

  const seenHosts = new Set();
  const uploaded = [];
  const publishFetch = async (url, init = {}) => {
    const parsedUrl = new URL(url);
    seenHosts.add(parsedUrl.hostname);
    if (parsedUrl.hostname.includes("cnb.cool")) {
      throw new Error(`Unexpected CNB request when cnbRepo is null: ${url}`);
    }
    const method = init.method ?? "GET";
    if (url === "https://api.github.com/graphql" && method === "POST") {
      return new Response(JSON.stringify({ data: { repository: { r0: null } } }), { status: 200 });
    }
    if (url.startsWith("https://api.github.com/")) {
      if (method === "GET" && url.includes("/releases/tags/")) {
        return new Response("Not Found", { status: 404 });
      }
      if (method === "POST" && url.endsWith("/releases")) {
        const payload = JSON.parse(init.body);
        const relId = payload.tag_name === "index" ? 20 : 10;
        return new Response(JSON.stringify({
          id: relId,
          tag_name: payload.tag_name,
          upload_url: `https://uploads.github.com/repos/Alice/everywhere-mod-registry/releases/${relId}/assets{?name,label}`,
          assets: [],
        }), { status: 201 });
      }
    }
    if (url.startsWith("https://uploads.github.com/")) {
      const name = parsedUrl.searchParams.get("name");
      const releaseTag = url.includes("/releases/20/") ? "index" : "alice.tool-1.0.0";
      const bodyBuf = Buffer.from(init.body);
      uploaded.push(`${releaseTag}/${name}`);
      return new Response(JSON.stringify({
        id: 500 + uploaded.length,
        name,
        state: "uploaded",
        size: bodyBuf.byteLength,
        digest: `sha256:${sha256Buffer(bodyBuf)}`,
        browser_download_url: `https://github.com/Alice/everywhere-mod-registry/releases/download/${releaseTag}/${name}`,
      }), { status: 201 });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  await runPublishRegistry(["--plan", planPath], {
    fetchImpl: publishFetch,
    pushTagFn: () => {
      throw new Error("pushTagFn should not be called when cnbRepo is null");
    },
    retryDelayMs: 0,
  });

  assert.ok(![...seenHosts].some((h) => h.includes("cnb.cool")));
  assert.deepEqual(uploaded.sort(), [
    "alice.tool-1.0.0/alice.tool-1.0.0.zip",
    "index/index.json",
    "index/provenance.json",
    "index/revocations.json",
  ]);
});

test("autoupdate workflow keeps result JSON outside dist so the commit step can read it after build-registry wipes --output", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "autoupdate.yml"), "utf8");

  assert.doesNotMatch(workflow, /dist\/autoupdate-result\.json/);
  assert.match(workflow, /AUTOUPDATE_RESULT_JSON:\s*\$\{\{\s*runner\.temp\s*\}\}\/autoupdate-result\.json/);
  assert.match(workflow, /--output-json "\$AUTOUPDATE_RESULT_JSON"/);
  assert.match(workflow, /readFileSync\(process\.env\.AUTOUPDATE_RESULT_JSON/);
});

test("autoupdate: writes --output-json to an absolute path outside the repository", async (t) => {
  const tempRoot = makeTempDir();
  const resultDir = makeTempDir("everywhere-autoupdate-result-");
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(resultDir, { recursive: true, force: true });
  });

  writeJson(path.join(tempRoot, "registry.json"), createBaseRegistryConfig());
  writeJson(path.join(tempRoot, "revocations.json"), {
    format: 1,
    id: "everywhere.test",
    revocations: [],
  });
  writeJson(path.join(tempRoot, "mods", "acme.demo", "mod.json"), {
    id: "acme.demo",
    category: "utilities",
    autoupdate: {
      provider: "github-release",
      repo: "Acme/Demo",
      assetPattern: "^acme\\.demo-([0-9]+\\.[0-9]+\\.[0-9]+)\\.zip$",
    },
    versions: [
      {
        version: "1.0.0",
        sourceUrl: "https://github.com/Acme/Demo/releases/download/v1.0.0/acme.demo-1.0.0.zip",
        sha256: "0".repeat(64),
        channels: ["stable"],
      },
    ],
  });

  const resultPath = path.join(resultDir, "autoupdate-result.json");
  const result = await runAutoupdate(
    ["--repo-root", tempRoot, "--output-json", resultPath],
    {
      nowMs: Date.parse("2026-12-13T12:00:00Z"),
      fetchImpl: async (url) => {
        if (String(url).includes("/releases?per_page=20")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      },
    },
  );

  assert.equal(result.checked, 1);
  assert.equal(fs.existsSync(resultPath), true);
  const written = JSON.parse(fs.readFileSync(resultPath, "utf8"));
  assert.equal(written.checked, 1);
  assert.equal(written.updated.length, 0);
});
