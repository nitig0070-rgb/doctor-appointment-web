import { describe, expect, it } from "vitest";
import { queryWithFilterPagination } from "../../../backend/src/repositories/dynamoAdapter.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

describe("InMemoryDynamoDbAdapter semantics", () => {
  it("supports put, get, conditional put, update (SET + ADD), and delete", async () => {
    const db = new InMemoryDynamoDbAdapter();

    await db.put({
      item: { PK: "USER#1", SK: "PROFILE", name: "Alice", visits: 1 },
      conditionExpression: "attribute_not_exists(PK)",
    });

    await expect(
      db.put({
        item: { PK: "USER#1", SK: "PROFILE", name: "Dup" },
        conditionExpression: "attribute_not_exists(PK)",
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    const updated = await db.update({
      key: { PK: "USER#1", SK: "PROFILE" },
      updateExpression: "SET #n = :n ADD #v :inc",
      expressionAttributeNames: { "#n": "name", "#v": "visits" },
      expressionAttributeValues: { ":n": "Alice Updated", ":inc": 2 },
    });

    expect(updated?.name).toBe("Alice Updated");
    expect(updated?.visits).toBe(3);

    await db.delete({ PK: "USER#1", SK: "PROFILE" });
    expect(await db.get({ PK: "USER#1", SK: "PROFILE" })).toBeNull();
  });

  it("matches DynamoDB Limit-before-filter semantics and paginates without skipping items", async () => {
    const db = new InMemoryDynamoDbAdapter();

    for (let i = 1; i <= 120; i += 1) {
      const padded = String(i).padStart(4, "0");
      await db.put({
        item: {
          PK: `APPT#${padded}`,
          SK: "META",
          GSI1PK: "APPTS#ALL",
          GSI1SK: `DATE#2026-12-01#${padded}`,
          status: i % 2 === 0 ? "CONFIRMED" : "PENDING",
          searchText: `patient ${padded}`,
        },
      });
    }

    // Raw query Limit=25 evaluates 25 candidates -> returns ~12 CONFIRMED matches + LastEvaluatedKey
    const rawPage = await db.query({
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      filterExpression: "#s = :status",
      expressionAttributeNames: { "#s": "status" },
      expressionAttributeValues: { ":pk": "APPTS#ALL", ":status": "CONFIRMED" },
      limit: 25,
    });
    expect(rawPage.items.length).toBeLessThan(25);
    expect(rawPage.lastEvaluatedKey).toBeDefined();

    // queryWithFilterPagination walks pages cleanly until full 25 items collected with zero skips
    const page1 = await queryWithFilterPagination(db, {
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      filterExpression: "#s = :status",
      expressionAttributeNames: { "#s": "status" },
      expressionAttributeValues: { ":pk": "APPTS#ALL", ":status": "CONFIRMED" },
      limit: 25,
    });
    expect(page1.items).toHaveLength(25);
    expect(page1.hasMore).toBe(true);
    expect(page1.pageBudgetExhausted).toBe(false);

    const page2 = await queryWithFilterPagination(db, {
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      filterExpression: "#s = :status",
      expressionAttributeNames: { "#s": "status" },
      expressionAttributeValues: { ":pk": "APPTS#ALL", ":status": "CONFIRMED" },
      limit: 25,
      cursor: page1.nextCursor,
    });
    expect(page2.items).toHaveLength(25);
    expect(page2.items[0]?.PK).not.toBe(page1.items[24]?.PK);

    // Exhausting page budget signals pageBudgetExhausted=true with resumable nextCursor
    const sparseBudget = await queryWithFilterPagination(db, {
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      filterExpression: "#s = :status",
      expressionAttributeNames: { "#s": "status" },
      expressionAttributeValues: { ":pk": "APPTS#ALL", ":status": "REJECTED" },
      limit: 5,
      maxPages: 2,
    });
    expect(sparseBudget.items).toHaveLength(0);
    expect(sparseBudget.hasMore).toBe(true);
    expect(sparseBudget.pageBudgetExhausted).toBe(true);
    expect(sparseBudget.nextCursor).toBeDefined();
  });

  it("rolls back transactWrite, rejects duplicate keys, and emits CancellationReasons", async () => {
    const db = new InMemoryDynamoDbAdapter();
    await db.put({ item: { PK: "SLOT#1", SK: "META", booked: true } });

    await expect(
      db.transactWrite([
        { put: { item: { PK: "DUP#1", SK: "META" } } },
        { put: { item: { PK: "DUP#1", SK: "META" } } },
      ])
    ).rejects.toMatchObject({ statusCode: 400 });

    try {
      await db.transactWrite([
        {
          put: {
            item: { PK: "APPT#1", SK: "META" },
            conditionExpression: "attribute_not_exists(PK)",
          },
        },
        {
          update: {
            key: { PK: "SLOT#1", SK: "META" },
            updateExpression: "SET #b = :true",
            conditionExpression: "#b = :false",
            expressionAttributeNames: { "#b": "booked" },
            expressionAttributeValues: { ":true": true, ":false": false },
          },
        },
      ]);
      expect.fail("Expected TransactionCanceledException");
    } catch (err) {
      expect(err).toMatchObject({
        statusCode: 409,
        details: { cancellationReasons: ["None", "ConditionalCheckFailed"] },
      });
    }

    expect(await db.get({ PK: "APPT#1", SK: "META" })).toBeNull();
  });
});
