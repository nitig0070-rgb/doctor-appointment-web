import type { CreateAuthChallengeTriggerEvent } from "aws-lambda";
import { loadBackendConfig } from "../../config/env.js";
import { createSecretsLoader, type SecretsLoader } from "../../config/secrets.js";
import {
  AwsSesEmailProvider,
  BrevoEmailProvider,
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

function assertConfiguredSenderEmail(rawEmail: string, envLabel: string): string {
  const email = rawEmail.trim().toLowerCase();
  if (!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(email) || email.endsWith("@example.com")) {
    throw new Error(
      envLabel === "SES_FROM_EMAIL"
        ? "SES_FROM_EMAIL must be configured with a verified SES sender address before login OTPs can be sent"
        : `${envLabel} must be configured with a verified sender address before login OTPs can be sent`
    );
  }
  return email;
}

function resolveDeliveryProviderMode(explicit?: "ses" | "brevo"): "ses" | "brevo" {
  if (explicit) {
    return explicit;
  }
  const raw = (process.env.EMAIL_DELIVERY_PROVIDER ?? "ses").trim().toLowerCase();
  if (raw === "ses" || raw === "brevo") {
    return raw;
  }
  throw new Error(
    `Unsupported EMAIL_DELIVERY_PROVIDER '${raw}'. Expected 'ses' or 'brevo'.`
  );
}

export function createAuthChallengeHandler(deps?: {
  emailProvider?: EmailProvider;
  hmacSecret?: string;
  secretsLoader?: SecretsLoader;
  emailDeliveryProvider?: "ses" | "brevo";
  fromEmail?: string;
  brevoApiUrl?: string;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
}) {
  let sharedSecretsLoader: SecretsLoader | undefined = deps?.secretsLoader;
  const getSecretsLoader = (): SecretsLoader | undefined => {
    if (!sharedSecretsLoader && (process.env.APP_SECRETS_ARN ?? "").trim()) {
      sharedSecretsLoader = createSecretsLoader({ config: loadBackendConfig() });
    }
    return sharedSecretsLoader;
  };

  const resolveSecret = createOtpSecretResolver({
    hmacSecret: deps?.hmacSecret,
    secretsLoader: {
      async getSecrets(forceRefresh?: boolean) {
        const loader = getSecretsLoader();
        if (!loader) {
          throw new Error("Secrets loader is unavailable because APP_SECRETS_ARN is not configured");
        }
        return loader.getSecrets(forceRefresh);
      },
      clearCache() {
        sharedSecretsLoader?.clearCache();
      },
    },
  });

  async function resolveEmailProvider(): Promise<EmailProvider> {
    if (deps?.emailProvider) {
      return deps.emailProvider;
    }

    const mode = resolveDeliveryProviderMode(deps?.emailDeliveryProvider);
    if (mode === "brevo") {
      const loader = getSecretsLoader();
      const secrets = loader ? await loader.getSecrets() : undefined;
      const apiKey = (secrets?.brevoApiKey ?? process.env.BREVO_API_KEY ?? "").trim();
      if (!apiKey) {
        throw new Error(
          "Brevo email delivery requires brevoApiKey in APP_SECRETS_ARN before login OTPs can be sent"
        );
      }
      const senderEmail = assertConfiguredSenderEmail(
        deps?.fromEmail ??
          secrets?.brevoSenderEmail ??
          process.env.BREVO_SENDER_EMAIL ??
          process.env.SES_FROM_EMAIL ??
          "",
        "BREVO_SENDER_EMAIL or SES_FROM_EMAIL"
      );
      return new BrevoEmailProvider({
        apiKey,
        senderEmail,
        senderName:
          secrets?.brevoSenderName ??
          (process.env.BREVO_SENDER_NAME?.trim() || undefined),
        apiUrl: deps?.brevoApiUrl,
        fetchImpl: deps?.fetchImpl,
      });
    }

    return createSesEmailProvider(deps?.fromEmail);
  }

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

    let activeMode: "ses" | "brevo" | undefined = deps?.emailDeliveryProvider;
    const secret = await resolveSecret();
    if (!deps?.emailProvider && !activeMode) {
      activeMode = resolveDeliveryProviderMode();
    }
    const emailProvider = await resolveEmailProvider();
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

    const template = buildOtpLoginEmail({
      otp,
      expiryMinutes: Math.floor(OTP_TTL_SECONDS / 60),
    });
    try {
      await emailProvider.sendEmail({
        to: email,
        ...template,
      });
      console.info(
        JSON.stringify({
          event: "AUTH_LOGIN_OTP_DISPATCHED",
          provider: activeMode ?? "custom",
          emailHint: maskEmail(email),
        })
      );
    } catch (err) {
      const error = err as { name?: string; message?: string };
      const message = error.message ?? "";
      console.error(
        JSON.stringify({
          event: "AUTH_LOGIN_OTP_FAILED",
          provider: activeMode ?? "custom",
          emailHint: maskEmail(email),
          errorName: error.name ?? "Error",
        })
      );
      if (
        error.name === "MailFromDomainNotVerifiedException" ||
        (/sender|identity|email address/i.test(message) && /not verified|unverified/i.test(message))
      ) {
        throw new Error(
          activeMode === "brevo"
            ? "Brevo sender email is not verified in Brevo; configure a verified sender address before login OTPs can be sent"
            : "SES_FROM_EMAIL is not verified in Amazon SES; configure a verified sender address before login OTPs can be sent"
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

function createSesEmailProvider(explicitFromEmail?: string): EmailProvider {
  const fromEmail = assertConfiguredSenderEmail(
    explicitFromEmail ?? process.env.SES_FROM_EMAIL ?? "",
    "SES_FROM_EMAIL"
  );

  return new AwsSesEmailProvider({
    region: process.env.AWS_REGION ?? "ap-south-1",
    fromEmail,
  });
}

export const handler = createAuthChallengeHandler();
