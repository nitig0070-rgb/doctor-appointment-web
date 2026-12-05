import { createHash } from "node:crypto";
import {
  S3PreconditionError,
  type PresignedUploadResult,
  type PromoteObjectResult,
  type S3ObjectMetadata,
  type StorageProvider,
} from "../../../backend/src/providers/s3StorageProvider.js";
import { AppError } from "../../../backend/src/types/common.js";

export interface StoredMockObject {
  key: string;
  body: Uint8Array;
  contentType: string;
  eTag: string;
  versionId: string;
  checksumSha256: string;
  metadata?: Record<string, string>;
}

export class MockS3StorageProvider implements StorageProvider {
  public readonly objects = new Map<string, StoredMockObject>();
  public readonly presignedUploads: Array<{
    key: string;
    contentType: string;
    expiresInSeconds: number;
    url: string;
  }> = [];
  public readonly presignedDownloads: Array<{
    key: string;
    versionId?: string;
    url: string;
  }> = [];
  public headCallCount = 0;
  public headerReadCount = 0;
  public copyCallCount = 0;
  public deleteCallCount = 0;

  private versionCounter = 1;
  private failDeleteRemaining = new Map<string, number>();

  failDeleteForKey(key: string, times: number): void {
    this.failDeleteRemaining.set(key, times);
  }

  seedObject(params: {
    key: string;
    body: Uint8Array;
    contentType: string;
    metadata?: Record<string, string>;
  }): StoredMockObject {
    const hash = createHash("sha256").update(params.body).digest("base64");
    const eTag = `"${createHash("md5").update(params.body).digest("hex")}"`;
    const versionId = `v${this.versionCounter++}`;
    const stored: StoredMockObject = {
      key: params.key,
      body: new Uint8Array(params.body),
      contentType: params.contentType,
      eTag,
      versionId,
      checksumSha256: hash,
      metadata: params.metadata ? { ...params.metadata } : undefined,
    };
    this.objects.set(params.key, stored);
    return stored;
  }

  simulateClientPut(params: {
    key: string;
    body: Uint8Array;
    headers: Record<string, string | undefined>;
  }): { statusCode: number; eTag?: string } {
    if (params.headers["If-None-Match"] !== "*") {
      throw new AppError(403, "FORBIDDEN", "Missing signed If-None-Match header");
    }
    if (this.objects.has(params.key)) {
      throw new S3PreconditionError("412 PreconditionFailed", 412);
    }
    const stored = this.seedObject({
      key: params.key,
      body: params.body,
      contentType: params.headers["Content-Type"] ?? "application/octet-stream",
    });
    return { statusCode: 200, eTag: stored.eTag };
  }

  async createPresignedUploadUrl(params: {
    key: string;
    contentType: string;
    expiresInSeconds: number;
  }): Promise<PresignedUploadResult> {
    const url = `https://reports-mock.s3.ap-south-1.amazonaws.com/${params.key}?X-Amz-SignedHeaders=content-type%3Bhost%3Bif-none-match%3Bx-amz-server-side-encryption&X-Amz-Expires=${params.expiresInSeconds}`;
    this.presignedUploads.push({ ...params, url });
    return {
      uploadUrl: url,
      expiresInSeconds: params.expiresInSeconds,
      requiredHeaders: {
        "Content-Type": params.contentType,
        "x-amz-server-side-encryption": "AES256",
        "If-None-Match": "*",
      },
    };
  }

  async headObject(key: string): Promise<S3ObjectMetadata | null> {
    this.headCallCount += 1;
    const obj = this.objects.get(key);
    if (!obj) {
      return null;
    }
    return {
      exists: true,
      contentLength: obj.body.byteLength,
      contentType: obj.contentType,
      eTag: obj.eTag,
      versionId: obj.versionId,
      checksumSha256: obj.checksumSha256,
    };
  }

  async getObjectHeaderBytes(key: string, maxBytes = 16): Promise<Uint8Array | null> {
    this.headerReadCount += 1;
    const obj = this.objects.get(key);
    if (!obj) {
      return null;
    }
    return obj.body.slice(0, maxBytes);
  }

  async promoteObjectAtomically(params: {
    sourceKey: string;
    destinationKey: string;
    expectedSourceETag?: string;
    contentType: string;
    metadata?: Record<string, string>;
  }): Promise<PromoteObjectResult> {
    this.copyCallCount += 1;
    const source = this.objects.get(params.sourceKey);
    if (!source) {
      throw new AppError(400, "BAD_REQUEST", "Source object not found");
    }
    if (params.expectedSourceETag && source.eTag !== params.expectedSourceETag) {
      throw new S3PreconditionError("412 PreconditionFailed: CopySourceIfMatch", 412);
    }
    if (this.objects.has(params.destinationKey)) {
      throw new S3PreconditionError("412 PreconditionFailed: Destination IfNoneMatch", 412);
    }

    const copied = this.seedObject({
      key: params.destinationKey,
      body: source.body,
      contentType: params.contentType,
      metadata: params.metadata,
    });

    return {
      eTag: copied.eTag,
      versionId: copied.versionId,
      checksumSha256: copied.checksumSha256,
    };
  }

  async deleteObject(key: string): Promise<void> {
    this.deleteCallCount += 1;
    if (!key.startsWith("staging/")) {
      throw new AppError(403, "FORBIDDEN", "Delete restricted strictly to staging/*");
    }

    const remainingFailures = this.failDeleteRemaining.get(key) ?? 0;
    if (remainingFailures > 0) {
      this.failDeleteRemaining.set(key, remainingFailures - 1);
      throw new AppError(500, "INTERNAL_ERROR", "Simulated S3 delete failure");
    }

    this.objects.delete(key);
  }

  async createPresignedDownloadUrl(params: {
    key: string;
    contentType: string;
    safeFileName: string;
    expiresInSeconds: number;
    versionId?: string;
  }): Promise<string> {
    const cleanFileName = params.safeFileName.replace(/["\\\r\n]/g, "_");
    const url = `https://reports-mock.s3.ap-south-1.amazonaws.com/${params.key}?versionId=${encodeURIComponent(
      params.versionId ?? ""
    )}&response-content-disposition=${encodeURIComponent(
      `attachment; filename="${cleanFileName}"`
    )}&response-content-type=${encodeURIComponent(params.contentType)}`;
    this.presignedDownloads.push({
      key: params.key,
      versionId: params.versionId,
      url,
    });
    return url;
  }
}
