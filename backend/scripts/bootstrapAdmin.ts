import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminRemoveUserFromGroupCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { loadBackendConfig } from "../src/config/env.js";
import { AwsDynamoDbAdapter } from "../src/repositories/dynamoAdapter.js";
import { UserRepository } from "../src/repositories/userRepository.js";

function parseArgs(argv: string[]): { email?: string; name?: string; checkOnly: boolean } {
  let email: string | undefined;
  let name: string | undefined;
  let checkOnly = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") {
      checkOnly = false;
    } else if (arg === "--email" && argv[i + 1]) {
      email = argv[++i]!.trim().toLowerCase();
    } else if (arg === "--name" && argv[i + 1]) {
      name = argv[++i]!.trim();
    }
  }

  return { email, name, checkOnly };
}

/**
 * Verifies whether at least one active ADMIN exists or promotes/bootstraps an ADMIN
 * user across Cognito and DynamoDB when explicitly invoked with `--apply`.
 */
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadBackendConfig();
  if (!cfg.COGNITO_USER_POOL_ID || !cfg.DYNAMODB_TABLE_NAME) {
    throw new Error("COGNITO_USER_POOL_ID and DYNAMODB_TABLE_NAME are required");
  }

  const db = new AwsDynamoDbAdapter({
    tableName: cfg.DYNAMODB_TABLE_NAME,
    region: cfg.AWS_REGION,
    ...(cfg.DYNAMODB_ENDPOINT ? { endpoint: cfg.DYNAMODB_ENDPOINT } : {}),
  });
  const users = new UserRepository(db);
  const existingAdmins = await users.listActiveAdminUserIds();

  if (args.checkOnly) {
    console.info(
      JSON.stringify({
        event: "ADMIN_PREFLIGHT_CHECK",
        activeAdminCount: existingAdmins.length,
        hasActiveAdmin: existingAdmins.length > 0,
      })
    );
    return;
  }

  if (!args.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(args.email)) {
    throw new Error("Provide a valid --email <address> when using --apply");
  }

  const cognito = new CognitoIdentityProviderClient({ region: cfg.AWS_REGION });
  let userSub: string | undefined;

  try {
    const existingCognito = await cognito.send(
      new AdminGetUserCommand({
        UserPoolId: cfg.COGNITO_USER_POOL_ID,
        Username: args.email,
      })
    );
    userSub = existingCognito.UserAttributes?.find((a) => a.Name === "sub")?.Value;
  } catch (err) {
    const errorName = (err as { name?: string }).name;
    if (errorName !== "UserNotFoundException") {
      throw err;
    }
    const created = await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: cfg.COGNITO_USER_POOL_ID,
        Username: args.email,
        MessageAction: "SUPPRESS",
        UserAttributes: [
          { Name: "email", Value: args.email },
          { Name: "email_verified", Value: "true" },
          ...(args.name ? [{ Name: "name", Value: args.name }] : []),
        ],
      })
    );
    userSub = created.User?.Attributes?.find((a) => a.Name === "sub")?.Value;
  }

  if (!userSub) {
    throw new Error("Failed to resolve Cognito sub for ADMIN bootstrap");
  }

  for (const staleGroup of ["PATIENT", "DOCTOR"] as const) {
    await cognito
      .send(
        new AdminRemoveUserFromGroupCommand({
          UserPoolId: cfg.COGNITO_USER_POOL_ID,
          Username: args.email,
          GroupName: staleGroup,
        })
      )
      .catch(() => undefined);
  }
  await cognito.send(
    new AdminAddUserToGroupCommand({
      UserPoolId: cfg.COGNITO_USER_POOL_ID,
      Username: args.email,
      GroupName: "ADMIN",
    })
  );

  const existingProfile = await users.getByUserId(userSub);
  if (!existingProfile) {
    await users.createUserProfile({
      userId: userSub,
      name: args.name ?? "Platform Administrator",
      email: args.email,
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
  } else {
    if (!existingProfile.emailVerified || existingProfile.status !== "CONFIRMED") {
      await users.markEmailConfirmed(userSub);
    }
    await users.updateUserRoleAndStatus({
      userId: userSub,
      role: "ADMIN",
      name: args.name ?? existingProfile.name,
      approvalStatus: "ACTIVE",
      clearDoctorId: true,
      nowIso: new Date().toISOString(),
    });
  }

  console.info(
    JSON.stringify({
      event: "ADMIN_BOOTSTRAP_COMPLETE",
      userId: userSub,
      role: "ADMIN",
    })
  );
}

main().catch((err) => {
  console.error("Admin bootstrap failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
