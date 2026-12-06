# Phase 1 — DynamoDB Single-Table Design, Cognito OTP & API Contracts

## 1. DynamoDB Single-Table Design

Table Name: `DoctorAppointmentTable` (`PAY_PER_REQUEST` on-demand billing — zero idle cost; no EC2/MySQL/MongoDB).

### Keys & Global Secondary Indexes
- **Primary Key:** `PK` (Partition Key), `SK` (Sort Key)
- **GSI1 (Entity Type / Pagination / Search Lists):** `GSI1PK`, `GSI1SK`
- **GSI2 (Patient / Doctor / Email / Razorpay Lookups):** `GSI2PK`, `GSI2SK`
- **TTL Attribute:** `ttl` (epoch seconds for rate-limit buckets, idempotency records, and WebSocket connections)

### Access Patterns Table

| Entity | PK | SK | GSI1PK | GSI1SK | GSI2PK | GSI2SK |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **User Profile** | `USER#<userId>` | `PROFILE` | `USERS#<role>` | `NAME#<lowerName>#<userId>` | `EMAIL#<lowerEmail>` | `PROFILE` |
| **Doctor Profile** | `DOCTOR#<doctorId>` | `PROFILE` | `DOCTORS` | `SPEC#<spec>#<lowerName>#<doctorId>` | `DOCTOR_USER#<userId>` | `PROFILE` |
| **Doctor Date Schedule Lock** | `DOCTOR#<doctorId>` | `SCHEDULE_LOCK#<YYYY-MM-DD>` | — | — | — | — |
| **Doctor Slot** | `DOCTOR#<doctorId>` | `SLOT#<YYYY-MM-DD>#<HH:MM>` | `SLOTS#<YYYY-MM-DD>` | `DOCTOR#<doctorId>#<HH:MM>` | — | — |
| **Pending Cognito Sync Task** | `COGNITO_SYNC#PENDING` | `TASK#<createdAt>#<taskId>` | — | — | — | — |
| **Appointment (Main)** | `APPT#<apptId>` | `META` | `APPTS#ALL` | `DATE#<slotDate>#<createdAt>#<apptId>` | `PATIENT#<patientId>` | `DATE#<slotDate>#<apptId>` |
| **Appointment (Doctor Index)** | `DOCTOR#<doctorId>` | `APPT#<slotDate>#<apptId>` | — | — | — | — |
| **Appointment (Status Index)** | `APPT_STATUS#<status>` | `DATE#<slotDate>#<apptId>` | — | — | — | — |
| **Medical Report Metadata** | `APPT#<apptId>` | `REPORT#<reportId>` | `PATIENT_REPORTS#<patientId>` | `CREATED#<createdAt>#<reportId>` | — | — |
| **Report Cleanup / Expiry Task** | `REPORT_CLEANUP#PENDING` | `TASK#<expiresAt>#<reportId>` | — | — | — | — |
| **Prescription Lock** | `APPT_RX_LOCK#<apptId>` | `META` | — | — | — | — |
| **Prescription (Head)** | `APPT#<apptId>` | `PRESCRIPTION#<rxId>` | `PATIENT_RX#<patientId>` | `DATE#<prescribedDate>#<rxId>` | `DOCTOR_RX#<doctorId>` | `DATE#<prescribedDate>#<rxId>` |
| **Prescription Version** | `APPT#<apptId>` | `PRESCRIPTION_VER#<rxId>#<vPadded>` | — | — | — | — |
| **Canonical Payment Order** | `APPT#<apptId>` | `PAYMENT_ORDER` | `PAY_ORDER#RECOVERY` *(while `CREATING`)* | `LEASE#<leaseExp>#<apptId>` | `RAZORPAY#<razorpayOrderId>` | `ORDER` |
| **Payment Attempt** | `APPT#<apptId>` | `PAYMENT#<createdAt>#<attemptId>` | `PAYMENTS#ALL` | `CREATED#<createdAt>#<attemptId>` | — | — |
| **Payment Capture Replay Lock** | `RAZORPAY_PAY#<razorpayPaymentId>` | `META` | — | — | — | — |
| **Payment Refund** | `APPT#<apptId>` | `REFUND#<refundId>` | `PAYMENTS#ALL` | `REFUND#<createdAt>#<refundId>` | `RAZORPAY_REFUND#<razorpayRefundId>` | `META` |
| **Refund Recovery Task** | `PAYMENT_RECOVERY#REFUND` | `TASK#<leaseExp>#<apptId>#<refundId>` | — | — | — | — |
| **Payment Webhook Inbox** | `PAYMENT_WEBHOOK#<eventId>` | `META` | `PAYMENT_WEBHOOK#PENDING` *(or `#DEAD_LETTER`)* | `NEXT#<nextRetryAt>#<eventId>` | — | — |
| **Notification Outbox Event** | `NOTIF_OUTBOX#<outboxId>` | `META` | `NOTIF_OUTBOX#PENDING` *(or `#DEAD_LETTER`)* | `LEASE#<leaseExp>#<outboxId>` | — | — |
| **Notification Dedup Lock** | `NOTIF_DEDUP#<userId>#<sourceHash>` | `META` | — | — | (uses `ttl`) | — |
| **In-App Notification (Ordered)** | `USER#<userId>` | `NOTIF#<createdAt>#<notifId>` | — | — | — | — |
| **Notification Pointer (Strong Lookup)** | `USER#<userId>` | `NOTIF_REF#<notifId>` | — | — | — | — |
| **Notification Unread Summary** | `USER#<userId>` | `NOTIF_SUMMARY` | — | — | — | — |
| **Audit Log** | `AUDIT#<YYYY-MM-DD>` | `TS#<createdAt>#<auditId>` | `AUDIT#ACTOR#<actorId>` | `TS#<createdAt>#<auditId>` | `AUDIT#ENTITY#<entityId>` | `TS#<createdAt>#<auditId>` |
| **Admin Daily Chart Counter** | `STATS#DAILY` | `DATE#<YYYY-MM-DD>` | — | — | — | — |
| **Admin Status Counter** | `STATS#STATUS` | `STATUS#<status>` | — | — | — | — |
| **Idempotency Record** | `IDEMP#<userId>#<opId>` | `META` | (uses `ttl`) | — | — | — |
| **Rate-Limit Bucket** | `RATELIMIT#<scope>#<key>` | `WINDOW#<minuteEpoch>` | (uses `ttl`) | — | — | — |
| **WebSocket Single-Use Ticket** | `WS_TICKET#<sha256Ticket>` | `META` | `WS_TICKET_USER#<userId>` | `TICKET#<issuedAt>#<ticketHash>` | (uses `ttl`) | — |
| **WebSocket Connection** | `WS#<connectionId>` | `META` | `WS_USER#<userId>` | `CONN#<connectedAt>#<connectionId>` | (uses `ttl`) | — |

