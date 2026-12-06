# Increment 9B — Backend Admin Prerequisite & Next.js Web Integration Plan (`doctor-appointment-web`)

**Status:**
- **Stage W0 (Backend Admin APIs):** Completed & committed (`8b0787c`)
- **Stage W1 (Web Auth & Typed API Client + Turbopack Build Fix):** Completed & committed (`8a962f2`)
- **Stage W2 (Web Role-Based UI Integration):** Completed & committed (`da97063`)
- **Stage W3 (Real-Time WebSockets & Live Updates):** Completed & committed (`0a29e3b`)
- **Stage W4 (Web Vitest/RTL Component Suite & E2E):** Implemented locally (`vitest.config.ts`, `jsdom` setup, 9 RTL DOM component/integration tests across Auth, Notifications, Patient/Doctor/Admin Portals & Security) — Pending Review & Commit

**Repository:** `doctor-appointment-web` (`Next.js 16.5.0` App Router + `React 19.3.1` + `TypeScript ^5` + `Tailwind 4.3.3`)
**Execution Order:** Complete **W2 -> W3 -> W4** cleanly in `doctor-appointment-web` before starting Mobile (`M1 -> M4`).
**Constraints:** Do NOT install packages, modify source code, stage, commit, push, or deploy until approved. Keep Mobile untouched.

---

## 1. Repository Status & Scaffold Baseline

- **Branch:** `main` (`ahead 4` local commits: `62527c1`, `bfc213a`, `8b0787c`, `8a962f2`), clean working tree.
- **Root Scaffold Preserved:** Root `app/` (`app/layout.tsx`, `app/page.tsx`, `app/globals.css`), `lib/`, `features/`, `tests/web/`, matching `tsconfig.json` (`"@/*": ["./*"]`) and `next.config.ts` (`turbopackPluginRuntimeStrategy: "forceWorkerThreads"`, `cacheComponents: true`, `partialPrefetching: true`).
- **Completed W1 Foundation Reused Verbatim:**
  - `lib/config/env.ts` (`NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_WS_ENDPOINT`, zero secrets)
  - `lib/auth/session.ts` (`AuthSessionManager`, in-memory + `sessionStorage`, `sessionGeneration` logout race guard, single-flight refresh)
  - `lib/api/client.ts` (`createWebApiClient`, `ApiClientError`, single `401` refresh retry, `Idempotency-Key` support)
  - `features/auth/services/authApi.ts` & `features/auth/hooks/useAuth.tsx` (`AuthProvider` hydrating `/me` authoritatively)

---

## 2. Role Access Matrix & Route Map (Stage W2)

| Route Path (`app/`) | Unauthenticated | `PATIENT` | `DOCTOR` (Approved) | `DOCTOR` (`PENDING_APPROVAL` / `SUSPENDED`) | `ADMIN` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `/` | Redirect `/login` | Redirect `/patient/dashboard` | Redirect `/doctor/dashboard` | Dedicated Pending/Suspended notice (`Sign Out`) | Redirect `/admin/dashboard` |
| `/login`, `/register` | Allow | Redirect `/patient/dashboard` | Redirect `/doctor/dashboard` | Dedicated Pending/Suspended notice (`Sign Out`) | Redirect `/admin/dashboard` |
| `/patient/dashboard`, `/patient/doctors`, `/patient/appointments`, `/patient/appointments/[apptId]`, `/patient/prescriptions` | Redirect `/login` | **Allow** | **403 Access Denied** | **403 / Pending Approval State** | **403 Access Denied** |
| `/doctor/dashboard`, `/doctor/slots`, `/doctor/appointments`, `/doctor/appointments/[apptId]`, `/doctor/prescriptions` | Redirect `/login` | **403 Access Denied** | **Allow** | **403 / Pending Approval State** | **403 Access Denied** |
| `/admin/dashboard`, `/admin/doctors`, `/admin/appointments`, `/admin/payments`, `/admin/audit-logs` | Redirect `/login` | **403 Access Denied** | **403 Access Denied** | **403 Access Denied** | **Allow** *(No report downloads or clinical Rx content)* |
| `/notifications` | Redirect `/login` | **Allow** *(Own only)* | **Allow** *(Own only)* | Signed out / `403` from backend | **Allow** *(Own only)* |

