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

## Increment 4 — Doctors, Admin Approval & Availability Slots (Committed & Pushed)
- **Commits Pushed to `origin/main` (`doctor-appointment-web`):**
  1. `95d0853` — `feat(doctors): implement Admin doctor approval, IST schedule locking, slot routes, and Cognito sync reconciliation`
  2. `d55112c` — `test(doctors): add slot validation, concurrency race, approval compensation, and RBAC tests`
- **Cumulative Meaningful Commits (Both Repos):** `16` (`doctor-appointment-web`) + `6` (`doctor-appointment-mobile`) = **22 commits**.

---

## Increment 5 — Appointments CRUD, Confirm/Reject & 1,050-Record Seed (Committed & Pushed)
- **Commits Pushed to `origin/main` (`doctor-appointment-web`):**
  1. `60ef2e5` — `feat(appointments): implement transactional appointments CRUD, cursor pagination, and 1,050-record idempotent seeder`
  2. `8b75100` — `test(appointments): add transaction composition, concurrency race, 1,050-record seed, and pagination tests`
- **Cumulative Meaningful Commits (Both Repos):** `18` (`doctor-appointment-web`) + `6` (`doctor-appointment-mobile`) = **24 commits**.

---

## Increment 6 — Private S3 Medical Report Uploads, Lease Recovery & Unified REST Router (Committed & Pushed)
- **Commits Pushed to `origin/main` (`doctor-appointment-web`):**
  1. `feb0fe5` — `feat(reports): implement private S3 uploads, immutable report confirmation, cleanup recovery, and REST routes`
  2. `95262b5` — `test(reports): add S3 security, cleanup recovery, RBAC, and REST routing tests`
- **Cumulative Meaningful Commits (Both Repos):** `20` (`doctor-appointment-web`) + `6` (`doctor-appointment-mobile`) = **26 commits**.

---

## Increment 7 — Prescriptions Management (Committed & Pushed)
- **Commits Pushed to `origin/main` (`doctor-appointment-web`):**
  1. `211736c` — `feat(prescriptions): implement canonical prescriptions, ConditionCheck interlocks, routes, and docs`
  2. `fff1632` — `test(prescriptions): add prescription lifecycle, ConditionCheck, RBAC, and adapter tests`
- **Cumulative Meaningful Commits (Both Repos):** `22` (`doctor-appointment-web`) + `6` (`doctor-appointment-mobile`) = **28 commits**.

---

## Increment 9B (Stage W0) — Admin Dashboard Charts & Audit Log REST APIs (Implemented Locally — Pending Approval)

### Key Architectural, Timezone & Security Decisions
1. **Aggregation Over Existing Counter Schemas (`AppointmentRepository.getDashboardCounters`, `AdminService.getDashboardCharts`):**
   - Reused existing `PK = "STATS#DAILY", SK = "DATE#<YYYY-MM-DD>"` (`bookedCount`) and `PK = "STATS#STATUS", SK = "STATUS#<status>"` (`count`) records via bounded `Query` operations (`BETWEEN` for daily dates, `begins_with("STATUS#")` for statuses) with zero schema changes.
   - Computed exact `Asia/Kolkata` (`+05:30`) date boundaries using `formatUtcEpochAsIstDate` + `shiftIstCalendarDate` (strict UTC calendar arithmetic so server local timezone never shifts dates), validating `days` strictly within `1..90` (default `14`).
   - Returned zero-filled chronological `dailyCounts` for the trailing `days` window (`startDate..endDate`), plus `upcomingDailyCounts` for `[endDate+1..endDate+days]` from the same single query so both historical and scheduled/seeded upcoming dates (`seedAppointments.ts`) render cleanly, and initialized all 5 canonical `AppointmentStatus` keys safely when counters are missing or negative.
