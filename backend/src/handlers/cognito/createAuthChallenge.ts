import type { CreateAuthChallengeTriggerEvent } from "aws-lambda";
import type { SecretsLoader } from "../../config/secrets.js";
import {
  AwsSesEmailProvider,
  buildOtpLoginEmail,
  type EmailProvider,
} from "../../providers/emailProvider.js";
import {
  OTP_TTL_SECONDS,
  computeOtpHmac,
  generateChallengeNonce,
  generateOtpCode,
  maskEmail,
} from "../../security/otpCrypto.js";
import { createOtpSecretResolver } from "./otpSecretResolver.js";

export function createAuthChallengeHandler(deps?: {
  emailProvider?: EmailProvider;
  hmacSecret?: string;
  secretsLoader?: SecretsLoader;
  nowSeconds?: () => number;
}) {
  const resolveSecret = createOtpSecretResolver({
    hmacSecret: deps?.hmacSecret,
    secretsLoader: deps?.secretsLoader,
  });

  return async function handleCreateAuthChallenge(
    event: CreateAuthChallengeTriggerEvent
  ): Promise<CreateAuthChallengeTriggerEvent> {
    if (event.request.challengeName !== "CUSTOM_CHALLENGE") {
      return event;
    }

    const email = (event.request.userAttributes?.email ?? "").trim().toLowerCase();
    if (!email) {
      throw new Error("Missing user email attribute for OTP challenge");
    }

    const secret = await resolveSecret();
    const nowEpoch = deps?.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000);
    const expiresAt = nowEpoch + OTP_TTL_SECONDS;
    const otp = generateOtpCode();
    const nonce = generateChallengeNonce();

    const otpHash = computeOtpHmac({
      secret,
      email,
      nonce,
      otp,
    });

    const emailProvider = deps?.emailProvider ?? createSesEmailProvider();

    const template = buildOtpLoginEmail({
      otp,
      expiryMinutes: Math.floor(OTP_TTL_SECONDS / 60),
    });
    try {
      await emailProvider.sendEmail({
        to: email,
        ...template,
      });
    } catch (err) {
      const error = err as { name?: string; message?: string };
      const message = error.message ?? "";
      if (
        error.name === "MailFromDomainNotVerifiedException" ||
        /sender|identity|email address/i.test(message) && /not verified|unverified/i.test(message)
      ) {
        throw new Error(
          "SES_FROM_EMAIL is not verified in Amazon SES; configure a verified sender address before login OTPs can be sent"
        );
      }
      throw err;
    }

    event.response.publicChallengeParameters = {
      emailHint: maskEmail(email),
    };
    event.response.privateChallengeParameters = {
      otpHash,
      nonce,
      expiresAt: String(expiresAt),
      email,
    };
    event.response.challengeMetadata = "EMAIL_OTP_CHALLENGE";
    return event;
  };
}

function createSesEmailProvider(): EmailProvider {
  const fromEmail = (process.env.SES_FROM_EMAIL ?? "").trim().toLowerCase();
  if (
    !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(fromEmail) ||
    fromEmail.endsWith("@example.com")
  ) {
    throw new Error(
      "SES_FROM_EMAIL must be configured with a verified SES sender address before login OTPs can be sent"
    );
  }

  return new AwsSesEmailProvider({
    region: process.env.AWS_REGION ?? "ap-south-1",
    fromEmail,
  });
}

export const handler = createAuthChallengeHandler();
