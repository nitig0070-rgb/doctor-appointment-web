# Phase 1 — Security, Uploads, Real-Time & Local-vs-AWS Development Plan

## 1. File Upload Architecture (Reconciling COE Multer Note vs. Private S3 Pre-Signed URLs)

- **Conflict:** COE notes mention Multer for file uploads, while the assignment PDF mandates **AWS Lambda (no EC2)**, **Private S3 bucket**, and **Pre-signed URLs only** (PDF/JPG/PNG, max 5 MB).
- **Recommended Solution (2-Step Direct Pre-Signed Upload + `HeadObject` Verification):**
  1. Client sends metadata (`fileName`, `contentType`, `sizeBytes`) to `POST /appointments/:apptId/reports/presign-upload`.
  2. Lambda verifies Cognito JWT, appointment ownership, allowed MIME/extension (`application/pdf`, `image/jpeg`, `image/png`), and `sizeBytes <= 5 * 1024 * 1024`, then issues a 60-second pre-signed S3 `PutObject` URL bound to exact `ContentType` and `ContentLength`.
  3. Client uploads bytes directly to private S3 (never touching Lambda memory or API Gateway payload limits).
  4. Client calls `POST /appointments/:apptId/reports/confirm`; Lambda executes S3 `HeadObject` to verify actual stored size & MIME type before persisting metadata in DynamoDB and writing an audit log.
- **Why this satisfies both:** Preserves strict private S3 + pre-signed URL security without Multer/Express in Lambda, while performing full server-side verification.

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
