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

## Increment 2 — Audit Log, Rate Limiter & Idempotency Core (Committed & Pushed)
- **Commits Pushed to `origin/main` (`doctor-appointment-web`):**
  1. `8bc0836` — `feat(backend): add DynamoDB audit logger, rate limiter, and idempotency guard`
  2. `2d23581` — `test(backend): add unit tests for audit redaction, rate limiting, and idempotent retries`
- **Cumulative Meaningful Commits (Both Repos):** `11` (`doctor-appointment-web`) + `6` (`doctor-appointment-mobile`) = **17 commits**.

---

## Increment 3 — Cognito Email Verification & Passwordless OTP Authentication (Committed & Pushed)
- **Commits Pushed to `origin/main` (`doctor-appointment-web`):**
  1. `fa87d3f` — `infra(sam): decouple trigger env vars, add Cognito invoke permissions, and add session key parameter`
  2. `c4731bb` — `feat(auth): implement Cognito SignUp/ConfirmSignUp, CUSTOM_AUTH OTP triggers, encrypted sessions, and /me routes`
  3. `c803890` — `test(auth): add OTP crypto, Cognito trigger, SDK provider, and end-to-end auth tests with updated docs`
- **Cumulative Meaningful Commits (Both Repos):** `14` (`doctor-appointment-web`) + `6` (`doctor-appointment-mobile`) = **20 commits**.

---

## Increment 4 — Doctors, Admin Approval & Availability Slots (Implemented, Pending Review)

### Key Architectural & Concurrency Decisions
1. **Atomic Schedule-Version Locking (`src/repositories/doctorRepository.ts`):**
   - Both `createSlotWithScheduleLock` and `deleteSlotWithScheduleLock` read the strongly consistent base table (`PK = DOCTOR#<doctorId>`) and atomically mutate `SLOT#<date>#<HH:MM>` alongside `SCHEDULE_LOCK#<date>` (`scheduleVersion` CAS check) inside `TransactWriteItems` (supporting transactional `Put`, `Update`, and `Delete`).
   - Concurrent overlapping or duplicate slots fail atomically (`409 CONFLICT`), while non-overlapping concurrent slots on the same date safely retry on the incremented `scheduleVersion`.
2. **Idempotent Onboarding & Transactional Admin Approval (`src/services/doctorService.ts`):**
   - New doctor accounts default to `PENDING_APPROVAL` and onboard idempotently across Cognito (`AdminCreateUser` / `UsernameExistsException` lookup) and DynamoDB (`TransactWriteItems` on `USER#` + `DOCTOR#`).
   - Approvals sync Cognito `DOCTOR` group with bounded retry first, then atomically update `DOCTOR#` + `USER#` via `TransactWriteItems` (with compensating `AdminRemoveUserFromGroup` and durable `COGNITO_SYNC#PENDING` task persistence on failure).
   - Suspensions update DynamoDB `SUSPENDED` via `TransactWriteItems` first (immediately blocking access), then remove Cognito group with durable pending-sync fallback + `POST /admin/doctors/reconcile-sync`.
   - `requireApprovedDoctor` always validates DynamoDB `approvalStatus === "APPROVED"`, keeping DynamoDB as the source of truth during partial transitions.
3. **Clinic Timezone & Increment 5 Slot Contracts (`src/utils/time.ts`):**
   - Enforces `Asia/Kolkata` (`+05:30`) consistently with injected clock (`nowSeconds`), working hours `08:00–20:00`, `15–120` min durations in `15`-min increments, strict calendar date validation, and `reserveSlotAtomically` / `releaseSlotAtomically` version-checked contracts.

### Architecture & Security Decisions (Increment 3)
1. **Strict Flow Separation:**
   - **Registration:** `POST /auth/register` (`SignUp`) → email verification code → `POST /auth/register/confirm` (`ConfirmSignUp` + server-side `PATIENT` group assignment) + `POST /auth/register/resend` (`ResendConfirmationCode` with 60s cooldown). `PreSignUp` explicitly keeps `autoConfirmUser = false` and `autoVerifyEmail = false`.
   - **Login:** `POST /auth/otp/request` (`CUSTOM_AUTH`) → `POST /auth/otp/verify` (`RespondToAuthChallenge`) + `POST /auth/refresh` + `GET /me`. `CUSTOM_AUTH` is never initiated for unconfirmed or nonexistent accounts while returning uniform `200` responses to block user enumeration.
