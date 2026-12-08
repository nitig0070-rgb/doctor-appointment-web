import type { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import type { SESClient } from "@aws-sdk/client-ses";
import { describe, expect, it, vi } from "vitest";
import { AwsCognitoAuthProvider } from "../../../backend/src/providers/cognitoAuthProvider.js";
import {
  AwsSesEmailProvider,
  BrevoEmailProvider,
  buildNotificationEmail,
  buildOtpLoginEmail,
  resolveConfiguredEmailProvider,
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

  it("sends HTML OTP emails via BrevoEmailProvider and fails closed without leaking credentials or OTPs", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 201,
    })) as unknown as typeof fetch;

    const brevo = new BrevoEmailProvider({
      apiKey: "xkeysib-test-secret-0123456789abcdef",
      senderEmail: "sender@clinic-domain.org",
      senderName: "Clinic Auth",
      fetchImpl: fetchMock,
    });

    const msg = buildOtpLoginEmail({ otp: "654321", expiryMinutes: 5 });
    await brevo.sendEmail({ to: "patient@gmail.com", ...msg });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(calledUrl).toBe("https://api.brevo.com/v3/smtp/email");
    expect((init as RequestInit).headers).toMatchObject({
      "api-key": "xkeysib-test-secret-0123456789abcdef",
      "Content-Type": "application/json",
    });
    const parsedBody = JSON.parse(String((init as RequestInit).body));
    expect(parsedBody).toMatchObject({
      sender: { email: "sender@clinic-domain.org", name: "Clinic Auth" },
      to: [{ email: "patient@gmail.com" }],
      subject: msg.subject,
    });
    expect(parsedBody.textContent).toContain("654321");

    const rateLimited = new BrevoEmailProvider({
      apiKey: "xkeysib-test-secret-0123456789abcdef",
      senderEmail: "sender@clinic-domain.org",
      fetchImpl: (async () => ({ ok: false, status: 429 })) as unknown as typeof fetch,
    });
    await expect(
      rateLimited.sendEmail({ to: "patient@gmail.com", ...msg })
    ).rejects.toMatchObject({ statusCode: 429, code: "TOO_MANY_REQUESTS" });

    const serverErr = new BrevoEmailProvider({
      apiKey: "xkeysib-test-secret-0123456789abcdef",
      senderEmail: "sender@clinic-domain.org",
      fetchImpl: (async () => ({ ok: false, status: 401 })) as unknown as typeof fetch,
    });
    const err = await serverErr
      .sendEmail({ to: "patient@gmail.com", ...msg })
      .catch((e: unknown) => e as Error);
    expect(err.message).not.toContain("xkeysib-test-secret-0123456789abcdef");
    expect(err.message).not.toContain("654321");
  });

  it("builds HTML-escaped notification emails and resolves Brevo/SES providers safely", async () => {
    const email = buildNotificationEmail({
      category: "PRESCRIPTION",
      title: "Prescription\r\nIssued <script>",
      message: "Prescription v1 ready for & appointment <b>apt_1</b>.",
      appointmentId: "apt_1",
    });

    expect(email.subject).toBe("[CarePortal] Prescription Issued <script>");
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.htmlBody).toContain("&lt;script&gt;");
    expect(email.htmlBody).toContain("&amp; appointment &lt;b&gt;apt_1&lt;&#x2F;b&gt;");

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201 });
    const brevo = resolveConfiguredEmailProvider({
      env: {
        EMAIL_DELIVERY_PROVIDER: "brevo",
        SES_FROM_EMAIL: "noreply@clinic-domain.org",
      },
      secrets: {
        brevoApiKey: "xkeysib-notif-secret-0123456789abcdef",
        brevoSenderEmail: "clinic@clinic-domain.org",
        brevoSenderName: "CarePortal",
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(brevo).toBeInstanceOf(BrevoEmailProvider);
    await brevo!.sendEmail({ to: "patient@gmail.com", ...email });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(
      resolveConfiguredEmailProvider({
        env: { EMAIL_DELIVERY_PROVIDER: "brevo", SES_FROM_EMAIL: "noreply@clinic.org" },
        requireCredentials: false,
      })
    ).toBeUndefined();
  });
});