### 1,000+ Record Pagination, Search, Filter & GSI Consistency Strategy
- Queries use DynamoDB `Query` with `Limit` (default 20, max 50) + opaque base64url-encoded `ExclusiveStartKey` / `LastEvaluatedKey` cursor (never unbounded `Scan` or in-memory slicing).
- Because DynamoDB evaluates `Limit` items *before* applying `FilterExpression`, when filters (`q`, `from`/`to`, or secondary status filters) return fewer than `limit` matches while `LastEvaluatedKey` is still defined, the repository issues subsequent `Query` calls with `limit = remainingNeeded` and `ExclusiveStartKey = lastEvaluatedKey` (up to `MAX_QUERY_PAGES` per request). This ensures zero skipped records; if the page budget is exhausted before `limit` matches are found, it returns `{ items, nextCursor, hasMore: true, pageBudgetExhausted: true }` so the caller resumes from the exact `LastEvaluatedKey`.
- **Three unambiguous appointment access paths:**
  1. `APPT#<apptId> / META` (`GSI1PK = "APPTS#ALL"`, `GSI2PK = "PATIENT#<patientId>"`): Admin global paginated view and Patient own appointments.
  2. `PK = APPT_STATUS#<status>, SK = DATE#<slotDate>#<apptId>`: Dedicated status-based Admin partition, atomically updated (`Delete` old status + `Put` new status) inside `TransactWriteItems`.
  3. `PK = DOCTOR#<doctorId>, SK = APPT#<slotDate>#<apptId>`: Strongly consistent base-table partition for Doctor assigned appointments.
- **Daily vs. Status Counter Semantics:**
  - `STATS#DAILY` (`PK = STATS#DAILY, SK = DATE#<YYYY-MM-DD>`) tracks **appointment creation volume** (`bookedCount`) and increments **only** when a new appointment is created—never changing on Confirm/Complete/Reject/Cancel.
  - `STATS#STATUS` (`PK = STATS#STATUS, SK = STATUS#<status>`) tracks live status-wise counts, atomically decrementing `oldStatus` and incrementing `newStatus` on every state transition.
