import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { z } from "zod";
import { AppError } from "../types/common.js";
import type { BackendConfig } from "./env.js";

const DEFAULT_CACHE_TTL_SECONDS = 300;
const MIN_SECRET_LENGTH = 16;

export interface AppSecrets {
  razorpayKeySecret: string;
  razorpayWebhookSecret: string;
  razorpayWebhookSecretPrevious?: string;
  razorpayWebhookSecretPreviousExpiresAt?: string;
  otpHmacSecret?: string;
  sessionEncryptionKey?: string;
  brevoApiKey?: string;
  brevoSenderEmail?: string;
  brevoSenderName?: string;
}

const secretsPayloadSchema = z
  .object({
    razorpayKeySecret: z.string().trim().min(MIN_SECRET_LENGTH),
    razorpayWebhookSecret: z.string().trim().min(MIN_SECRET_LENGTH),
    razorpayWebhookSecretPrevious: z.string().trim().min(MIN_SECRET_LENGTH).optional(),
    razorpayWebhookSecretPreviousExpiresAt: z
      .string()
      .trim()
      .refine((v) => Number.isFinite(Date.parse(v)), {
        message: "razorpayWebhookSecretPreviousExpiresAt must be an ISO-8601 timestamp",
      })
      .optional(),
    otpHmacSecret: z.string().trim().min(MIN_SECRET_LENGTH).optional(),
    sessionEncryptionKey: z.string().trim().min(MIN_SECRET_LENGTH).optional(),
    brevoApiKey: z.string().trim().min(MIN_SECRET_LENGTH).optional(),
    brevoSenderEmail: z
      .string()
      .trim()
      .email("brevoSenderEmail must be a valid email address")
      .max(254)
      .transform((v) => v.toLowerCase())
      .optional(),
    brevoSenderName: z.string().trim().min(1).max(80).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.razorpayWebhookSecretPrevious && !val.razorpayWebhookSecretPreviousExpiresAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["razorpayWebhookSecretPreviousExpiresAt"],
        message:
          "razorpayWebhookSecretPreviousExpiresAt is required when razorpayWebhookSecretPrevious is configured",
      });
    }
  });

export interface SecretsLoader {
  getSecrets(forceRefresh?: boolean): Promise<AppSecrets>;
  clearCache(): void;
}

export function createSecretsLoader(options: {
  config: Pick<
    BackendConfig,
    | "NODE_ENV"
    | "AWS_REGION"
    | "APP_SECRETS_ARN"
    | "RAZORPAY_KEY_SECRET"
    | "RAZORPAY_WEBHOOK_SECRET"
    | "RAZORPAY_WEBHOOK_SECRET_PREVIOUS"
    | "RAZORPAY_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT"
    | "OTP_HMAC_SECRET"
    | "SESSION_ENCRYPTION_KEY"
  > &
    Partial<
      Pick<
        BackendConfig,
        "BREVO_API_KEY" | "BREVO_SENDER_EMAIL" | "BREVO_SENDER_NAME"
      >
    >;
  client?: Pick<SecretsManagerClient, "send">;
  cacheTtlSeconds?: number;
  nowSeconds?: () => number;
}): SecretsLoader {
  const ttlSeconds = Math.max(1, options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS);
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const secretArn = options.config.APP_SECRETS_ARN.trim();

  let cachedValue: AppSecrets | undefined;
  let cachedAtEpoch = 0;
  let inFlightPromise: Promise<AppSecrets> | undefined;
  let clientInstance: Pick<SecretsManagerClient, "send"> | undefined = options.client;

  function getClient(): Pick<SecretsManagerClient, "send"> {
    if (!clientInstance) {
      clientInstance = new SecretsManagerClient({ region: options.config.AWS_REGION });
    }
    return clientInstance;
  }

  async function fetchFromSource(): Promise<AppSecrets> {
    if (!secretArn) {
      if (options.config.NODE_ENV === "production") {
        throw new AppError(
          500,
          "INTERNAL_ERROR",
          "APP_SECRETS_ARN must be configured in production"
        );
      }

      const fallbackInput = {
        razorpayKeySecret: options.config.RAZORPAY_KEY_SECRET,
        razorpayWebhookSecret: options.config.RAZORPAY_WEBHOOK_SECRET,
        ...(options.config.RAZORPAY_WEBHOOK_SECRET_PREVIOUS
          ? {
              razorpayWebhookSecretPrevious:
                options.config.RAZORPAY_WEBHOOK_SECRET_PREVIOUS,
            }
          : {}),
        ...(options.config.RAZORPAY_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT
          ? {
              razorpayWebhookSecretPreviousExpiresAt:
                options.config.RAZORPAY_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT,
            }
          : {}),
        ...(options.config.OTP_HMAC_SECRET
          ? { otpHmacSecret: options.config.OTP_HMAC_SECRET }
          : {}),
        ...(options.config.SESSION_ENCRYPTION_KEY
          ? { sessionEncryptionKey: options.config.SESSION_ENCRYPTION_KEY }
          : {}),
        ...(options.config.BREVO_API_KEY
          ? { brevoApiKey: options.config.BREVO_API_KEY }
          : {}),
        ...(options.config.BREVO_SENDER_EMAIL
          ? { brevoSenderEmail: options.config.BREVO_SENDER_EMAIL }
          : {}),
        ...(options.config.BREVO_SENDER_NAME
          ? { brevoSenderName: options.config.BREVO_SENDER_NAME }
          : {}),
      };

      const parsed = secretsPayloadSchema.safeParse(fallbackInput);
      if (!parsed.success) {
        throw new AppError(
          500,
          "INTERNAL_ERROR",
          "Payment secrets are missing or invalid"
        );
      }
      return parsed.data;
    }

    let rawSecretString: string | undefined;
    try {
      const response = await getClient().send(
        new GetSecretValueCommand({ SecretId: secretArn })
      );
      rawSecretString = response.SecretString;
    } catch {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        "Unable to load runtime secrets from Secrets Manager"
      );
    }

    if (!rawSecretString || !rawSecretString.trim()) {
      throw new AppError(500, "INTERNAL_ERROR", "Runtime secret payload is empty");
    }

    let decodedJson: unknown;
    try {
      decodedJson = JSON.parse(rawSecretString) as unknown;
    } catch {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        "Runtime secret payload is not valid JSON"
      );
    }

    const validated = secretsPayloadSchema.safeParse(decodedJson);
    if (!validated.success) {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        "Runtime secret payload is missing required keys or contains invalid values"
      );
    }

    return validated.data;
  }

  return {
    async getSecrets(forceRefresh = false): Promise<AppSecrets> {
      const now = nowSeconds();
      if (!forceRefresh && cachedValue && now - cachedAtEpoch < ttlSeconds) {
        return cachedValue;
      }

      if (!inFlightPromise) {
        inFlightPromise = (async () => {
          try {
            const loaded = await fetchFromSource();
            cachedValue = loaded;
            cachedAtEpoch = nowSeconds();
            return loaded;
          } finally {
            inFlightPromise = undefined;
          }
        })();
      }

      return inFlightPromise;
    },

    clearCache(): void {
      cachedValue = undefined;
      cachedAtEpoch = 0;
      inFlightPromise = undefined;
    },
  };
}
