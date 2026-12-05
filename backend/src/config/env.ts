import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  AWS_REGION: z.string().min(1).default("ap-south-1"),
  DYNAMODB_TABLE_NAME: z.string().min(1).default("DoctorAppointmentTable-dev"),
  DYNAMODB_ENDPOINT: z.string().optional().default(""),
  REPORTS_BUCKET_NAME: z.string().optional().default(""),
  COGNITO_USER_POOL_ID: z.string().optional().default(""),
  COGNITO_CLIENT_ID: z.string().optional().default(""),
  SES_FROM_EMAIL: z.string().optional().default("noreply@example.com"),
  ALLOWED_CORS_ORIGIN: z.string().min(1).default("http://localhost:3000"),
  RAZORPAY_KEY_ID: z.string().optional().default(""),
  RAZORPAY_KEY_SECRET: z.string().optional().default(""),
  OTP_HMAC_SECRET: z.string().optional().default(""),
  SESSION_ENCRYPTION_KEY: z.string().optional().default(""),
  APP_SECRETS_ARN: z.string().optional().default(""),
  WEBSOCKET_ENDPOINT: z.string().optional().default(""),
});

export type BackendConfig = z.infer<typeof envSchema>;

export function loadBackendConfig(
  source: Record<string, string | undefined> = process.env
): BackendConfig {
  return envSchema.parse(source);
}