- **GSI Eventual Consistency Note:** Updating base items in `TransactWriteItems` is atomic across base keys, but `GSI1` (`APPTS#ALL`) and `GSI2` (`PATIENT#<patientId>`) remain **eventually consistent**. Therefore:
  - Single-item reads (`GET /appointments/:apptId`), authorization checks, and all state transitions always read strongly consistent base-table keys (`APPT#<id> / META`, `DOCTOR#<id> / SLOT#...`).
  - Mutation responses return the authoritative base-table item immediately so clients do not depend on GSI propagation lag.
  - Admin status-filtered queries that fall back to `GSI1` verify projected `status` against `FilterExpression` to prevent stale-status leakage during propagation windows.
- **Deterministic Idempotent Seeding (`backend/scripts/seed.ts`):** Inserts **>= 1,050** deterministic synthetic appointments using bounded per-appointment 3-item transactions (`APPT#`, `DOCTOR#/APPT#`, `APPT_STATUS#` with `attribute_not_exists(PK)` — never repeating `STATS#` keys inside one transaction). Inspects `TransactionCanceledException` `CancellationReasons` (`ConditionalCheckFailed` skips idempotently; non-duplicate failures fail loudly) and increments `STATS#DAILY` / `STATS#STATUS` strictly by the exact count of newly inserted records.

---

## 2. Cognito Authentication & Email OTP Flows (Revised Separation)

Registration email verification and passwordless login OTP are strictly separated. `PreSignUp` **never** sets `autoConfirmUser = true` or `autoVerifyEmail = true`, and `CUSTOM_AUTH` login is **never** attempted for an `UNCONFIRMED` user.

### A. Registration Flow (`SignUp` -> Email Verification Code -> `ConfirmSignUp`)
1. **Register (`POST /auth/register`):**
   - Body: `{ "name": "string", "email": "string" }` (strict schema; any client-supplied `role` is rejected).
   - Rate limit enforced by IP & email (`auth-register`).
   - Backend calls Cognito `SignUp` with an internal CSPRNG high-entropy placeholder password (never stored, returned, or logged).
   - `PreSignUp` trigger validates email shape and leaves `autoConfirmUser = false`, `autoVerifyEmail = false`. Cognito sends its verification code to the user's email and keeps status `UNCONFIRMED`.
   - Backend stores `USER#<userSub>` (`PK=USER#<sub >, SK=PROFILE`, `GSI1PK=USERS#PATIENT`, `GSI2PK=EMAIL#<lowerEmail>`) in DynamoDB with `role: "PATIENT"`, `status: "UNCONFIRMED"`, `emailVerified: false`, `approvalStatus: "ACTIVE"`, writes a redacted audit record, and returns `201 Created`:
     `{ "status": "CONFIRMATION_REQUIRED", "email": "<masked-or-normalized>", "message": "Verification code sent to email." }`
2. **Resend Verification Code (`POST /auth/register/resend`):**
   - Body: `{ "email": "string" }`. Enforces 60s email cooldown + rate limit; calls Cognito `ResendConfirmationCode`; returns uniform `200 OK` without enumerating accounts.
3. **Confirm Email (`POST /auth/register/confirm`):**
   - Body: `{ "email": "string", "code": "string" }`.
   - Calls Cognito `ConfirmSignUp` (verifying email ownership).
   - Backend adds user exclusively to Cognito group `PATIENT` (`AdminAddUserToGroup`), updates DynamoDB profile `status: "CONFIRMED"`, `emailVerified: true`, writes redacted audit entry (`USER_EMAIL_CONFIRMED`), and returns `200 OK`:
     `{ "confirmed": true, "role": "PATIENT", "nextStep": "LOGIN_WITH_OTP" }`

