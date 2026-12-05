import { describe, expect, it } from "vitest";
import {
  MAX_REPORT_FILE_BYTES,
  detectFileMagicMime,
  escapeHtml,
  sanitizeSafeUrl,
  stripControlChars,
  validateReportUploadMetadata,
  verifyReportContentMatchesDeclared,
} from "../../../backend/src/security/sanitize.js";

describe("Output encoding and URL safety", () => {
  it("strips dangerous ASCII control characters while keeping normal text", () => {
    expect(stripControlChars("Dr.\u0000 Alice\u0007\nNote")).toBe("Dr. Alice\nNote");
  });

  it("performs context-aware HTML entity escaping", () => {
    expect(escapeHtml(`<script>alert("xss")</script> & 'test'`)).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;&#x2F;script&gt; &amp; &#39;test&#39;"
    );
  });

  it("allows http/https URLs and blocks javascript:/data: schemes", () => {
    expect(sanitizeSafeUrl("https://example.com/report?id=1")).toBe(
      "https://example.com/report?id=1"
    );
    expect(() => sanitizeSafeUrl("javascript:alert(1)")).toThrow();
    expect(() => sanitizeSafeUrl("data:text/html,<script>alert(1)</script>")).toThrow();
    expect(() => sanitizeSafeUrl("not-a-url")).toThrow();
  });
});

describe("Report upload metadata and magic-byte validation", () => {
  it("accepts valid PDF, JPG, JPEG, and PNG metadata up to 5 MB", () => {
    expect(
      validateReportUploadMetadata({
        fileName: "blood-test.pdf",
        contentType: "application/pdf",
        sizeBytes: 1024,
      })
    ).toEqual({
      safeFileName: "blood-test.pdf",
      contentType: "application/pdf",
      sizeBytes: 1024,
    });

    expect(
      validateReportUploadMetadata({
        fileName: "xray.jpg",
        contentType: "image/jpeg",
        sizeBytes: MAX_REPORT_FILE_BYTES,
      }).contentType
    ).toBe("image/jpeg");

    expect(
      validateReportUploadMetadata({
        fileName: "scan.png",
        contentType: "image/png",
        sizeBytes: 2048,
      }).contentType
    ).toBe("image/png");
  });

  it("rejects files over 5 MB with 413 PAYLOAD_TOO_LARGE", () => {
    expect(() =>
      validateReportUploadMetadata({
        fileName: "huge.pdf",
        contentType: "application/pdf",
        sizeBytes: MAX_REPORT_FILE_BYTES + 1,
      })
    ).toThrow(/5 MB/);
  });

  it("rejects unsupported MIME types, zero-byte files, and mismatched extensions", () => {
    expect(() =>
      validateReportUploadMetadata({
        fileName: "malware.exe",
        contentType: "application/octet-stream",
        sizeBytes: 100,
      })
    ).toThrow(/Only PDF, JPG\/JPEG, and PNG/);

    expect(() =>
      validateReportUploadMetadata({
        fileName: "fake.pdf",
        contentType: "image/png",
        sizeBytes: 100,
      })
    ).toThrow(/does not match/);

    expect(() =>
      validateReportUploadMetadata({
        fileName: "empty.pdf",
        contentType: "application/pdf",
        sizeBytes: 0,
      })
    ).toThrow(/greater than 0/);
  });

  it("verifies magic-byte signatures for PDF, JPEG, and PNG and rejects spoofed files", () => {
    const pdfHeader = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const jpgHeader = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const exeHeader = new Uint8Array([0x4d, 0x5a, 0x90, 0x00]); // MZ executable

    expect(detectFileMagicMime(pdfHeader)).toBe("application/pdf");
    expect(detectFileMagicMime(jpgHeader)).toBe("image/jpeg");
    expect(detectFileMagicMime(pngHeader)).toBe("image/png");
    expect(detectFileMagicMime(exeHeader)).toBeNull();

    expect(() =>
      verifyReportContentMatchesDeclared({
        declaredMime: "application/pdf",
        actualSizeBytes: 1024,
        headerBytes: pdfHeader,
      })
    ).not.toThrow();

    expect(() =>
      verifyReportContentMatchesDeclared({
        declaredMime: "application/pdf",
        actualSizeBytes: 1024,
        headerBytes: exeHeader,
      })
    ).toThrow(/signature does not match/);

    expect(() =>
      verifyReportContentMatchesDeclared({
        declaredMime: "image/png",
        actualSizeBytes: 1024,
        headerBytes: jpgHeader,
      })
    ).toThrow(/signature does not match/);
  });
});
