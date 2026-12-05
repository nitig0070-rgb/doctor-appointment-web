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
| **Appointment (Main)** | `APPT#<apptId>` | `META` | `APPTS#ALL` | `DATE#<createdAt>#<apptId>` | `PATIENT#<patientId>` | `DATE#<slotDate>#<apptId>` |
| **Appointment (Doctor Index)** | `DOCTOR#<doctorId>` | `APPT#<slotDate>#<apptId>` | `APPTS#STATUS#<status>` | `DATE#<slotDate>#<apptId>` | — | — |
| **Medical Report Metadata** | `APPT#<apptId>` | `REPORT#<reportId>` | `PATIENT_REPORTS#<patientId>` | `CREATED#<createdAt>#<reportId>` | — | — |
| **Prescription** | `APPT#<apptId>` | `PRESCRIPTION#<rxId>` | `PATIENT_RX#<patientId>` | `CREATED#<createdAt>#<rxId>` | — | — |
| **Payment / Refund** | `APPT#<apptId>` | `PAYMENT#<paymentId>` | `PAYMENTS#ALL` | `CREATED#<createdAt>#<paymentId>` | `RAZORPAY#<razorpayOrderId>` | `META` |
| **In-App Notification** | `USER#<userId>` | `NOTIF#<createdAt>#<notifId>` | — | — | — | — |
| **Audit Log** | `AUDIT#<YYYY-MM-DD>` | `TS#<createdAt>#<auditId>` | `AUDIT#ACTOR#<actorId>` | `TS#<createdAt>#<auditId>` | `AUDIT#ENTITY#<entityId>` | `TS#<createdAt>#<auditId>` |
| **Admin Daily Chart Counter** | `STATS#DAILY` | `DATE#<YYYY-MM-DD>` | — | — | — | — |
| **Admin Status Counter** | `STATS#STATUS` | `STATUS#<status>` | — | — | — | — |
| **Idempotency Record** | `IDEMP#<userId>#<opId>` | `META` | (uses `ttl`) | — | — | — |
| **Rate-Limit Bucket** | `RATELIMIT#<scope>#<key>` | `WINDOW#<minuteEpoch>` | (uses `ttl`) | — | — | — |
| **WebSocket Connection** | `WS#<connectionId>` | `META` | `WS_USER#<userId>` | `CONN#<connectionId>` | (uses `ttl`) | — |

### 1,000+ Record Pagination, Search & Filter Strategy
- Queries use DynamoDB `Query` with `Limit` (default 20, max 50) + opaque base64url-encoded `ExclusiveStartKey` cursor (never unbounded `Scan`).
- `GSI1PK = "APPTS#ALL"` and `GSI1PK = "APPTS#STATUS#<status>"` support O(page_size) retrieval across 1,000+ records.
- Normalized lowercase attributes (`searchText`, `doctorNameLower`, `patientNameLower`, `specialtyLower`) allow safe `FilterExpression` matching with parameterized `ExpressionAttributeValues` (zero raw SQL / injection risk).
- Seed script (`backend/scripts/seed.ts`) generates **>= 1,000 realistic synthetic appointments** plus doctors, slots, reports metadata, prescriptions, payments, and audit logs.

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
   - Checks account state: if user does not exist OR `status === "UNCONFIRMED"`, **never** calls `InitiateAuth(CUSTOM_AUTH)` and returns the exact same uniform `200 OK` response shape (`challengeId`, `expiresInSeconds: 300`, `cooldownSeconds: 60`, generic message) to prevent user enumeration.
   - For confirmed accounts (`ACTIVE` or approved `DOCTOR`), calls Cognito `InitiateAuth` (`AuthFlow: "CUSTOM_AUTH"`):
     - `DefineAuthChallenge`: allows up to **3** `CUSTOM_CHALLENGE` attempts; fails authentication after 3 failed attempts.
     - `CreateAuthChallenge`: generates CSPRNG 6-digit OTP (`crypto.randomInt`), stores `HMAC-SHA256(OTP_HMAC_SECRET, email:nonce:otp)` + 5-min expiry (`expiresAt`) + `nonce` in `privateChallengeParameters`, and sends HTML-escaped email via AWS SES (never logs or returns OTP/hash/secret).
   - Backend stores `OTP_SESSION#<challengeId>` in DynamoDB (`state: "ACTIVE"`, `attempts: 0`, `expiresAt`, `ttl`, `cognitoSession`) without exposing Cognito's raw session token to clients.
