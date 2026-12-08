import type { APIGatewayProxyEvent } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import {
  assertRazorpayTestKeyId,
  loadBackendConfig,
} from "../../../backend/src/config/env.js";
import { createSecretsLoader } from "../../../backend/src/config/secrets.js";
import { createPaymentRecoveryHandler } from "../../../backend/src/handlers/paymentRecovery.js";
import { createRestRouterHandler } from "../../../backend/src/handlers/restRouter.js";
import {
  computeWebhookSignature,
  verifyWebhookSignatureWithRotation,
} from "../../../backend/src/providers/razorpayProvider.js";

const VALID_SECRET_JSON = JSON.stringify({
  razorpayKeySecret: "rzp_test_secret_alpha_0123456789",
  razorpayWebhookSecret: "whsec_current_secret_0123456789",
  razorpayWebhookSecretPrevious: "whsec_previous_secret_0123456789",
  razorpayWebhookSecretPreviousExpiresAt: "2026-12-20T00:00:00.000Z",
  otpHmacSecret: "otp_hmac_secret_value_0123456789",
  sessionEncryptionKey: "session_enc_key_value_0123456789",
});

function baseConfig(overrides: Partial<ReturnType<typeof loadBackendConfig>> = {}) {
  return {
    ...loadBackendConfig({
      NODE_ENV: "production",
      AWS_REGION: "ap-south-1",
      DYNAMODB_TABLE_NAME: "DoctorAppointmentTable-prod",
      APP_SECRETS_ARN:
        "arn:aws:secretsmanager:ap-south-1:123456789012:secret:app-secrets-AbCdEf",
      RAZORPAY_KEY_ID: "rzp_test_1234567890abcd",
      ALLOWED_CORS_ORIGIN: "https://app.example.com",
    }),
    ...overrides,
  };
}

