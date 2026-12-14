import crypto from "node:crypto";

export const REVOCATIONS_SIGNING_DOMAIN = "everywhere-mod-revocations-v1\n";
export const PROVENANCE_SIGNING_DOMAIN = "everywhere-mod-provenance-v1\n";
export const SIGNATURE_PREFIX = "ecdsa-p256:";
const P256_SIGNATURE_BYTES = 64;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Compares strings strictly by UTF-16 code unit order (matching .NET StringComparer.Ordinal).
 */
function compareOrdinal(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Recursively canonicalizes JSON values by sorting object keys ordinally
 * and optionally omitting null/undefined object properties.
 */
export function canonicalizeJsonValue(value, { omitNulls = false } = {}) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item, { omitNulls }));
  }

  if (isPlainObject(value)) {
    const result = {};
    const keys = Object.keys(value).sort(compareOrdinal);
    for (const key of keys) {
      const prop = value[key];
      if (prop === undefined) continue;
      if (omitNulls && prop === null) continue;
      result[key] = canonicalizeJsonValue(prop, { omitNulls });
    }
    return result;
  }

  return value;
}

/**
 * Builds the deterministic UTF-8 canonical payload signed by ECDSA P-256.
 */
export function createCanonicalSigningPayload(domainHeader, document, { omitNulls = false } = {}) {
  if (typeof domainHeader !== "string" || domainHeader.length === 0) {
    throw new Error("domainHeader must be a non-empty string.");
  }
  if (!isPlainObject(document)) {
    throw new Error("document must be a plain JSON object.");
  }

  const unsigned = { ...document };
  delete unsigned.signature;

  const canonical = canonicalizeJsonValue(unsigned, { omitNulls });
  return Buffer.concat([
    Buffer.from(domainHeader, "utf8"),
    Buffer.from(JSON.stringify(canonical), "utf8"),
  ]);
}

function assertP256Key(keyObject, label) {
  if (keyObject.asymmetricKeyType !== "ec" || keyObject.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error(`${label} must be an ECDSA P-256 (prime256v1) key.`);
  }
}

/**
 * Derives the `ecdsa-p256:<base64-spki>` public key string from a PKCS#8 PEM private key.
 */
export function derivePublicKeyFromPem(privateKeyPem) {
  if (typeof privateKeyPem !== "string" || privateKeyPem.trim().length === 0) {
    throw new Error("privateKeyPem must be a non-empty PEM string.");
  }

  const privateKey = crypto.createPrivateKey(privateKeyPem);
  assertP256Key(privateKey, "Signing private key");

  const publicKey = crypto.createPublicKey(privateKey);
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  return `${SIGNATURE_PREFIX}${spkiDer.toString("base64")}`;
}

/**
 * Signs a canonical companion document using ECDSA P-256 (IEEE P1363 format).
 */
export function signCanonicalDocument(domainHeader, document, privateKeyPem) {
  const publicKey = derivePublicKeyFromPem(privateKeyPem);
  const withPublicKey = {
    ...document,
    publicKey,
  };
  delete withPublicKey.signature;

  const payload = createCanonicalSigningPayload(domainHeader, withPublicKey);
  const signatureBytes = crypto.sign("sha256", payload, {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });

  if (signatureBytes.byteLength !== P256_SIGNATURE_BYTES) {
    throw new Error(`Unexpected P-256 signature length: ${signatureBytes.byteLength}`);
  }

  return {
    ...withPublicKey,
    signature: `${SIGNATURE_PREFIX}${signatureBytes.toString("base64")}`,
  };
}

/**
 * Verifies a canonical companion document signature against its embedded (and optional expected) public key.
 */
export function verifyCanonicalDocument(domainHeader, document, expectedPublicKey = null) {
  if (!isPlainObject(document)) {
    return false;
  }

  const { publicKey, signature } = document;
  if (typeof publicKey !== "string" || !publicKey.startsWith(SIGNATURE_PREFIX)) {
    return false;
  }
  if (expectedPublicKey && publicKey !== expectedPublicKey) {
    return false;
  }
  if (typeof signature !== "string" || !signature.startsWith(SIGNATURE_PREFIX)) {
    return false;
  }

  const sigBase64 = signature.slice(SIGNATURE_PREFIX.length);
  const sigBytes = Buffer.from(sigBase64, "base64");
  if (sigBytes.byteLength !== P256_SIGNATURE_BYTES) {
    return false;
  }

  let keyObject;
  try {
    const spkiDer = Buffer.from(publicKey.slice(SIGNATURE_PREFIX.length), "base64");
    keyObject = crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
    assertP256Key(keyObject, "Embedded public key");
  } catch {
    return false;
  }

  try {
    const payload = createCanonicalSigningPayload(domainHeader, document);
    return crypto.verify(
      "sha256",
      payload,
      { key: keyObject, dsaEncoding: "ieee-p1363" },
      sigBytes,
    );
  } catch {
    return false;
  }
}
