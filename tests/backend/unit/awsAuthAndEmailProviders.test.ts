import type { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import type { SESClient } from "@aws-sdk/client-ses";
import { describe, expect, it, vi } from "vitest";
import { AwsCognitoAuthProvider } from "../../../backend/src/providers/cognitoAuthProvider.js";
import {
  AwsSesEmailProvider,
  buildOtpLoginEmail,
} from "../../../backend/src/providers/emailProvider.js";
import { AppError } from "../../../backend/src/types/common.js";

describe("AwsSesEmailProvider & AwsCognitoAuthProvider SDK wrappers", () => {
  it("sends HTML-escaped OTP emails via SESClient", async () => {
    const sendMock = vi.fn().mockResolvedValueOnce({});
    const provider = new AwsSesEmailProvider({
      region: "ap-south-1",
      fromEmail: "otp-sender@clinic.test",
      client: { send: sendMock } as unknown as Pick<SESClient, "send">,
    });

    const msg = buildOtpLoginEmail({ otp: "123456", expiryMinutes: 5 });
    await provider.sendEmail({ to: "p@example.com", ...msg });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(msg.htmlBody).toContain("123456");
  });

  it("delegates SignUp, ConfirmSignUp, Resend, Group, CustomAuth, and Refresh to Cognito client", async () => {
    const sendMock = vi.fn();
    const cognito = new AwsCognitoAuthProvider({
      region: "ap-south-1",
      userPoolId: "ap-south-1_Pool",
      clientId: "client-1",
      client: { send: sendMock } as unknown as Pick<CognitoIdentityProviderClient, "send">,
    });

    sendMock.mockResolvedValueOnce({ UserSub: "sub-1" });
    expect(
      await cognito.signUp({ email: "a@b.com", name: "Alice", password: "SecretPassword!1" })
    ).toEqual({ userSub: "sub-1" });

    sendMock.mockResolvedValueOnce({});
    await cognito.confirmSignUp({ email: "a@b.com", code: "123456" });

    sendMock.mockResolvedValueOnce({});
    await cognito.resendConfirmationCode({ email: "a@b.com" });

    sendMock.mockResolvedValueOnce({});
    await cognito.addUserToGroup({ username: "a@b.com", group: "PATIENT" });

    sendMock.mockResolvedValueOnce({});
    await cognito.removeUserFromGroup({ username: "a@b.com", group: "DOCTOR" });

    sendMock.mockResolvedValueOnce({
      User: { Attributes: [{ Name: "sub", Value: "sub-doc-1" }] },
    });
    sendMock.mockResolvedValueOnce({});
    expect(
      await cognito.adminCreateUser({ email: "doc@b.com", name: "Dr. One" })
    ).toEqual({ userSub: "sub-doc-1", created: true });

    const existsErr = Object.assign(new Error("exists"), {
      name: "UsernameExistsException",
    });
    sendMock.mockRejectedValueOnce(existsErr);
    sendMock.mockResolvedValueOnce({
      UserStatus: "FORCE_CHANGE_PASSWORD",
      UserAttributes: [{ Name: "sub", Value: "sub-doc-1" }],
    });
    sendMock.mockResolvedValueOnce({});
    expect(
      await cognito.adminCreateUser({ email: "doc@b.com", name: "Dr. One" })
    ).toEqual({ userSub: "sub-doc-1", created: false });

    sendMock.mockResolvedValueOnce({ Session: "sess-1" });
    expect(await cognito.initiateCustomAuth({ email: "a@b.com" })).toEqual({
      session: "sess-1",
    });

    sendMock.mockResolvedValueOnce({
      AuthenticationResult: {
        AccessToken: "atk",
        IdToken: "itk",
        RefreshToken: "rtk",
        ExpiresIn: 3600,
      },
    });
    const ok = await cognito.respondToCustomAuthChallenge({
      email: "a@b.com",
      otp: "123456",
      session: "sess-1",
    });
    expect(ok).toMatchObject({ authenticated: true });

    sendMock.mockResolvedValueOnce({ Session: "sess-2" });
    const retry = await cognito.respondToCustomAuthChallenge({
      email: "a@b.com",
      otp: "000000",
      session: "sess-1",
    });
    expect(retry).toEqual({ authenticated: false, nextSession: "sess-2" });

    sendMock.mockResolvedValueOnce({
      AuthenticationResult: { AccessToken: "atk2", IdToken: "itk2", ExpiresIn: 3600 },
    });
    expect(await cognito.refreshTokens({ refreshToken: "rtk" })).toEqual({
      accessToken: "atk2",
      idToken: "itk2",
      expiresIn: 3600,
    });

    sendMock.mockResolvedValueOnce({});
    await expect(cognito.refreshTokens({ refreshToken: "bad" })).rejects.toThrow(AppError);
  });
});
