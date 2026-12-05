import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { AppError } from "../types/common.js";

export type DynamoKey = {
  PK: string;
  SK: string;
  GSI1PK?: string;
  GSI1SK?: string;
  GSI2PK?: string;
  GSI2SK?: string;
};

export type DynamoItem = DynamoKey & Record<string, unknown>;

export interface QueryOptions {
  indexName?: "GSI1" | "GSI2";
  keyConditionExpression: string;
  expressionAttributeNames?: Record<string, string>;
  expressionAttributeValues: Record<string, unknown>;
  filterExpression?: string;
  limit?: number;
  scanIndexForward?: boolean;
  exclusiveStartKey?: Record<string, unknown>;
}

export interface QueryResult<T extends DynamoItem = DynamoItem> {
  items: T[];
  lastEvaluatedKey?: Record<string, unknown>;
}

export interface UpdateOptions {
  key: { PK: string; SK: string };
  updateExpression: string;
  conditionExpression?: string;
  expressionAttributeNames?: Record<string, string>;
  expressionAttributeValues?: Record<string, unknown>;
  returnValues?: "ALL_NEW" | "NONE";
}

export interface PutOptions {
  item: DynamoItem;
  conditionExpression?: string;
  expressionAttributeNames?: Record<string, string>;
  expressionAttributeValues?: Record<string, unknown>;
}

export type TransactOperation =
  | {
      put: {
        item: DynamoItem;
        conditionExpression?: string;
        expressionAttributeNames?: Record<string, string>;
        expressionAttributeValues?: Record<string, unknown>;
      };
    }
  | {
      update: {
        key: { PK: string; SK: string };
        updateExpression: string;
        conditionExpression?: string;
        expressionAttributeNames?: Record<string, string>;
        expressionAttributeValues?: Record<string, unknown>;
      };
    }
  | {
      delete: {
        key: { PK: string; SK: string };
        conditionExpression?: string;
        expressionAttributeNames?: Record<string, string>;
        expressionAttributeValues?: Record<string, unknown>;
      };
    }
  | {
      conditionCheck: {
        key: { PK: string; SK: string };
        conditionExpression: string;
        expressionAttributeNames?: Record<string, string>;
        expressionAttributeValues?: Record<string, unknown>;
      };
    };

export interface DynamoDbAdapter {
  get<T extends DynamoItem = DynamoItem>(key: { PK: string; SK: string }): Promise<T | null>;
  put(options: PutOptions): Promise<void>;
  update<T extends DynamoItem = DynamoItem>(options: UpdateOptions): Promise<T | null>;
  delete(key: { PK: string; SK: string }, conditionExpression?: string): Promise<void>;
  query<T extends DynamoItem = DynamoItem>(options: QueryOptions): Promise<QueryResult<T>>;
  transactWrite(operations: TransactOperation[]): Promise<void>;
}

const cursorSchema = z
  .object({
    PK: z.string().min(1).max(256),
    SK: z.string().min(1).max(256),
    GSI1PK: z.string().min(1).max(256).optional(),
    GSI1SK: z.string().min(1).max(256).optional(),
    GSI2PK: z.string().min(1).max(256).optional(),
    GSI2SK: z.string().min(1).max(256).optional(),
  })
  .strict();

export function encodeCursor(lastKey?: Record<string, unknown>): string | undefined {
  if (!lastKey) return undefined;
  return Buffer.from(JSON.stringify(lastKey), "utf8").toString("base64url");
}

export function decodeCursor(cursor?: string): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  if (cursor.length > 1024) {
    throw new AppError(400, "BAD_REQUEST", "Pagination cursor exceeds maximum length");
  }
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    return cursorSchema.parse(parsed);
  } catch {
    throw new AppError(400, "BAD_REQUEST", "Invalid pagination cursor");
  }
}

/**
 * Builds a strictly parameterized DynamoDB UpdateExpression from an object of allowed fields.
 * Never interpolates user keys or values directly into the expression string.
 */
