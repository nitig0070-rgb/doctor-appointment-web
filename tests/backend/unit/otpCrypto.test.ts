import { describe, expect, it } from "vitest";
import {
  computeOtpHmac,
  decryptSessionToken,
  encryptSessionToken,
  generateChallengeNonce,
  generateInternalCognitoPassword,
  generateOtpCode,
  hashEmailIdentifier,
  maskEmail,
  verifyOtpHmacConstantTime,
} from "../../../backend/src/security/otpCrypto.js";
import { AppError } from "../../../backend/src/types/common.js";

const TEST_HMAC_SECRET = "local-test-only-hmac-secret-at-least-32-bytes";
const TEST_SESSION_KEY = "local-test-only-session-key-at-least-32-bytes";

describe("OTP crypto & AES-256-GCM session encryption", () => {
  it("generates 6-digit OTPs, nonces, and strong internal Cognito passwords", () => {
    for (let i = 0; i < 20; i += 1) {
      expect(generateOtpCode()).toMatch(/^\d{6}$/);
    }
    expect(generateChallengeNonce()).toMatch(/^[0-9a-f]{32}$/);
    expect(generateInternalCognitoPassword().length).toBeGreaterThanOrEqual(32);
    expect(hashEmailIdentifier("User@Example.com")).toBe(
      hashEmailIdentifier("user@example.com")
    );
    expect(maskEmail("alice@example.com")).toBe("al***@example.com");
  });

  it("verifies OTP HMAC digests in constant time using equal-length buffers", () => {
    const nonce = generateChallengeNonce();
    const digest = computeOtpHmac({
      secret: TEST_HMAC_SECRET,
      email: "Patient@Example.com",
      nonce,
      otp: "042918",
    });

    expect(
      verifyOtpHmacConstantTime({
        secret: TEST_HMAC_SECRET,
        email: "patient@example.com",
        nonce,
        otp: "042918",
        expectedDigestHex: digest,
      })
    ).toBe(true);

    expect(
      verifyOtpHmacConstantTime({
        secret: TEST_HMAC_SECRET,
        email: "patient@example.com",
        nonce,
        otp: "042919",
        expectedDigestHex: digest,
      })
    ).toBe(false);

    expect(
      verifyOtpHmacConstantTime({
        secret: TEST_HMAC_SECRET,
        email: "patient@example.com",
        nonce,
        otp: "abc",
        expectedDigestHex: digest,
      })
    ).toBe(false);
  });

  it("rejects weak or missing secrets", () => {
    expect(() =>
      computeOtpHmac({ secret: "too-short", email: "a@b.com", nonce: "1", otp: "123456" })
    ).toThrow(AppError);
    expect(() => encryptSessionToken("sess", "short")).toThrow(AppError);
  });

  it("encrypts Cognito session tokens with AES-256-GCM and rejects tampering", () => {
    const rawSession = "cognito-raw-session-token-xyz-123";
    const encrypted = encryptSessionToken(rawSession, TEST_SESSION_KEY);
    expect(encrypted).not.toContain(rawSession);
    expect(decryptSessionToken(encrypted, TEST_SESSION_KEY)).toBe(rawSession);

    const parts = encrypted.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -2)}AA`;
    expect(() => decryptSessionToken(tampered, TEST_SESSION_KEY)).toThrow(AppError);
    expect(() => decryptSessionToken("invalid-format", TEST_SESSION_KEY)).toThrow(AppError);
    expect(() =>
      decryptSessionToken(encrypted, "wrong-encryption-key-at-least-32-bytes!!")
    ).toThrow(AppError);
  });
});
