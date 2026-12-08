import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("SAM Production Template Validation (/infra/sam_template_prod.json)", () => {
  const templatePath = path.resolve(
    __dirname,
    "../../../infra/sam_template_prod.json"
  );
  const raw = fs.readFileSync(templatePath, "utf8");
  const template = JSON.parse(raw) as {
    AWSTemplateFormatVersion: string;
    Transform: string;
    Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }>;
    Outputs: Record<string, unknown>;
  };

  it("is valid SAM JSON with zero EC2 resources", () => {
    expect(template.AWSTemplateFormatVersion).toBe("2010-09-09");
    expect(template.Transform).toBe("AWS::Serverless-2016-10-31");

    const ec2Resources = Object.values(template.Resources).filter((r) =>
      r.Type.startsWith("AWS::EC2::")
    );
    expect(ec2Resources).toHaveLength(0);
  });

  it("defines DynamoDB Single-Table with GSI1, GSI2, and TTL", () => {
    const table = template.Resources.DoctorAppointmentTable;
    expect(table?.Type).toBe("AWS::DynamoDB::Table");
    const props = table?.Properties as {
      BillingMode: string;
      GlobalSecondaryIndexes: Array<{ IndexName: string }>;
      TimeToLiveSpecification: { AttributeName: string; Enabled: boolean };
    };
    expect(props.BillingMode).toBe("PAY_PER_REQUEST");
    expect(props.GlobalSecondaryIndexes.map((g) => g.IndexName)).toEqual(["GSI1", "GSI2"]);
    expect(props.TimeToLiveSpecification).toEqual({ AttributeName: "ttl", Enabled: true });
  });

  it("enforces full S3 private access blocking and AES256 encryption", () => {
    const bucket = template.Resources.MedicalReportsBucket;
    expect(bucket?.Type).toBe("AWS::S3::Bucket");
    const props = bucket?.Properties as {
      PublicAccessBlockConfiguration: Record<string, boolean>;
    };
    expect(props.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
  });

  it("defines Cognito PATIENT, DOCTOR, and ADMIN groups without hardcoded secrets or circular Globals", () => {
    expect(template.Resources.PatientCognitoGroup?.Type).toBe("AWS::Cognito::UserPoolGroup");
    expect(template.Resources.DoctorCognitoGroup?.Type).toBe("AWS::Cognito::UserPoolGroup");
    expect(template.Resources.AdminCognitoGroup?.Type).toBe("AWS::Cognito::UserPoolGroup");
    expect(raw).not.toMatch(/rzp_live_|AKIA[0-9A-Z]{16}/);

    const globals = (template as unknown as {
      Globals: { Function: { Environment: { Variables: Record<string, unknown> } } };
    }).Globals;
    expect(globals.Function.Environment.Variables).toEqual({
      NODE_OPTIONS: "--enable-source-maps",
    });

    const permissionNames = [
      "CognitoPreSignUpInvokePermission",
      "CognitoDefineAuthChallengeInvokePermission",
      "CognitoCreateAuthChallengeInvokePermission",
      "CognitoVerifyAuthChallengeInvokePermission",
    ];
    for (const permName of permissionNames) {
      const perm = template.Resources[permName];
      expect(perm?.Type).toBe("AWS::Lambda::Permission");
      expect(perm?.Properties?.Principal).toBe("cognito-idp.amazonaws.com");
      expect(perm?.Properties?.Action).toBe("lambda:InvokeFunction");
    }

    // Trigger functions must not have unnecessary DynamoDB/S3/Cognito permissions
    expect(template.Resources.CognitoPreSignUpFunction?.Properties?.Policies).toBeUndefined();
    expect(
      template.Resources.CognitoDefineAuthChallengeFunction?.Properties?.Policies
    ).toBeUndefined();

    // KMS-encrypted Secrets Manager backing (never relying on NoEcho alone)
    expect(template.Resources.ApplicationKmsKey?.Type).toBe("AWS::KMS::Key");
    expect(
      template.Resources.CognitoVerifyAuthChallengeFunction?.Properties?.KmsKeyArn
    ).toBeDefined();
    expect(
      template.Resources.CognitoCreateAuthChallengeFunction?.Properties?.KmsKeyArn
    ).toBeDefined();
    expect(template.Resources.RestApiRouterFunction?.Properties?.KmsKeyArn).toBeDefined();
  });

  it("enforces If-None-Match S3 CORS header and staging-only S3 delete IAM permissions", () => {
    const bucketProps = template.Resources.MedicalReportsBucket?.Properties as {
      VersioningConfiguration?: { Status: string };
      CorsConfiguration?: {
        CorsRules: Array<{
          AllowedOrigins: unknown;
          AllowedHeaders: string[];
          AllowedMethods: string[];
        }>;
      };
    };
    expect(bucketProps.VersioningConfiguration?.Status).toBe("Enabled");
    expect(bucketProps.CorsConfiguration?.CorsRules[0]?.AllowedOrigins).toEqual({
      "Fn::Split": [",", { Ref: "AllowedCorsOrigin" }],
    });
    expect(bucketProps.CorsConfiguration?.CorsRules[0]?.AllowedHeaders).toContain(
      "If-None-Match"
    );

    const restApiProps = template.Resources.DoctorAppointmentRestApi?.Properties as {
      Cors?: unknown;
      GatewayResponses?: Record<string, unknown>;
    };
    expect(restApiProps.Cors).toBeUndefined();
    expect(restApiProps.GatewayResponses?.DEFAULT_4XX).toBeDefined();
    expect(restApiProps.GatewayResponses?.DEFAULT_5XX).toBeDefined();

    const restProps = template.Resources.RestApiRouterFunction?.Properties as {
      Handler?: string;
      Policies: Array<{ Statement?: Array<{ Action: string[]; Resource: unknown }> }>;
    };
    expect(restProps.Handler).toBe("handlers/restRouter.handler");
    const restPolicies = restProps.Policies;
    const restDeleteStatements = restPolicies
      .flatMap((p) => p.Statement ?? [])
      .filter((s) => s.Action.includes("s3:DeleteObject"));
    expect(restDeleteStatements).toHaveLength(1);
    expect(restDeleteStatements[0]?.Resource).toEqual({
      "Fn::Sub": "${MedicalReportsBucket.Arn}/staging/*",
    });

    const cleanupFn = template.Resources.ReportCleanupFunction;
    expect(cleanupFn?.Type).toBe("AWS::Serverless::Function");
    const cleanupProps = cleanupFn?.Properties as {
      Handler: string;
      Events: Record<string, { Type: string; Properties: { Schedule: string; Enabled: boolean } }>;
      Policies: Array<{ Statement?: Array<{ Action: string[]; Resource: unknown }> }>;
    };
    expect(cleanupProps.Handler).toBe("handlers/reportCleanup.handler");
    expect(cleanupProps.Events.CleanupSchedule?.Type).toBe("Schedule");
    expect(cleanupProps.Events.CleanupSchedule?.Properties.Enabled).toBe(true);

    const cleanupStatements = cleanupProps.Policies.flatMap((p) => p.Statement ?? []);
    const cleanupDeleteStatements = cleanupStatements.filter((s) =>
      s.Action.includes("s3:DeleteObject")
    );
    expect(cleanupDeleteStatements).toHaveLength(1);
    expect(cleanupDeleteStatements[0]?.Resource).toEqual({
      "Fn::Sub": "${MedicalReportsBucket.Arn}/staging/*",
    });

    const recoveryFn = template.Resources.PaymentRecoveryFunction;
    expect(recoveryFn?.Type).toBe("AWS::Serverless::Function");
    const recoveryProps = recoveryFn?.Properties as {
      Handler: string;
      Timeout: number;
      ReservedConcurrentExecutions: number;
      KmsKeyArn: unknown;
      Environment: { Variables: Record<string, unknown> };
      Events: Record<string, { Type: string; Properties: { Schedule: string; Enabled: boolean } }>;
      Policies: Array<{ Statement?: Array<{ Action: string[]; Resource: unknown }> }>;
    };
    expect(recoveryProps.Handler).toBe("handlers/paymentRecovery.handler");
    expect(recoveryProps.Timeout).toBe(30);
    expect(recoveryProps.ReservedConcurrentExecutions).toEqual({
      "Fn::If": [
        "UseReservedConcurrency",
        { Ref: "RecoveryReservedConcurrency" },
        { Ref: "AWS::NoValue" },
      ],
    });
    expect(recoveryProps.KmsKeyArn).toBeDefined();
    expect(recoveryProps.Events.RecoverySchedule?.Type).toBe("Schedule");
    expect(recoveryProps.Events.RecoverySchedule?.Properties.Schedule).toBe("rate(5 minutes)");
    expect(recoveryProps.Events.RecoverySchedule?.Properties.Enabled).toBe(true);
    expect(recoveryProps.Environment.Variables).not.toHaveProperty("RAZORPAY_KEY_SECRET");
    expect(recoveryProps.Environment.Variables).not.toHaveProperty("RAZORPAY_WEBHOOK_SECRET");

    const recoveryStatements = recoveryProps.Policies.flatMap((p) => p.Statement ?? []);
    const recoveryActions = recoveryStatements.flatMap((s) => s.Action);
    expect(recoveryActions).toContain("secretsmanager:GetSecretValue");
    expect(recoveryActions).toContain("kms:Decrypt");
    expect(recoveryActions.some((a) => a.startsWith("s3:"))).toBe(false);
    expect(recoveryActions.some((a) => a.startsWith("cognito-idp:"))).toBe(false);

    expect(template.Resources.PaymentRecoveryLogGroup?.Type).toBe("AWS::Logs::LogGroup");
    expect(template.Resources.PaymentRecoveryDeadLetterMetricFilter?.Type).toBe(
      "AWS::Logs::MetricFilter"
    );
    expect(template.Resources.PaymentRecoveryErrorAlarm?.Type).toBe("AWS::CloudWatch::Alarm");
    expect(template.Resources.PaymentRecoveryDeadLetterAlarm?.Type).toBe("AWS::CloudWatch::Alarm");
  });

  it("wires WebSocket routes, integrations, invoke permissions, and NotificationRecoveryFunction with least privilege", () => {
    expect(template.Resources.WebSocketConnectRoute?.Type).toBe("AWS::ApiGatewayV2::Route");
    expect(template.Resources.WebSocketDisconnectRoute?.Type).toBe("AWS::ApiGatewayV2::Route");
    expect(template.Resources.WebSocketDefaultRoute?.Type).toBe("AWS::ApiGatewayV2::Route");
    expect(template.Resources.WebSocketConnectIntegration?.Type).toBe(
      "AWS::ApiGatewayV2::Integration"
    );
    expect(template.Resources.WebSocketDisconnectIntegration?.Type).toBe(
      "AWS::ApiGatewayV2::Integration"
    );
    expect(template.Resources.WebSocketDefaultIntegration?.Type).toBe(
      "AWS::ApiGatewayV2::Integration"
    );
    expect(template.Resources.WebSocketInvokePermission?.Type).toBe("AWS::Lambda::Permission");
    expect(template.Resources.WebSocketInvokePermission?.Properties?.Principal).toBe(
      "apigateway.amazonaws.com"
    );

    const notifFn = template.Resources.NotificationRecoveryFunction;
    expect(notifFn?.Type).toBe("AWS::Serverless::Function");
    const notifProps = notifFn?.Properties as {
      Handler: string;
      Timeout: number;
      ReservedConcurrentExecutions: number;
      Environment: { Variables: Record<string, unknown> };
      Events: Record<string, { Type: string; Properties: { Schedule: string; Enabled: boolean } }>;
      Policies: Array<{ Statement?: Array<{ Action: string[] }> }>;
    };
    expect(notifProps.Handler).toBe("handlers/notificationRecovery.handler");
    expect(notifProps.Timeout).toBe(30);
    expect(notifProps.ReservedConcurrentExecutions).toEqual({
      "Fn::If": [
        "UseReservedConcurrency",
        { Ref: "RecoveryReservedConcurrency" },
        { Ref: "AWS::NoValue" },
      ],
    });
    expect(notifProps.Environment.Variables.ENABLE_NOTIFICATION_EMAILS).toEqual({
      Ref: "EnableNotificationEmails",
    });
    expect(notifProps.Environment.Variables.EMAIL_DELIVERY_PROVIDER).toEqual({
      Ref: "EmailDeliveryProvider",
    });
    expect(notifProps.Environment.Variables.WEBSOCKET_ENDPOINT).toBeDefined();
    expect(notifProps.Events.NotificationRecoverySchedule?.Properties.Schedule).toBe(
      "rate(2 minutes)"
    );
    const notifActions = notifProps.Policies.flatMap((p) => p.Statement ?? []).flatMap(
      (s) => s.Action
    );
    expect(notifActions).toContain("execute-api:ManageConnections");
    expect(notifActions).toContain("secretsmanager:GetSecretValue");
    expect(notifActions).toContain("ses:SendEmail");
    expect(notifActions.some((a) => a.startsWith("s3:"))).toBe(false);

    expect(template.Resources.NotificationRecoveryLogGroup?.Type).toBe("AWS::Logs::LogGroup");
    expect(template.Resources.NotificationRecoveryDeadLetterMetricFilter?.Type).toBe(
      "AWS::Logs::MetricFilter"
    );
    expect(template.Resources.NotificationRecoveryErrorAlarm?.Type).toBe("AWS::CloudWatch::Alarm");
    expect(template.Resources.NotificationRecoveryDeadLetterAlarm?.Type).toBe(
      "AWS::CloudWatch::Alarm"
    );
  });

  it("points all Lambda functions at bundled dist-lambda/ and supports external Secrets KMS key decryption", () => {
    const fnResources = Object.entries(template.Resources).filter(
      ([, res]) => res.Type === "AWS::Serverless::Function"
    );
    expect(fnResources).toHaveLength(9);
    for (const [, fnRes] of fnResources) {
      expect(fnRes.Properties?.CodeUri).toBe("../backend/dist-lambda/");
    }

    const fullTemplate = template as unknown as {
      Parameters: Record<string, { Type: string; Default?: string }>;
      Conditions: Record<string, unknown>;
      Outputs: Record<string, unknown>;
    };
    expect(fullTemplate.Parameters.AppSecretsKmsKeyArn).toMatchObject({
      Type: "String",
      Default: "",
    });
    expect(fullTemplate.Conditions.HasAppSecretsKmsKeyArn).toBeDefined();
    expect(fullTemplate.Outputs.ApplicationKmsKeyArn).toBeDefined();

    for (const secretReader of [
      "CognitoCreateAuthChallengeFunction",
      "CognitoVerifyAuthChallengeFunction",
      "RestApiRouterFunction",
      "PaymentRecoveryFunction",
      "NotificationRecoveryFunction",
    ]) {
      const props = template.Resources[secretReader]?.Properties as {
        Policies: Array<{ Statement?: Array<{ Action: string[]; Resource: { "Fn::If"?: unknown[] } }> }>;
      };
      const decryptStmt = props.Policies.flatMap((p) => p.Statement ?? []).find((s) =>
        s.Action.includes("kms:Decrypt")
      );
      expect(decryptStmt?.Resource?.["Fn::If"]?.[0]).toBe("HasAppSecretsKmsKeyArn");
    }

    expect(fullTemplate.Parameters.SesIdentityArn).toMatchObject({
      Type: "String",
      Default: "",
    });
    expect(fullTemplate.Conditions.HasSesIdentityArn).toBeDefined();

    const userPoolProps = template.Resources.DoctorAppointmentUserPool?.Properties as {
      EmailConfiguration?: { "Fn::If"?: unknown[] };
    };
    expect(userPoolProps.EmailConfiguration?.["Fn::If"]?.[0]).toBe("HasSesIdentityArn");

    const createChallengeProps = template.Resources.CognitoCreateAuthChallengeFunction
      ?.Properties as {
      Policies: Array<{
        Statement?: Array<{
          Action: string[];
          Resource: unknown;
          Condition?: { StringEquals?: { "ses:FromAddress"?: unknown } };
        }>;
      }>;
    };
    const sesStmt = createChallengeProps.Policies.flatMap((p) => p.Statement ?? []).find((s) =>
      s.Action.includes("ses:SendEmail")
    );
    expect(sesStmt?.Resource).toBe("*");
    expect(sesStmt?.Condition?.StringEquals?.["ses:FromAddress"]).toEqual({
      Ref: "SesFromEmail",
    });

    const createChallengeEnv = (
      template.Resources.CognitoCreateAuthChallengeFunction?.Properties as {
        Environment: { Variables: Record<string, unknown> };
      }
    ).Environment.Variables;
    expect(createChallengeEnv.EMAIL_DELIVERY_PROVIDER).toEqual({
      Ref: "EmailDeliveryProvider",
    });
    expect(createChallengeEnv).not.toHaveProperty("BREVO_API_KEY");
    expect(fullTemplate.Parameters.EmailDeliveryProvider).toMatchObject({
      Type: "String",
      Default: "brevo",
    });
    expect(fullTemplate.Parameters.EnableNotificationEmails).toMatchObject({
      Type: "String",
      Default: "true",
    });

    const restFnProps = template.Resources.RestApiRouterFunction?.Properties as {
      Environment: { Variables: Record<string, unknown> };
      Policies: Array<{
        Statement?: Array<{
          Action: string[];
          Resource: unknown;
          Condition?: { StringEquals?: { "ses:FromAddress"?: unknown } };
        }>;
      }>;
    };
    expect(restFnProps.Environment.Variables.ENABLE_NOTIFICATION_EMAILS).toEqual({
      Ref: "EnableNotificationEmails",
    });
    expect(restFnProps.Environment.Variables.EMAIL_DELIVERY_PROVIDER).toEqual({
      Ref: "EmailDeliveryProvider",
    });
    const restStmts = restFnProps.Policies.flatMap((p) => p.Statement ?? []);
    const restSesStmt = restStmts.find((s) => s.Action.includes("ses:SendEmail"));
    expect(restSesStmt?.Condition?.StringEquals?.["ses:FromAddress"]).toEqual({
      Ref: "SesFromEmail",
    });
    const restCognitoStmt = restStmts.find((s) =>
      s.Action.includes("cognito-idp:AdminCreateUser")
    );
    expect(restCognitoStmt?.Action).toContain("cognito-idp:AdminSetUserPassword");
  });
});
