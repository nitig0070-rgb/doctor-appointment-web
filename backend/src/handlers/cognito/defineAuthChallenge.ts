import type { DefineAuthChallengeTriggerEvent } from "aws-lambda";
import { OTP_MAX_ATTEMPTS } from "../../security/otpCrypto.js";

/**
 * Cognito DefineAuthChallenge trigger:
 * Issues CUSTOM_CHALLENGE up to OTP_MAX_ATTEMPTS (3) and locks on further failures.
 */
export async function handler(
  event: DefineAuthChallengeTriggerEvent
): Promise<DefineAuthChallengeTriggerEvent> {
  const session = event.request.session ?? [];

  if (session.some((item) => item.challengeName !== "CUSTOM_CHALLENGE")) {
    event.response.issueTokens = false;
    event.response.failAuthentication = true;
    return event;
  }

  const lastAttempt = session[session.length - 1];
  if (lastAttempt && lastAttempt.challengeName === "CUSTOM_CHALLENGE" && lastAttempt.challengeResult) {
    event.response.issueTokens = true;
    event.response.failAuthentication = false;
    return event;
  }

  if (session.length >= OTP_MAX_ATTEMPTS) {
    event.response.issueTokens = false;
    event.response.failAuthentication = true;
    return event;
  }

  event.response.challengeName = "CUSTOM_CHALLENGE";
  event.response.issueTokens = false;
  event.response.failAuthentication = false;
  return event;
}
