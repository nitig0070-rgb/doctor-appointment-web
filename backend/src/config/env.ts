import { z } from "zod";
import { AppError } from "../types/common.js";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  AWS_REGION: z.string().min(1).default("ap-south-1"),
  DYNAMODB_TABLE_NAME: z.string().min(1).default("DoctorAppointmentTable-dev"),
  DYNAMODB_ENDPOINT: z.string().optional().default(""),
  REPORTS_BUCKET_NAME: z.string().optional().default(""),
  COGNITO_USER_POOL_ID: z.string().optional().default(""),
  COGNITO_CLIENT_ID: z.string().optional().default(""),
  SES_FROM_EMAIL: z.string().optional().default(""),
  EMAIL_DELIVERY_PROVIDER: z.enum(["ses", "brevo"]).optional().default("ses"),
  BREVO_API_KEY: z.string().optional().default(""),
  BREVO_SENDER_EMAIL: z.string().optional().default(""),
  BREVO_SENDER_NAME: z.string().optional().default(""),
  ALLOWED_CORS_ORIGIN: z.string().min(1).default("http://localhost:3000"),
  RAZORPAY_KEY_ID: z.string().optional().default(""),
  RAZORPAY_KEY_SECRET: z.string().optional().default(""),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().default(""),
  RAZORPAY_WEBHOOK_SECRET_PREVIOUS: z.string().optional().default(""),
  RAZORPAY_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT: z.string().optional().default(""),
  WEBHOOK_PREVIOUS_SECRET_RETENTION_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  OTP_HMAC_SECRET: z.string().optional().default(""),
  SESSION_ENCRYPTION_KEY: z.string().optional().default(""),
  APP_SECRETS_ARN: z.string().optional().default(""),
  WEBSOCKET_ENDPOINT: z.string().optional().default(""),
  ENABLE_NOTIFICATION_EMAILS: z
    .enum(["true", "false"])
    .optional()
    .default("false"),
});

export type BackendConfig = z.infer<typeof envSchema>;

export function loadBackendConfig(
  source: Record<string, string | undefined> = process.env
): BackendConfig {
  return envSchema.parse(source);
}

/**
 * Enforces Razorpay Test Mode key format (`rzp_test_*`) and blocks live keys (`rzp_live_*`).
 */
export function assertRazorpayTestKeyId(rawKeyId: string): string {
  const keyId = rawKeyId.trim();
  if (!keyId || keyId.startsWith("rzp_live_") || !/^rzp_test_[A-Za-z0-9]+$/.test(keyId)) {
    throw new AppError(
      500,
      "INTERNAL_ERROR",
      "Payment gateway must be configured with a valid Razorpay Test Mode key ID"
    );
  }
  return keyId;
}
