import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminInitiateAuthCommand,
  AdminRemoveUserFromGroupCommand,
  AdminSetUserPasswordCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
  ConfirmSignUpCommand,
  InitiateAuthCommand,
  ResendConfirmationCodeCommand,
  RespondToAuthChallengeCommand,
  SignUpCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { generateInternalCognitoPassword } from "../security/otpCrypto.js";
import { AppError, type UserRole } from "../types/common.js";

export interface AuthTokenResult {
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface CognitoAuthProvider {
  signUp(params: {
    email: string;
    name: string;
    password: string;
  }): Promise<{ userSub: string }>;
  confirmSignUp(params: { email: string; code: string }): Promise<void>;
  resendConfirmationCode(params: { email: string }): Promise<void>;
  addUserToGroup(params: { username: string; group: UserRole }): Promise<void>;
  removeUserFromGroup(params: { username: string; group: UserRole }): Promise<void>;
  globalSignOut?(params: { username: string }): Promise<void>;
  adminCreateUser(params: {
    email: string;
    name: string;
  }): Promise<{ userSub: string; created: boolean }>;
  issueConfirmedUserTokens?(params: { email: string }): Promise<AuthTokenResult>;
  initiateCustomAuth(params: { email: string }): Promise<{ session: string }>;
  respondToCustomAuthChallenge(params: {
    email: string;
    otp: string;
    session: string;
  }): Promise<
    | { authenticated: true; tokens: AuthTokenResult }
    | { authenticated: false; nextSession?: string }
  >;
  refreshTokens(params: { refreshToken: string }): Promise<{
    accessToken: string;
    idToken: string;
    expiresIn: number;
  }>;
}

export class AwsCognitoAuthProvider implements CognitoAuthProvider {
  private readonly client: Pick<CognitoIdentityProviderClient, "send">;
  private readonly userPoolId: string;
  private readonly clientId: string;

  constructor(options: {
    region: string;
    userPoolId: string;
    clientId: string;
    client?: Pick<CognitoIdentityProviderClient, "send">;
  }) {
    this.client =
      options.client ?? new CognitoIdentityProviderClient({ region: options.region });
    this.userPoolId = options.userPoolId;
    this.clientId = options.clientId;
  }

  async signUp(params: {
    email: string;
    name: string;
    password: string;
  }): Promise<{ userSub: string }> {
    const res = await this.client.send(
      new SignUpCommand({
        ClientId: this.clientId,
        Username: params.email,
        Password: params.password,
        UserAttributes: [
          { Name: "email", Value: params.email },
          { Name: "name", Value: params.name },
        ],
      })
    );
    if (!res.UserSub) {
      throw new AppError(500, "INTERNAL_ERROR", "Cognito SignUp did not return UserSub");
    }
    return { userSub: res.UserSub };
  }

  async confirmSignUp(params: { email: string; code: string }): Promise<void> {
    await this.client.send(
      new ConfirmSignUpCommand({
        ClientId: this.clientId,
        Username: params.email,
        ConfirmationCode: params.code,
      })
    );
  }

  async resendConfirmationCode(params: { email: string }): Promise<void> {
    await this.client.send(
      new ResendConfirmationCodeCommand({
        ClientId: this.clientId,
        Username: params.email,
      })
    );
  }

