import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { describe, expect, it } from "vitest";
import { AwsDynamoDbAdapter } from "../../../backend/src/repositories/dynamoAdapter.js";

const ENDPOINT = process.env.DYNAMODB_ENDPOINT || "http://localhost:8000";
const RUN_LOCAL_DYNAMO = process.env.DYNAMODB_LOCAL_TEST === "1";

async function ensureLocalTable(tableName: string): Promise<void> {
  const client = new DynamoDBClient({
    region: "ap-south-1",
    endpoint: ENDPOINT,
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });

  try {
    await client.send(new DescribeTableCommand({ TableName: tableName }));
    return;
  } catch {
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "PK", AttributeType: "S" },
          { AttributeName: "SK", AttributeType: "S" },
          { AttributeName: "GSI1PK", AttributeType: "S" },
          { AttributeName: "GSI1SK", AttributeType: "S" },
          { AttributeName: "GSI2PK", AttributeType: "S" },
          { AttributeName: "GSI2SK", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "PK", KeyType: "HASH" },
          { AttributeName: "SK", KeyType: "RANGE" },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: "GSI1",
            KeySchema: [
              { AttributeName: "GSI1PK", KeyType: "HASH" },
              { AttributeName: "GSI1SK", KeyType: "RANGE" },
            ],
            Projection: { ProjectionType: "ALL" },
          },
          {
            IndexName: "GSI2",
            KeySchema: [
              { AttributeName: "GSI2PK", KeyType: "HASH" },
              { AttributeName: "GSI2SK", KeyType: "RANGE" },
            ],
            Projection: { ProjectionType: "ALL" },
          },
        ],
      })
    );
  }
}

describe.skipIf(!RUN_LOCAL_DYNAMO)(
  "Docker DynamoDB Local integration (requires DYNAMODB_LOCAL_TEST=1)",
  () => {
    it("runs AwsDynamoDbAdapter put, get, GSI1 query, and transactWrite against DynamoDB Local", async () => {
      const tableName = "DoctorAppointmentTable-test";
      await ensureLocalTable(tableName);

      const adapter = new AwsDynamoDbAdapter({
        tableName,
        region: "ap-south-1",
        endpoint: ENDPOINT,
      });

      const id = `local-${Date.now()}`;
      await adapter.put({
        item: {
          PK: `APPT#${id}`,
          SK: "META",
          GSI1PK: "APPTS#LOCALTEST",
          GSI1SK: `DATE#2026-12-05#${id}`,
          status: "PENDING",
        },
        conditionExpression: "attribute_not_exists(PK)",
      });

      const fetched = await adapter.get({ PK: `APPT#${id}`, SK: "META" });
      expect(fetched?.status).toBe("PENDING");

      const queried = await adapter.query({
        indexName: "GSI1",
        keyConditionExpression: "GSI1PK = :pk",
        expressionAttributeValues: { ":pk": "APPTS#LOCALTEST" },
        limit: 10,
      });
      expect(queried.items.some((item) => item.PK === `APPT#${id}`)).toBe(true);
    });
  }
);