2. **Audit Querying, Filter Ambiguity Guard & Redaction (`AdminService.listAuditLogs`, `adminRoutes.ts`):**
   - Wraps existing `AuditRepository.queryLogs` supporting `date` (`PK = AUDIT#<YYYY-MM-DD>`), `actorId` (`GSI1`), or `entityId` (`GSI2`) with `limit` bounded `1..50` (default `20`), strict calendar date check, XSS/SQLi payload checks via `safeTextSchema`, and opaque cursor pagination.
   - Explicitly rejects conflicting multi-index filter combinations (`actorId` + `entityId`, or `date` combined with `actorId`/`entityId`) with `400 BAD_REQUEST` rather than silently ignoring secondary filters.
   - Strips internal DynamoDB keys (`PK`, `SK`, `GSI*`) and re-applies `redactSensitiveAuditFields` on `before`/`after` payloads defensively at read time so secrets, OTPs, tokens, signed URLs, and clinical prescription data are never exposed.
3. **Strict RBAC & Docs Alignment:**
   - Enforces `requireRole(caller, ["ADMIN"])` on both endpoints (`401` unauthenticated, `403` for `PATIENT`/`DOCTOR`) and corrected stale report route paths in `docs/03-dynamodb-and-api-contracts.md` (`/upload-url` and `/:reportId/confirm`).

### Likely Viva Questions & Answers (Increment 9B Stage W0)
1. **Why avoid `Scan` when building the Admin dashboard charts and audit log viewer?**
   - `Scan` reads the entire table and scales `O(N)` with read capacity/cost. Instead, `STATS#DAILY` and `STATS#STATUS` pre-aggregate counters atomically inside appointment transactions (`O(days)` bounded `Query`), and `AuditRepository.queryLogs` targets partition-keyed `AUDIT#<YYYY-MM-DD>`, `GSI1` (`actorId`), or `GSI2` (`entityId`) directly.
2. **Why shift calendar dates with `Date.UTC` arithmetic (`shiftIstCalendarDate`) instead of `new Date().setDate(...)`?**
   - Using host-local `Date` methods introduces drift across daylight-saving/UTC server environments around midnight IST (`18:30Z–23:59Z`). Converting `nowEpoch` into `YYYY-MM-DD` in `+05:30` first and stepping whole calendar days in UTC keeps date windows identical regardless of AWS region or developer timezone.

---

## Increment 9A — Backend Notifications, Transactional Outbox & WebSocket Infrastructure (Committed Locally)

### Key Architectural, Consistency & Security Decisions
1. **Transactional Notification Outbox (`backend/src/repositories/notificationRepository.ts`, `AppointmentRepository`, `ReportRepository`, `PrescriptionRepository`, `PaymentRepository`, `DoctorRepository`):**
   - Every domain mutation (`APPOINTMENT_*`, `REPORT_CONFIRMED`, `PRESCRIPTION_*`, `PAYMENT_*`, `DOCTOR_APPROVED`/`SUSPENDED`) persists 1 conditional `Put` (`NOTIF_OUTBOX#<outboxId>`) inside the primary `TransactWriteItems` call so notifications cannot be lost on Lambda crash/timeout.
   - Fast-path `NotificationService.processOutboxEvent(outboxId)` dispatches immediately after commit (non-fatally), backed by scheduled `NotificationRecoveryFunction` (`rate(2 minutes)`, `ReservedConcurrentExecutions: 1`, `MAX_OUTBOX_ATTEMPTS: 8`, `NotificationRecoveryDeadLetterAlarm`).
   - Per-recipient `NOTIF_DEDUP#<userId>#<sourceHash>` guarantees replayed webhooks, recovery sweeps, and outbox retries never emit duplicate inbox rows or double-count `unreadCount`.
2. **Strongly Consistent Notification Lookup (`USER#<userId> / NOTIF_REF#<notifId>` & `NOTIF_SUMMARY`):**
   - Replaced eventually consistent `GSI2` lookup with a strongly consistent base-table `NOTIF_REF#<notifId>` pointer item written in the same 4-op `TransactWriteItems` as `NOTIF#<createdAt>#<notifId>`, plus atomic `SET isRead` / `ADD unreadCount` updates on `USER#<userId> / NOTIF_SUMMARY`.
