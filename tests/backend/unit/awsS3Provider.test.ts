import { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import {
  AwsS3StorageProvider,
  S3PreconditionError,
} from "../../../backend/src/providers/s3StorageProvider.js";

function createTestS3Client(sendImpl?: (cmd: unknown) => Promise<unknown>): S3Client {
  const client = new S3Client({
    region: "ap-south-1",
    credentials: {
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    },
  });
  if (sendImpl) {
    vi.spyOn(client, "send").mockImplementation(sendImpl as never);
  }
  return client;
}

describe("AwsS3StorageProvider", () => {
  it("signs PutObject pre-signed URL with If-None-Match: * and ServerSideEncryption", async () => {
    const client = createTestS3Client();
    const provider = new AwsS3StorageProvider({
      bucketName: "cspl-reports-test",
      region: "ap-south-1",
      client,
    });

    const presigned = await provider.createPresignedUploadUrl({
      key: "staging/reports/apt_1/rpt_1.pdf",
      contentType: "application/pdf",
      expiresInSeconds: 300,
    });

    const parsed = new URL(presigned.uploadUrl);
    expect(parsed.pathname).toBe("/staging/reports/apt_1/rpt_1.pdf");
    const signedHeaders = parsed.searchParams.get("X-Amz-SignedHeaders") ?? "";
    expect(signedHeaders).toContain("if-none-match");
    expect(signedHeaders).toContain("x-amz-server-side-encryption");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(presigned.requiredHeaders["Content-Type"]).toBe("application/pdf");
    expect(presigned.requiredHeaders["If-None-Match"]).toBe("*");
    expect(presigned.requiredHeaders["x-amz-server-side-encryption"]).toBe("AES256");
  });

  it("sends CopyObject with destination IfNoneMatch: * and CopySourceIfMatch, and maps 412 to S3PreconditionError", async () => {
    const sentCommands: Array<{ input: Record<string, unknown> }> = [];
    const client = createTestS3Client(async (cmd) => {
      sentCommands.push(cmd as { input: Record<string, unknown> });
      if (sentCommands.length === 1) {
        return {
          VersionId: "v99",
          CopyObjectResult: {
            ETag: '"abc123"',
            ChecksumSHA256: "sha256sum",
          },
        };
      }
      const err = new Error("PreconditionFailed") as Error & {
        name: string;
        $metadata: { httpStatusCode: number };
      };
      err.name = "PreconditionFailed";
      err.$metadata = { httpStatusCode: 412 };
      throw err;
    });

    const provider = new AwsS3StorageProvider({
      bucketName: "cspl-reports-test",
      client,
    });

    const ok = await provider.promoteObjectAtomically({
      sourceKey: "staging/reports/apt_1/rpt_1.pdf",
      destinationKey: "validated/reports/apt_1/rpt_1.pdf",
      expectedSourceETag: '"src1"',
      contentType: "application/pdf",
      metadata: { appointmentid: "apt_1", reportid: "rpt_1" },
    });

    expect(ok).toEqual({
      eTag: '"abc123"',
      versionId: "v99",
      checksumSha256: "sha256sum",
    });
    expect(sentCommands[0]?.input).toMatchObject({
      Bucket: "cspl-reports-test",
      CopySource: "cspl-reports-test/staging/reports/apt_1/rpt_1.pdf",
      Key: "validated/reports/apt_1/rpt_1.pdf",
      CopySourceIfMatch: '"src1"',
      IfNoneMatch: "*",
      ServerSideEncryption: "AES256",
    });

    await expect(
      provider.promoteObjectAtomically({
        sourceKey: "staging/reports/apt_1/rpt_1.pdf",
        destinationKey: "validated/reports/apt_1/rpt_1.pdf",
        contentType: "application/pdf",
      })
    ).rejects.toBeInstanceOf(S3PreconditionError);
  });

  it("refuses deletion outside staging/* and maps 404/416 cleanly", async () => {
    const client = createTestS3Client(async (cmd) => {
      const name = (cmd as { constructor?: { name?: string } }).constructor?.name;
      if (name === "HeadObjectCommand") {
        const err = new Error("NotFound") as Error & {
          name: string;
          $metadata: { httpStatusCode: number };
        };
        err.name = "NotFound";
        err.$metadata = { httpStatusCode: 404 };
        throw err;
      }
      if (name === "GetObjectCommand") {
        const err = new Error("InvalidRange") as Error & {
          name: string;
          $metadata: { httpStatusCode: number };
        };
        err.name = "InvalidRange";
        err.$metadata = { httpStatusCode: 416 };
        throw err;
      }
      return {};
    });

    const provider = new AwsS3StorageProvider({
      bucketName: "cspl-reports-test",
      client,
    });

    await expect(provider.headObject("staging/reports/a/r.pdf")).resolves.toBeNull();
    await expect(provider.getObjectHeaderBytes("staging/reports/a/r.pdf")).resolves.toEqual(
      new Uint8Array(0)
    );
    await expect(
      provider.deleteObject("validated/reports/a/r.pdf")
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    const downloadUrl = await provider.createPresignedDownloadUrl({
      key: "validated/reports/a/r.pdf",
      versionId: "v5",
      contentType: "application/pdf",
      safeFileName: 'blood"report\n.pdf',
      expiresInSeconds: 120,
    });
    expect(downloadUrl).toContain("validated/reports/a/r.pdf");
    expect(downloadUrl).toContain("versionId=v5");
    expect(downloadUrl).toContain("response-content-disposition=attachment");
  });
});
