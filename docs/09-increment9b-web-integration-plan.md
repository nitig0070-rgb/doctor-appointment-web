# Increment 9B — Backend Admin Prerequisite & Next.js Web Integration Plan (`doctor-appointment-web`)

**Status:** Revised Plan (Post-Review) — Awaiting Approval Before Implementation  
**Repository:** `doctor-appointment-web` (`Next.js 16.5.0` App Router + `React 19.3.1` + `TypeScript ^5` + `Tailwind 4.3.3`)  
**Execution Order:** Run **Stage W0 -> W1 -> W2 -> W3 -> W4** first, then proceed to Mobile (`M1 -> M4`).  
**Constraint:** Do NOT install packages, modify source code, stage files, commit, push, or deploy until approved.

---

## 1. Repository & Contract Audit (Verified Against Source)

### Web Scaffold Decision (Confirmed)
- Keep the existing **root `app/`** App Router layout (`app/layout.tsx`, `app/page.tsx`, `app/globals.css`) alongside root `lib/`, `features/`, `components/`, and `tests/web/`.
- Matches `tsconfig.json` (`"@/*": ["./*"]`, `exclude: ["node_modules", "backend", "tests/backend"]`) and `eslint.config.mjs`.
- `next.config.ts` enables `cacheComponents: true`, `partialPrefetching: true`, and `@tailwindcss/turbopack`: all interactive auth/session/realtime components must live in `"use client"` boundaries wrapped cleanly in `<Suspense>` where `useSearchParams()` or browser storage is accessed.

### Verified Backend API Contracts (`backend/src/`)

