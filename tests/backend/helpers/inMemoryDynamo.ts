import { AppError } from "../../../backend/src/types/common.js";
import type {
  DynamoDbAdapter,
  DynamoItem,
  PutOptions,
  QueryOptions,
  QueryResult,
  TransactOperation,
  UpdateOptions,
} from "../../../backend/src/repositories/dynamoAdapter.js";

function cloneItem<T>(item: T): T {
  return structuredClone(item);
}

function makeKey(pk: string, sk: string): string {
  return `${pk}\u0000${sk}`;
}

function resolveName(token: string, names?: Record<string, string>): string {
  return names?.[token] ?? token;
}

function checkCondition(
  existing: DynamoItem | undefined,
  condition?: string,
  names?: Record<string, string>,
  values?: Record<string, unknown>
): boolean {
  if (!condition) return true;
  const clauses = condition.split(/\s+AND\s+/i).map((c) => c.trim());

  for (const clause of clauses) {
    if (/^attribute_not_exists\(([^)]+)\)$/i.test(clause)) {
      if (existing) return false;
      continue;
    }
    if (/^attribute_exists\(([^)]+)\)$/i.test(clause)) {
      if (!existing) return false;
      continue;
    }
    const cmpMatch = clause.match(/^([#\w]+)\s*(=|<|>|<=|>=)\s*(:\w+)$/);
    if (cmpMatch) {
      const attr = resolveName(cmpMatch[1]!, names);
      const op = cmpMatch[2]!;
      const expected = values?.[cmpMatch[3]!];
      if (!existing) return false;
      const actual = existing[attr];
      if (op === "=") {
        if (actual !== expected) return false;
        continue;
      }
      if (typeof actual !== "number" || typeof expected !== "number") return false;
      if (op === "<" && !(actual < expected)) return false;
      if (op === ">" && !(actual > expected)) return false;
      if (op === "<=" && !(actual <= expected)) return false;
      if (op === ">=" && !(actual >= expected)) return false;
      continue;
    }
    throw new Error(`Unsupported ConditionExpression clause in test engine: ${clause}`);
  }
  return true;
}

function matchesFilter(
  item: DynamoItem,
  filterExpression?: string,
  names?: Record<string, string>,
  values?: Record<string, unknown>
): boolean {
  if (!filterExpression) return true;
  const clauses = filterExpression.split(/\s+AND\s+/i).map((c) => c.trim());

  for (const clause of clauses) {
    const containsMatch = clause.match(/^contains\(\s*([#\w]+)\s*,\s*(:\w+)\s*\)$/i);
    if (containsMatch) {
      const attr = resolveName(containsMatch[1]!, names);
      const needle = String(values?.[containsMatch[2]!] ?? "");
      const hay = String(item[attr] ?? "");
      if (!hay.includes(needle)) return false;
      continue;
    }

    const cmpMatch = clause.match(/^([#\w]+)\s*(=|<|>|<=|>=)\s*(:\w+)$/);
    if (cmpMatch) {
      const attr = resolveName(cmpMatch[1]!, names);
      const op = cmpMatch[2]!;
      const expected = values?.[cmpMatch[3]!];
      const actual = item[attr];
      if (op === "=") {
        if (actual !== expected) return false;
        continue;
      }
      if (
        (typeof actual !== "number" && typeof actual !== "string") ||
        typeof actual !== typeof expected
      ) {
        return false;
      }
      if (op === "<" && !(actual < (expected as typeof actual))) return false;
      if (op === ">" && !(actual > (expected as typeof actual))) return false;
      if (op === "<=" && !(actual <= (expected as typeof actual))) return false;
      if (op === ">=" && !(actual >= (expected as typeof actual))) return false;
      continue;
    }

    throw new Error(`Unsupported FilterExpression clause in test engine: ${clause}`);
  }
  return true;
}

function applyUpdate(
  current: DynamoItem | undefined,
  key: { PK: string; SK: string },
  updateExpression: string,
  names?: Record<string, string>,
  values?: Record<string, unknown>
): DynamoItem {
  const target: DynamoItem = current
    ? cloneItem(current)
    : { PK: key.PK, SK: key.SK };

  const setSection = updateExpression.match(/SET\s+(.+?)(?=\s+(?:ADD|REMOVE)\s+|$)/i);
  if (setSection?.[1]) {
    for (const part of setSection[1].split(",")) {
      const m = part.trim().match(/^([#\w]+)\s*=\s*(:\w+)$/);
      if (!m) throw new Error(`Unsupported SET clause: ${part}`);
      const attr = resolveName(m[1]!, names);
      target[attr] = cloneItem(values?.[m[2]!]);
    }
  }

  const addSection = updateExpression.match(/ADD\s+(.+?)(?=\s+(?:SET|REMOVE)\s+|$)/i);
  if (addSection?.[1]) {
    for (const part of addSection[1].split(",")) {
      const m = part.trim().match(/^([#\w]+)\s+(:\w+)$/);
      if (!m) throw new Error(`Unsupported ADD clause: ${part}`);
      const attr = resolveName(m[1]!, names);
      const delta = Number(values?.[m[2]!] ?? 0);
      const prev = typeof target[attr] === "number" ? (target[attr] as number) : 0;
      target[attr] = prev + delta;
    }
  }

  const removeSection = updateExpression.match(/REMOVE\s+(.+?)(?=\s+(?:SET|ADD)\s+|$)/i);
  if (removeSection?.[1]) {
    for (const part of removeSection[1].split(",")) {
      const token = part.trim();
      if (!/^[#\w]+$/.test(token)) throw new Error(`Unsupported REMOVE clause: ${part}`);
      const attr = resolveName(token, names);
      delete target[attr];
    }
  }

  return target;
}

export class InMemoryDynamoDbAdapter implements DynamoDbAdapter {
  private readonly store = new Map<string, DynamoItem>();

  clear(): void {
    this.store.clear();
  }

  count(): number {
    return this.store.size;
  }

  async get<T extends DynamoItem = DynamoItem>(key: {
    PK: string;
    SK: string;
  }): Promise<T | null> {
    const found = this.store.get(makeKey(key.PK, key.SK));
    return found ? (cloneItem(found) as T) : null;
  }

  async put(options: PutOptions): Promise<void> {
    const k = makeKey(options.item.PK, options.item.SK);
    const existing = this.store.get(k);
    if (
      !checkCondition(
        existing,
        options.conditionExpression,
        options.expressionAttributeNames,
        options.expressionAttributeValues
      )
    ) {
      throw new AppError(409, "CONFLICT", "ConditionalCheckFailedException");
    }
    this.store.set(k, cloneItem(options.item));
  }

  async update<T extends DynamoItem = DynamoItem>(
    options: UpdateOptions
  ): Promise<T | null> {
    const k = makeKey(options.key.PK, options.key.SK);
    const existing = this.store.get(k);
    if (
      !checkCondition(
        existing,
        options.conditionExpression,
        options.expressionAttributeNames,
        options.expressionAttributeValues
      )
    ) {
      throw new AppError(409, "CONFLICT", "ConditionalCheckFailedException");
    }
    const updated = applyUpdate(
      existing,
      options.key,
      options.updateExpression,
      options.expressionAttributeNames,
      options.expressionAttributeValues
    );
    this.store.set(k, updated);
    return options.returnValues === "NONE" ? null : (cloneItem(updated) as T);
  }

  async delete(key: { PK: string; SK: string }, conditionExpression?: string): Promise<void> {
    const k = makeKey(key.PK, key.SK);
    const existing = this.store.get(k);
    if (!checkCondition(existing, conditionExpression)) {
      throw new AppError(409, "CONFLICT", "ConditionalCheckFailedException");
    }
    this.store.delete(k);
  }

  async query<T extends DynamoItem = DynamoItem>(
    options: QueryOptions
  ): Promise<QueryResult<T>> {
    const pkAttr = options.indexName ? `${options.indexName}PK` : "PK";
    const skAttr = options.indexName ? `${options.indexName}SK` : "SK";

    const fullMatch = options.keyConditionExpression
      .trim()
      .match(/^([#\w]+)\s*=\s*(:\w+)(?:\s+AND\s+(.+))?$/i);
    if (!fullMatch) {
      throw new Error(`Unsupported KeyConditionExpression: ${options.keyConditionExpression}`);
    }
    const pkVal = options.expressionAttributeValues[fullMatch[2]!];

    let skPredicate: (sk: string) => boolean = () => true;
    if (fullMatch[3]) {
      const skClause = fullMatch[3].trim();
      const eqMatch = skClause.match(/^([#\w]+)\s*=\s*(:\w+)$/);
      const beginsMatch = skClause.match(/^begins_with\(\s*([#\w]+)\s*,\s*(:\w+)\s*\)$/i);
      const betweenMatch = skClause.match(
        /^([#\w]+)\s+BETWEEN\s+(:\w+)\s+AND\s+(:\w+)$/i
      );

      if (eqMatch) {
        const expected = String(options.expressionAttributeValues[eqMatch[2]!] ?? "");
        skPredicate = (sk) => sk === expected;
      } else if (beginsMatch) {
        const prefix = String(options.expressionAttributeValues[beginsMatch[2]!] ?? "");
        skPredicate = (sk) => sk.startsWith(prefix);
      } else if (betweenMatch) {
        const low = String(options.expressionAttributeValues[betweenMatch[2]!] ?? "");
        const high = String(options.expressionAttributeValues[betweenMatch[3]!] ?? "");
        skPredicate = (sk) => sk >= low && sk <= high;
      } else {
        throw new Error(`Unsupported SK key condition: ${skClause}`);
      }
    }

    const candidates = Array.from(this.store.values()).filter((item) => {
      if (item[pkAttr] !== pkVal) return false;
      const sk = item[skAttr];
      if (typeof sk !== "string") return false;
      return skPredicate(sk);
    });

    const asc = options.scanIndexForward ?? true;
    candidates.sort((a, b) => {
      const sa = String(a[skAttr] ?? "");
      const sb = String(b[skAttr] ?? "");
      return asc ? sa.localeCompare(sb) : sb.localeCompare(sa);
    });

    let startIdx = 0;
    if (options.exclusiveStartKey) {
      const cursorPk = options.exclusiveStartKey.PK;
      const cursorSk = options.exclusiveStartKey.SK;
      const foundIdx = candidates.findIndex(
        (item) => item.PK === cursorPk && item.SK === cursorSk
      );
      if (foundIdx >= 0) {
        startIdx = foundIdx + 1;
      }
    }

    const filtered: T[] = [];
    let lastEvaluatedItem: DynamoItem | undefined;
    const limit = options.limit ?? candidates.length;
    let evaluatedCount = 0;

    // Match real DynamoDB Query Limit semantics: Limit bounds candidates evaluated before FilterExpression
    for (let i = startIdx; i < candidates.length; i += 1) {
      const item = candidates[i]!;
      evaluatedCount += 1;
      if (
        matchesFilter(
          item,
          options.filterExpression,
          options.expressionAttributeNames,
          options.expressionAttributeValues
        )
      ) {
        filtered.push(cloneItem(item) as T);
      }
      if (evaluatedCount >= limit && i < candidates.length - 1) {
        lastEvaluatedItem = item;
        break;
      }
    }

    const lastEvaluatedKey = lastEvaluatedItem
      ? {
          PK: lastEvaluatedItem.PK,
          SK: lastEvaluatedItem.SK,
          ...(options.indexName
            ? {
                [`${options.indexName}PK`]: lastEvaluatedItem[pkAttr],
                [`${options.indexName}SK`]: lastEvaluatedItem[skAttr],
              }
            : {}),
        }
      : undefined;

    return { items: filtered, lastEvaluatedKey };
  }

  async transactWrite(operations: TransactOperation[]): Promise<void> {
    if (operations.length > 100) {
      throw new AppError(400, "BAD_REQUEST", "ValidationException: Too many items in TransactWriteItems");
    }

    const seenKeys = new Set<string>();
    for (const op of operations) {
      const keyStr =
        "put" in op
          ? makeKey(op.put.item.PK, op.put.item.SK)
          : "update" in op
          ? makeKey(op.update.key.PK, op.update.key.SK)
          : "delete" in op
          ? makeKey(op.delete.key.PK, op.delete.key.SK)
          : makeKey(op.conditionCheck.key.PK, op.conditionCheck.key.SK);
      if (seenKeys.has(keyStr)) {
        throw new AppError(
          400,
          "BAD_REQUEST",
          "ValidationException: Transaction request cannot include multiple operations on one item"
        );
      }
      seenKeys.add(keyStr);
    }

    // Evaluate all conditions to produce accurate DynamoDB CancellationReasons
    const staged = new Map(this.store);
    const cancellationReasons: string[] = [];
    let failed = false;

    for (const op of operations) {
      if ("put" in op) {
        const k = makeKey(op.put.item.PK, op.put.item.SK);
        const existing = staged.get(k);
        if (
          !checkCondition(
            existing,
            op.put.conditionExpression,
            op.put.expressionAttributeNames,
            op.put.expressionAttributeValues
          )
        ) {
          cancellationReasons.push("ConditionalCheckFailed");
          failed = true;
        } else {
          cancellationReasons.push("None");
          staged.set(k, cloneItem(op.put.item));
        }
      } else if ("update" in op) {
        const k = makeKey(op.update.key.PK, op.update.key.SK);
        const existing = staged.get(k);
        if (
          !checkCondition(
            existing,
            op.update.conditionExpression,
            op.update.expressionAttributeNames,
            op.update.expressionAttributeValues
          )
        ) {
          cancellationReasons.push("ConditionalCheckFailed");
          failed = true;
        } else {
          cancellationReasons.push("None");
          staged.set(
            k,
            applyUpdate(
              existing,
              op.update.key,
              op.update.updateExpression,
              op.update.expressionAttributeNames,
              op.update.expressionAttributeValues
            )
          );
        }
      } else if ("conditionCheck" in op) {
        const k = makeKey(op.conditionCheck.key.PK, op.conditionCheck.key.SK);
        const existing = staged.get(k);
        if (
          !checkCondition(
            existing,
            op.conditionCheck.conditionExpression,
            op.conditionCheck.expressionAttributeNames,
            op.conditionCheck.expressionAttributeValues
          )
        ) {
          cancellationReasons.push("ConditionalCheckFailed");
          failed = true;
        } else {
          cancellationReasons.push("None");
        }
      } else {
        const k = makeKey(op.delete.key.PK, op.delete.key.SK);
        const existing = staged.get(k);
        if (
          !checkCondition(
            existing,
            op.delete.conditionExpression,
            op.delete.expressionAttributeNames,
            op.delete.expressionAttributeValues
          )
        ) {
          cancellationReasons.push("ConditionalCheckFailed");
          failed = true;
        } else {
          cancellationReasons.push("None");
          staged.delete(k);
        }
      }
    }

    if (failed) {
      throw new AppError(409, "CONFLICT", "TransactionCanceledException", {
        cancellationReasons,
      });
    }

    this.store.clear();
    for (const [k, v] of staged.entries()) {
      this.store.set(k, v);
    }
  }
}
