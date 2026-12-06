import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { createCognitoJwtVerifier } from "../../../backend/src/middleware/auth.js";
import { AwsDynamoDbAdapter } from "../../../backend/src/repositories/dynamoAdapter.js";

describe("AwsDynamoDbAdapter command delegation", () => {
  it("delegates get, put, update, delete, query, and transactWrite to DynamoDBDocumentClient", async () => {
    const sendMock = vi.fn();
    const adapter = new AwsDynamoDbAdapter({
      tableName: "DoctorAppointmentTable-test",
      region: "ap-south-1",
      docClient: { send: sendMock } as unknown as Pick<DynamoDBDocumentClient, "send">,
    });

    sendMock.mockResolvedValueOnce({ Item: { PK: "U#1", SK: "PROFILE" } });
    expect(await adapter.get({ PK: "U#1", SK: "PROFILE" })).toEqual({
      PK: "U#1",
      SK: "PROFILE",
    });

    sendMock.mockResolvedValueOnce({});
    expect(await adapter.get({ PK: "U#MISSING", SK: "PROFILE" })).toBeNull();

    sendMock.mockResolvedValueOnce({});
    await adapter.put({ item: { PK: "U#1", SK: "PROFILE" } });

    sendMock.mockResolvedValueOnce({ Attributes: { PK: "U#1", SK: "PROFILE", n: "A" } });
    expect(
      await adapter.update({
        key: { PK: "U#1", SK: "PROFILE" },
        updateExpression: "SET #n = :n",
        expressionAttributeNames: { "#n": "n" },
        expressionAttributeValues: { ":n": "A" },
      })
    ).toEqual({ PK: "U#1", SK: "PROFILE", n: "A" });

    sendMock.mockResolvedValueOnce({});
    await adapter.delete({ PK: "U#1", SK: "PROFILE" });

    sendMock.mockResolvedValueOnce({
      Items: [{ PK: "U#1", SK: "PROFILE" }],
      LastEvaluatedKey: { PK: "U#1", SK: "PROFILE" },
    });
    const q = await adapter.query({
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      expressionAttributeValues: { ":pk": "USERS" },
      limit: 10,
    });
    expect(q.items).toHaveLength(1);
    expect(q.lastEvaluatedKey).toEqual({ PK: "U#1", SK: "PROFILE" });

    sendMock.mockResolvedValueOnce({});
    await adapter.transactWrite([
      {
        conditionCheck: {
          key: { PK: "APPT#1", SK: "META" },
          conditionExpression: "#st = :confirmed",
          expressionAttributeNames: { "#st": "status" },
          expressionAttributeValues: { ":confirmed": "CONFIRMED" },
        },
      },
      { put: { item: { PK: "A#1", SK: "META" } } },
      {
        update: {
          key: { PK: "S#1", SK: "META" },
          updateExpression: "SET #b = :b",
          expressionAttributeNames: { "#b": "booked" },
          expressionAttributeValues: { ":b": true },
        },
      },
      {
        delete: {
          key: { PK: "DEL#1", SK: "META" },
          conditionExpression: "attribute_exists(PK)",
        },
      },
    ]);

    const txErr = Object.assign(new Error("Transaction cancelled"), {
      name: "TransactionCanceledException",
      CancellationReasons: [{ Code: "ConditionalCheckFailed" }, {}],
    });
    sendMock.mockRejectedValueOnce(txErr);
    await expect(
      adapter.transactWrite([
        {
          conditionCheck: {
            key: { PK: "APPT#1", SK: "META" },
            conditionExpression: "#st = :confirmed",
            expressionAttributeNames: { "#st": "status" },
            expressionAttributeValues: { ":confirmed": "CONFIRMED" },
          },
        },
        { put: { item: { PK: "A#2", SK: "META" } } },
      ])
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "CONFLICT",
      details: { cancellationReasons: ["ConditionalCheckFailed", "None"] },
    });

    const otherTxErr = Object.assign(new Error("ProvisionedThroughputExceeded"), {
      name: "ProvisionedThroughputExceededException",
    });
    sendMock.mockRejectedValueOnce(otherTxErr);
    await expect(
      adapter.transactWrite([{ put: { item: { PK: "A#3", SK: "META" } } }])
    ).rejects.toThrow("ProvisionedThroughputExceeded");

    expect(sendMock).toHaveBeenCalledTimes(9);
  });

  it("constructs default AWS DocumentClient cleanly with optional local endpoint", () => {
    const adapter = new AwsDynamoDbAdapter({
      tableName: "DoctorAppointmentTable-test",
      region: "ap-south-1",
      endpoint: "http://localhost:8000",
    });
    expect(adapter).toBeInstanceOf(AwsDynamoDbAdapter);
  });
});

describe("createCognitoJwtVerifier", () => {
  it("normalizes verified Cognito JWT claims", async () => {
    const verifyMock = vi.fn().mockResolvedValueOnce({
      sub: "sub-123",
      username: "patient@example.com",
      "cognito:groups": ["PATIENT", 123],
      "custom:doctorId": "doc-9",
    });

    const verifier = createCognitoJwtVerifier({
      userPoolId: "ap-south-1_TestPool",
      clientId: "client-123",
      verifier: { verify: verifyMock },
    });

    const claims = await verifier.verify("fake.jwt.token");
    expect(claims).toEqual({
      sub: "sub-123",
      email: "patient@example.com",
      "cognito:groups": ["PATIENT"],
      "custom:doctorId": "doc-9",
    });
  });

  it("constructs real CognitoJwtVerifier wrapper without throwing", () => {
    const verifier = createCognitoJwtVerifier({
      userPoolId: "ap-south-1_TestPool",
      clientId: "client-123",
    });
    expect(typeof verifier.verify).toBe("function");
  });
});