> **Security Rule:** `RoleGuard` uses strictly `profile.role` and `profile.approvalStatus` returned by `GET /me` (`useAuth()`). Before `GET /me` resolves (`status === "loading"`), protected routes render a neutral skeleton and trigger **zero** protected domain API fetches.

---

## 3. Verified Backend API Mapping (Zero Unverified Endpoints)

| Role Scope | Feature Area | Exact Backend Route(s) & Notes |
| :--- | :--- | :--- |
| **All Auth** | Registration / OTP Login / Logout | `POST /auth/register` (`{ name, email }` strictly — `PATIENT` only), `POST /auth/register/confirm`, `POST /auth/register/resend`, `POST /auth/otp/request`, `POST /auth/otp/verify`, `POST /auth/refresh`, `GET /me`. **Pending vs. Suspended Doctors Contract:** Unauthenticated `POST /auth/otp/request` cannot distinguish `PENDING_APPROVAL` from `SUSPENDED` doctors (returns uniform `200 OK` without sending an OTP to preserve anti-enumeration). Authenticated `GET /me` and post-challenge `POST /auth/otp/verify` return `403 FORBIDDEN` with `error.details`: `{ reason: "ACCOUNT_SUSPENDED", approvalStatus: "SUSPENDED" }` or `{ reason: "DOCTOR_PENDING_APPROVAL", approvalStatus: "PENDING_APPROVAL" }`. |
| **All Auth** | Notifications UI (W2 REST layer) | `GET /notifications?cursor=&limit=&unreadOnly=&category=`, `GET /notifications/unread-count`, `PATCH /notifications/:notifId/read` (`Idempotency-Key`), `PATCH /notifications/:notifId/unread` (`Idempotency-Key`), `POST /notifications/read-all` (`hasMore` continuation loop). *(WebSocket ticket + reconnect/polling loop deferred to Stage W3.)* |
| **Patient** | Browse Doctors & Book Slots | `GET /doctors?q=&specialty=&cursor=&limit=`, `GET /doctors/:doctorId/slots?date=YYYY-MM-DD`, `POST /appointments` (`{ doctorId, date, startTime, reason }` + `Idempotency-Key`, returns `PENDING` — never falsely shown as `CONFIRMED`). |
| **Patient** | Appointments, Cancel & Prescriptions | `GET /appointments?status=&q=&from=&to=&cursor=&limit=` (handles `pageBudgetExhausted` + `hasMore`), `GET /appointments/:apptId`, `PATCH /appointments/:apptId/status` (`{ status: "CANCELLED", reason? }`), `DELETE /appointments/:apptId` (`PENDING` only), `GET /prescriptions`, `GET /appointments/:apptId/prescriptions`, `GET /appointments/:apptId/prescriptions/:rxId/versions`. |
| **Patient** | Medical Reports (Private S3 Flow) | Validate PDF/JPG/PNG + `<= 5 MB` on client -> `POST /appointments/:apptId/reports/upload-url` -> direct `PUT` to pre-signed S3 `uploadUrl` with server `requiredHeaders` (no Bearer header!) -> `POST /appointments/:apptId/reports/:reportId/confirm` -> `GET /appointments/:apptId/reports?status=CONFIRMED` -> `GET /appointments/:apptId/reports/:reportId/download-url`. |
| **Patient** | Payments & Razorpay Test Checkout | `GET /appointments/:apptId/payments`, `POST /appointments/:apptId/payments/order` (`{}` + `Idempotency-Key`, returns `checkout: { keyId, orderId, amountPaise, currency, receipt }`) -> load `https://checkout.razorpay.com/v1/checkout.js` with `checkout` -> on handler: `POST /appointments/:apptId/payments/verify`; on `payment.failed`: `POST /appointments/:apptId/payments/fail` (`Idempotency-Key`). Never trust client callback alone without backend verify returning `PAID`. |
| **Doctor** | Schedule Slots | `GET /doctors/:doctorId/slots?date=` (with `profile.doctorId`), `POST /doctor/slots` (`{ date, startTime, endTime }`, `08:00–20:00` IST, `15–120m` in `15m` steps), `DELETE /doctor/slots/:date/:startTime` (`409` if booked). |
| **Doctor** | Assigned Appointments & Reports | `GET /appointments`, `GET /appointments/:apptId`, `PATCH /appointments/:apptId/status` (`PENDING -> CONFIRMED/REJECTED`, `CONFIRMED -> COMPLETED` + `reason?`), `GET /appointments/:apptId/reports?status=CONFIRMED`, `GET /appointments/:apptId/reports/:reportId/download-url`. |
| **Doctor** | Prescriptions CRUD & Amendments | `POST /appointments/:apptId/prescriptions` (`CONFIRMED` appt only, `Idempotency-Key`), `POST /appointments/:apptId/prescriptions/:prescriptionId/amend` (`expectedVersion` CAS + `amendmentReason` + `Idempotency-Key`), `GET /appointments/:apptId/prescriptions`, `GET /appointments/:apptId/prescriptions/:rxId/versions`, `GET /prescriptions`. |
| **Admin** | Dashboard Charts & Audit Logs | `GET /admin/dashboard/charts?days=14` (`dailyCounts`, `upcomingDailyCounts`, `statusCounts` in `Asia/Kolkata`), `GET /admin/audit-logs?date=&actorId=&entityId=&limit=&cursor=`. |
| **Admin** | Doctor Management & Approvals | `POST /admin/doctors` (`{ name, email, specialty, qualifications, experienceYears, consultationFeeInr }`), `GET /admin/doctors?status=&q=&specialty=&cursor=&limit=`, `PATCH /admin/doctors/:doctorId/approval` (`APPROVED` / `SUSPENDED` + `reason?`), `POST /admin/doctors/reconcile-sync`. |
| **Admin** | Appointments, Payments & Refunds | `GET /appointments`, `GET /appointments/:apptId`, `PATCH /appointments/:apptId/status` (`CANCELLED` override), `GET /admin/payments?status=&kind=&from=&to=&cursor=&limit=`, `GET /appointments/:apptId/payments`, `POST /appointments/:apptId/payments/refund` (`reason`, optional `amountPaise`, `Idempotency-Key`), `POST /appointments/:apptId/payments/refund/:refundId/reconcile`. |
| **Admin Privacy** | Restricted Clinical Views | Admin never invokes `/download-url` (`403`) and never queries `/prescriptions` global (`403`); if inspecting an appointment detail (`/appointments/:apptId`), displays sanitized appointment, payment/refund controls, and sanitized metadata counts without raw file downloads or clinical Rx content. |

