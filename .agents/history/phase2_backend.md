# Phase 2 — Local Backend, SAM IaC & Automated Testing History

## Increment 1 — IaC & Backend Foundation (Completed & Pushed)
- **Commits Pushed to `origin/main` (`doctor-appointment-web`):**
  1. `e677176` — `infra(sam): add AWS SAM production template and DynamoDB Local compose config`
  2. `c3acea7` — `feat(backend): initialize backend core, security validators, DynamoDB adapter, and JWT/RBAC middleware`
  3. `d9cf7cb` — `test(backend): add in-memory DynamoDB engine, unit/security suites, and DynamoDB Local test harness`
- **Cumulative Meaningful Commits (Both Repos):** `9` (`doctor-appointment-web`) + `6` (`doctor-appointment-mobile`) = **15 commits**.
- **Pending Verification Note:** Docker-based DynamoDB Local integration test (`tests/backend/integration/dynamoLocal.integration.test.ts`) was **skipped** during Increment 1 because Docker DynamoDB Local was not started (`DYNAMODB_LOCAL_TEST=1` unset) and remains pending until executed against Docker DynamoDB Local.

---

## Increment 2 — Audit Log, Rate Limiter & Idempotency Core

### Architecture Decisions
1. **Audit Trail (`src/repositories/auditRepository.ts`):**
   - Stores immutable entries under `PK = AUDIT#<YYYY-MM-DD>` and `SK = TS#<iso>#<auditId>`, plus `GSI1` (actor queries) and `GSI2` (entity queries), enforced with `conditionExpression: "attribute_not_exists(PK)"` so existing audit records cannot be overwritten.
   - Recursively redacts sensitive keys (`password`, `otp`, `token`, `signedUrl`, `secret`, `signature`, `fileBytes`, `authorization`) so patient secrets and tokens are never written to DynamoDB audit logs.
2. **DynamoDB Rate Limiter (`src/middleware/rateLimit.ts`):**
   - Uses atomic `ADD requestCount :one` per `(scope, identifier, windowEpoch)` with TTL cleanup (`ttl`), returning `429 TOO_MANY_REQUESTS` with `retryAfterSeconds` when exceeded.
   - Complements API Gateway stage throttling configured in `/infra/sam_template_prod.json`.
3. **Idempotency Guard (`src/repositories/idempotencyRepository.ts`):**
   - Supports mobile offline auto-sync (`Idempotency-Key` header) using `IDEMP#<userId>#<operationId>` conditional `Put` (`attribute_not_exists(PK)`) + SHA-256 request payload hash verification (`409` if payload mismatches or still in progress; replays cached result on retry; deletes lock on failure so transient retries succeed).

### Likely Viva / Interview Questions (Increment 2)
1. **How does `Idempotency-Key` prevent duplicate bookings when mobile auto-sync retries after a timeout?**
   - Before executing the mutation, `IdempotencyService` runs a conditional DynamoDB `Put` (`attribute_not_exists(PK)`). If the retry sends the same `Idempotency-Key` and identical payload hash after completion, the stored response is replayed without creating a second appointment; if the payload differs, `409 Conflict` is returned.
2. **Why store Rate-Limit counters in DynamoDB with TTL instead of an in-memory JavaScript `Map`?**
   - AWS Lambda functions scale across multiple stateless execution environments and recycle between invocations; an in-memory `Map` would not share counters across concurrent Lambdas, whereas DynamoDB atomic `ADD` provides shared distributed rate limiting with automatic TTL cleanup.