export function buildSafeUpdateExpression(
  updates: Record<string, unknown>,
  increments: Record<string, number> = {},
  removals: string[] = []
): {
  updateExpression: string;
  expressionAttributeNames: Record<string, string>;
  expressionAttributeValues: Record<string, unknown>;
} {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const setParts: string[] = [];
  const addParts: string[] = [];
  const removeParts: string[] = [];
  let idx = 0;

  for (const [field, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    if (!/^[a-zA-Z0-9_]+$/.test(field)) {
      throw new AppError(400, "BAD_REQUEST", `Unsupported update attribute: ${field}`);
    }
    const nameKey = `#u${idx}`;
    const valKey = `:u${idx}`;
    names[nameKey] = field;
    values[valKey] = value;
    setParts.push(`${nameKey} = ${valKey}`);
    idx += 1;
  }

  for (const [field, delta] of Object.entries(increments)) {
    if (!/^[a-zA-Z0-9_]+$/.test(field)) {
      throw new AppError(400, "BAD_REQUEST", `Unsupported counter attribute: ${field}`);
    }
    const nameKey = `#a${idx}`;
    const valKey = `:a${idx}`;
    names[nameKey] = field;
    values[valKey] = delta;
    addParts.push(`${nameKey} ${valKey}`);
    idx += 1;
  }

  for (const field of removals) {
    if (!/^[a-zA-Z0-9_]+$/.test(field)) {
      throw new AppError(400, "BAD_REQUEST", `Unsupported remove attribute: ${field}`);
    }
    const nameKey = `#r${idx}`;
    names[nameKey] = field;
    removeParts.push(nameKey);
    idx += 1;
  }

  const clauses: string[] = [];
  if (setParts.length > 0) clauses.push(`SET ${setParts.join(", ")}`);
  if (addParts.length > 0) clauses.push(`ADD ${addParts.join(", ")}`);
  if (removeParts.length > 0) clauses.push(`REMOVE ${removeParts.join(", ")}`);

  if (clauses.length === 0) {
    throw new AppError(400, "BAD_REQUEST", "No update fields provided");
  }

  return {
    updateExpression: clauses.join(" "),
    expressionAttributeNames: names,
    expressionAttributeValues: values,
  };
}

export async function queryWithFilterPagination<T extends DynamoItem = DynamoItem>(
  db: DynamoDbAdapter,
  options: Omit<QueryOptions, "limit" | "exclusiveStartKey"> & {
    limit: number;
    cursor?: string;
    maxPages?: number;
  }
): Promise<{
  items: T[];
  nextCursor?: string;
  hasMore: boolean;
  pageBudgetExhausted: boolean;
}> {
  const targetLimit = Math.min(Math.max(options.limit, 1), 50);
  const maxPages = Math.max(options.maxPages ?? 20, 1);
  let exclusiveStartKey = decodeCursor(options.cursor);
  const collected: T[] = [];
  let pagesFetched = 0;

  while (collected.length < targetLimit && pagesFetched < maxPages) {
    const remainingNeeded = targetLimit - collected.length;
    const res = await db.query<T>({
      indexName: options.indexName,
      keyConditionExpression: options.keyConditionExpression,
      expressionAttributeNames: options.expressionAttributeNames,
      expressionAttributeValues: options.expressionAttributeValues,
      filterExpression: options.filterExpression,
      scanIndexForward: options.scanIndexForward,
      limit: remainingNeeded,
      exclusiveStartKey,
    });

    collected.push(...res.items);
    exclusiveStartKey = res.lastEvaluatedKey;
    pagesFetched += 1;

    if (!exclusiveStartKey) {
      break;
    }
  }

  const hasMore = Boolean(exclusiveStartKey);
  const pageBudgetExhausted = hasMore && collected.length < targetLimit;

  return {
    items: collected,
    nextCursor: encodeCursor(exclusiveStartKey),
    hasMore,
    pageBudgetExhausted,
  };
}

export class AwsDynamoDbAdapter implements DynamoDbAdapter {
  private readonly docClient: Pick<DynamoDBDocumentClient, "send">;
  private readonly tableName: string;

  constructor(options: {
    tableName: string;
    region: string;
    endpoint?: string;
    docClient?: Pick<DynamoDBDocumentClient, "send">;
  }) {
    if (options.docClient) {
      this.docClient = options.docClient;
    } else {
      const client = new DynamoDBClient({
        region: options.region,
        ...(options.endpoint
          ? {
              endpoint: options.endpoint,
              credentials: { accessKeyId: "local", secretAccessKey: "local" },
            }
          : {}),
      });
      this.docClient = DynamoDBDocumentClient.from(client, {
        marshallOptions: { removeUndefinedValues: true },
      });
    }
    this.tableName = options.tableName;
  }

  async get<T extends DynamoItem = DynamoItem>(key: {
    PK: string;
    SK: string;
  }): Promise<T | null> {
    const res = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key,
      })
    );
    return (res.Item as T | undefined) ?? null;
  }

  async put(options: PutOptions): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: options.item,
        ConditionExpression: options.conditionExpression,
        ExpressionAttributeNames: options.expressionAttributeNames,
        ExpressionAttributeValues: options.expressionAttributeValues,
      })
    );
  }

  async update<T extends DynamoItem = DynamoItem>(
    options: UpdateOptions
  ): Promise<T | null> {
    const res = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: options.key,
        UpdateExpression: options.updateExpression,
        ConditionExpression: options.conditionExpression,
        ExpressionAttributeNames: options.expressionAttributeNames,
        ExpressionAttributeValues: options.expressionAttributeValues,
        ReturnValues: options.returnValues ?? "ALL_NEW",
      })
    );
    return (res.Attributes as T | undefined) ?? null;
  }

  async delete(key: { PK: string; SK: string }, conditionExpression?: string): Promise<void> {
    await this.docClient.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: key,
        ConditionExpression: conditionExpression,
      })
    );
  }

  async query<T extends DynamoItem = DynamoItem>(
    options: QueryOptions
  ): Promise<QueryResult<T>> {
    const res = await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: options.indexName,
        KeyConditionExpression: options.keyConditionExpression,
        FilterExpression: options.filterExpression,
        ExpressionAttributeNames: options.expressionAttributeNames,
        ExpressionAttributeValues: options.expressionAttributeValues,
        Limit: options.limit,
        ScanIndexForward: options.scanIndexForward ?? true,
        ExclusiveStartKey: options.exclusiveStartKey,
      })
    );
    return {
      items: (res.Items as T[] | undefined) ?? [],
      lastEvaluatedKey: res.LastEvaluatedKey,
    };
  }

  async transactWrite(operations: TransactOperation[]): Promise<void> {
    try {
      await this.docClient.send(
        new TransactWriteCommand({
          TransactItems: operations.map((op) => {
            if ("put" in op) {
              return {
                Put: {
                  TableName: this.tableName,
                  Item: op.put.item,
                  ConditionExpression: op.put.conditionExpression,
                  ExpressionAttributeNames: op.put.expressionAttributeNames,
                  ExpressionAttributeValues: op.put.expressionAttributeValues,
                },
              };
            }
            if ("delete" in op) {
              return {
                Delete: {
                  TableName: this.tableName,
                  Key: op.delete.key,
                  ConditionExpression: op.delete.conditionExpression,
                  ExpressionAttributeNames: op.delete.expressionAttributeNames,
                  ExpressionAttributeValues: op.delete.expressionAttributeValues,
                },
              };
            }
            if ("conditionCheck" in op) {
              return {
                ConditionCheck: {
                  TableName: this.tableName,
                  Key: op.conditionCheck.key,
                  ConditionExpression: op.conditionCheck.conditionExpression,
                  ExpressionAttributeNames: op.conditionCheck.expressionAttributeNames,
                  ExpressionAttributeValues: op.conditionCheck.expressionAttributeValues,
                },
              };
            }
            return {
              Update: {
                TableName: this.tableName,
                Key: op.update.key,
                UpdateExpression: op.update.updateExpression,
                ConditionExpression: op.update.conditionExpression,
                ExpressionAttributeNames: op.update.expressionAttributeNames,
                ExpressionAttributeValues: op.update.expressionAttributeValues,
              },
            };
          }),
        })
      );
    } catch (err) {
      const awsErr = err as {
        name?: string;
        CancellationReasons?: Array<{ Code?: string; Message?: string }>;
      };
      if (awsErr?.name === "TransactionCanceledException") {
        const cancellationReasons = (awsErr.CancellationReasons ?? []).map(
          (r) => r.Code ?? "None"
        );
        throw new AppError(409, "CONFLICT", "TransactionCanceledException", {
          cancellationReasons,
        });
      }
      throw err;
    }
  }
}
