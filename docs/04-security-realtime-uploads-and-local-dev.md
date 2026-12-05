# Phase 1 — Security, Uploads, Real-Time & Local-vs-AWS Development Plan

## 1. File Upload Architecture (Reconciling COE Multer Note vs. Private S3 Pre-Signed URLs)

- **Conflict:** COE notes mention Multer for file uploads, while the assignment PDF mandates **AWS Lambda (no EC2)**, **Private S3 bucket**, and **Pre-signed URLs only** (PDF/JPG/PNG, max 5 MB).
- **Recommended Solution (Staging-to-Immutable Pre-Signed Upload + Atomic Confirmation + Scheduled Cleanup):**
  1. **Presign (`POST /appointments/:apptId/reports/presign-upload` — Owner `PATIENT` only):**
     - Validates filename, extension, MIME type (`application/pdf`, `image/jpeg`, `image/png`), and declared `sizeBytes <= 5 * 1024 * 1024`.
     - Stores sanitized original filename in DynamoDB metadata only; generates server-controlled S3 keys (`staging/reports/<apptId>/<reportId>.<ext>` -> promoted on confirmation to immutable `validated/reports/<apptId>/<reportId>.<ext>`).
     - Atomically creates DynamoDB `REPORT#<reportId>` (`status: "PENDING_UPLOAD"`, `uploadExpiresAt = now + 600s`) and a bounded `REPORT_CLEANUP#PENDING` expiry task via `TransactWriteItems`.
     - Issues a 60-second pre-signed S3 `PutObject` URL signed with `ContentType`, `ContentLength`, `ServerSideEncryption: "AES256"`, and **`If-None-Match: "*"`** so the staging object cannot be overwritten via URL reuse.
  2. **Direct Client PUT:** Client uploads directly to private S3 `staging/...` with the required signed headers (`If-None-Match: *`, `Content-Type`, `Content-Length`).
  3. **Idempotent, Race-Safe Confirm (`POST /appointments/:apptId/reports/confirm` — Owner `PATIENT` only):**
     - If already `CONFIRMED`, returns deterministic `200 OK` (`alreadyConfirmed: true`) without re-validating or emitting duplicate audit logs.
     - Otherwise acquires an atomic DynamoDB lease (`PENDING_UPLOAD -> CONFIRMING`, checking `#exp > :nowEpoch`) so concurrent confirmations cannot race.
     - Verifies object exists via S3 `HeadObject` (if missing, releases lease back to `PENDING_UPLOAD` and returns `404`), checks actual `ContentLength` (`1..5 MB`), and inspects actual file header bytes (`Range: "bytes=0-15"`) against **PDF (`%PDF-`), JPEG (`FF D8 FF`), PNG (`89 50 4E 47`)** magic bytes.
     - On invalid magic bytes or size mismatch: attempts `DeleteObject(stagingKey)` (enqueuing `REPORT_CLEANUP#PENDING` on failure), marks `CONFIRMING -> REJECTED_CONTENT`, writes security audit event, and returns `415`/`413`.
     - On valid object: promotes `stagingKey -> validated/...` (`CopyObject` with `CopySourceIfMatch: stagingETag` and `IfNoneMatch: "*"`), deletes `stagingKey` (or enqueues cleanup retry if delete fails), updates DynamoDB `CONFIRMING -> CONFIRMED` (`finalKey`, `validatedETag`) and marks the cleanup expiry task `RESOLVED`, and writes a single `REPORT_UPLOADED` audit record.
  4. **Authorized Download (`GET /appointments/:apptId/reports/:reportId/download-url`):**
     - Strictly authorizes **owner `PATIENT`** or **assigned `APPROVED` `DOCTOR`**; **`ADMIN` is explicitly blocked (`403 FORBIDDEN`)** per approved privacy rules.
     - Requires `status === "CONFIRMED"` and issues a 60-second pre-signed `GetObject` URL against the **immutable `validated/` key** with `ResponseContentDisposition: attachment; filename="<safeFileName>"` and `ResponseContentType: report.contentType`.
     - Never exposes pre-signed URLs, bucket names, internal S3 keys, or file bytes in API errors or DynamoDB audit logs.
  5. **Abandoned & Orphan Cleanup (Scheduled EventBridge Lambda):**
     - Runs periodically in bounded batches (max 50 tasks), scoped via IAM `s3:DeleteObject` **strictly to `staging/*`** (never able to delete `validated/*` confirmed medical reports), idempotently retrying failed staging deletions and expiring abandoned `PENDING_UPLOAD` records (`PENDING_UPLOAD -> EXPIRED`) without touching `CONFIRMED` reports.