| Domain | Endpoint & Method | Required Auth / Headers | Verified Request Body / Query (`.strict()` where noted) | Verified Response Shape (`2xx`) |
| :--- | :--- | :--- | :--- | :--- |
| **Auth** | `POST /auth/register` | Public | `{ name, email }` *(strict; no `role`)* | `201`: `{ status: "CONFIRMATION_REQUIRED", email, message }` |
| **Auth** | `POST /auth/register/confirm` | Public | `{ email, code }` *(6-digit code)* | `200`: `{ confirmed: true, role: "PATIENT", nextStep: "LOGIN_WITH_OTP" }` |
| **Auth** | `POST /auth/register/resend` | Public | `{ email }` | `200`: `{ cooldownSeconds, message }` |
| **Auth** | `POST /auth/otp/request` | Public | `{ email }` | `200`: `{ challengeId, expiresInSeconds: 300, cooldownSeconds: 60, message }` |
| **Auth** | `POST /auth/otp/verify` | Public | `{ challengeId, email, otp }` *(strict)* | `200`: `{ accessToken, idToken, refreshToken, expiresIn, user }` |
| **Auth** | `POST /auth/refresh` | Public | `{ refreshToken }` *(strict)* | `200`: `{ accessToken, idToken, expiresIn }` *(retain previous `refreshToken`)* |
| **Auth** | `GET /me` | Bearer | — | `200`: `{ userId, email, name, role, emailVerified, approvalStatus, doctorId? }` |
| **Doctors** | `GET /doctors` | Bearer | `?q=&specialty=&cursor=&limit=1..50` | `200`: `{ items: DoctorProfileRecord[], nextCursor? }` |
| **Doctors** | `GET /doctors/:doctorId/slots` | Bearer | `?date=YYYY-MM-DD` *(required)* | `200`: `{ doctorId, date, timezone, slots: DoctorSlotRecord[] }` |
| **Doctors** | `POST /doctor/slots` | `DOCTOR` (Approved) | `{ doctorId?, date, startTime, endTime }` | `201`: `DoctorSlotRecord` |
| **Doctors** | `DELETE /doctor/slots/:date/:startTime` | `DOCTOR` (Approved) | — | `200`: `{ deleted: true, slotId }` |
| **Appointments** | `GET /appointments` | Role-scoped Bearer | `?status=&q=&from=&to=&cursor=&limit=1..50` | `200`: `{ items, nextCursor?, hasMore, pageBudgetExhausted }` |
| **Appointments** | `POST /appointments` | `PATIENT` + optional `Idempotency-Key` | `{ doctorId, date, startTime, reason }` *(strict)* | `201`: `{ appointment, replayed }` |
| **Appointments** | `GET /appointments/:apptId` | Owner / Assigned / `ADMIN` | — | `200`: `AppointmentRecord` |
| **Appointments** | `PATCH /appointments/:apptId/status` | Role state machine | `{ status, reason? }` *(strict)* | `200`: `AppointmentRecord` |
| **Appointments** | `DELETE /appointments/:apptId` | Owner (`PENDING`) / `ADMIN` | — | `200`: `AppointmentRecord` |
| **Reports** | `POST /appointments/:apptId/reports/upload-url` | `PATIENT` (Owner) | `{ fileName, contentType, sizeBytes <= 5MB }` | `201`: pre-signed upload payload (`reportId`, `uploadUrl`, ...) |
| **Reports** | `POST /appointments/:apptId/reports/:reportId/confirm` | `PATIENT` (Owner) | — | `200`: confirmed report payload |
| **Reports** | `GET /appointments/:apptId/reports` | Owner / Assigned / `ADMIN` (metadata) | `?status=&limit=1..50&cursor=` | `200`: `{ items: SanitizedReportView[], nextCursor? }` |
| **Reports** | `GET /appointments/:apptId/reports/:reportId/download-url` | Owner / Assigned (**`ADMIN` blocked `403`**) | — | `200`: short-lived download URL payload |
| **Prescriptions** | `GET /appointments/:apptId/prescriptions` | Owner / Assigned / `ADMIN` (metadata only) | `?limit=1..50&cursor=` | `200`: `{ items, nextCursor? }` |
| **Prescriptions** | `GET /prescriptions` | `PATIENT` / `DOCTOR` (**`ADMIN` `403`**) | `?from=&to=&q=&limit=1..50&cursor=` | `200`: `{ items: PrescriptionView[], nextCursor? }` |
| **Payments** | `GET /appointments/:apptId/payments` | Owner / Assigned / `ADMIN` | `?limit=&cursor=` | `200`: `{ order, attempts, refunds, nextCursor?, hasMore }` |
| **Admin** | `POST/GET /admin/doctors`, `PATCH /admin/doctors/:doctorId/approval`, `GET /admin/payments` | `ADMIN` only (`403` else) | Pagination / approval inputs | `200`/`201` |
| **Admin (Stage W0 New)** | `GET /admin/dashboard/charts?days=14` | `ADMIN` only (`403` else) | `?days=1..90` *(default `14`, IST clinic window)* | `200`: `{ timezone: "Asia/Kolkata", days, dailyCounts: Array<{ date, bookedCount }>, statusCounts: Record<AppointmentStatus, number>, totalBookedInRange, serverTime }` |
| **Admin (Stage W0 New)** | `GET /admin/audit-logs` | `ADMIN` only (`403` else) | `?date=YYYY-MM-DD&actorId=&entityId=&limit=1..50&cursor=` | `200`: `{ items: AuditRecord[], nextCursor? }` |
| **Notifications** | `POST /realtime/ws-ticket` | Bearer (`DOCTOR` approved) | `{}` *(strict empty body)* | `200`: `{ ticket, expiresInSeconds: 30, wsEndpoint }` |
| **Notifications** | `GET /notifications` | Bearer (caller own) | `?limit=1..50&cursor=&unreadOnly=&category=&since=` | `200`: `{ items, unreadCount, nextCursor?, hasMore, pageBudgetExhausted, serverTime }` |
| **Notifications** | `GET /notifications/unread-count` | Bearer (caller own) | — | `200`: `{ unreadCount, lastNotificationAt?, serverTime }` |
| **Notifications** | `PATCH /notifications/:notifId/read` & `/unread` | Bearer + optional `Idempotency-Key` | `{}` *(strict empty body)* | `200`: `{ notification, unreadCount, alreadyInState, replayed }` |
| **Notifications** | `POST /notifications/read-all` | Bearer (caller own) | `{}` *(strict empty body)* | `200`: `{ updatedCount, unreadCount, hasMore }` |

---

## 2. Package Plan & Compatibility (Stage W4 Install Upon Approval)

Root `package.json` currently has `next: 16.5.0`, `react: 19.3.1`, `react-dom: 19.3.1`. Testing **React 19 + Next.js 16** requires `@testing-library/react@^16.0.0` (React 19 peer compatibility):

- **Exact Web Test DevDependencies Command (Install Only After Approval):**
  ```bash
  npm install -D vitest@^3.2.4 @vitejs/plugin-react jsdom @testing-library/react@^16.0.0 @testing-library/dom @testing-library/jest-dom vite-tsconfig-paths
  ```
- **Runtime Web Dependencies:** Zero new production npm dependencies required (`fetch`, `WebSocket`, `AbortController`, Tailwind v4, and React 19 built-ins handle OTP auth, REST API, WebSocket client, and Notification UI cleanly without bloat).
- **Test Isolation:** Keep `vitest.web.config.ts` scoped strictly to `tests/web/**/*.{test,spec}.{ts,tsx}` using `jsdom`, keeping `tests/backend/**` inside `backend/vitest.config.ts`.

