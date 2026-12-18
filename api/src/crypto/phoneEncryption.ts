import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";

/**
 * Envelope encryption + HMAC blind-index helpers for member phone numbers.
 *
 * - Data Encryption Key (DEK): fresh 256-bit random key per phone number,
 *   encrypting the plaintext with AES-256-GCM.
 * - Key Encryption Key (KEK / KMS key): wraps the DEK. Identified by `keyId`
 *   so multiple key versions can coexist during key rotation.
 * - Blind index: HMAC-SHA256(blindIndexKey, phoneNumber) for equality lookups
 *   without decrypting rows.
 */

export interface KmsProvider {
  wrapKey(dek: Buffer, keyId: string): Buffer;
  unwrapKey(wrappedDek: Buffer, keyId: string): Buffer;
}

export interface EncryptedPhoneEnvelope {
  keyId: string;
  /** Compact versioned string: v1:<keyId>:<ivHex>:<tagHex>:<wrappedDekHex>:<ciphertextHex> */
  ciphertext: string;
}

const DEFAULT_KEY_ID = process.env.PHONE_KMS_KEY_ID || "local-v1";

function parseKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === 32) {
    return b64;
  }
  return createHmac("sha256", "harvestlock-key-derivation").update(trimmed).digest();
}

function loadKmsKeys(): Map<string, Buffer> {
  const keys = new Map<string, Buffer>();
  const json = process.env.PHONE_KMS_KEYS_JSON;
  if (json) {
    const parsed = JSON.parse(json) as Record<string, string>;
    for (const [id, material] of Object.entries(parsed)) {
      keys.set(id, parseKeyMaterial(material));
    }
  }
  if (!keys.has(DEFAULT_KEY_ID)) {
    const master = process.env.PHONE_KMS_MASTER_KEY;
    if (master) {
      keys.set(DEFAULT_KEY_ID, parseKeyMaterial(master));
    } else if (process.env.NODE_ENV !== "production") {
      // Deterministic non-production fallback so local dev and unit tests work
      // without extra env setup; production must set PHONE_KMS_MASTER_KEY.
      keys.set(
        DEFAULT_KEY_ID,
        createHmac("sha256", "harvestlock-dev-kms").update(DEFAULT_KEY_ID).digest(),
      );
    } else {
      throw new Error("PHONE_KMS_MASTER_KEY or PHONE_KMS_KEYS_JSON must be set in production");
    }
  }
  return keys;
}

export function createLocalKmsProvider(keyMap?: Map<string, Buffer>): KmsProvider {
  const keys = keyMap ?? loadKmsKeys();

  return {
    wrapKey(dek: Buffer, keyId: string): Buffer {
      const kek = keys.get(keyId);
      if (!kek) throw new Error(`Unknown KMS keyId: ${keyId}`);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", kek, iv);
      const encrypted = Buffer.concat([cipher.update(dek), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, encrypted]);
    },
    unwrapKey(wrappedDek: Buffer, keyId: string): Buffer {
      const kek = keys.get(keyId);
      if (!kek) throw new Error(`Unknown KMS keyId: ${keyId}`);
      if (wrappedDek.length < 28) throw new Error("Invalid wrapped DEK");
      const iv = wrappedDek.subarray(0, 12);
      const tag = wrappedDek.subarray(12, 28);
      const encrypted = wrappedDek.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", kek, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]);
    },
  };
}

function getBlindIndexKey(): Buffer {
  const raw = process.env.PHONE_BLIND_INDEX_KEY;
  if (raw) return parseKeyMaterial(raw);
  if (process.env.NODE_ENV !== "production") {
    return createHmac("sha256", "harvestlock-dev-blind-index").update("v1").digest();
  }
  throw new Error("PHONE_BLIND_INDEX_KEY must be set in production");
}

export function computePhoneBlindIndex(
  phoneNumber: string,
  blindIndexKey: Buffer = getBlindIndexKey(),
): string {
  return createHmac("sha256", blindIndexKey).update(phoneNumber.trim()).digest("hex");
}

export function encryptPhoneNumber(
  phoneNumber: string,
  options?: { keyId?: string; kms?: KmsProvider },
): EncryptedPhoneEnvelope {
  const keyId = options?.keyId ?? DEFAULT_KEY_ID;
  const kms = options?.kms ?? createLocalKmsProvider();
  const dek = randomBytes(32);
  const iv = randomBytes(12);

  const cipher = createCipheriv("aes-256-gcm", dek, iv);
  const encrypted = Buffer.concat([cipher.update(phoneNumber, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrappedDek = kms.wrapKey(dek, keyId);

  const ciphertext = [
    "v1",
    keyId,
    iv.toString("hex"),
    tag.toString("hex"),
    wrappedDek.toString("hex"),
    encrypted.toString("hex"),
  ].join(":");

  return { keyId, ciphertext };
}

export function decryptPhoneNumber(
  envelope: string,
  options?: { kms?: KmsProvider },
): string {
  const parts = envelope.split(":");
  if (parts.length !== 6 || parts[0] !== "v1") {
    throw new Error("Unsupported encrypted phone envelope format");
  }
  const [, keyId, ivHex, tagHex, wrappedDekHex, encryptedHex] = parts;
  const kms = options?.kms ?? createLocalKmsProvider();
  const dek = kms.unwrapKey(Buffer.from(wrappedDekHex!, "hex"), keyId!);

  const decipher = createDecipheriv("aes-256-gcm", dek, Buffer.from(ivHex!, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex!, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedHex!, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function rotatePhoneEnvelope(
  envelope: string,
  newKeyId: string,
  options?: { kms?: KmsProvider },
): EncryptedPhoneEnvelope {
  const plaintext = decryptPhoneNumber(envelope, options);
  return encryptPhoneNumber(plaintext, { keyId: newKeyId, kms: options?.kms });
}
