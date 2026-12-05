import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { AppError } from "../types/common.js";

export interface S3ObjectMetadata {
  exists: true;
  contentLength: number;
  contentType?: string;
  eTag?: string;
  versionId?: string;
  checksumSha256?: string;
}

export interface PresignedUploadResult {
  uploadUrl: string;
  expiresInSeconds: number;
  requiredHeaders: {
    "Content-Type": string;
    "x-amz-server-side-encryption": "AES256";
    "If-None-Match": "*";
  };
}

export interface PromoteObjectResult {
  eTag?: string;
  versionId?: string;
  checksumSha256?: string;
}

export class S3PreconditionError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 412) {
    super(message);
    this.name = "S3PreconditionError";
    this.statusCode = statusCode;
  }
}

export interface StorageProvider {
  createPresignedUploadUrl(params: {
    key: string;
    contentType: string;
    expiresInSeconds: number;
  }): Promise<PresignedUploadResult>;

  headObject(key: string): Promise<S3ObjectMetadata | null>;

  getObjectHeaderBytes(key: string, maxBytes?: number): Promise<Uint8Array | null>;

  promoteObjectAtomically(params: {
    sourceKey: string;
    destinationKey: string;
    expectedSourceETag?: string;
    contentType: string;
    metadata?: Record<string, string>;
  }): Promise<PromoteObjectResult>;

  deleteObject(key: string): Promise<void>;

  createPresignedDownloadUrl(params: {
    key: string;
    contentType: string;
    safeFileName: string;
    expiresInSeconds: number;
    versionId?: string;
  }): Promise<string>;
}

function encodeCopySource(bucketName: string, key: string): string {
  const encodedKey = key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${bucketName}/${encodedKey}`;
}

function getHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const meta = (err as { $metadata?: { httpStatusCode?: number } }).$metadata;
  return meta?.httpStatusCode;
}

function getErrorName(err: unknown): string {
  if (!err || typeof err !== "object") {
    return "";
  }
  return String(
    (err as { name?: string; Code?: string }).name ??
      (err as { Code?: string }).Code ??
      ""
  );
}

function isNotFoundError(err: unknown): boolean {
  const status = getHttpStatus(err);
  const name = getErrorName(err);
  return status === 404 || name === "NotFound" || name === "NoSuchKey";
}

function isPreconditionOrConflictError(err: unknown): boolean {
  const status = getHttpStatus(err);
  const name = getErrorName(err);
  return (
    status === 412 ||
    status === 409 ||
    name === "PreconditionFailed" ||
    name === "ConditionalRequestConflict"
  );
}

function isInvalidRangeError(err: unknown): boolean {
  const status = getHttpStatus(err);
  const name = getErrorName(err);
  return status === 416 || name === "InvalidRange";
}

export class AwsS3StorageProvider implements StorageProvider {
  private readonly client: S3Client;
  private readonly bucketName: string;

  constructor(params: {
    bucketName: string;
    region?: string;
    client?: S3Client;
  }) {
    if (!params.bucketName.trim()) {
      throw new AppError(500, "INTERNAL_ERROR", "Medical reports storage is not configured");
    }
    this.bucketName = params.bucketName.trim();
    this.client = params.client ?? new S3Client({ region: params.region ?? "ap-south-1" });
  }

  async createPresignedUploadUrl(params: {
    key: string;
    contentType: string;
    expiresInSeconds: number;
  }): Promise<PresignedUploadResult> {
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: params.key,
      ContentType: params.contentType,
      ServerSideEncryption: "AES256",
      IfNoneMatch: "*",
    });

    const uploadUrl = await getSignedUrl(this.client, command, {
      expiresIn: params.expiresInSeconds,
    });

    return {
      uploadUrl,
      expiresInSeconds: params.expiresInSeconds,
      requiredHeaders: {
        "Content-Type": params.contentType,
        "x-amz-server-side-encryption": "AES256",
        "If-None-Match": "*",
      },
    };
  }

  async headObject(key: string): Promise<S3ObjectMetadata | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        })
      );

      return {
        exists: true,
        contentLength: Number(response.ContentLength ?? 0),
        contentType: response.ContentType,
        eTag: response.ETag,
        versionId: response.VersionId,
        checksumSha256: response.ChecksumSHA256,
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw new AppError(500, "INTERNAL_ERROR", "Unable to verify uploaded report metadata");
    }
  }

  async getObjectHeaderBytes(key: string, maxBytes = 16): Promise<Uint8Array | null> {
    const boundedMax = Math.max(1, Math.min(maxBytes, 64));
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucketName,
          Key: key,
          Range: `bytes=0-${boundedMax - 1}`,
        })
      );
      if (!response.Body) {
        return new Uint8Array(0);
      }
      return await response.Body.transformToByteArray();
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      if (isInvalidRangeError(err)) {
        return new Uint8Array(0);
      }
      throw new AppError(500, "INTERNAL_ERROR", "Unable to inspect uploaded report contents");
    }
  }

  async promoteObjectAtomically(params: {
    sourceKey: string;
    destinationKey: string;
    expectedSourceETag?: string;
    contentType: string;
    metadata?: Record<string, string>;
  }): Promise<PromoteObjectResult> {
    try {
      const response = await this.client.send(
        new CopyObjectCommand({
          Bucket: this.bucketName,
          CopySource: encodeCopySource(this.bucketName, params.sourceKey),
          Key: params.destinationKey,
          CopySourceIfMatch: params.expectedSourceETag,
          IfNoneMatch: "*",
          ContentType: params.contentType,
          MetadataDirective: "REPLACE",
          Metadata: params.metadata,
          ServerSideEncryption: "AES256",
        })
      );

      return {
        eTag: response.CopyObjectResult?.ETag,
        versionId: response.VersionId,
        checksumSha256: response.CopyObjectResult?.ChecksumSHA256,
      };
    } catch (err) {
      if (isPreconditionOrConflictError(err)) {
        throw new S3PreconditionError(
          "Report promotion precondition failed",
          getHttpStatus(err) ?? 412
        );
      }
      if (isNotFoundError(err)) {
        throw new AppError(400, "BAD_REQUEST", "Uploaded report object was not found");
      }
      throw new AppError(500, "INTERNAL_ERROR", "Unable to finalize validated medical report");
    }
  }

  async deleteObject(key: string): Promise<void> {
    if (!key.startsWith("staging/")) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Report deletion is restricted strictly to staging objects"
      );
    }
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        })
      );
    } catch (err) {
      if (isNotFoundError(err)) {
        return;
      }
      throw new AppError(500, "INTERNAL_ERROR", "Unable to clean up staging report object");
    }
  }

  async createPresignedDownloadUrl(params: {
    key: string;
    contentType: string;
    safeFileName: string;
    expiresInSeconds: number;
    versionId?: string;
  }): Promise<string> {
    const cleanFileName = params.safeFileName.replace(/["\\\r\n]/g, "_");
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: params.key,
      VersionId: params.versionId,
      ResponseContentType: params.contentType,
      ResponseContentDisposition: `attachment; filename="${cleanFileName}"`,
    });

    return getSignedUrl(this.client, command, {
      expiresIn: params.expiresInSeconds,
    });
  }
}