### B. Passwordless Login Flow (`CUSTOM_AUTH` Email OTP — Confirmed Users Only)
1. **Request Login OTP (`POST /auth/otp/request`):**
   - Body: `{ "email": "string" }`.
   - Enforces **60-second email resend cooldown** (`OTP_COOLDOWN#<emailHash>`) + IP/email rate limit (`429 TOO_MANY_REQUESTS` with `retryAfterSeconds`).
   - Checks account state: if user does not exist, `status === "UNCONFIRMED"`, `approvalStatus === "SUSPENDED"`, or a `DOCTOR` is not `APPROVED`, **never** calls `InitiateAuth(CUSTOM_AUTH)` and returns the exact same uniform `200 OK` response shape (`challengeId`, `expiresInSeconds: 300`, `cooldownSeconds: 60`, generic message) to prevent user/status enumeration. Therefore, unauthenticated login requests cannot distinguish pending vs. suspended doctors.
   - For confirmed, active accounts (`PATIENT`, `ADMIN`, or `APPROVED` `DOCTOR`), calls Cognito `InitiateAuth` (`AuthFlow: "CUSTOM_AUTH"`):
     - `DefineAuthChallenge`: allows up to **3** `CUSTOM_CHALLENGE` attempts; fails authentication after 3 failed attempts.
     - `CreateAuthChallenge`: generates CSPRNG 6-digit OTP (`crypto.randomInt`), stores `HMAC-SHA256(OTP_HMAC_SECRET, email:nonce:otp)` + 5-min expiry (`expiresAt`) + `nonce` in `privateChallengeParameters`, and sends HTML-escaped email via AWS SES (never logs or returns OTP/hash/secret).
   - Backend stores `OTP_SESSION#<challengeId>` in DynamoDB (`state: "ACTIVE"`, `attempts: 0`, `expiresAt`, `ttl`, `cognitoSession`) without exposing Cognito's raw session token to clients.
2. **Verify Login OTP (`POST /auth/otp/verify`):**
   - Body: `{ "challengeId": "string", "email": "string", "otp": "6-digit string" }`.
   - Atomically locks `OTP_SESSION#<challengeId>` via conditional DynamoDB update (`state = "ACTIVE" -> "VERIFYING"`, checking `attempts < 3` and `expiresAt > now`), preventing **OTP replay** and **concurrent verification races**.
   - Calls Cognito `RespondToAuthChallenge`:
     - `VerifyAuthChallengeResponse` checks `now <= expiresAt` and validates the HMAC digest using equal-length buffer verification (`crypto.timingSafeEqual`).
     - On success: transitions `OTP_SESSION` to `CONSUMED` (single-use), checks suspended/approval state first (`403` `{ reason: "ACCOUNT_SUSPENDED", approvalStatus: "SUSPENDED" }` if `SUSPENDED`; `403` `{ reason: "DOCTOR_PENDING_APPROVAL", approvalStatus: "PENDING_APPROVAL" }` if non-approved `DOCTOR`), writes redacted audit entry, and returns `{ accessToken, idToken, refreshToken, expiresIn, user }`.
     - On invalid OTP: increments `attempts` (`>= 3` -> `LOCKED`, otherwise back to `ACTIVE`) and returns `401 UNAUTHORIZED` (`"Invalid or expired OTP"`).
3. **Refresh Session (`POST /auth/refresh`):**
   - Body: `{ "refreshToken": "string" }` -> calls Cognito `InitiateAuth` (`REFRESH_TOKEN_AUTH`), returns fresh tokens or `401 UNAUTHORIZED` on invalid/revoked token.
4. **Current Profile (`GET /me`):**
   - Requires valid Cognito JWT (`Authorization: Bearer <accessToken>`). Resolves role strictly from verified `cognito:groups` + DynamoDB profile (`403` with `details: { reason: "ACCOUNT_SUSPENDED", approvalStatus: "SUSPENDED" }` if `SUSPENDED`, or `403` with `details: { reason: "DOCTOR_PENDING_APPROVAL", approvalStatus: "PENDING_APPROVAL" }` if `DOCTOR` is not `APPROVED`).

---

## 3. REST API Contract Summary

Standard error envelope:
```json
{
  "error": {
    "code": "FORBIDDEN",
    "message": "Admin role required",
    "details": {},
    "requestId": "req-abc123"
  }
}
```