2. **Verify Login OTP (`POST /auth/otp/verify`):**
   - Body: `{ "challengeId": "string", "email": "string", "otp": "6-digit string" }`.
   - Atomically locks `OTP_SESSION#<challengeId>` via conditional DynamoDB update (`state = "ACTIVE" -> "VERIFYING"`, checking `attempts < 3` and `expiresAt > now`), preventing **OTP replay** and **concurrent verification races**.
   - Calls Cognito `RespondToAuthChallenge`:
     - `VerifyAuthChallengeResponse` checks `now <= expiresAt` and validates the HMAC digest using equal-length buffer verification (`crypto.timingSafeEqual`).
     - On success: transitions `OTP_SESSION` to `CONSUMED` (single-use), checks approved server-side role state (`DOCTOR` requires `approvalStatus === "APPROVED"`), writes redacted audit entry, and returns `{ accessToken, idToken, refreshToken, expiresIn, user }`.
     - On invalid OTP: increments `attempts` (`>= 3` -> `LOCKED`, otherwise back to `ACTIVE`) and returns `401 UNAUTHORIZED` (`"Invalid or expired OTP"`).
3. **Refresh Session (`POST /auth/refresh`):**
   - Body: `{ "refreshToken": "string" }` -> calls Cognito `InitiateAuth` (`REFRESH_TOKEN_AUTH`), returns fresh tokens or `401 UNAUTHORIZED` on invalid/revoked token.
4. **Current Profile (`GET /me`):**
   - Requires valid Cognito JWT (`Authorization: Bearer <accessToken>`). Resolves role strictly from verified `cognito:groups` + DynamoDB profile (`403` if `DOCTOR` is not `APPROVED`).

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
| **Reports** | `POST /appointments/:apptId/reports/presign-upload` | `PATIENT` (owner) | Validate MIME (`PDF/JPG/PNG`) & size (`<= 5 MB`), issue 60s S3 PUT URL |
| **Reports** | `POST /appointments/:apptId/reports/confirm` | `PATIENT` (owner) | Run S3 `HeadObject` check, save DynamoDB metadata, notify doctor |
| **Reports** | `GET /appointments/:apptId/reports` | `PATIENT` (owner) / Assigned `DOCTOR` | List reports metadata |
| **Reports** | `GET /appointments/:apptId/reports/:reportId/download-url` | `PATIENT` (owner) / Assigned `DOCTOR` | Authorize & return 60s pre-signed S3 GET URL + audit log |
| **Prescriptions** | `POST /appointments/:apptId/prescriptions` | Assigned `DOCTOR` | Add prescription + notify patient (in-app + email) |
| **Prescriptions** | `GET /appointments/:apptId/prescriptions` | Owner / Assigned `DOCTOR` | View prescriptions |
| **Payments** | `POST /appointments/:apptId/payments/order` | `PATIENT` (owner) | Create Razorpay Test order |
| **Payments** | `POST /appointments/:apptId/payments/verify` | `PATIENT` (owner) | Verify Razorpay HMAC signature server-side (`PAID`) |
| **Payments** | `POST /appointments/:apptId/payments/fail` | `PATIENT` (owner) | Record failed payment state & notify |
| **Payments** | `POST /appointments/:apptId/payments/refund` | `ADMIN` | Execute Razorpay Test refund server-side (`REFUNDED`) + audit log |
| **Notifications** | `GET /notifications?cursor=&limit=` | Any authenticated | Caller's in-app notifications |
| **Notifications** | `PATCH /notifications/:notifId/read` | Owner | Mark notification read |
| **Admin** | `GET /admin/dashboard/charts?days=14` | `ADMIN` only (`403` else) | Daily appointment counts & status-wise counts |
| **Admin** | `GET /admin/audit-logs?actorId=&entityId=&date=&cursor=&limit=` | `ADMIN` only (`403` else) | Paginated DynamoDB audit trail |
| **Admin** | `POST /admin/doctors` | `ADMIN` only (`403` else) | Onboard doctor account + profile |
