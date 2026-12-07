import { randomUUID } from "node:crypto";
import type {
  CreateAuthChallengeTriggerEvent,
  DefineAuthChallengeTriggerEvent,
  PreSignUpTriggerEvent,
  VerifyAuthChallengeResponseTriggerEvent,
} from "aws-lambda";
import { createAuthChallengeHandler } from "../../../backend/src/handlers/cognito/createAuthChallenge.js";
import { handler as defineAuthChallengeHandler } from "../../../backend/src/handlers/cognito/defineAuthChallenge.js";
import { handler as preSignUpHandler } from "../../../backend/src/handlers/cognito/preSignUp.js";
import { createVerifyAuthChallengeHandler } from "../../../backend/src/handlers/cognito/verifyAuthChallenge.js";
import type { JwtVerifier } from "../../../backend/src/middleware/auth.js";
import type {
  AuthTokenResult,
  CognitoAuthProvider,
} from "../../../backend/src/providers/cognitoAuthProvider.js";
import type { EmailProvider, SendEmailInput } from "../../../backend/src/providers/emailProvider.js";
import type { UserRole } from "../../../backend/src/types/common.js";

export class InMemoryEmailProvider implements EmailProvider {
  public readonly sent: SendEmailInput[] = [];

  async sendEmail(input: SendEmailInput): Promise<void> {
    this.sent.push(input);
  }

  extractLatestOtp(toEmail: string): string | undefined {
    const match = [...this.sent]
      .reverse()
      .find((m) => m.to.toLowerCase() === toEmail.toLowerCase());
    if (!match) return undefined;
    const codeMatch = match.textBody.match(/\b(\d{6})\b/);
    return codeMatch?.[1];
  }
}

interface MockCognitoUser {
  sub: string;
  email: string;
  name: string;
  confirmed: boolean;
  emailVerified: boolean;
  confirmationCode: string;
  groups: UserRole[];
  doctorId?: string;
}

interface MockCognitoSession {
  email: string;
  history: Array<{ challengeName: "CUSTOM_CHALLENGE"; challengeResult: boolean }>;
  privateParams: Record<string, string>;
}

/**
 * Local Cognito + SES test harness that invokes the real Cognito trigger handlers
 * (`preSignUp`, `defineAuthChallenge`, `createAuthChallenge`, `verifyAuthChallenge`).
 */
export class LocalCognitoTestHarness implements CognitoAuthProvider, JwtVerifier {
  public readonly users = new Map<string, MockCognitoUser>();
  public readonly sessions = new Map<string, MockCognitoSession>();
  public readonly tokens = new Map<
    string,
    { sub: string; email: string; groups: UserRole[]; doctorId?: string }
  >();
  public readonly refreshStore = new Map<string, string>();
  public readonly emailProvider = new InMemoryEmailProvider();
  public currentTimeEpoch = 1_800_000_000;
  public verifyDelayMs = 0;

  constructor(private readonly hmacSecret: string) {}

  seedConfirmedUser(params: {
    sub: string;
    email: string;
    name: string;
    groups: UserRole[];
    doctorId?: string;
  }): void {
    const emailLower = params.email.trim().toLowerCase();
    this.users.set(emailLower, {
      sub: params.sub,
      email: emailLower,
      name: params.name,
      confirmed: true,
      emailVerified: true,
      confirmationCode: "000000",
      groups: [...params.groups],
      doctorId: params.doctorId,
    });
  }

  async signUp(params: {
    email: string;
    name: string;
    password: string;
  }): Promise<{ userSub: string }> {
    const emailLower = params.email.trim().toLowerCase();
    const preEvent = {
      version: "1",
      region: "ap-south-1",
      userPoolId: "ap-south-1_LocalPool",
      userName: emailLower,
      triggerSource: "PreSignUp_SignUp",
      callerContext: { awsSdkVersion: "3", clientId: "local-client" },
      request: {
        userAttributes: { email: emailLower, name: params.name },
      },
      response: {
        autoConfirmUser: false,
        autoVerifyEmail: false,
        autoVerifyPhone: false,
      },
    } as unknown as PreSignUpTriggerEvent;

    const out = await preSignUpHandler(preEvent);
    const sub = `sub-${randomUUID()}`;
    const confirmationCode = "654321";

    this.users.set(emailLower, {
      sub,
      email: emailLower,
      name: params.name,
      confirmed: out.response.autoConfirmUser,
      emailVerified: out.response.autoVerifyEmail,
      confirmationCode,
      groups: [],
    });

    await this.emailProvider.sendEmail({
      to: emailLower,
      subject: "Verify your email",
      htmlBody: `<p>Code: ${confirmationCode}</p>`,
      textBody: `Verification code: ${confirmationCode}`,
    });

    return { userSub: sub };
  }