  async addUserToGroup(params: { username: string; group: UserRole }): Promise<void> {
    await this.client.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: this.userPoolId,
        Username: params.username,
        GroupName: params.group,
      })
    );
  }

  async removeUserFromGroup(params: { username: string; group: UserRole }): Promise<void> {
    await this.client.send(
      new AdminRemoveUserFromGroupCommand({
        UserPoolId: this.userPoolId,
        Username: params.username,
        GroupName: params.group,
      })
    );
  }

  async globalSignOut(params: { username: string }): Promise<void> {
    await this.client.send(
      new AdminUserGlobalSignOutCommand({
        UserPoolId: this.userPoolId,
        Username: params.username,
      })
    );
  }

  async adminCreateUser(params: {
    email: string;
    name: string;
  }): Promise<{ userSub: string; created: boolean }> {
    try {
      const res = await this.client.send(
        new AdminCreateUserCommand({
          UserPoolId: this.userPoolId,
          Username: params.email,
          MessageAction: "SUPPRESS",
          UserAttributes: [
            { Name: "email", Value: params.email },
            { Name: "email_verified", Value: "true" },
            { Name: "name", Value: params.name },
          ],
          DesiredDeliveryMediums: ["EMAIL"],
        })
      );
      const subAttr = res.User?.Attributes?.find((a) => a.Name === "sub")?.Value;
      if (!subAttr) {
        throw new AppError(
          500,
          "INTERNAL_ERROR",
          "Cognito AdminCreateUser did not return sub attribute"
        );
      }
      // Clear FORCE_CHANGE_PASSWORD immediately so CUSTOM_AUTH email OTP can initiate
      await this.client.send(
        new AdminSetUserPasswordCommand({
          UserPoolId: this.userPoolId,
          Username: params.email,
          Password: generateInternalCognitoPassword(),
          Permanent: true,
        })
      );
      return { userSub: subAttr, created: true };
    } catch (err) {
      const errName = (err as { name?: string })?.name;
      if (errName === "UsernameExistsException") {
        const existing = await this.client.send(
          new AdminGetUserCommand({
            UserPoolId: this.userPoolId,
            Username: params.email,
          })
        );
        const subAttr = existing.UserAttributes?.find((a) => a.Name === "sub")?.Value;
        if (!subAttr) {
          throw new AppError(500, "INTERNAL_ERROR", "Existing Cognito user missing sub");
        }
        if (existing.UserStatus === "FORCE_CHANGE_PASSWORD") {
          await this.client.send(
            new AdminSetUserPasswordCommand({
              UserPoolId: this.userPoolId,
              Username: params.email,
              Password: generateInternalCognitoPassword(),
              Permanent: true,
            })
          );
        }
        return { userSub: subAttr, created: false };
      }
      throw err;
    }
  }

  async issueConfirmedUserTokens(params: { email: string }): Promise<AuthTokenResult> {
    const ephemeralPassword = generateInternalCognitoPassword();
    await this.client.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: this.userPoolId,
        Username: params.email,
        Password: ephemeralPassword,
        Permanent: true,
      })
    );
    const res = await this.client.send(
      new AdminInitiateAuthCommand({
        UserPoolId: this.userPoolId,
        ClientId: this.clientId,
        AuthFlow: "ADMIN_USER_PASSWORD_AUTH",
        AuthParameters: {
          USERNAME: params.email,
          PASSWORD: ephemeralPassword,
        },
      })
    );
    if (
      !res.AuthenticationResult?.AccessToken ||
      !res.AuthenticationResult?.IdToken ||
      !res.AuthenticationResult?.RefreshToken
    ) {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        "Cognito AdminInitiateAuth did not return authentication tokens"
      );
    }
    return {
      accessToken: res.AuthenticationResult.AccessToken,
      idToken: res.AuthenticationResult.IdToken,
      refreshToken: res.AuthenticationResult.RefreshToken,
      expiresIn: res.AuthenticationResult.ExpiresIn ?? 3600,
    };
  }

  async initiateCustomAuth(params: { email: string }): Promise<{ session: string }> {
    const res = await this.client.send(
      new InitiateAuthCommand({
        AuthFlow: "CUSTOM_AUTH",
        ClientId: this.clientId,
        AuthParameters: {
          USERNAME: params.email,
        },
      })
    );
    if (!res.Session) {
      throw new AppError(500, "INTERNAL_ERROR", "Cognito InitiateAuth did not return Session");
    }
    return { session: res.Session };
  }

  async respondToCustomAuthChallenge(params: {
    email: string;
    otp: string;
    session: string;
  }): Promise<
    | { authenticated: true; tokens: AuthTokenResult }
    | { authenticated: false; nextSession?: string }
  > {
    const res = await this.client.send(
      new RespondToAuthChallengeCommand({
        ClientId: this.clientId,
        ChallengeName: "CUSTOM_CHALLENGE",
        Session: params.session,
        ChallengeResponses: {
          USERNAME: params.email,
          ANSWER: params.otp,
        },
      })
    );

    if (
      res.AuthenticationResult?.AccessToken &&
      res.AuthenticationResult?.IdToken &&
      res.AuthenticationResult?.RefreshToken
    ) {
      return {
        authenticated: true,
        tokens: {
          accessToken: res.AuthenticationResult.AccessToken,
          idToken: res.AuthenticationResult.IdToken,
          refreshToken: res.AuthenticationResult.RefreshToken,
          expiresIn: res.AuthenticationResult.ExpiresIn ?? 3600,
        },
      };
    }

    return {
      authenticated: false,
      nextSession: res.Session,
    };
  }

  async refreshTokens(params: { refreshToken: string }): Promise<{
    accessToken: string;
    idToken: string;
    expiresIn: number;
  }> {
    const res = await this.client.send(
      new InitiateAuthCommand({
        AuthFlow: "REFRESH_TOKEN_AUTH",
        ClientId: this.clientId,
        AuthParameters: {
          REFRESH_TOKEN: params.refreshToken,
        },
      })
    );
    if (!res.AuthenticationResult?.AccessToken || !res.AuthenticationResult?.IdToken) {
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired refresh token");
    }
    return {
      accessToken: res.AuthenticationResult.AccessToken,
      idToken: res.AuthenticationResult.IdToken,
      expiresIn: res.AuthenticationResult.ExpiresIn ?? 3600,
    };
  }
}
