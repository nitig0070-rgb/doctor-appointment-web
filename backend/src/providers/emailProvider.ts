import { SESClient, SendEmailCommand } from "@aws-sdk/client-ses";
import { escapeHtml } from "../security/sanitize.js";
import { AppError } from "../types/common.js";

export interface SendEmailInput {
  to: string;
  subject: string;
  htmlBody: string;
  textBody: string;
}

export interface EmailProvider {
  sendEmail(input: SendEmailInput): Promise<void>;
}

export function buildOtpLoginEmail(params: { otp: string; expiryMinutes: number }): {
  subject: string;
  htmlBody: string;
  textBody: string;
} {
  const safeOtp = escapeHtml(params.otp);
  return {
    subject: "Your Doctor Appointment Login OTP",
    htmlBody: `<p>Your one-time login verification code is <strong>${safeOtp}</strong>.</p><p>This code expires in ${params.expiryMinutes} minutes. Do not share it with anyone.</p>`,
    textBody: `Your one-time login verification code is ${params.otp}. This code expires in ${params.expiryMinutes} minutes. Do not share it with anyone.`,
  };
}

export class AwsSesEmailProvider implements EmailProvider {
  private readonly client: Pick<SESClient, "send">;
  private readonly fromEmail: string;

  constructor(options: {
    region: string;
    fromEmail: string;
    client?: Pick<SESClient, "send">;
  }) {
    this.client = options.client ?? new SESClient({ region: options.region });
    this.fromEmail = options.fromEmail.trim().toLowerCase();
  }

  async sendEmail(input: SendEmailInput): Promise<void> {
    await this.client.send(
      new SendEmailCommand({
        Source: this.fromEmail,
        Destination: { ToAddresses: [input.to] },
        Message: {
          Subject: { Data: input.subject, Charset: "UTF-8" },
          Body: {
            Html: { Data: input.htmlBody, Charset: "UTF-8" },
            Text: { Data: input.textBody, Charset: "UTF-8" },
          },
        },
      })
    );
  }
}

const DEFAULT_BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";
const DEFAULT_BREVO_TIMEOUT_MS = 10_000;
const BASIC_EMAIL_RE = /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/;

/**
 * Transactional email provider backed by Brevo SMTP/HTTP API (`v3/smtp/email`).
 * Used for Cognito CUSTOM_AUTH login OTPs when SES is in sandbox mode.
 */
export class BrevoEmailProvider implements EmailProvider {
  private readonly apiKey: string;
  private readonly senderEmail: string;
  private readonly senderName: string;
  private readonly apiUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: {
    apiKey: string;
    senderEmail: string;
    senderName?: string;
    apiUrl?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }) {
    const cleanKey = options.apiKey.trim();
    const cleanSender = options.senderEmail.trim().toLowerCase();
    if (!cleanKey || cleanKey.length < 16) {
      throw new AppError(500, "INTERNAL_ERROR", "Brevo API key is missing or invalid");
    }
    if (!BASIC_EMAIL_RE.test(cleanSender)) {
      throw new AppError(500, "INTERNAL_ERROR", "Brevo sender email must be valid");
    }

    this.apiKey = cleanKey;
    this.senderEmail = cleanSender;
    this.senderName = (options.senderName ?? "CarePortal Clinic").trim() || "CarePortal Clinic";
    this.apiUrl = (options.apiUrl ?? DEFAULT_BREVO_API_URL).trim();
    this.fetchFn = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BREVO_TIMEOUT_MS;
  }

  async sendEmail(input: SendEmailInput): Promise<void> {
    const recipient = input.to.trim().toLowerCase();
    if (!BASIC_EMAIL_RE.test(recipient)) {
      throw new AppError(400, "BAD_REQUEST", "Recipient email address is invalid");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(this.apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "api-key": this.apiKey,
        },
        body: JSON.stringify({
          sender: {
            name: this.senderName,
            email: this.senderEmail,
          },
          to: [{ email: recipient }],
          subject: input.subject,
          htmlContent: input.htmlBody,
          textContent: input.textBody,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        if (response.status === 429) {
          throw new AppError(
            429,
            "TOO_MANY_REQUESTS",
            "Email delivery rate limit exceeded; please retry shortly"
          );
        }
        throw new AppError(
          502,
          "INTERNAL_ERROR",
          `Brevo email delivery failed with status ${response.status}`
        );
      }
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError(502, "INTERNAL_ERROR", "Brevo email delivery request failed");
    } finally {
      clearTimeout(timer);
    }
  }
}
