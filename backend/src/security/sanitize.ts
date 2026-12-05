import { z } from "zod";
import { AppError } from "../types/common.js";

export const MAX_REPORT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

export const ALLOWED_REPORT_MIME_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
] as const;

export type AllowedReportMimeType = (typeof ALLOWED_REPORT_MIME_TYPES)[number];

const EXTENSION_TO_MIME: Record<string, AllowedReportMimeType> = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

// Defense-in-depth probe detection (used alongside Zod strict schemas + parameterized DynamoDB + output encoding).
const XSS_PROBE_PATTERNS: readonly RegExp[] = [
  /<\s*\/?\s*script\b/i,
  /<\s*iframe\b/i,
  /<\s*object\b/i,
  /<\s*embed\b/i,
  /\bon[a-z]+\s*=/i,
  /\b(?:javascript|vbscript)\s*:/i,
  /\bdata\s*:\s*text\/html/i,
];

const SQLI_PROBE_PATTERNS: readonly RegExp[] = [
  /(['"`])\s*(?:OR|AND)\s+(?:\d+\s*=\s*\d+|['"`]?\w+['"`]?\s*=\s*['"`]?\w+['"`]?)/i,
  /\bUNION\s+(?:ALL\s+)?SELECT\b/i,
  /;\s*(?:DROP|DELETE|TRUNCATE|ALTER|INSERT|UPDATE)\s+/i,
  /(?:--|\*\/)\s*$/,
  /\bSLEEP\s*\(\s*\d+\s*\)/i,
];

export function stripControlChars(input: string): string {
  return input.replace(CONTROL_CHARS_RE, "");
}

/**
 * Context-aware HTML entity encoding for safely embedding untrusted text in HTML/email templates.
 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\//g, "&#x2F;");
}

export function containsSuspiciousPayload(input: string): {
  suspicious: boolean;
  reason?: "XSS" | "SQLI";
} {
  for (const pattern of XSS_PROBE_PATTERNS) {
    if (pattern.test(input)) {
      return { suspicious: true, reason: "XSS" };
    }
  }
  for (const pattern of SQLI_PROBE_PATTERNS) {
    if (pattern.test(input)) {
      return { suspicious: true, reason: "SQLI" };
    }
  }
  return { suspicious: false };
}

export function assertSafeUserText(input: string, fieldName: string): string {
  const cleaned = stripControlChars(input).trim();
  const check = containsSuspiciousPayload(cleaned);
  if (check.suspicious) {
    throw new AppError(
      400,
      "BAD_REQUEST",
      `Invalid characters or unsafe payload detected in ${fieldName}`,
      { field: fieldName, category: check.reason }
    );
  }
  return cleaned;
}

export function safeTextSchema(options: {
  field: string;
  min?: number;
  max: number;
  pattern?: RegExp;
  patternMessage?: string;
}) {
  return z
    .string()
    .transform((val) => stripControlChars(val).trim())
    .pipe(
      z
        .string()
        .min(options.min ?? 1, `${options.field} must be at least ${options.min ?? 1} characters`)
        .max(options.max, `${options.field} must be at most ${options.max} characters`)
        .refine(
          (val) => !options.pattern || options.pattern.test(val),
          options.patternMessage ?? `${options.field} contains unsupported characters`
        )
        .refine(
          (val) => !containsSuspiciousPayload(val).suspicious,
          `${options.field} contains unsafe input`
        )
    );
}

export function sanitizeSafeUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError(400, "BAD_REQUEST", "Invalid URL format");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AppError(400, "BAD_REQUEST", "Unsupported URL scheme");
  }
  return parsed.toString();
}

export function detectFileMagicMime(headerBytes: Uint8Array): AllowedReportMimeType | null {
  // PDF: %PDF- (25 50 44 46 2D)
  if (
    headerBytes.length >= 5 &&
    headerBytes[0] === 0x25 &&
    headerBytes[1] === 0x50 &&
    headerBytes[2] === 0x44 &&
    headerBytes[3] === 0x46 &&
    headerBytes[4] === 0x2d
  ) {
    return "application/pdf";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    headerBytes.length >= 8 &&
    headerBytes[0] === 0x89 &&
    headerBytes[1] === 0x50 &&
    headerBytes[2] === 0x4e &&
    headerBytes[3] === 0x47 &&
    headerBytes[4] === 0x0d &&
    headerBytes[5] === 0x0a &&
    headerBytes[6] === 0x1a &&
    headerBytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (
    headerBytes.length >= 3 &&
    headerBytes[0] === 0xff &&
    headerBytes[1] === 0xd8 &&
    headerBytes[2] === 0xff
  ) {
    return "image/jpeg";
  }

  return null;
}

export function validateReportUploadMetadata(params: {
  fileName: string;
  contentType: string;
  sizeBytes: number;
}): { safeFileName: string; contentType: AllowedReportMimeType; sizeBytes: number } {
  const safeFileName = assertSafeUserText(params.fileName, "fileName").replace(/[\\/]/g, "_");
  if (!safeFileName || safeFileName.length > 180) {
    throw new AppError(400, "BAD_REQUEST", "Invalid file name");
  }

  const dotIdx = safeFileName.lastIndexOf(".");
  const ext = dotIdx >= 0 ? safeFileName.slice(dotIdx).toLowerCase() : "";
  const expectedMimeFromExt = EXTENSION_TO_MIME[ext];

  if (
    !expectedMimeFromExt ||
    !(ALLOWED_REPORT_MIME_TYPES as readonly string[]).includes(params.contentType)
  ) {
    throw new AppError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Only PDF, JPG/JPEG, and PNG files are allowed"
    );
  }

  if (expectedMimeFromExt !== params.contentType) {
    throw new AppError(
      400,
      "BAD_REQUEST",
      "File extension does not match declared content type"
    );
  }

  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0) {
    throw new AppError(400, "BAD_REQUEST", "File size must be greater than 0 bytes");
  }

  if (params.sizeBytes > MAX_REPORT_FILE_BYTES) {
    throw new AppError(
      413,
      "PAYLOAD_TOO_LARGE",
      "File exceeds maximum allowed size of 5 MB"
    );
  }

  return {
    safeFileName,
    contentType: params.contentType as AllowedReportMimeType,
    sizeBytes: params.sizeBytes,
  };
}

export function verifyReportContentMatchesDeclared(params: {
  declaredMime: AllowedReportMimeType;
  actualSizeBytes: number;
  headerBytes: Uint8Array;
}): void {
  if (params.actualSizeBytes <= 0 || params.actualSizeBytes > MAX_REPORT_FILE_BYTES) {
    throw new AppError(
      413,
      "PAYLOAD_TOO_LARGE",
      "Uploaded file size violates the 5 MB limit"
    );
  }

  const detected = detectFileMagicMime(params.headerBytes);
  if (!detected || detected !== params.declaredMime) {
    throw new AppError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Uploaded file signature does not match an authorized PDF, JPEG, or PNG format"
    );
  }
}