---

## 4. Identified Gaps & Design Notes (No Backend Changes Needed)

1. **Notifications UI in W2 vs Real-Time WebSocket in W3:** Stage W2 implements the shared Notification service + `<NotificationBell />` / `<NotificationDrawer />` / `/notifications` page backed by W2 REST endpoints (`GET /notifications/unread-count`, `GET /notifications`, `PATCH /read`, `PATCH /unread`, `POST /read-all`) with explicit manual Refresh controls. Stage W3 swaps in `wsClient.ts`, live push updates, and 25s visibility-aware fallback cleanly into the same context without rewriting UI components.
2. **Doctor Onboarding & Pending/Suspended Auth Boundary:** Backend has no public Doctor self-registration (`POST /auth/register` creates `PATIENT` accounts only); Doctors are onboarded by `ADMIN` via `/admin/doctors`. Because `POST /auth/otp/request` enforces anti-enumeration, **unauthenticated login requests cannot distinguish `PENDING_APPROVAL` vs. `SUSPENDED` doctors** (and no OTP is issued). Where authenticated `GET /me` or `POST /auth/otp/verify` returns `403`, UI reads authoritative `error.details.reason` / `error.details.approvalStatus` (`ACCOUNT_SUSPENDED` vs. `DOCTOR_PENDING_APPROVAL`) to render the matching status card without assuming client state.
3. **Razorpay Test Checkout Script:** Loaded only on demand in Browser Test Mode Checkout (`https://checkout.razorpay.com/v1/checkout.js`) using server-minted `orderId` + public `keyId`; never relies on client-side success without `POST /payments/verify`, and never includes mock checkout shortcuts.
4. **Pagination Search Budget Edge Case:** When filtering `/appointments` (`?q=`, `?from=`, `?to=`) or `/admin/payments`, DynamoDB may exhaust its per-request `maxPages` budget returning `{ items: [], hasMore: true, pageBudgetExhausted: true, nextCursor }`. All paginated tables/lists must show a **"Continue searching"** action whenever `hasMore && nextCursor`, even if `items.length === 0`.
5. **Dependencies:** **Zero new npm dependencies required in Stage W2** (pure Tailwind v4 + React 19 + inline accessible SVG charts for `/admin/dashboard` to preserve `< 2s` load & `> 85` Lighthouse targets; Vitest/RTL testing deps remain scheduled for W4).