3. **Single-Use Hashed WebSocket Tickets & Connection Management (`backend/src/handlers/websocket.ts`, `backend/src/handlers/notificationRuntime.ts`, `backend/src/providers/websocketProvider.ts`, `infra/sam_template_prod.json`):**
   - `POST /realtime/ws-ticket` issues 30s single-use opaque tokens stored strictly as SHA-256 hashes (`WS_TICKET#<hash>`), avoiding JWT exposure in WebSocket URLs.
   - `$connect` rejects client-supplied identity parameters (`userId`/`role`/`token`), redeems the ticket via atomic conditional `UpdateItem` (`#used = :false AND #rev = :false AND #exp > :nowEpoch`), re-verifies base `USER#` and `DOCTOR#` (`APPROVED`) records, and enforces a per-user connection cap (`10`).
   - `$default` handles `ping`/`pong` heartbeats (`<= 4 KB`), `$disconnect` cleans up `WS#<connectionId>`, and `AwsApiGatewayWebSocketPublisher` prunes stale `410 GoneException` sockets inline. SES notification emails remain gated off (`ENABLE_NOTIFICATION_EMAILS=false`).
   - Hardening guarantees: canonical ISO normalization for `since` delta queries (`NOTIF#<sinceIso>#`), deterministic per-recipient `notificationId`, CAS contention fallback on concurrent `PATCH /read`/`unread` + multi-chunk `markAllRead`, and DB-first connection deletion before socket close on `DOCTOR_SUSPENDED`.

### Likely Viva Questions & Answers (Increment 9A)
1. **Why use a transactional outbox instead of pushing WebSocket messages directly from service callbacks?**
   - If Lambda crashes or times out after committing an appointment/payment/prescription but before calling API Gateway Management API, a fire-and-forget callback loses the notification permanently. Persisting `NOTIF_OUTBOX#` inside the domain transaction lets `NotificationRecoveryFunction` guarantee eventual delivery while `NOTIF_DEDUP#` prevents duplicates.
2. **Why add `NOTIF_REF#<notifId>` instead of querying `GSI2` for `PATCH /notifications/:notifId/read`?**
   - `GSI2` is eventually consistent in DynamoDB, so immediate read toggles right after a live WebSocket notification could falsely return `404`. `PK = USER#<userId>, SK = NOTIF_REF#<notifId>` provides strongly consistent O(1) lookup partitioned strictly by `userId`.

---

## Increment 8 — Razorpay Test Payment Integration & Secrets Manager Bootstrap (Implemented & Testing Locally)

### Key Architectural, Financial Safety & Operational Decisions
1. **Secrets Manager Runtime Bootstrap (`backend/src/config/secrets.ts`, `restRouter.ts`, `paymentRecovery.ts`):**
   - Loads `razorpayKeySecret`, `razorpayWebhookSecret`, optional `razorpayWebhookSecretPrevious` + `razorpayWebhookSecretPreviousExpiresAt`, and session secrets lazily via `@aws-sdk/client-secrets-manager` (`APP_SECRETS_ARN`) with container-level memory caching (`300s` TTL), concurrent cold-start deduplication, fail-closed JSON/key validation, and strict `rzp_test_*` key enforcement (zero secrets in Lambda `Environment.Variables`, responses, or audit logs).
2. **Standard Razorpay Orders API & Canonical Order Recovery (`backend/src/providers/razorpayProvider.ts`):**
   - Sends strictly the 5 documented standard `POST /v1/orders` fields (`{ amount, currency: "INR", receipt, partial_payment: false, notes }`), rejecting unsupported capture-override fields via Zod `.strict()` and relying on Razorpay Dashboard **Capture and refund settings**.
   - Deterministic `32`-char `receipt = rcpt_<sha256(apptId).slice(0,24)>_g<gen>` (`<= 40` chars) enables timeout recovery via `GET /v1/orders?receipt=` without minting duplicate orders or bumping `orderGeneration`.
3. **Separate State Machines, Capture Policy & Replay Guards (`backend/src/repositories/paymentRepository.ts`, `paymentService.ts`):**
   - Tracks canonical `PaymentOrderRecord`, immutable `PaymentAttemptRecord`, global `RAZORPAY_PAY#<id>` capture replay locks, `RefundRecord` reservations, and `WebhookInboxRecord` (`PAYMENT_WEBHOOK#<eventId>`).
   - Enforces `PAID` strictly on verified `status === "captured"` (keeping `"authorized"` distinct, never conflating payment status with `appointment.status`, and preserving `REJECTED`/`CANCELLED` appointments on late captures with `refundRecommended: true`).
