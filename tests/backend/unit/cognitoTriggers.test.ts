import type {
  CreateAuthChallengeTriggerEvent,
  DefineAuthChallengeTriggerEvent,
  PreSignUpTriggerEvent,
  VerifyAuthChallengeResponseTriggerEvent,
} from "aws-lambda";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSecretsLoader } from "../../../backend/src/config/secrets.js";
import { createAuthChallengeHandler } from "../../../backend/src/handlers/cognito/createAuthChallenge.js";
import { handler as defineAuthChallengeHandler } from "../../../backend/src/handlers/cognito/defineAuthChallenge.js";
import { handler as preSignUpHandler } from "../../../backend/src/handlers/cognito/preSignUp.js";
import { createVerifyAuthChallengeHandler } from "../../../backend/src/handlers/cognito/verifyAuthChallenge.js";
import { InMemoryEmailProvider } from "../helpers/mockCognitoAndEmail.js";

const TEST_HMAC_SECRET = "local-test-only-hmac-secret-at-least-32-bytes";

describe("Cognito Custom Auth & PreSignUp triggers", () => {
  it("PreSignUp validates email and NEVER sets autoConfirmUser or autoVerifyEmail", async () => {
    const event = {
      request: { userAttributes: { email: "patient@example.com" } },
      response: { autoConfirmUser: true, autoVerifyEmail: true, autoVerifyPhone: true },
    } as unknown as PreSignUpTriggerEvent;

    const out = await preSignUpHandler(event);
    expect(out.response.autoConfirmUser).toBe(false);
    expect(out.response.autoVerifyEmail).toBe(false);
    expect(out.response.autoVerifyPhone).toBe(false);

    const badEvent = {
      request: { userAttributes: { email: "not-an-email" } },
      response: {},
    } as unknown as PreSignUpTriggerEvent;
    await expect(preSignUpHandler(badEvent)).rejects.toThrow();
  });

  it("DefineAuthChallenge issues CUSTOM_CHALLENGE up to 3 attempts and fails on 3rd failure", async () => {
    const initial = await defineAuthChallengeHandler({
      request: { session: [] },
      response: {},
    } as unknown as DefineAuthChallengeTriggerEvent);
    expect(initial.response).toEqual({
      challengeName: "CUSTOM_CHALLENGE",
      issueTokens: false,
      failAuthentication: false,
    });

    const passed = await defineAuthChallengeHandler({
      request: {
        session: [{ challengeName: "CUSTOM_CHALLENGE", challengeResult: true }],
      },
      response: {},
    } as unknown as DefineAuthChallengeTriggerEvent);
    expect(passed.response.issueTokens).toBe(true);
    expect(passed.response.failAuthentication).toBe(false);

    const locked = await defineAuthChallengeHandler({
      request: {
        session: [
          { challengeName: "CUSTOM_CHALLENGE", challengeResult: false },
          { challengeName: "CUSTOM_CHALLENGE", challengeResult: false },
          { challengeName: "CUSTOM_CHALLENGE", challengeResult: false },
        ],
      },
      response: {},
    } as unknown as DefineAuthChallengeTriggerEvent);
    expect(locked.response.issueTokens).toBe(false);
    expect(locked.response.failAuthentication).toBe(true);
  });

  it("CreateAuthChallenge sends OTP via EmailProvider and stores only HMAC hash, never plaintext", async () => {
    const emailProvider = new InMemoryEmailProvider();
    let clock = 1_800_000_000;
    const createHandler = createAuthChallengeHandler({
      emailProvider,
      hmacSecret: TEST_HMAC_SECRET,
      nowSeconds: () => clock,
    });
    const verifyHandler = createVerifyAuthChallengeHandler({
      hmacSecret: TEST_HMAC_SECRET,
      nowSeconds: () => clock,
    });

    const created = await createHandler({
      request: {
        challengeName: "CUSTOM_CHALLENGE",
        userAttributes: { email: "patient@example.com" },
        session: [],
      },
      response: {},
    } as unknown as CreateAuthChallengeTriggerEvent);

    const otp = emailProvider.extractLatestOtp("patient@example.com")!;
    expect(otp).toMatch(/^\d{6}$/);
    expect(created.response.publicChallengeParameters).toEqual({
      emailHint: "pa***@example.com",
    });
    expect(JSON.stringify(created.response)).not.toContain(otp);

    // Valid OTP succeeds
    const validVerify = await verifyHandler({
      request: {
        userAttributes: { email: "patient@example.com" },
        privateChallengeParameters: created.response.privateChallengeParameters,
        challengeAnswer: otp,
      },
      response: { answerCorrect: false },
    } as unknown as VerifyAuthChallengeResponseTriggerEvent);
    expect(validVerify.response.answerCorrect).toBe(true);

    // Wrong OTP fails
    const wrongVerify = await verifyHandler({
      request: {
        userAttributes: { email: "patient@example.com" },
        privateChallengeParameters: created.response.privateChallengeParameters,
        challengeAnswer: otp === "000000" ? "111111" : "000000",
      },
      response: { answerCorrect: false },
    } as unknown as VerifyAuthChallengeResponseTriggerEvent);
    expect(wrongVerify.response.answerCorrect).toBe(false);

    // Expired OTP (> 5 min) fails even with correct OTP
    clock += 301;
    const expiredVerify = await verifyHandler({
      request: {
        userAttributes: { email: "patient@example.com" },
        privateChallengeParameters: created.response.privateChallengeParameters,
        challengeAnswer: otp,
      },
      response: { answerCorrect: false },
    } as unknown as VerifyAuthChallengeResponseTriggerEvent);
    expect(expiredVerify.response.answerCorrect).toBe(false);
  });

  it("CreateAuthChallenge reports an unverified SES sender as a clear configuration error", async () => {
    const createHandler = createAuthChallengeHandler({
      emailProvider: {
        sendEmail: async () => {
          const error = new Error("Email address is not verified.");
          error.name = "MessageRejected";
          throw error;
        },
      },
      hmacSecret: TEST_HMAC_SECRET,
    });

    await expect(
      createHandler({
        request: {
          challengeName: "CUSTOM_CHALLENGE",
          userAttributes: { email: "patient@example.com" },
          session: [],
        },
        response: {},
      } as unknown as CreateAuthChallengeTriggerEvent)
    ).rejects.toThrow(/SES_FROM_EMAIL is not verified in Amazon SES/);
  });

  it("CreateAuthChallenge reports a missing SES sender as a clear configuration error", async () => {
    const previousFromEmail = process.env.SES_FROM_EMAIL;
    delete process.env.SES_FROM_EMAIL;
    try {
      const createHandler = createAuthChallengeHandler({ hmacSecret: TEST_HMAC_SECRET });
      await expect(
        createHandler({
          request: {
            challengeName: "CUSTOM_CHALLENGE",
            userAttributes: { email: "patient@example.com" },
            session: [],
          },
          response: {},
        } as unknown as CreateAuthChallengeTriggerEvent)
      ).rejects.toThrow(/SES_FROM_EMAIL must be configured with a verified SES sender/);
    } finally {
      if (previousFromEmail === undefined) delete process.env.SES_FROM_EMAIL;
      else process.env.SES_FROM_EMAIL = previousFromEmail;
    }
  });

  afterEach(() => {
    delete process.env.OTP_HMAC_SECRET;
    delete process.env.APP_SECRETS_ARN;
  });

  it("loads otpHmacSecret from SecretsLoader (APP_SECRETS_ARN pattern) and fails closed if missing or too short", async () => {
    const emailProvider = new InMemoryEmailProvider();
    let clock = 1_800_000_000;
    const sendMock = vi.fn(async () => ({
      SecretString: JSON.stringify({
        razorpayKeySecret: "rzp_test_secret_alpha_0123456789",
        razorpayWebhookSecret: "whsec_current_secret_0123456789",
        otpHmacSecret: TEST_HMAC_SECRET,
      }),
    }));
    const secretsLoader = createSecretsLoader({
      config: {
        NODE_ENV: "production",
        AWS_REGION: "ap-south-1",
        APP_SECRETS_ARN:
          "arn:aws:secretsmanager:ap-south-1:123456789012:secret:app-secrets-AbCdEf",
        RAZORPAY_KEY_SECRET: "",
        RAZORPAY_WEBHOOK_SECRET: "",
        RAZORPAY_WEBHOOK_SECRET_PREVIOUS: "",
        RAZORPAY_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT: "",
        OTP_HMAC_SECRET: "",
        SESSION_ENCRYPTION_KEY: "",
      },
      client: { send: sendMock as never },
      nowSeconds: () => clock,
    });

    const createHandler = createAuthChallengeHandler({
      emailProvider,
      secretsLoader,
      nowSeconds: () => clock,
    });
    const verifyHandler = createVerifyAuthChallengeHandler({
      secretsLoader,
      nowSeconds: () => clock,
    });

    const created = await createHandler({
      request: {
        challengeName: "CUSTOM_CHALLENGE",
        userAttributes: { email: "patient@example.com" },
        session: [],
      },
      response: {},
    } as unknown as CreateAuthChallengeTriggerEvent);

    const otp = emailProvider.extractLatestOtp("patient@example.com")!;
    const verified = await verifyHandler({
      request: {
        userAttributes: { email: "patient@example.com" },
        privateChallengeParameters: created.response.privateChallengeParameters,
        challengeAnswer: otp,
      },
      response: { answerCorrect: false },
    } as unknown as VerifyAuthChallengeResponseTriggerEvent);

    expect(verified.response.answerCorrect).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);

    // Missing otpHmacSecret inside secret payload must fail closed
    const missingOtpLoader = createSecretsLoader({
      config: {
        NODE_ENV: "production",
        AWS_REGION: "ap-south-1",
        APP_SECRETS_ARN:
          "arn:aws:secretsmanager:ap-south-1:123456789012:secret:app-secrets-Missing",
        RAZORPAY_KEY_SECRET: "",
        RAZORPAY_WEBHOOK_SECRET: "",
        RAZORPAY_WEBHOOK_SECRET_PREVIOUS: "",
        RAZORPAY_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT: "",
        OTP_HMAC_SECRET: "",
        SESSION_ENCRYPTION_KEY: "",
      },
      client: {
        send: vi.fn(async () => ({
          SecretString: JSON.stringify({
            razorpayKeySecret: "rzp_test_secret_alpha_0123456789",
            razorpayWebhookSecret: "whsec_current_secret_0123456789",
          }),
        })) as never,
      },
    });
    const failingCreate = createAuthChallengeHandler({
      emailProvider,
      secretsLoader: missingOtpLoader,
    });
    await expect(
      failingCreate({
        request: {
          challengeName: "CUSTOM_CHALLENGE",
          userAttributes: { email: "patient@example.com" },
          session: [],
        },
        response: {},
      } as unknown as CreateAuthChallengeTriggerEvent)
    ).rejects.toMatchObject({ statusCode: 500 });

    // Unconfigured env/loader must fail closed
    delete process.env.OTP_HMAC_SECRET;
    delete process.env.APP_SECRETS_ARN;
    const unconfiguredVerify = createVerifyAuthChallengeHandler();
    await expect(
      unconfiguredVerify({
        request: {
          userAttributes: { email: "patient@example.com" },
          privateChallengeParameters: {},
          challengeAnswer: "123456",
        },
        response: { answerCorrect: false },
      } as unknown as VerifyAuthChallengeResponseTriggerEvent)
    ).rejects.toMatchObject({ statusCode: 500 });
  });

  it("delivers CUSTOM_AUTH login OTP via Brevo from APP_SECRETS_ARN and fails closed when brevoApiKey is missing (no silent SES fallback)", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 201 })) as unknown as typeof fetch;
    const brevoSecretLoader = createSecretsLoader({
      config: {
        NODE_ENV: "production",
        AWS_REGION: "ap-south-1",
        APP_SECRETS_ARN:
          "arn:aws:secretsmanager:ap-south-1:123456789012:secret:app-secrets-Brevo1",
        RAZORPAY_KEY_SECRET: "",
        RAZORPAY_WEBHOOK_SECRET: "",
        RAZORPAY_WEBHOOK_SECRET_PREVIOUS: "",
        RAZORPAY_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT: "",
        OTP_HMAC_SECRET: "",
        SESSION_ENCRYPTION_KEY: "",
      },
      client: {
        send: vi.fn(async () => ({
          SecretString: JSON.stringify({
            razorpayKeySecret: "rzp_test_secret_alpha_0123456789",
            razorpayWebhookSecret: "whsec_current_secret_0123456789",
            otpHmacSecret: TEST_HMAC_SECRET,
            brevoApiKey: "xkeysib-live-test-0123456789abcdef",
            brevoSenderEmail: "otp-sender@careportal.org",
            brevoSenderName: "CarePortal Auth",
          }),
        })) as never,
      },
    });

    const createHandler = createAuthChallengeHandler({
      emailDeliveryProvider: "brevo",
      secretsLoader: brevoSecretLoader,
      fetchImpl: fetchMock,
      nowSeconds: () => 1_800_000_000,
    });

    const created = await createHandler({
      request: {
        challengeName: "CUSTOM_CHALLENGE",
        userAttributes: { email: "unverified.recipient@gmail.com" },
        session: [],
      },
      response: {},
    } as unknown as CreateAuthChallengeTriggerEvent);

    expect(created.response.publicChallengeParameters).toEqual({
      emailHint: "un***@gmail.com",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(
      String(((fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as RequestInit).body)
    );
    expect(body.to).toEqual([{ email: "unverified.recipient@gmail.com" }]);
    expect(body.sender).toEqual({ email: "otp-sender@careportal.org", name: "CarePortal Auth" });
    expect(JSON.stringify(created.response)).not.toContain("xkeysib-live-test-0123456789abcdef");

    // Verify OTP sent via Brevo verifies against Cognito VerifyAuthChallengeResponse
    const otpMatch = String(body.textContent).match(/\b(\d{6})\b/);
    expect(otpMatch?.[1]).toBeTruthy();
    const verifyHandler = createVerifyAuthChallengeHandler({
      secretsLoader: brevoSecretLoader,
      nowSeconds: () => 1_800_000_030,
    });
    const verified = await verifyHandler({
      request: {
        userAttributes: { email: "unverified.recipient@gmail.com" },
        privateChallengeParameters: created.response.privateChallengeParameters,
        challengeAnswer: otpMatch![1]!,
      },
      response: { answerCorrect: false },
    } as unknown as VerifyAuthChallengeResponseTriggerEvent);
    expect(verified.response.answerCorrect).toBe(true);

    // Missing brevoApiKey must fail explicitly (no silent SES fallback)
    const missingBrevoLoader = createSecretsLoader({
      config: {
        NODE_ENV: "production",
        AWS_REGION: "ap-south-1",
        APP_SECRETS_ARN:
          "arn:aws:secretsmanager:ap-south-1:123456789012:secret:app-secrets-MissingBrevo",
        RAZORPAY_KEY_SECRET: "",
        RAZORPAY_WEBHOOK_SECRET: "",
        RAZORPAY_WEBHOOK_SECRET_PREVIOUS: "",
        RAZORPAY_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT: "",
        OTP_HMAC_SECRET: "",
        SESSION_ENCRYPTION_KEY: "",
      },
      client: {
        send: vi.fn(async () => ({
          SecretString: JSON.stringify({
            razorpayKeySecret: "rzp_test_secret_alpha_0123456789",
            razorpayWebhookSecret: "whsec_current_secret_0123456789",
            otpHmacSecret: TEST_HMAC_SECRET,
          }),
        })) as never,
      },
    });
    const failingBrevoHandler = createAuthChallengeHandler({
      emailDeliveryProvider: "brevo",
      secretsLoader: missingBrevoLoader,
      fromEmail: "otp-sender@careportal.org",
      fetchImpl: fetchMock,
    });
    await expect(
      failingBrevoHandler({
        request: {
          challengeName: "CUSTOM_CHALLENGE",
          userAttributes: { email: "unverified.recipient@gmail.com" },
          session: [],
        },
        response: {},
      } as unknown as CreateAuthChallengeTriggerEvent)
    ).rejects.toThrow(/brevoApiKey/);
  });
});
