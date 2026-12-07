import { CognitoJwtVerifier } from "aws-jwt-verify";
import type { APIGatewayProxyEventHeaders } from "aws-lambda";
import type { UserRepository } from "../repositories/userRepository.js";
import { AppError, type AuthenticatedUser, type UserRole } from "../types/common.js";

export interface VerifiedJwtClaims {
  sub: string;
  email?: string;
  "cognito:groups"?: string[];
  "custom:doctorId"?: string;
}

export interface JwtVerifier {
  verify(token: string): Promise<VerifiedJwtClaims>;
}

const VALID_ROLES: readonly UserRole[] = ["ADMIN", "DOCTOR", "PATIENT"];

export function createCognitoJwtVerifier(params: {
  userPoolId: string;
  clientId: string;
  verifier?: { verify(token: string): Promise<Record<string, unknown>> };
}): JwtVerifier {
  const verifier =
    params.verifier ??
    CognitoJwtVerifier.create({
      userPoolId: params.userPoolId,
      tokenUse: "access",
      clientId: params.clientId,
    });

  return {
    async verify(token: string): Promise<VerifiedJwtClaims> {
      const payload = await verifier.verify(token);
      const rawGroups = Array.isArray(payload["cognito:groups"])
        ? payload["cognito:groups"].filter((g): g is string => typeof g === "string")
        : [];
      const email =
        typeof payload["email"] === "string"
          ? payload["email"]
          : typeof payload["username"] === "string"
          ? payload["username"]
          : undefined;
      const doctorId =
        typeof payload["custom:doctorId"] === "string"
          ? payload["custom:doctorId"]
          : undefined;

      const sub = typeof payload["sub"] === "string" ? payload["sub"] : "";

      return {
        sub,
        email,
        "cognito:groups": rawGroups,
        "custom:doctorId": doctorId,
      };
    },
  };
}

export function extractBearerToken(headers: APIGatewayProxyEventHeaders | undefined): string {
  if (!headers) {
    throw new AppError(401, "UNAUTHORIZED", "Missing Authorization header");
  }
  const authHeader =
    headers.Authorization ?? headers.authorization ?? headers["AUTHORIZATION"];
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new AppError(401, "UNAUTHORIZED", "Missing or malformed Bearer token");
  }
  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) {
    throw new AppError(401, "UNAUTHORIZED", "Empty Bearer token");
  }
  return token;
}

export function resolveRoleFromGroups(rawGroups: string[] = []): {
  role: UserRole;
  groups: UserRole[];
} {
  const validGroups = rawGroups.filter((g): g is UserRole =>
    (VALID_ROLES as readonly string[]).includes(g)
  );
  // Precedence: ADMIN > DOCTOR > PATIENT
  for (const candidate of VALID_ROLES) {
    if (validGroups.includes(candidate)) {
      return { role: candidate, groups: validGroups };
    }
  }
  throw new AppError(403, "FORBIDDEN", "Account does not have an assigned valid role");
}

export async function authenticateRequest(
  headers: APIGatewayProxyEventHeaders | undefined,
  verifier: JwtVerifier
): Promise<AuthenticatedUser> {
  const token = extractBearerToken(headers);
  let claims: VerifiedJwtClaims;
  try {
    claims = await verifier.verify(token);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, "UNAUTHORIZED", "Invalid or expired access token");
  }

  if (!claims.sub) {
    throw new AppError(401, "UNAUTHORIZED", "Token subject claim missing");
  }

  const { role, groups } = resolveRoleFromGroups(claims["cognito:groups"] ?? []);
  return {
    userId: claims.sub,
    email: claims.email ?? "",
    role,
    groups,
    doctorId: claims["custom:doctorId"],
  };
}

export function requireRole(
  user: AuthenticatedUser,
  allowedRoles: readonly UserRole[]
): void {
  if (!allowedRoles.includes(user.role)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      `Role ${user.role} is not authorized to access this resource`
    );
  }
}

/**
 * Validates JWT-derived identity and role against the authoritative DynamoDB USER# profile
 * so stale tokens are rejected immediately after suspension, rejection, or role reassignment.
 */
export async function verifyAuthoritativeUserRecord(
  jwtUser: AuthenticatedUser,
  users: UserRepository
): Promise<AuthenticatedUser> {
  const profile = await users.getByUserId(jwtUser.userId);
  if (!profile) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Account profile not found or access revoked"
    );
  }
  if (profile.status !== "CONFIRMED" || !profile.emailVerified) {
    throw new AppError(403, "FORBIDDEN", "Account email verification required");
  }
  if (profile.approvalStatus === "SUSPENDED") {
    throw new AppError(403, "FORBIDDEN", "Account is suspended", {
      reason: "ACCOUNT_SUSPENDED",
      approvalStatus: "SUSPENDED",
    });
  }
  if (profile.role === "DOCTOR" && profile.approvalStatus === "REJECTED") {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Doctor application was rejected by Admin",
      {
        reason: "DOCTOR_REJECTED",
        approvalStatus: "REJECTED",
      }
    );
  }
  if (profile.role === "DOCTOR" && profile.approvalStatus !== "APPROVED") {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Doctor account requires Admin approval",
      {
        reason: "DOCTOR_PENDING_APPROVAL",
        approvalStatus: "PENDING_APPROVAL",
      }
    );
  }
  if (
    profile.role !== "DOCTOR" &&
    profile.approvalStatus !== "ACTIVE" &&
    profile.approvalStatus !== "APPROVED"
  ) {
    throw new AppError(403, "FORBIDDEN", "Account access is restricted");
  }
  if (profile.role !== jwtUser.role) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Session role no longer matches authoritative account role; sign in again",
      {
        reason: "ROLE_CHANGED",
        currentRole: profile.role,
      }
    );
  }

  return {
    userId: profile.userId,
    email: profile.email,
    role: profile.role,
    groups: [profile.role],
    ...(profile.doctorId ? { doctorId: profile.doctorId } : {}),
  };
}