4. **Raw-Body Webhooks, Secret Rotation & Recovery Worker (`backend/src/handlers/paymentRoutes.ts`, `paymentRecovery.ts`, `infra/sam_template_prod.json`):**
   - Verifies `X-Razorpay-Signature` over decoded raw bytes (`isBase64Encoded` supported) against both `current` and time-bounded `previous` secrets (`timingSafeEqual`), makes zero outbound HTTP calls in the webhook ack path (`<= 5s`), and durably commits either terminal state or `PENDING_RETRY` before returning `2xx`.
   - Scheduled `PaymentRecoveryFunction` (`rate(5 minutes)`, `Timeout: 30`, `ReservedConcurrentExecutions: 1`, `CloudWatch` alarms + MetricFilter) sweeps due `CREATING` orders, `PENDING_RETRY` webhooks (`DEAD_LETTER` after 8 retries), and reserved `INITIATED`/`PENDING` refunds (`X-Refund-Idempotency` + `GET /payments/{id}/refunds`).

### Key Architectural, Concurrency & Privacy Decisions (Increment 7)
1. **Canonical Prescription & Append-Only Immutable Versions (`APPT_RX_LOCK#<apptId>`, `PRESCRIPTION#<rxId>`, `PRESCRIPTION_VER#<rxId>#<vPadded>`):**
   - Enforces exactly one canonical prescription per appointment (`rx_<cleanApptId>`), locked in dedicated partition `APPT_RX_LOCK#<apptId> / META` with `ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)"`.
   - Issued versions (`0001`, `0002`, ...) are stored as immutable version snapshots (`ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)"`); amendments never overwrite historical versions silently and require `expectedVersion` CAS + `amendmentReason`.
2. **`ConditionCheck` Interlocks Across Appointments, Doctors & Atomic Audits (`src/repositories/dynamoAdapter.ts`, `src/repositories/prescriptionRepository.ts`):**
   - Extended `TransactOperation` (`AwsDynamoDbAdapter` + `InMemoryDynamoDbAdapter`) with `ConditionCheck` while enforcing distinct `(PK, SK)` targets per transaction.
   - Create (`6` distinct keys) and Amend (`5` distinct keys) execute `ConditionCheck` on `APPT#<apptId>/META` (`#st = :confirmed AND #doc = :doctorId`) and `DOCTOR#<doctorId>/PROFILE` (`#ap = :approved`), paired with `AuditRepository.buildRecordOperation` in the same `TransactWriteItems` call so concurrent appointment cancellation (`409 CONFLICT`), doctor suspension (`403 FORBIDDEN`), or duplicate creation (`409 CONFLICT`) serialize cleanly without partial writes or duplicate audits.
3. **Lifecycle Retention, Base-Table Authorization & Admin Privacy:**
   - Creation and amendments are restricted strictly to `CONFIRMED` appointments (`409` on `COMPLETED`, `PENDING`, `REJECTED`, `CANCELLED`), while previously issued prescriptions remain readable (`200`) by owning `PATIENT` and assigned `APPROVED` `DOCTOR` even after cancellation.
   - `ADMIN` receives sanitized metadata only (`medicineCount`, dates, IDs) across appointment-scoped list/get/`versions`, never clinical `medicines`, `diagnosisSummary`, `clinicalNotes`, `followUpDate`, or `amendmentReason` (`403` on `/prescriptions` global search).
   - `GSI1` (`PATIENT_RX#`) and `GSI2` (`DOCTOR_RX#`) queries cross-verify every candidate item against authoritative base-table `APPT#<apptId>/META` and `PRESCRIPTION#<rxId>` records before returning results.

### Key Security, Immutability & Cleanup Decisions (Increment 6)
1. **Immutable Validated Uploads (`staging/` -> `validated/` + `If-None-Match: *`):**
   - Original sanitized filenames live in DynamoDB metadata only—never in S3 keys.
   - Pre-signed PUT targets `staging/reports/<apptId>/<reportId>.<ext>` with `If-None-Match: "*"` (preventing PUT URL reuse/overwrites).
   - Confirmation validates S3 `HeadObject` size + actual magic bytes (`%PDF-`, JPEG `FF D8 FF`, PNG `89 50 4E 47`), then promotes (`CopyObject` with `CopySourceIfMatch` & `IfNoneMatch: "*"`) to immutable `validated/reports/<apptId>/<reportId>.<ext>` and deletes the staging object. Downloads strictly target the validated object (`finalKey` + `validatedETag`).