  async confirmSignUp(params: { email: string; code: string }): Promise<void> {
    const user = this.users.get(params.email.trim().toLowerCase());
    if (!user || user.confirmationCode !== params.code) {
      throw new Error("CodeMismatchException");
    }
    user.confirmed = true;
    user.emailVerified = true;
  }

  async resendConfirmationCode(params: { email: string }): Promise<void> {
    const user = this.users.get(params.email.trim().toLowerCase());
    if (!user || user.confirmed) return;
    user.confirmationCode = "777888";
    await this.emailProvider.sendEmail({
      to: user.email,
      subject: "Verify your email",
      htmlBody: `<p>Code: ${user.confirmationCode}</p>`,
      textBody: `Verification code: ${user.confirmationCode}`,
    });
  }

  async addUserToGroup(params: { username: string; group: UserRole }): Promise<void> {
    const user = this.users.get(params.username.trim().toLowerCase());
    if (!user) throw new Error("UserNotFoundException");
    if (!user.groups.includes(params.group)) {
      user.groups.push(params.group);
    }
  }

  async removeUserFromGroup(params: { username: string; group: UserRole }): Promise<void> {
    const user = this.users.get(params.username.trim().toLowerCase());
    if (!user) throw new Error("UserNotFoundException");
    user.groups = user.groups.filter((g) => g !== params.group);
  }

  async globalSignOut(params: { username: string }): Promise<void> {
    const emailLower = params.username.trim().toLowerCase();
    for (const [refreshToken, storedEmail] of this.refreshStore.entries()) {
      if (storedEmail === emailLower) {
        this.refreshStore.delete(refreshToken);
      }
    }
  }

  async adminCreateUser(params: {
    email: string;
    name: string;
  }): Promise<{ userSub: string; created: boolean }> {
    const emailLower = params.email.trim().toLowerCase();
    const existing = this.users.get(emailLower);
    if (existing) {
      return { userSub: existing.sub, created: false };
    }
    const sub = `sub-${randomUUID()}`;
    this.users.set(emailLower, {
      sub,
      email: emailLower,
      name: params.name,
      confirmed: true,
      emailVerified: true,
      confirmationCode: "000000",
      groups: [],
    });
    return { userSub: sub, created: true };
  }

  private async runChallengeCycle(
    user: MockCognitoUser,
    history: Array<{ challengeName: "CUSTOM_CHALLENGE"; challengeResult: boolean }>
  ): Promise<{
    issueTokens: boolean;
    failAuthentication: boolean;
    sessionId?: string;
  }> {
    const defineEvent = {
      version: "1",
      region: "ap-south-1",
      userPoolId: "ap-south-1_LocalPool",
      userName: user.email,
      triggerSource: "DefineAuthChallenge_Authentication",
      callerContext: { awsSdkVersion: "3", clientId: "local-client" },
      request: {
        userAttributes: { email: user.email },
        session: history,
      },
      response: {
        challengeName: "",
        issueTokens: false,
        failAuthentication: false,
      },
    } as unknown as DefineAuthChallengeTriggerEvent;

    const defined = await defineAuthChallengeHandler(defineEvent);
    if (defined.response.issueTokens || defined.response.failAuthentication) {
      return {
        issueTokens: defined.response.issueTokens,
        failAuthentication: defined.response.failAuthentication,
      };
    }

    const createHandler = createAuthChallengeHandler({
      emailProvider: this.emailProvider,
      hmacSecret: this.hmacSecret,
      nowSeconds: () => this.currentTimeEpoch,
    });

    const createEvent = {
      version: "1",
      region: "ap-south-1",
      userPoolId: "ap-south-1_LocalPool",
      userName: user.email,
      triggerSource: "CreateAuthChallenge_Authentication",
      callerContext: { awsSdkVersion: "3", clientId: "local-client" },
      request: {
        userAttributes: { email: user.email },
        challengeName: "CUSTOM_CHALLENGE",
        session: history,
      },
      response: {
        publicChallengeParameters: {},
        privateChallengeParameters: {},
        challengeMetadata: "",
      },
    } as unknown as CreateAuthChallengeTriggerEvent;

    const created = await createHandler(createEvent);
    const sessionId = `cognito-sess-${randomUUID()}`;
    this.sessions.set(sessionId, {
      email: user.email,
      history: [...history],
      privateParams: created.response.privateChallengeParameters,
    });

    return { issueTokens: false, failAuthentication: false, sessionId };
  }

