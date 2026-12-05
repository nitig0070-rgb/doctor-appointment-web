import type { PreSignUpTriggerEvent } from "aws-lambda";
import { z } from "zod";

const emailSchema = z.string().trim().email().max(254);

/**
 * Cognito PreSignUp trigger:
 * Strictly validates email shape and NEVER sets autoConfirmUser or autoVerifyEmail to true.
 */
export async function handler(
  event: PreSignUpTriggerEvent
): Promise<PreSignUpTriggerEvent> {
  const email = event.request.userAttributes?.email;
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) {
    throw new Error("A valid email address is required for registration");
  }

  event.response.autoConfirmUser = false;
  event.response.autoVerifyEmail = false;
  event.response.autoVerifyPhone = false;
  return event;
}