| Domain | Method & Path | Auth / Role | Purpose |
| :--- | :--- | :--- | :--- |
| **Auth** | `POST /auth/register` | Public (rate-limited) | Register `PATIENT` (`UNCONFIRMED`) via Cognito `SignUp` |
| **Auth** | `POST /auth/register/confirm` | Public (rate-limited) | Confirm email via `ConfirmSignUp` and assign `PATIENT` group |
| **Auth** | `POST /auth/register/resend` | Public (60s cooldown) | Resend registration verification code (`ResendConfirmationCode`) |
| **Auth** | `POST /auth/otp/request` | Public (60s cooldown) | Initiate `CUSTOM_AUTH` login OTP for confirmed accounts |
| **Auth** | `POST /auth/otp/verify` | Public (atomic lock) | Verify OTP, prevent replay/races, return Cognito tokens + profile |
| **Auth** | `POST /auth/refresh` | Refresh token | Refresh session tokens via `REFRESH_TOKEN_AUTH` |
| **Auth** | `GET /me` | Any authenticated | Return verified user profile & server-enforced role |
| **Doctors** | `GET /doctors?q=&specialty=&cursor=&limit=` | Any authenticated | Paginated search/filter of `APPROVED` doctors only |
| **Doctors** | `GET /doctors/:doctorId/slots?date=` | Any authenticated | Available slots for an `APPROVED` doctor on a valid date |
| **Doctors** | `POST /doctor/slots` | Approved `DOCTOR` (own only) | Create slot (`Asia/Kolkata` working hours, no past/overlap via `SCHEDULE_LOCK` transaction) |
| **Doctors** | `DELETE /doctor/slots/:date/:startTime` | Approved `DOCTOR` (own only) | Delete `AVAILABLE` slot (`409` if `BOOKED`) |
| **Admin** | `POST /admin/doctors` | `ADMIN` only (`403` else) | Onboard doctor account + profile (`PENDING_APPROVAL` or `APPROVED`) |
| **Admin** | `GET /admin/doctors?status=&cursor=&limit=` | `ADMIN` only (`403` else) | List all doctors including `PENDING_APPROVAL` and `SUSPENDED` |
| **Admin** | `PATCH /admin/doctors/:doctorId/approval` | `ADMIN` only (`403` else) | Transactional approval/suspension across `DOCTOR#` + `USER#` with Cognito sync compensation |
| **Admin** | `POST /admin/doctors/reconcile-sync` | `ADMIN` only (`403` else) | Retry pending Cognito group sync reconciliation tasks |
| **Appointments** | `GET /appointments?status=&q=&from=&to=&cursor=&limit=` | Role-scoped | Paginated, searchable, filterable CRUD list |
| **Appointments** | `POST /appointments` | `PATIENT` | Book appointment (supports `Idempotency-Key` for offline sync) |
| **Appointments** | `GET /appointments/:apptId` | Owner / Assigned / `ADMIN` | Appointment details |
| **Appointments** | `PATCH /appointments/:apptId/status` | `DOCTOR` / `PATIENT` / `ADMIN` | Confirm, reject, or cancel + stats/audit/realtime/email |
| **Appointments** | `DELETE /appointments/:apptId` | `ADMIN` / Owner (`PENDING`) | Cancel/delete appointment + audit log |
| **Reports** | `POST /appointments/:apptId/reports/upload-url` | `PATIENT` (owner) | Validate extension/MIME/size (`<= 5 MB`), create `PENDING_UPLOAD` + cleanup index, return 300s staging PUT URL (`If-None-Match: *`) |
| **Reports** | `POST /appointments/:apptId/reports/:reportId/confirm` | `PATIENT` (owner) | Atomic `PENDING_UPLOAD -> CONFIRMING -> CONFIRMED` (or idempotent `200` if confirmed), verify S3 size & magic bytes, promote to immutable `validated/` key |
| **Reports** | `GET /appointments/:apptId/reports` | `PATIENT` (owner) / Assigned approved `DOCTOR` / `ADMIN` (metadata) | List sanitized `CONFIRMED` report metadata (no internal S3 keys/bucket names) |
| **Reports** | `GET /appointments/:apptId/reports/:reportId/download-url` | `PATIENT` (owner) / Assigned approved `DOCTOR` (**`ADMIN` blocked `403`**) | Authorize caller & `CONFIRMED` state, return 60s attachment GET URL for validated immutable object |
| **Prescriptions** | `POST /appointments/:apptId/prescriptions` | Assigned approved `DOCTOR` (`CONFIRMED` appt only) | Create canonical prescription v1 (`6`-item conditional tx + atomic `AuditRepository` log + `Idempotency-Key`) |
| **Prescriptions** | `POST /appointments/:apptId/prescriptions/:prescriptionId/amend` | Assigned approved `DOCTOR` (`CONFIRMED` appt only) | Append immutable prescription version `vN+1` via `expectedVersion` CAS (`5`-item tx) |
| **Prescriptions** | `GET /appointments/:apptId/prescriptions` | Owning `PATIENT` / Assigned `DOCTOR` (Full) / `ADMIN` (Metadata) | List prescription(s) for appointment (base-table authorized; retained readable after cancellation) |
| **Prescriptions** | `GET /appointments/:apptId/prescriptions/:prescriptionId` | Owning `PATIENT` / Assigned `DOCTOR` (Full) / `ADMIN` (Metadata) | Get canonical prescription head (clinical content redacted for `ADMIN`) |
| **Prescriptions** | `GET /appointments/:apptId/prescriptions/:prescriptionId/versions` | Owning `PATIENT` / Assigned `DOCTOR` (Full) / `ADMIN` (Metadata) | Paginated immutable version history (`PRESCRIPTION_VER#`) |
| **Prescriptions** | `GET /prescriptions?from=&to=&q=&cursor=&limit=` | `PATIENT` (`GSI1`) / Approved `DOCTOR` (`GSI2`) (`ADMIN` `403`) | Role-scoped paginated listing with mandatory base-table authorization check |
| **Payments** | `POST /appointments/:apptId/payments/order` | `PATIENT` (owner) | Idempotently create/reuse canonical Razorpay Test order (`<= 40`-char receipt, immutable `amountPaise`) |
| **Payments** | `POST /appointments/:apptId/payments/verify` | `PATIENT` (owner) | Verify Checkout HMAC-SHA256 + server `fetchPayment`, enforce `status === "captured"` before `PAID` |
| **Payments** | `POST /appointments/:apptId/payments/fail` | `PATIENT` (owner) | Record non-authoritative client failure attempt (`409` if already `AUTHORIZED`/`PAID`/`REFUND*`) |
| **Payments** | `POST /appointments/:apptId/payments/refund` | `ADMIN` only | Atomically reserve partial/full refund balance and execute Razorpay refund (`X-Refund-Idempotency`) |
| **Payments** | `POST /appointments/:apptId/payments/refund/:refundId/reconcile` | `ADMIN` only | Reconcile uncertain/pending refund via Razorpay refund lookup or identical idempotency key |
| **Payments** | `POST /payments/webhook` | Public (`X-Razorpay-Signature`) | Raw-byte HMAC verification (with rotated previous secret window), durable inbox before `2xx`, monotonic transitions |
| **Payments** | `GET /appointments/:apptId/payments` | Owner / Assigned `DOCTOR` / `ADMIN` | Authoritative base-table appointment payment order, attempts, and refunds |
| **Payments** | `GET /admin/payments` | `ADMIN` only (`403` else) | Paginated global `GSI1` payment attempts and refunds view (`PAYMENTS#ALL`) |
| **Notifications** | `POST /realtime/ws-ticket` | Any authenticated (`DOCTOR` approved) | Issue single-use 30s hashed WebSocket handshake ticket |
| **Notifications** | `GET /notifications?cursor=&limit=&unreadOnly=&category=&since=` | Any authenticated | Caller's strongly consistent in-app notifications + `unreadCount` |
| **Notifications** | `GET /notifications/unread-count` | Any authenticated | Lightweight caller unread notification count (`NOTIF_SUMMARY`) |
| **Notifications** | `PATCH /notifications/:notifId/read` | Owner (`NOTIF_REF#`) | Atomically mark notification read & decrement `unreadCount` |
| **Notifications** | `PATCH /notifications/:notifId/unread` | Owner (`NOTIF_REF#`) | Atomically mark notification unread & increment `unreadCount` |
| **Notifications** | `POST /notifications/read-all` | Any authenticated | Bounded batch mark-all-read & atomic `unreadCount` decrement |
| **Admin** | `GET /admin/dashboard/charts?days=14` | `ADMIN` only (`403` else) | Aggregate `STATS#DAILY` (`days=1..90` trailing + upcoming `Asia/Kolkata` windows, missing dates 0-filled) and `STATS#STATUS` (`PENDING`, `CONFIRMED`, `REJECTED`, `CANCELLED`, `COMPLETED`) |
| **Admin** | `GET /admin/audit-logs?date=&actorId=&entityId=&limit=&cursor=` | `ADMIN` only (`403` else) | Paginated DynamoDB audit trail (single active filter: `date`, `actorId`, or `entityId`; defaults to UTC date partition; `limit=1..50`; sensitive fields redacted and internal keys stripped) |
| **Admin** | `POST /admin/doctors` | `ADMIN` only (`403` else) | Onboard doctor account + profile |
