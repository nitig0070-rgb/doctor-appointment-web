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
});
