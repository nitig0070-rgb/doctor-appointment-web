import { SESClient, SendEmailCommand } from "@aws-sdk/client-ses";
import { escapeHtml } from "../security/sanitize.js";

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