---

## 3. Proposed Web Architecture & Key Reliability Mechanisms

1. **Auth Session & Token Lifecycle (`lib/auth/session.ts`):**
   - Stores `{ accessToken, idToken, refreshToken, expiresAt, user }` in memory + tab-scoped `sessionStorage` (zero passwords/OTPs persisted).
   - Preserves existing `refreshToken` across `POST /auth/refresh` responses (since backend returns `{ accessToken, idToken, expiresIn }`).
   - **Single-flight refresh promise:** Concurrent API calls hitting `expiresAt - 60s` or HTTP `401` coalesce onto one refresh call; if refresh fails (`401`/`403`), session is cleared sequentially, WebSocket disconnects, and user routes to `/login?reason=expired`.
2. **Real-Time WebSocket + Delta Catch-Up + 25s Polling Fallback (`lib/realtime/wsClient.ts`):**
   - Exchanges Bearer token via `POST /realtime/ws-ticket` immediately prior to each `new WebSocket(...)` handshake (never caches tickets).
   - Heartbeat: sends `{"action":"ping"}` every `270s` (`4.5m`) and handles `{"type":"pong"}`.
   - Jittered exponential reconnect (`1s -> 2s -> 5s -> 15s -> 30s` + random 0–25% jitter); halts permanently on `401`/`403`.
   - **Complete Paginated Delta Catch-Up & Deduplication (`syncMissedNotifications`):**
     - On reconnect, `visibilitychange` (`visible`), or `window.online`, queries `GET /notifications?since=<lastSyncedCreatedAt>&limit=50` in a bounded loop (`while (page.hasMore && page.nextCursor && pages < 20)`), passing `cursor = page.nextCursor`.
     - Merges items into a `Map<string, SanitizedNotificationView>` keyed by `notificationId`, sorting chronologically newest-first so boundary overlaps or WS+REST races never duplicate items.
   - **25s Visibility-Aware Polling Fallback:** Runs `GET /notifications?since=...` (full delta loop) / `GET /notifications/unread-count` every `25s` ONLY when `document.visibilityState === "visible"` and socket is not `CONNECTED`. Cancels immediately upon WS open.
3. **RBAC UI & Medical Report Privacy (`components/layout/RoleGuard.tsx`):**
   - Hydrates session via `GET /me`.
   - Enforces route scopes: `/patient/*` (`PATIENT` only), `/doctor/*` (`DOCTOR` only), `/admin/*` (`ADMIN` only). Any unauthorized cross-role visit renders an explicit `403 Access Denied` panel + safe dashboard link without invoking restricted endpoints.
   - `/admin/dashboard` renders **Daily Booked Counts** + **Status-Wise Counts** charts (`GET /admin/dashboard/charts`) and **Audit Log Table** (`GET /admin/audit-logs`), plus Doctor Approvals and Payment Logs—never exposing report download URLs (`403` preserved) or clinical prescription text.

---

## 4. Staged Implementation Plan & File-Level Changes

### Stage W0 — Backend Admin Dashboard Charts & Audit Logs Prerequisite *(Must Pass Before Stage W2)*
- `backend/src/repositories/appointmentRepository.ts` — add `getDashboardStats({ dates })`: read `STATS#DAILY` (`PK="STATS#DAILY"`, `SK="DATE#<YYYY-MM-DD>"` via batched/queried keys) + query `PK="STATS#STATUS"` (`begins_with(SK, "STATUS#")`) returning all 5 `AppointmentStatus` counts (`PENDING`, `CONFIRMED`, `REJECTED`, `CANCELLED`, `COMPLETED`, defaulting missing keys to `0`).
- `backend/src/services/adminService.ts` *(new)* — `ADMIN`-guarded `getDashboardCharts(caller, query)` (IST date window `1..90` days, default `14`) and `listAuditLogs(caller, query)` wrapping `AuditRepository.queryLogs` with strict query validation (`date`, `actorId`, `entityId`, `limit`, `cursor`).
- `backend/src/handlers/adminRoutes.ts` *(new)* — registers `GET /admin/dashboard/charts` and `GET /admin/audit-logs`.
- `backend/src/handlers/restRouter.ts` — wire `AdminService` + `createAdminRoutes`.
- `docs/03-dynamodb-and-api-contracts.md` — fix stale report paths (`/upload-url` & `/:reportId/confirm`) and confirm Admin charts/audit DTOs.
- `tests/backend/unit/adminServiceAndRoutes.test.ts` *(new)* & `tests/backend/integration/restRouter.test.ts` — test accurate chart aggregation across seeded daily/status items, paginated audit queries by date/actor/entity, invalid input `400`, and `PATIENT`/`DOCTOR` `403` rejection.

