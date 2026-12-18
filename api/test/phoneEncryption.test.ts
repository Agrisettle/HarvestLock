import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  computePhoneBlindIndex,
  createLocalKmsProvider,
  decryptPhoneNumber,
  encryptPhoneNumber,
  rotatePhoneEnvelope,
} from "../src/crypto/phoneEncryption.js";

describe("crypto/phoneEncryption", () => {
  it("encrypts and decrypts a phone number with envelope encryption", () => {
    const phone = "+2348012345678";
    const { keyId, ciphertext } = encryptPhoneNumber(phone);

    expect(keyId).toBe("local-v1");
    expect(ciphertext).not.toContain("2348012345678");
    expect(ciphertext).not.toContain(phone);
    expect(decryptPhoneNumber(ciphertext)).toBe(phone);
  });

  it("uses a fresh DEK and IV per encryption so identical phones produce different ciphertexts", () => {
    const phone = "+2348098765432";
    const first = encryptPhoneNumber(phone);
    const second = encryptPhoneNumber(phone);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  it("computes deterministic HMAC blind indexes for lookups", () => {
    const key = randomBytes(32);
    const idx1 = computePhoneBlindIndex("+2348012345678", key);
    const idx2 = computePhoneBlindIndex(" +2348012345678 ", key);
    const idxOther = computePhoneBlindIndex("+2348098765432", key);

    expect(idx1).toBe(idx2);
    expect(idx1).not.toBe(idxOther);
    expect(idx1).toMatch(/^[0-9a-f]{64}$/);
  });

  it("supports key rotation across KMS key versions", () => {
    const keys = new Map<string, Buffer>([
      ["kms-v1", randomBytes(32)],
      ["kms-v2", randomBytes(32)],
    ]);
    const kms = createLocalKmsProvider(keys);

    const phone = "+2348011122233";
    const v1 = encryptPhoneNumber(phone, { keyId: "kms-v1", kms });
    expect(v1.keyId).toBe("kms-v1");

    const v2 = rotatePhoneEnvelope(v1.ciphertext, "kms-v2", { kms });
    expect(v2.keyId).toBe("kms-v2");
    expect(v2.ciphertext).toMatch(/^v1:kms-v2:/);
    expect(decryptPhoneNumber(v2.ciphertext, { kms })).toBe(phone);
  });

  it("produces database-dumpable rows with no plaintext phone numbers", () => {
    const phone = "+2348055566677";
    const { keyId, ciphertext } = encryptPhoneNumber(phone);
    const blindIndex = computePhoneBlindIndex(phone);

    const simulatedDbDump = JSON.stringify({
      phone_number: null,
      phone_encrypted: ciphertext,
      phone_blind_index: blindIndex,
      phone_key_id: keyId,
    });

    expect(simulatedDbDump).not.toContain(phone);
    expect(simulatedDbDump).not.toContain("8055566677");
  });
});