  async initiateCustomAuth(params: { email: string }): Promise<{ session: string }> {
    const user = this.users.get(params.email.trim().toLowerCase());
    if (!user || !user.confirmed) {
      throw new Error("UserNotConfirmedException");
    }
    const cycle = await this.runChallengeCycle(user, []);
    if (!cycle.sessionId) {
      throw new Error("Failed to issue custom auth challenge");
    }
    return { session: cycle.sessionId };
  }

  async respondToCustomAuthChallenge(params: {
    email: string;
    otp: string;
    session: string;
  }): Promise<
    | { authenticated: true; tokens: AuthTokenResult }
    | { authenticated: false; nextSession?: string }
  > {
    if (this.verifyDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.verifyDelayMs));
    }
    const sess = this.sessions.get(params.session);
    const user = this.users.get(params.email.trim().toLowerCase());
    if (!sess || !user || sess.email !== user.email) {
      throw new Error("NotAuthorizedException");
    }
    this.sessions.delete(params.session);

    const verifyHandler = createVerifyAuthChallengeHandler({
      hmacSecret: this.hmacSecret,
      nowSeconds: () => this.currentTimeEpoch,
    });

    const verifyEvent = {
      version: "1",
      region: "ap-south-1",
      userPoolId: "ap-south-1_LocalPool",
      userName: user.email,
      triggerSource: "VerifyAuthChallengeResponse_Authentication",
      callerContext: { awsSdkVersion: "3", clientId: "local-client" },
      request: {
        userAttributes: { email: user.email },
        privateChallengeParameters: sess.privateParams,
        challengeAnswer: params.otp,
      },
      response: {
        answerCorrect: false,
      },
    } as unknown as VerifyAuthChallengeResponseTriggerEvent;

    const verified = await verifyHandler(verifyEvent);
    const nextHistory = [
      ...sess.history,
      {
        challengeName: "CUSTOM_CHALLENGE" as const,
        challengeResult: verified.response.answerCorrect,
      },
    ];

    const cycle = await this.runChallengeCycle(user, nextHistory);
    if (cycle.failAuthentication) {
      throw new Error("NotAuthorizedException");
    }

    if (cycle.issueTokens) {
      const accessToken = `atk-${randomUUID()}`;
      const idToken = `itk-${randomUUID()}`;
      const refreshToken = `rtk-${randomUUID()}`;
      this.tokens.set(accessToken, {
        sub: user.sub,
        email: user.email,
        groups: [...user.groups],
        doctorId: user.doctorId,
      });
      this.refreshStore.set(refreshToken, user.email);
      return {
        authenticated: true,
        tokens: { accessToken, idToken, refreshToken, expiresIn: 3600 },
      };
    }

    return {
      authenticated: false,
      nextSession: cycle.sessionId,
    };
  }

  async refreshTokens(params: { refreshToken: string }): Promise<{
    accessToken: string;
    idToken: string;
    expiresIn: number;
  }> {
    const email = this.refreshStore.get(params.refreshToken);
    if (!email) throw new Error("NotAuthorizedException");
    const user = this.users.get(email);
    if (!user) throw new Error("UserNotFoundException");
    const accessToken = `atk-${randomUUID()}`;
    const idToken = `itk-${randomUUID()}`;
    this.tokens.set(accessToken, {
      sub: user.sub,
      email: user.email,
      groups: [...user.groups],
      doctorId: user.doctorId,
    });
    return { accessToken, idToken, expiresIn: 3600 };
  }

  async verify(token: string) {
    const record = this.tokens.get(token);
    if (!record) throw new Error("Invalid token");
    return {
      sub: record.sub,
      email: record.email,
      "cognito:groups": record.groups,
      "custom:doctorId": record.doctorId,
    };
  }
}