2. **Idempotent & Race-Safe Confirmation:**
   - State machine: `PENDING_UPLOAD -> CONFIRMING` (atomic lease) `-> CONFIRMED | REJECTED_CONTENT | EXPIRED`.
   - Repeated confirmation on `CONFIRMED` returns deterministic `200 OK` without duplicate S3 checks or duplicate audit logs; concurrent confirmations collide cleanly on the atomic `PENDING_UPLOAD -> CONFIRMING` condition.
   - Missing staging objects (`404`) release `CONFIRMING -> PENDING_UPLOAD`; expired sessions transition to `EXPIRED` (`410`/`409`); invalid content deletes staging object (or queues cleanup retry), sets `REJECTED_CONTENT`, and emits a single security audit record.
3. **Abandoned & Orphan Upload Cleanup:**
   - Scheduled EventBridge cleanup Lambda runs bounded sweeps over `REPORT_CLEANUP#PENDING` using an IAM policy restricted strictly to `s3:DeleteObject` on `staging/*` (cannot delete `validated/*` confirmed medical reports), idempotently deleting failed/expired staging objects and transitioning abandoned `PENDING_UPLOAD` records to `EXPIRED`.
4. **Privacy & Error/Audit Redaction:**
   - Pre-signed URLs, bucket names, internal S3 keys, and file bytes never enter DynamoDB audit logs or HTTP error responses. `ADMIN` may list sanitized report metadata but is explicitly blocked (`403 FORBIDDEN`) from `download-url`.
5. **Stale Lease Reconciliation & Unified Router (`src/handlers/restRouter.ts`):**
   - Scheduled `ReportCleanupFunction` automatically reconciles expired-lease `CONFIRMING` records when the destination `validated/*` object exists (verifying size, magic bytes, and `eTag`/`versionId` identity) and finalizes `CONFIRMED` with a single `REPORT_UPLOADED` audit even without a patient `/confirm` retry.
   - All REST route groups (`/auth/*`, `/me`, `/admin/*`, `/doctor/*`, `/doctors*`, `/appointments*`, and `/appointments/:apptId/reports*`) are mounted into `handlers/restRouter.handler`.
6. **Production Deployment Blocker (Next Hardening Task):**
   - `@aws-sdk/client-secrets-manager` runtime bootstrap from `APP_SECRETS_ARN` is **not** yet wired into `handlers/restRouter.ts` `createDefaultDependencies()` (which currently reads `SESSION_ENCRYPTION_KEY` from environment configuration). Live AWS production deployment must wait until Secrets Manager runtime bootstrap is implemented and verified.

### Key Transaction, Consistency & Pagination Decisions (Increment 5)
1. **Unambiguous Index Items & GSI Eventual Consistency:**
   - Main item `APPT#<apptId>/META` (`GSI1PK=APPTS#ALL`, `GSI2PK=PATIENT#<patientId>`), dedicated Doctor item `DOCTOR#<doctorId>/APPT#<date>#<apptId>`, and dedicated Status item `APPT_STATUS#<status>/DATE#<date>#<apptId>`.
   - `GSI1`/`GSI2` are documented and handled as eventually consistent; authorization, state transitions, and single-item reads use strongly consistent base keys (`APPT#`, `DOCTOR#`), while mutations return authoritative base records directly.