---

## 5. Planned Stage W2 File-Level Changes (`doctor-appointment-web`)

### Step W2.1 — Shared UI Primitives, Navigation Shell, Role Guards & Shared Types
- `lib/types/api.ts` — extend DTO types for `DoctorProfileView`, `DoctorSlotView`, `AppointmentView`, `SanitizedReportView`, `PrescriptionView`, `PrescriptionVersionView`, `PaymentOrderView`, `PaymentAttemptView`, `RefundView`, `AdminChartResponse`.
- `components/ui/StatusBadge.tsx`, `components/ui/DataState.tsx` (Loading/Empty/Error+Retry states), `components/ui/PaginationControls.tsx` (`nextCursor` + `pageBudgetExhausted` support).
- `components/layout/RoleGuard.tsx` & `components/layout/AppShell.tsx` (responsive mobile drawer + desktop sidebar navigation tailored to `PATIENT`, `DOCTOR`, or `ADMIN`).
- `features/notifications/services/notificationsApi.ts`, `features/notifications/hooks/useNotifications.tsx` (REST-backed for W2, W3-ready), `components/notifications/NotificationBell.tsx`, `components/notifications/NotificationDrawer.tsx`.
- Update `app/layout.tsx` & `app/page.tsx` (wire `AuthProvider` + `NotificationProvider`, role redirect landing).

### Step W2.2 — Auth Screens (`(auth)` Route Group Preserving Root `app/`)
- `features/auth/components/LoginOtpForm.tsx` — email OTP request, 60s resend cooldown countdown, 6-digit OTP verify, explicit Pending Approval / Suspended notice on `403`.
- `features/auth/components/RegisterOtpForm.tsx` — Patient sign-up (`{ name, email }`), 6-digit email confirm code, resend cooldown, clinician onboarding info note.
- `app/(auth)/login/page.tsx`, `app/(auth)/register/page.tsx` (`"use client"` + `<Suspense>` compatible with `cacheComponents: true`).

### Step W2.3 — Patient Portal (`app/patient/*` + `features/doctors`, `appointments`, `reports`, `prescriptions`, `payments`)
- Typed API services: `features/doctors/services/doctorsApi.ts`, `features/appointments/services/appointmentsApi.ts`, `features/reports/services/reportsApi.ts` (including raw S3 PUT upload helper), `features/prescriptions/services/prescriptionsApi.ts`, `features/payments/services/paymentsApi.ts` (plus on-demand Razorpay script loader).
- Components & pages:
  - `app/patient/dashboard/page.tsx` — upcoming appointments, unread count summary, quick navigation.
  - `app/patient/doctors/page.tsx` — approved doctors search/specialty filter + IST date slot browser + idempotent appointment booking modal/panel (`POST /appointments`).
  - `app/patient/appointments/page.tsx` & `app/patient/appointments/[apptId]/page.tsx` — paginated/filtered appointments, cancel pending/upcoming action, PDF/JPG/PNG (`<= 5 MB`) report uploader + list + short-lived download opener, prescription viewer + version history, and Razorpay Test Mode payment status/history + Pay CTA + verify/fail handling.
  - `app/patient/prescriptions/page.tsx` — global patient prescription history (`GET /prescriptions`).

