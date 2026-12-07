import type { VerifyAuthChallengeResponseTriggerEvent } from "aws-lambda";
import type { SecretsLoader } from "../../config/secrets.js";
import { verifyOtpHmacConstantTime } from "../../security/otpCrypto.js";
import { createOtpSecretResolver } from "./otpSecretResolver.js";

export function createVerifyAuthChallengeHandler(deps?: {
  hmacSecret?: string;
  secretsLoader?: SecretsLoader;
  nowSeconds?: () => number;
}) {
  const resolveSecret = createOtpSecretResolver({
    hmacSecret: deps?.hmacSecret,
    secretsLoader: deps?.secretsLoader,
  });

  return async function handleVerifyAuthChallenge(
    event: VerifyAuthChallengeResponseTriggerEvent
  ): Promise<VerifyAuthChallengeResponseTriggerEvent> {
    const secret = await resolveSecret();

    const priv = event.request.privateChallengeParameters ?? {};
    const expectedDigestHex = priv.otpHash ?? "";
    const nonce = priv.nonce ?? "";
    const expiresAt = Number(priv.expiresAt ?? "0");
    const email = (priv.email ?? event.request.userAttributes?.email ?? "")
      .trim()
      .toLowerCase();

    const nowEpoch = deps?.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000);
    if (!email || !nonce || !expectedDigestHex || !Number.isFinite(expiresAt) || nowEpoch > expiresAt) {
      event.response.answerCorrect = false;
      return event;
    }

    const submittedOtp = (event.request.challengeAnswer ?? "").trim();
    event.response.answerCorrect = verifyOtpHmacConstantTime({
      secret,
      email,
      nonce,
      otp: submittedOtp,
      expectedDigestHex,
    });
    return event;
  };
}

export const handler = createVerifyAuthChallengeHandler();
