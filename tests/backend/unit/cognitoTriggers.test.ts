import type {
  CreateAuthChallengeTriggerEvent,
  DefineAuthChallengeTriggerEvent,
  PreSignUpTriggerEvent,
  VerifyAuthChallengeResponseTriggerEvent,
} from "aws-lambda";
import { describe, expect, it } from "vitest";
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
});