2. **Conflict-Free Transaction Composition (`TransactWriteItems`):**
   - **Booking (7 distinct keys):** `SCHEDULE_LOCK#<date>` (single `scheduleVersion` bump) + `SLOT#<date>#<startTime>` (`#st = :available AND #ver = :expectedSlotVer`) + `APPT#<id>/META` + `DOCTOR#<id>/APPT#...` + `APPT_STATUS#PENDING` + `STATS#DAILY` (`bookedCount +1`, creation volume only) + `STATS#STATUS#PENDING` (`+1`).
   - **Reject/Cancel with Slot Release (8 distinct keys):** `SCHEDULE_LOCK#<date>` (single `scheduleVersion` bump) + `SLOT#` (`#st = :booked AND #appt = :apptId AND #ver = :slotVer`) + `APPT#/META` (`#st = :expected AND #ver = :ver`) + `DOCTOR#/APPT#` + `Delete APPT_STATUS#<old>` + `Put APPT_STATUS#<new>` + `STATS#STATUS#<old>` (`-1`) + `STATS#STATUS#<new>` (`+1`). `STATS#DAILY` is untouched.
   - **Confirm/Complete (6 distinct keys):** Same items as Reject/Cancel excluding `SCHEDULE_LOCK#` and `SLOT#` (`STATS#DAILY` untouched).
   - Zero duplicate `(PK, SK)` keys inside any `TransactWriteItems` call.
3. **True Cursor Pagination & Bounded Idempotent Seed:**
   - `InMemoryDynamoDbAdapter.query` evaluates `Limit` candidates *before* filtering (matching real DynamoDB semantics). `queryWithFilterPagination` requests `limit = remainingNeeded` across pages (`ExclusiveStartKey` / `LastEvaluatedKey`), returning `{ items, nextCursor, hasMore, pageBudgetExhausted }` with zero skipped records and zero in-memory full-table slicing.
   - `seedAppointmentsDataset` inserts 1,050 deterministic records via bounded per-appointment 3-item `TransactWriteItems` (`APPT#`, `DOCTOR#/APPT#`, `APPT_STATUS#`) without repeating `STATS#` keys; inspects `TransactionCanceledException` `CancellationReasons` (`ConditionalCheckFailed` skips idempotently; other errors throw), and applies tallied `STATS#DAILY` / `STATS#STATUS` increments only for newly inserted records.

### Key Architectural & Concurrency Decisions (Increment 4)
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
3. **Why use `ConditionCheck` on `APPT#<apptId>/META` and `DOCTOR#<doctorId>/PROFILE` inside Prescription transactions instead of pre-checks alone?**
   - Pre-reads before a write suffer from TOCTOU races if an Admin suspends the doctor or a patient cancels the appointment in parallel. Adding DynamoDB `ConditionCheck` operations on those exact authoritative base records serializes prescription creation/amendment atomically against cancellation (`TransitionStatus`) and suspension (`UpdateApproval`), guaranteeing at most one side wins.
4. **Why separate `APPT_RX_LOCK#<apptId>/META` from `APPT#<apptId>` and verify GSI reads against base keys?**
   - Giving the lock its own key namespace (`PK = APPT_RX_LOCK#<apptId>, SK = META`) avoids partition/key-existence confusion on shared `APPT#` partitions, while cross-checking `GSI1`/`GSI2` candidates against base `APPT#<apptId>/META` prevents eventual-consistency lag or stale projections from bypassing patient ownership or doctor approval rules.
5. **How does Increment 8 prevent double captures, double refunds, and missed out-of-order webhooks?**
   - Capture uses BOTH `PAYMENT_ORDER.version` CAS (`capturedAmountPaise === 0`) and a global `RAZORPAY_PAY#<paymentId>` conditional lock; partial/full refunds reserve `pendingRefundAmountPaise` in DynamoDB BEFORE calling Razorpay with `X-Refund-Idempotency` and only mark `PROCESSED` after confirmed `"processed"` status; verified webhooks never call `api.razorpay.com` inline (`<= 5s` ack) and persist either terminal state or `PENDING_RETRY` atomically before returning `200 OK` for bounded recovery by `PaymentRecoveryFunction`.
6. **Why does webhook secret rotation enforce an explicit `previousExpiresAt` timestamp and avoid standard order-level `payment.capture` overrides?**
   - Keeping an unexpiring previous secret would widen credential exposure indefinitely, whereas binding `previous` to an explicit `ExpiresAt` lets both 24h Razorpay auto-retries and multi-day manual Dashboard replays succeed cleanly inside the window before automatic retirement. Using standard `POST /v1/orders` fields (`amount`, `currency`, `receipt`, `partial_payment: false`, `notes`) + Dashboard auto-capture + `POST /payments/{id}/capture` fallback avoids account-gated `400 Bad Request` rejections.
