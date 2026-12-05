import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { AppError } from "../types/common.js";

const MIN_SECRET_LENGTH = 32;
export const OTP_TTL_SECONDS = 5 * 60; // 5 minutes
export const OTP_COOLDOWN_SECONDS = 60; // 60 seconds
export const OTP_MAX_ATTEMPTS = 3;

export function assertStrongSecret(secret: string, label: string): string {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new AppError(
      500,
      "INTERNAL_ERROR",
      `${label} must be configured and at least ${MIN_SECRET_LENGTH} characters`
    );
  }
  return secret;
}

export function generateOtpCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function generateChallengeNonce(): string {
  return randomBytes(16).toString("hex");
}

export function generateInternalCognitoPassword(): string {
  return `${randomBytes(24).toString("base64url")}A1!a`;
}

export function hashEmailIdentifier(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase(), "utf8").digest("hex");
}

export function maskEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  const [local, domain] = normalized.split("@");
  if (!local || !domain) return "***";
  const visible = local.length <= 2 ? local[0] ?? "*" : `${local.slice(0, 2)}***`;
  return `${visible}@${domain}`;
}

export function computeOtpHmac(params: {
  secret: string;
  email: string;
  nonce: string;
  otp: string;
}): string {
  assertStrongSecret(params.secret, "OTP_HMAC_SECRET");
  return createHmac("sha256", params.secret)
    .update(`${params.email.trim().toLowerCase()}:${params.nonce}:${params.otp}`, "utf8")
    .digest("hex");
}

export function verifyOtpHmacConstantTime(params: {
  secret: string;
  email: string;
  nonce: string;
  otp: string;
  expectedDigestHex: string;
}): boolean {
  if (!/^\d{6}$/.test(params.otp)) {
    return false;
  }
  if (!/^[0-9a-f]{64}$/i.test(params.expectedDigestHex)) {
    return false;
  }

  const computedHex = computeOtpHmac({
    secret: params.secret,
    email: params.email,
    nonce: params.nonce,
    otp: params.otp,
  });

  const computedBuf = Buffer.from(computedHex, "hex");
  const expectedBuf = Buffer.from(params.expectedDigestHex, "hex");

  if (computedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(computedBuf, expectedBuf);
}

function deriveAesKey(secret: string): Buffer {
  assertStrongSecret(secret, "SESSION_ENCRYPTION_KEY");
  return createHash("sha256").update(secret, "utf8").digest();
}

export function encryptSessionToken(plaintextSession: string, secret: string): string {
  if (!plaintextSession) {
    throw new AppError(500, "INTERNAL_ERROR", "Missing Cognito session to encrypt");
  }
  const key = deriveAesKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintextSession, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${authTag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptSessionToken(encryptedBlob: string, secret: string): string {
  const parts = encryptedBlob.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid authentication session state");
  }

  try {
    const key = deriveAesKey(secret);
    const iv = Buffer.from(parts[0], "base64url");
    const authTag = Buffer.from(parts[1], "base64url");
    const ciphertext = Buffer.from(parts[2], "base64url");

    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    throw new AppError(401, "UNAUTHORIZED", "Invalid or expired authentication session");
  }
}