- **Why this satisfies both:** Preserves strict private S3 + pre-signed URL security without Multer/Express in Lambda, prevents URL reuse/overwrite races, and enforces full server-side byte-level verification.

---

## 2. Real-Time Mechanism (WebSocket + Polling Fallback)

- **Recommended Architecture:**
  - **Primary:** Amazon API Gateway WebSocket API (`$connect`, `$disconnect`, `$default`) storing `WS#<connectionId>` in DynamoDB (with TTL). When an appointment status or payment changes, Lambda pushes an event (`appointment.status_changed`, `payment.updated`, `notification.created`) to the affected `patientId` and `doctorId` connections via `ApiGatewayManagementApiClient`.
  - **Fallback:** Visibility-aware smart polling (e.g., every 20–30s when WebSocket is disconnected/offline-recovering) so both Web and Mobile remain resilient on unstable mobile networks.

---

## 3. Security & Abuse-Prevention Controls

1. **JWT & RBAC:** Cognito JWT signature/issuer/audience/expiry verified on every Lambda call; role read strictly from verified JWT claims (`cognito:groups`), never from client request bodies.
2. **Input Validation & SQLi / XSS Protection:**
   - `zod` strict schemas validate all routes (rejecting unknown fields, malformed IDs, negative/huge pagination limits).
   - DynamoDB `DocumentClient` uses parameterized `ExpressionAttributeValues` exclusively (no SQL engine, zero raw query string concatenation).
   - Text inputs reject/neutralize XSS patterns (`<script`, `onerror=`, `javascript:`); Web never uses `dangerouslySetInnerHTML`.
   - Security test suite explicitly asserts `400/403` safe rejection on SQLi-style (`' OR 1=1 --`), XSS-style (`<script>alert(1)</script>`), oversized upload (`> 5 MB`), unsupported MIME (`.exe`), and non-admin `/admin/*` access attempts.
3. **Rate Limiting:** API Gateway throttling + DynamoDB per-IP/per-user sliding-minute counters (`RATELIMIT#...`) on OTP, upload pre-sign, and payment routes returning `429`.
4. **Private Storage & Zero PII Logs:** S3 `BlockPublicAcls` / `BlockPublicPolicy` enabled; pre-signed URLs expire in 60s and are never logged; secrets never committed or placed in `NEXT_PUBLIC_*` / `EXPO_PUBLIC_*`.

---

## 4. Local vs. External Account Execution Matrix (Current Status)

Because AWS, Razorpay Test Mode, and Expo/EAS accounts are **not yet configured**, Phase 2–4 work is cleanly split between what can be **implemented and verified locally now** versus what **requires live credentials later**:

| Workstream | Can Build & Verify Locally Now? | Requires Live External Accounts Later |
| :--- | :--- | :--- |
| **SAM IaC (`/infra/sam_template_prod.json`)** | Yes — author complete JSON template, parameters, IAM least-privilege policies, DynamoDB table, S3 private bucket, Cognito pool & triggers. | `sam deploy` + live AWS resource creation (`aws` + `sam` CLI + AWS account). |
| **Backend Lambda APIs (`/backend`)** | Yes — full TypeScript handlers, Zod schemas, DynamoDB DAO, RBAC, audit logging, rate limiter, Postman collection, and **>= 70% (target 100%) Jest/Vitest unit + integration + security tests** using mocked AWS SDK / DynamoDB Local. | Live Cognito Email OTP via AWS SES, live S3 pre-signed URL upload test, live API Gateway WebSocket test. |
| **Payments (`Razorpay Test Mode`)** | Yes — order/verify/fail/refund services, HMAC-SHA256 signature verification logic, and unit tests with deterministic Razorpay test payloads. | Live Razorpay Test Mode checkout popup & sandbox refund API verification (`KEY_ID` + `KEY_SECRET`). |
| **Web App (`doctor-appointment-web`)** | Yes — Next.js App Router UI (Patient, Doctor, Admin charts), responsive layout, lint, typecheck, production `next build`, unit/component tests, and Lighthouse check against local build/mock API. | Live Cognito/API Gateway env vars + deployment to Vercel or AWS Amplify. |
| **Mobile App (`doctor-appointment-mobile`)** | Yes — Expo Router screens, `expo-sqlite` offline cache & `sync_queue`, NetInfo reconnect sync, unit/repository tests, `expo lint`, `tsc --noEmit`. | Expo/EAS account for cloud Android APK build (`eas build -p android --profile preview`) & live AWS endpoint testing on device. |