### Step W2.4 — Doctor Portal (`app/doctor/*`)
- `app/doctor/dashboard/page.tsx` — pending/confirmed appointment queue + unread summary + approval status guard.
- `app/doctor/slots/page.tsx` — IST date slot creator (`08:00–20:00`, `15–120m` steps) + delete unbooked slots (`409` feedback).
- `app/doctor/appointments/page.tsx` & `app/doctor/appointments/[apptId]/page.tsx` — assigned appointments list, Confirm / Reject (`PENDING`) & Complete (`CONFIRMED`) actions, assigned-patient report listing + secure download, and Prescription create (`v1`, `Idempotency-Key`) + immutable Amend (`vN+1`, `expectedVersion` CAS + `amendmentReason`).
- `app/doctor/prescriptions/page.tsx` — doctor issued prescription history (`GET /prescriptions`).

### Step W2.5 — Admin Portal (`app/admin/*` + `features/admin/*`) & Notifications Center Page
- `features/admin/services/adminApi.ts` — typed wrappers for `/admin/dashboard/charts`, `/admin/audit-logs`, `/admin/doctors*`, `/admin/payments`, `/appointments/:id/payments/refund*`.
- `features/admin/components/AdminCharts.tsx` — responsive, accessible inline SVG bar charts for **Daily Booked Counts** (trailing + upcoming toggle) and **Status-Wise Appointment Distribution**.
- `app/admin/dashboard/page.tsx` — `AdminCharts`, key status totals (`days=7|14|30` selector).
- `app/admin/doctors/page.tsx` — doctor onboarding form (`POST /admin/doctors`), doctor filter list (`PENDING_APPROVAL`, `APPROVED`, `SUSPENDED`), Approve/Suspend controls, Cognito reconciliation trigger.
- `app/admin/appointments/page.tsx` — paginated global/status appointment CRUD (`status`, `q`, `from`, `to`), cancel action, metadata/payment inspection (strictly zero clinical Rx bodies & zero report download buttons).
- `app/admin/payments/page.tsx` — global payments/refunds table (`GET /admin/payments`), partial/full refund modal (`Idempotency-Key`) + refund reconcile CTA.
- `app/admin/audit-logs/page.tsx` — mutually exclusive filter selector (`date` / `actorId` / `entityId`) + cursor pagination + redacted `before`/`after` inspector.
- `app/notifications/page.tsx` — shared notification center (unread filter, category filter, read/unread toggle, mark all read with `hasMore` loop, cursor pagination).

---

## 6. Stage W2 Verification & Test Plan

- **Unit & Logic Tests (`tests/web/w2ServicesAndGuards.test.ts` — runnable in W2 with `node:test` + `tsx` without installing new packages):**
  1. Role guard evaluator rules: unauthenticated -> login redirect; `PATIENT` blocked from `/doctor/*` & `/admin/*`; `DOCTOR` (`PENDING_APPROVAL` / `SUSPENDED`) blocked from clinical portal; `DOCTOR` (`APPROVED`) blocked from `/patient/*` & `/admin/*`; `ADMIN` blocked from clinical downloads/routes.
  2. Client validation helpers: report upload mime/extension/5MB limits (strict rejection of `.exe`/`.svg`/`> 5MB`), IST slot validation helpers (`08:00–20:00`, 15m increments), mutual-exclusion check for audit filter inputs (`date` vs `actorId` vs `entityId`), `pageBudgetExhausted` pagination continuation state.
  3. Typed service wrappers across Patient/Doctor/Admin endpoints: exact payload fields, `Idempotency-Key` header attachment on `bookAppointment`, `createPrescription`, `amendPrescription`, `createPaymentOrder`, `recordPaymentFailure`, `initiateRefund`, `markRead`, `markUnread`, direct S3 PUT without `Authorization: Bearer`, and zero clinical/secret leakage.
  4. Notification `read-all` multi-batch loop (`hasMore: true -> false`).
- **Build & Static Checks:**
  - `npx tsc --noEmit` (root Next.js strict TypeScript)
  - `npm run lint` (ESLint)
  - `npm run build` (Next.js `16.5.0` Turbopack production build)
  - `npm --prefix backend run test` (ensure backend stays green)
- *(React component DOM rendering tests under `@testing-library/react` + `jsdom` remain scheduled in Stage W4 once test devDependencies are installed upon approval.)*