### Stage W1 — Web Env Config, Types, Auth Session & API Client
- `.env.example` *(Web root)*
- `lib/config/env.ts` — validates `NEXT_PUBLIC_API_BASE_URL` and `NEXT_PUBLIC_WS_ENDPOINT`.
- `lib/types/api.ts` — DTO interfaces matching backend handlers verbatim.
- `lib/auth/session.ts` — `sessionStorage` + in-memory store, single-flight refresh lock, sequential session clear on sign-out.
- `lib/api/client.ts` — typed `apiRequest`, `12s` `AbortController` timeout, Bearer injection, 1x `401` refresh retry, `ApiClientError`.
- `features/auth/services/authApi.ts` & `features/auth/hooks/useAuth.tsx`.

### Stage W2 — Auth Pages, Role Shells & Admin Dashboard Charts/Audit UI
- `app/(auth)/login/page.tsx` & `features/auth/components/LoginOtpForm.tsx` — OTP request + 60s resend timer + OTP verify.
- `app/(auth)/register/page.tsx` & `features/auth/components/RegisterOtpForm.tsx` — Patient sign-up + 6-digit email confirm code.
- `components/layout/RoleGuard.tsx` & `components/layout/AppShell.tsx` — responsive mobile/desktop header + sidebar navigation + `403` guard.
- `app/patient/dashboard/page.tsx` — role-scoped appointments summary & live status listener.
- `app/doctor/dashboard/page.tsx` — assigned appointments overview & live status listener.
- `app/admin/dashboard/page.tsx` + `features/admin-dashboard/` — Daily Count bar/trend visualization (`GET /admin/dashboard/charts`), Status-Wise breakdown cards/bars, paginated Audit Log viewer (`GET /admin/audit-logs` with date/actor/entity filters), and Doctor/Payment navigation links (no report download access).
- Update `app/layout.tsx` & `app/page.tsx`.

### Stage W3 — WebSocket Ticket Client, Multi-Page Delta Sync & Notification Center
- `lib/realtime/wsClient.ts` — ticket exchange (`POST /realtime/ws-ticket`), jittered reconnect, `ping`/`pong`, `25s` visibility-aware polling fallback, multi-page `since` delta sync trigger.
- `features/notifications/services/notificationsApi.ts` — all 6 notification/ticket endpoints (`listNotifications`, `fetchAllSinceDelta`, `getUnreadCount`, `markRead`, `markUnread`, `markAllReadLoop`).
- `features/notifications/hooks/useNotifications.tsx` — deduplicated Map-backed notification store, optimistic toggle + rollback on failure, `hasMore` loop on `read-all`, `entity.updated` subscription bus.
- `components/notifications/NotificationBell.tsx`, `components/notifications/NotificationDrawer.tsx`, `app/notifications/page.tsx`.

### Stage W4 — Web Unit/Component Tests & History
- `vitest.web.config.ts`, `vitest.web.setup.ts`, `package.json` (`test:web` script).
- `tests/web/authSession.test.ts` — single-flight refresh, `refreshToken` preservation, expired refresh redirect, `429` cooldown.
- `tests/web/wsClient.test.ts` — fresh ticket exchange, jittered backoff, 25s visibility fallback, **multi-page `since` delta catch-up (`hasMore: true`) & `notificationId` deduplication**.
- `tests/web/notificationCenter.test.tsx` — WS frame updates, optimistic read/unread rollback, `read-all` continuation loop, XSS plain-text rendering.
- `tests/web/adminAndRbac.test.tsx` — `PATIENT`/`DOCTOR` blocked (`403`) from `/admin/dashboard`, `ADMIN` chart & audit table rendering without report download controls.
- `.agents/history/phase3_web_notifications.md`.

---

## 5. Proposed Commit Breakdown (`doctor-appointment-web` — Sequential After Approval)

1. `feat(admin-api): implement GET /admin/dashboard/charts and GET /admin/audit-logs with tests` *(Stage W0)*
2. `feat(web): add auth session manager, typed API client, and role-isolated dashboards` *(Stages W1–W2)*
3. `feat(web): add WebSocket ticket client, delta sync fallback, and notification center UI` *(Stage W3)*
4. `test(web): add auth session, WS delta sync, notification center, and admin RBAC tests` *(Stage W4)*