2. **Encrypted Ephemeral Cognito Session Persistence (`src/security/otpCrypto.ts`):**
   - Because `POST /auth/otp/request` and `POST /auth/otp/verify` may run on separate Lambda containers, `OTP_SESSION#<challengeId>` stores the Cognito session encrypted with **AES-256-GCM** (32-byte SHA-256 derived key, random 12-byte IV, auth tag verification) with a 5-minute validity + 60s TTL, and executes DynamoDB `REMOVE encryptedSession` when `CONSUMED` or `LOCKED` so the attribute is completely deleted. Raw Cognito sessions are never stored in plaintext or exposed to clients.
3. **OTP Hardening, Timing Parity & Concurrency Control:**
   - CSPRNG 6-digit OTP (`crypto.randomInt`), 5-minute expiry, 60-second resend cooldown (`OTP_COOLDOWN#<emailHash>`), 3-attempt lockout (`DefineAuthChallenge` + DynamoDB), equal-length buffer `crypto.timingSafeEqual` HMAC-SHA256 verification, constant-cost decoy crypto + timing floor (`minAuthResponseMs`) on ineligible requests, and atomic DynamoDB lock (`ACTIVE -> VERIFYING -> CONSUMED`) preventing replay and concurrent race conditions.
4. **SAM Circular Dependency & KMS Secret Hardening (`infra/sam_template_prod.json`):**
   - Removed `COGNITO_USER_POOL_ID` and related refs from `Globals.Function.Environment` to eliminate the `UserPool <-> Trigger Lambda` circular dependency, scoped env vars/IAM per function, added `ApplicationKmsKey` (`EnableKeyRotation: true`) + `AppSecretsArn` (`secretsmanager:GetSecretValue` + `kms:Decrypt` + `KmsKeyArn`) so secrets never rely on CloudFormation `NoEcho` alone, and added explicit `AWS::Lambda::Permission` resources for `cognito-idp.amazonaws.com`.

### Likely Viva / Interview Questions (Increment 2 & 3)
1. **Why separate `SignUp -> ConfirmSignUp` from `CUSTOM_AUTH` instead of auto-confirming users in `PreSignUp`?**
   - Auto-confirming in `PreSignUp` marks an unverified email as confirmed/verified before ownership is proven. Separating `SignUp -> ConfirmSignUp` ensures only verified email owners become `CONFIRMED` and eligible for `CUSTOM_AUTH` login.
2. **Why encrypt the Cognito session token with AES-256-GCM in DynamoDB instead of returning it directly or storing plaintext?**
   - Keeping the Cognito session server-side behind an opaque `challengeId` lets DynamoDB enforce atomic `ACTIVE -> VERIFYING -> CONSUMED` replay/race protection and uniform enumeration-safe responses; encrypting it with AES-256-GCM + TTL ensures even a DynamoDB snapshot leaks zero raw Cognito session tokens.
1. **How does `Idempotency-Key` prevent duplicate bookings when mobile auto-sync retries after a timeout?**
   - Before executing the mutation, `IdempotencyService` runs a conditional DynamoDB `Put` (`attribute_not_exists(PK)`). If the retry sends the same `Idempotency-Key` and identical payload hash after completion, the stored response is replayed without creating a second appointment; if the payload differs, `409 Conflict` is returned.
2. **Why store Rate-Limit counters in DynamoDB with TTL instead of an in-memory JavaScript `Map`?**
   - AWS Lambda functions scale across multiple stateless execution environments and recycle between invocations; an in-memory `Map` would not share counters across concurrent Lambdas, whereas DynamoDB atomic `ADD` provides shared distributed rate limiting with automatic TTL cleanup.
