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
| **Doctor Slot** | `DOCTOR#<doctorId>` | `SLOT#<YYYY-MM-DD>#<HH:MM>` | `SLOTS#<YYYY-MM-DD>` | `DOCTOR#<doctorId>#<HH:MM>` | — | — |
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

## 2. Cognito Email + OTP Authentication Flow

Both Web and Mobile use the same Cognito User Pool with **Passwordless Custom Authentication (`CUSTOM_AUTH`)**:
1. **Registration (`POST /auth/register`):** Validates `name` & `email`, creates Cognito user (`PATIENT` group), saves `USER#<sub >` profile in DynamoDB, triggers OTP challenge.
2. **Request OTP (`POST /auth/otp/request`):** Enforces DynamoDB rate limit & 60s resend cooldown, calls Cognito `InitiateAuth` (`CUSTOM_AUTH`).
   - `DefineAuthChallenge` -> issues `CUSTOM_CHALLENGE`.
   - `CreateAuthChallenge` -> generates CSPRNG 6-digit OTP (`crypto.randomInt`), stores HMAC-SHA256 hash + 5-min expiry + attempt counter in private challenge metadata, sends email via AWS SES (never returns OTP in response or logs).
3. **Verify OTP (`POST /auth/otp/verify`):** Calls Cognito `RespondToAuthChallenge` (`VerifyAuthChallengeResponse` validates hashed OTP, expiry, max 3 attempts) and returns Cognito `AccessToken`, `IdToken`, `RefreshToken`, and user profile/role.
4. **Local Development Mode (Before AWS Account Setup):**
   - Local unit/integration tests use mocked Cognito/SES adapters behind an explicit `AuthProvider` interface — **clearly labeled test/local-mock only**, never shipped as a fake production login bypass.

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
| **Auth** | `POST /auth/register` | Public (rate-limited) | Register `PATIENT` and send Email OTP |
| **Auth** | `POST /auth/otp/request` | Public (rate-limited) | Initiate login OTP challenge |
| **Auth** | `POST /auth/otp/verify` | Public (rate-limited) | Verify OTP, return Cognito tokens + profile |
| **Auth** | `POST /auth/refresh` | Refresh token | Refresh session tokens |
| **Auth** | `GET /me` | Any authenticated | Return verified user profile & role |
| **Doctors** | `GET /doctors?q=&specialty=&cursor=&limit=` | Any authenticated | Paginated search/filter of doctors |
| **Doctors** | `GET /doctors/:doctorId/slots?date=` | Any authenticated | Available appointment slots for a date |
| **Doctors** | `POST /doctor/slots` | `DOCTOR` (own) / `ADMIN` | Create or update availability slots |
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