describe("Secrets Manager Bootstrap, Rotation & Env Guard Unit Tests", () => {
  it("loads secrets lazily once, reuses container cache, deduplicates cold-start calls, and refreshes on TTL expiry", async () => {
    let epoch = 1_700_000_000;
    const sendMock = vi.fn(async () => ({
      SecretString: VALID_SECRET_JSON,
    }));

    const loader = createSecretsLoader({
      config: baseConfig(),
      client: { send: sendMock as never },
      cacheTtlSeconds: 300,
      nowSeconds: () => epoch,
    });

    // Concurrent cold-start invocations deduplicate to a single Secrets Manager call
    const [s1, s2] = await Promise.all([loader.getSecrets(), loader.getSecrets()]);
    expect(s1.razorpayKeySecret).toBe("rzp_test_secret_alpha_0123456789");
    expect(s2.razorpayWebhookSecret).toBe("whsec_current_secret_0123456789");
    expect(sendMock).toHaveBeenCalledTimes(1);

    // Within TTL: served purely from container memory cache
    epoch += 120;
    const s3 = await loader.getSecrets();
    expect(s3.razorpayWebhookSecretPrevious).toBe("whsec_previous_secret_0123456789");
    expect(sendMock).toHaveBeenCalledTimes(1);

    // After TTL expiration: re-fetches updated rotated secret cleanly
    epoch += 250;
    sendMock.mockResolvedValueOnce({
      SecretString: JSON.stringify({
        razorpayKeySecret: "rzp_test_secret_beta_9876543210",
        razorpayWebhookSecret: "whsec_rotated_next_9876543210",
      }),
    });
    const s4 = await loader.getSecrets();
    expect(s4.razorpayKeySecret).toBe("rzp_test_secret_beta_9876543210");
    expect(s4.razorpayWebhookSecretPrevious).toBeUndefined();
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("fails closed without leaking secret payloads on unavailable, empty, malformed JSON, missing keys, or missing prod ARN", async () => {
    const config = baseConfig();

    const unavailable = createSecretsLoader({
      config,
      client: {
        send: vi.fn(async () => {
          throw new Error("SecretsManagerServiceException: AccessDenied for secret xyz");
        }) as never,
      },
    });
    await expect(unavailable.getSecrets()).rejects.toMatchObject({
      statusCode: 500,
      message: "Unable to load runtime secrets from Secrets Manager",
    });

    const emptySecret = createSecretsLoader({
      config,
      client: { send: vi.fn(async () => ({ SecretString: "" })) as never },
    });
    await expect(emptySecret.getSecrets()).rejects.toMatchObject({
      statusCode: 500,
      message: "Runtime secret payload is empty",
    });

    const malformed = createSecretsLoader({
      config,
      client: { send: vi.fn(async () => ({ SecretString: "{not-json-secret" })) as never },
    });
    const malformedErr = await malformed.getSecrets().catch((e: unknown) => e as Error);
    expect(malformedErr.message).not.toContain("{not-json-secret");
    expect(malformedErr.message).toBe("Runtime secret payload is not valid JSON");

    const missingKeys = createSecretsLoader({
      config,
      client: {
        send: vi.fn(async () => ({
          SecretString: JSON.stringify({ razorpayKeySecret: "only-one-key-present-123" }),
        })) as never,
      },
    });
    await expect(missingKeys.getSecrets()).rejects.toMatchObject({
      statusCode: 500,
      message: "Runtime secret payload is missing required keys or contains invalid values",
    });

    // Previous secret without an explicit expiration must fail closed
    const unexpiringPrevious = createSecretsLoader({
      config,
      client: {
        send: vi.fn(async () => ({
          SecretString: JSON.stringify({
            razorpayKeySecret: "rzp_test_secret_alpha_0123456789",
            razorpayWebhookSecret: "whsec_current_secret_0123456789",
            razorpayWebhookSecretPrevious: "whsec_prev_no_expiry_0123456789",
          }),
        })) as never,
      },
    });
    await expect(unexpiringPrevious.getSecrets()).rejects.toMatchObject({ statusCode: 500 });

    // Production without APP_SECRETS_ARN fails closed
    const missingProdArn = createSecretsLoader({
      config: baseConfig({ APP_SECRETS_ARN: "" }),
    });
    await expect(missingProdArn.getSecrets()).rejects.toMatchObject({
      statusCode: 500,
      message: "APP_SECRETS_ARN must be configured in production",
    });
  });

  it("enforces rzp_test_* Test Mode keys and validates current vs previous webhook secret rotation window", () => {
    expect(assertRazorpayTestKeyId("rzp_test_123456789")).toBe("rzp_test_123456789");
    expect(() => assertRazorpayTestKeyId("rzp_live_123456789")).toThrow();
    expect(() => assertRazorpayTestKeyId("")).toThrow();

    const body = Buffer.from('{"event":"payment.captured"}', "utf8");
    const currentSecret = "whsec_current_secret_0123456789";
    const previousSecret = "whsec_previous_secret_0123456789";
    const expiresAtIso = "2026-12-15T12:00:00.000Z";
    const validEpoch = Math.floor(Date.parse("2026-12-14T12:00:00.000Z") / 1000);
    const expiredEpoch = Math.floor(Date.parse("2026-12-15T12:00:01.000Z") / 1000);

    const sigCurrent = computeWebhookSignature(body, currentSecret);
    const sigPrevious = computeWebhookSignature(body, previousSecret);

    expect(
      verifyWebhookSignatureWithRotation({
        rawBody: body,
        signature: sigCurrent,
        currentSecret,
        previousSecret,
        previousExpiresAtIso: expiresAtIso,
        nowEpochSeconds: validEpoch,
      })
    ).toEqual({ valid: true, matchedSlot: "current" });

    // Within retention window: previous secret accepted (covers automatic retries & manual replays)
    expect(
      verifyWebhookSignatureWithRotation({
        rawBody: body,
        signature: sigPrevious,
        currentSecret,
        previousSecret,
        previousExpiresAtIso: expiresAtIso,
        nowEpochSeconds: validEpoch,
      })
    ).toEqual({ valid: true, matchedSlot: "previous" });

    // Past retention expiry: previous secret automatically rejected
    expect(
      verifyWebhookSignatureWithRotation({
        rawBody: body,
        signature: sigPrevious,
        currentSecret,
        previousSecret,
        previousExpiresAtIso: expiresAtIso,
        nowEpochSeconds: expiredEpoch,
      })
    ).toEqual({ valid: false });

    // Previous secret without expiresAt: rejected
    expect(
      verifyWebhookSignatureWithRotation({
        rawBody: body,
        signature: sigPrevious,
        currentSecret,
        previousSecret,
        nowEpochSeconds: validEpoch,
      })
    ).toEqual({ valid: false });

    // Retired (removed previousSecret): rejected
    expect(
      verifyWebhookSignatureWithRotation({
        rawBody: body,
        signature: sigPrevious,
        currentSecret,
        nowEpochSeconds: validEpoch,
      })
    ).toEqual({ valid: false });
  });

  it("wires SecretsLoader into restRouter and paymentRecovery without exposing credentials on failure", async () => {
    const failingLoader = createSecretsLoader({
      config: baseConfig(),
      client: {
        send: vi.fn(async () => ({
          SecretString: JSON.stringify({
            razorpayKeySecret: "SENSITIVE_KEY_DO_NOT_LEAK_123",
            razorpayWebhookSecret: "",
          }),
        })) as never,
      },
    });

    const restHandler = createRestRouterHandler(undefined, {
      secretsLoader: failingLoader,
    });
    const response = await restHandler({
      httpMethod: "GET",
      path: "/appointments/appt-1/payments",
      headers: {},
      body: null,
      isBase64Encoded: false,
      queryStringParameters: null,
      requestContext: { requestId: "req_sec_1" } as never,
    } as unknown as APIGatewayProxyEvent);

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("SENSITIVE_KEY_DO_NOT_LEAK_123");
    expect(response.body).not.toContain("razorpayWebhookSecret");

    const recoveryHandler = createPaymentRecoveryHandler(undefined, {
      secretsLoader: failingLoader,
    });
    await expect(recoveryHandler()).rejects.toMatchObject({ statusCode: 500 });
  });

  it("loads optional Brevo credentials from Secrets Manager and validates EMAIL_DELIVERY_PROVIDER", async () => {
    const cfg = loadBackendConfig({
      NODE_ENV: "production",
      DYNAMODB_TABLE_NAME: "DoctorAppointmentTable-prod",
      EMAIL_DELIVERY_PROVIDER: "brevo",
    });
    expect(cfg.EMAIL_DELIVERY_PROVIDER).toBe("brevo");

    const loader = createSecretsLoader({
      config: baseConfig(),
      client: {
        send: vi.fn(async () => ({
          SecretString: JSON.stringify({
            razorpayKeySecret: "rzp_test_secret_alpha_0123456789",
            razorpayWebhookSecret: "whsec_current_secret_0123456789",
            otpHmacSecret: "otp_hmac_secret_value_0123456789",
            brevoApiKey: "xkeysib-test-secret-0123456789abcdef",
            brevoSenderEmail: "OTP-Mailer@Clinic.Org ",
            brevoSenderName: "Clinic OTP",
          }),
        })) as never,
      },
    });
    const secrets = await loader.getSecrets();
    expect(secrets.brevoApiKey).toBe("xkeysib-test-secret-0123456789abcdef");
    expect(secrets.brevoSenderEmail).toBe("otp-mailer@clinic.org");
    expect(secrets.brevoSenderName).toBe("Clinic OTP");
  });
});
