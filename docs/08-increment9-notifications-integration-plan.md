# Increment 9 — Real-Time Notifications & Web/Mobile Integration Plan (Revised)

**Status:** Increment 9A Implemented & Locally Verified — Pending Commit Approval (Increment 9B Web/Mobile Integration Pending Separate Approval)  
**Repositories Covered:**
- `doctor-appointment-web`: Increment 9A (Backend, WebSocket, SAM Infra, Backend Tests) + Increment 9B (Next.js Auth, API, Realtime, Notification UI, Web Tests)
- `doctor-appointment-mobile`: Increment 9B (Expo SQLite Offline Sync, SecureStore Auth, NetInfo Auto-Sync, Realtime WS, Notification UI, Mobile Tests)  
**Baseline:** 30 meaningful commits pushed (`24` Web + `6` Mobile); Increments 1–8 backend & SAM foundation complete; Web (`app/`) and Mobile (`src/`) currently hold starter templates.

---

## 1. Approved Scope & Two-Stage Split

Per review approval, Increment 9 is cleanly split into two sequential, independently verifiable deliverables:

1. **Increment 9A — Backend, WebSocket Lambda, SAM Infrastructure & Tests (`doctor-appointment-web`):**
   - Transactional notification outbox persisted inside existing DynamoDB domain transactions.
   - `NotificationOutbox` recovery worker Lambda (`NotificationRecoveryFunction`) with bounded retries, dead-letter tracking, and CloudWatch alarms.
   - Strongly consistent base-table notification lookup (`NOTIF_REF#`) + atomic read/unread + `NOTIF_SUMMARY` unread counter transactions.
   - API Gateway WebSocket Lambda (`handlers/websocket.ts`), `$connect`/`$disconnect`/`$default` SAM routes/permissions, and atomic single-use 30-second opaque tickets (`POST /realtime/ws-ticket`).
   - Event emission hooks across Appointments, Reports (`CONFIRMED` only), Prescriptions, Payments, and Doctor Approval/Suspension.
   - SES notification email channel kept behind an explicit disabled-by-default feature flag (`ENABLE_NOTIFICATION_EMAILS=false`), deferred for later activation.
   - Full unit, integration, concurrency, ticket-replay/expiry, outbox-recovery, RBAC, and SAM template test suite.
2. **Increment 9B — Web & Mobile Client Foundation + Offline/Real-Time Notification Integration (`doctor-appointment-web` + `doctor-appointment-mobile`):**
   - **Web (`doctor-appointment-web`):** Cognito OTP session manager with silent token refresh, typed REST API client, ticket-based `wsClient.ts` with jittered backoff & 25s visibility-aware polling fallback, and `<NotificationBell />` / `<NotificationDrawer />` / `/notifications` center.
   - **Mobile (`doctor-appointment-mobile`):** Install approved packages (`expo-sqlite`, `expo-secure-store`, `@react-native-community/netinfo`, `expo-crypto`, plus Jest/Vitest test tooling) *only when 9B begins*, build local SQLite schema + `sync_queue` coalesced outbox + `SecureStore` session manager + `NetInfo`/`AppState` sync coordinator + `wsClient.ts` + Notification Inbox UI.

---

## 2. Architecture & Transactional Outbox Event Flow (9A)

### Existing Repository Transaction Headroom (Verified)
Inspecting existing `TransactWriteItems` builders confirms all current domain mutations use `2` to `8` operations, well below DynamoDB's 100-item / 4 MB transaction limit:
- `AppointmentRepository.bookAppointmentTransaction`: `7` ops
- `AppointmentRepository.transitionStatusTransaction`: `6–8` ops
- `ReportRepository.finalizeConfirmedWithOrphanGuard`: `2` ops
- `PrescriptionRepository.buildCreateTransactionOps` / `buildAmendTransactionOps`: `6` / `5` ops
- `DoctorRepository.updateApprovalTransaction`: `2` ops
- `PaymentRepository` capture / fail / authorize / refund transactions: `2–8` ops

Therefore, appending **1 conditional `Put`** (`NOTIF_OUTBOX#<outboxEventId>`) inside each domain `TransactWriteItems` guarantees zero lost notification events on Lambda crash/timeout without dynamically resolving recipient lists (`doctor.userId`, `USERS#ADMIN`) inside critical business transactions.

### End-to-End Outbox & Delivery Flow

```text
Domain Service (Appointment / Report / Prescription / Payment / Doctor)
   │
   ├── 1. Atomic Domain TransactWriteItems (domain items + audit op + 1 conditional Put NOTIF_OUTBOX)
   │       (On TransactionCanceledException -> neither domain mutation nor outbox event commits)
   │
   └── 2. Immediate Best-Effort Fast Path (non-fatal after commit)
          OR Scheduled NotificationRecoveryFunction (EventBridge rate(2 minutes))
          │
          ▼
   NotificationService.processOutboxEvent(outboxEventId)
      ├── Acquire atomic lease: Update NOTIF_OUTBOX (PENDING|expired PROCESSING -> PROCESSING, leaseExpiresAt = now+30s)
      ├── Resolve authorized recipient userId(s):
      │     - Patient: appointment.patientId (Cognito sub)
      │     - Doctor: resolve doctor.userId via DoctorRepository.getDoctorById(doctorId) (only if APPROVED unless event is suspension)
      │     - Admin: UserRepository.listActiveAdminUserIds() via GSI1PK="USERS#ADMIN" (only for Admin-scoped alerts)
      ├── Per recipient -> 4-op atomic TransactWriteItems:
      │     1. Put NOTIF_DEDUP#<recipientUserId>#<sourceHash> (attribute_not_exists(PK))
      │     2. Put USER#<recipientUserId> / NOTIF#<createdAtIso>#<notifId> (attribute_not_exists(PK) AND attribute_not_exists(SK))
      │     3. Put USER#<recipientUserId> / NOTIF_REF#<notifId> (attribute_not_exists(PK) AND attribute_not_exists(SK))
      │     4. Update USER#<recipientUserId> / NOTIF_SUMMARY (ADD unreadCount :one)
      │     (Note: ConditionalCheckFailed on recipient #1 means already persisted -> skip cleanly, idempotent!)
      ├── Optional SES email hook (feature-flagged ENABLE_NOTIFICATION_EMAILS=false -> no-op in 9A)
      ├── Push sanitized frame via ApiGatewayManagementApi PostToConnection to active WS#<connectionId>s
      │     └── HTTP 410 GoneException -> delete stale WS#<connectionId> immediately
      └── Mark NOTIF_OUTBOX -> DISPATCHED (REMOVE GSI1PK/GSI1SK, set ttl = now + 7d)
            (On failure -> renew retry backoff or DEAD_LETTER after 8 attempts + CloudWatch alarm)
```

---

## 3. Exact DynamoDB Entities & Strongly Consistent Access Patterns

All items reside in `DoctorAppointmentTable` (`PK`, `SK`, `GSI1`, `GSI2`, `ttl`).

### Entity Definitions

| Entity | PK | SK | GSI1PK | GSI1SK | TTL / Purpose |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Notification Outbox Event** | `NOTIF_OUTBOX#<outboxId>` | `META` | `NOTIF_OUTBOX#PENDING` *(removed when `DISPATCHED`; `#DEAD_LETTER` after 8 attempts)* | `LEASE#<padLeaseExp>#<outboxId>` | `ttl = now + 7d` once `DISPATCHED`. Created in domain tx. |
| **Notification Dedup Lock** | `NOTIF_DEDUP#<userId>#<sourceHash>` | `META` | — | — | `ttl = now + 30d`. Prevents duplicate inbox items across outbox retries, webhook replays, or recovery sweeps. |
| **In-App Notification (Ordered)** | `USER#<userId>` | `NOTIF#<createdAtIso>#<notifId>` | — | — | `ttl = now + 90d`. Chronological inbox & `since` delta range queries. |
| **Notification Pointer (Strong Lookup)** | `USER#<userId>` | `NOTIF_REF#<notifId>` | — | — | `ttl = now + 90d`. Mirrors `{ targetSk, notificationId, isRead, createdAt }` for **100% strongly consistent O(1) base-table lookup** without GSI2 lag. |
| **Notification Unread Summary** | `USER#<userId>` | `NOTIF_SUMMARY` | — | — | Stores `{ unreadCount, lastNotificationAt, version, updatedAt }`. Updated atomically with `NOTIF#` + `NOTIF_REF#`. |
| **WebSocket Ticket (Single-Use)** | `WS_TICKET#<sha256Ticket>` | `META` | — | — | `ttl = now + 60s`. Stores `{ userId, role, doctorId?, used, revoked, expiresAt }`; redeemed atomically on `$connect`. |
| **WebSocket Connection** | `WS#<connectionId>` | `META` | `WS_USER#<userId>` | `CONN#<connectedAtIso>#<connectionId>` | `ttl = now + 7200s` (sliding 2h TTL refreshed on `ping`). |

> **Why `NOTIF_REF#<notifId>` Replaces `GSI2` Lookup:** DynamoDB GSIs are eventually consistent. If a user receives a real-time notification via WebSocket and clicks "Mark Read" within milliseconds, a `GSI2` lookup can miss the new item and falsely return `404`. Writing `USER#<userId> / NOTIF_REF#<notifId>` inside the same `TransactWriteItems` enables a strongly consistent `GetItem` on the user's own partition and naturally prevents cross-user existence leaks.

### Access Patterns Summary
1. **Inbox Pagination (Newest First):** `Query` `PK = USER#<userId>`, `SK begins_with "NOTIF#"`, `ScanIndexForward = false`, `Limit` `1..50` via `queryWithFilterPagination`. Also reads `USER#<userId> / NOTIF_SUMMARY` for `unreadCount`.
2. **Delta Catch-Up (`since`):** `Query` `PK = USER#<userId>`, `SK BETWEEN "NOTIF#<sinceIso>#" AND "NOTIF#~"`, `ScanIndexForward = true`, `Limit = 50`.
3. **Mark Read / Unread (Strongly Consistent & Atomic):**
   - Strongly consistent `GetItem(USER#<caller.userId>, NOTIF_REF#<notifId>)` -> `404 NOT_FOUND` if missing.
   - If `ref.isRead === desiredRead`, return deterministic `200 OK` (`alreadyInState: true`).
   - Otherwise execute 3-op `TransactWriteItems`:
     1. `Update` `USER#<userId> / <ref.targetSk>` (`SET isRead = :target, readAt = ..., updatedAt = :iso` with `ConditionExpression: "attribute_exists(PK) AND isRead = :opposite"`).
     2. `Update` `USER#<userId> / NOTIF_REF#<notifId>` (`SET isRead = :target, updatedAt = :iso` with `ConditionExpression: "attribute_exists(PK) AND isRead = :opposite"`).
     3. `Update` `USER#<userId> / NOTIF_SUMMARY` (`ADD unreadCount :delta` with `ConditionExpression: "attribute_exists(PK) AND unreadCount >= :minReq"` — `:delta = -1, :minReq = 1` for mark read; `:delta = 1, :minReq = 0` for mark unread).
4. **Mark All Read (`POST /notifications/read-all`):**
   - Queries unread `NOTIF#` items in batches of up to **12** notifications per transaction (`12 * 2 updates + 1 summary = 25 ops`), atomically clearing `isRead = true` across `NOTIF#`, `NOTIF_REF#`, and decrementing `NOTIF_SUMMARY.unreadCount`. Loops up to a bounded request cap returning `{ updatedCount, unreadCount, hasMore }`.
5. **Recovery Worker Sweep (`NotificationRecoveryFunction`):**
   - `Query` `GSI1` (`GSI1PK = "NOTIF_OUTBOX#PENDING"`, `GSI1SK <= "LEASE#<padNowEpoch>#~"`) up to `25` items per run. Always re-reads strongly consistent `NOTIF_OUTBOX#<id> / META` before leasing.

---

## 4. Domain Events, RBAC Visibility & Privacy Guardrails

| Outbox EventType | Source Transaction | `PATIENT` (Owner) | `DOCTOR` (`doctor.userId`, only if `APPROVED`) | `ADMIN` (`USERS#ADMIN`) | Durable Inbox? | Live WS Frame? |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `APPOINTMENT_BOOKED` | `AppointmentRepository.bookAppointmentTransaction` | Yes | Yes | No | Yes | Yes |
| `APPOINTMENT_CONFIRMED` | `AppointmentRepository.transitionStatusTransaction` | Yes | Yes | No | Yes | Yes |
| `APPOINTMENT_REJECTED` | `AppointmentRepository.transitionStatusTransaction` | Yes | Yes | No | Yes | Yes |
| `APPOINTMENT_CANCELLED` | `AppointmentRepository.transitionStatusTransaction` | Yes | Yes | Only if `paymentStatus === "PAID"` | Yes | Yes |
| `APPOINTMENT_COMPLETED` | `AppointmentRepository.transitionStatusTransaction` | Yes | Yes | No | Yes | Yes |
| `REPORT_CONFIRMED` | `ReportRepository.finalizeConfirmedWithOrphanGuard` | Yes | Yes | No (privacy boundary) | Yes | Yes |
| `PRESCRIPTION_CREATED` | `PrescriptionRepository.createPrescriptionTransaction` | Yes | Yes | No (clinical privacy) | Yes | Yes |
| `PRESCRIPTION_AMENDED` | `PrescriptionRepository.amendPrescriptionTransaction` | Yes | Yes | No (clinical privacy) | Yes | Yes |
| `PAYMENT_ORDER_CREATED` | `PaymentRepository.activateOrderTransaction` | Yes | No | No | **No** (live sync only) | Yes (`entity.updated`) |
| `PAYMENT_AUTHORIZED` | `PaymentRepository.markAuthorizedTransaction` | Yes | No | No | Yes | Yes |
| `PAYMENT_CAPTURED` | `PaymentRepository.commitCaptureTransaction` (`!inactive`) | Yes | Yes | No | Yes | Yes |
| `PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT` | `PaymentRepository.commitCaptureTransaction` (`inactive`) | Yes | No | **Yes (Refund alert)** | Yes | Yes |
| `PAYMENT_DUPLICATE_CAPTURE_DETECTED` | `PaymentRepository.recordDuplicateCaptureAnomaly` | No | No | **Yes (Anomaly alert)** | Yes | Yes |
| `PAYMENT_FAILED` | `PaymentRepository.recordFailureTransaction` | Yes | No | No | Yes | Yes |
| `PAYMENT_REFUND_INITIATED` | `PaymentRepository.reserveRefundTransaction` | Yes | No | Yes | Yes | Yes |
| `PAYMENT_REFUND_COMPLETED` | `PaymentRepository.finalizeRefundSuccessTransaction` | Yes | No | Yes | Yes | Yes |
| `PAYMENT_REFUND_FAILED` | `PaymentRepository.releaseFailedRefundTransaction` | No | No | **Yes (Failure alert)** | Yes | Yes |
| `DOCTOR_APPROVED` / `DOCTOR_SUSPENDED` | `DoctorRepository.updateApprovalTransaction` | No | Affected Doctor (`doctor.userId`) | Audit only | Yes | Yes (+ revoke tickets & close WS on `SUSPENDED`) |

### Strict Privacy Guardrails
- Payloads omit all clinical prescription data (`medicines`, `diagnosisSummary`, `clinicalNotes`, `amendmentReason`), report bytes, S3 bucket names, internal S3 keys (`staging/`, `validated/`), pre-signed URLs, Razorpay secrets/signatures, Cognito tokens, and cross-user email addresses.
- Notification text passes length limits and `redactSensitiveAuditFields` verification.

---

## 5. API Gateway WebSocket & REST API Contracts

### A. REST Notification & WebSocket Ticket Endpoints (`RestApiRouterFunction`)

| Method & Path | Role / Guard | Rate Limit | Request / Query | Response (`200`) |
| :--- | :--- | :--- | :--- | :--- |
| `POST /realtime/ws-ticket` | Any authenticated (`DOCTOR` requires `APPROVED`; user must be `CONFIRMED` & non-`SUSPENDED`) | `30 / 60s` per `userId` | `{}` (strict empty body) | `{ ticket, expiresInSeconds: 30, wsEndpoint }` |
| `GET /notifications` | Caller own `USER#<caller.userId>` only | — | `?limit=20&cursor=&unreadOnly=&category=&since=` | `{ items, unreadCount, nextCursor?, hasMore, pageBudgetExhausted, serverTime }` |
| `GET /notifications/unread-count` | Caller own `USER#<caller.userId>` only | — | — | `{ unreadCount, lastNotificationAt?, serverTime }` |
| `PATCH /notifications/:notifId/read` | Caller own `NOTIF_REF#` (`404` if missing) | `60 / 60s` per `userId` | Optional `{}` + optional `Idempotency-Key` | `{ notification, unreadCount, alreadyInState }` |
| `PATCH /notifications/:notifId/unread` | Caller own `NOTIF_REF#` (`404` if missing) | `60 / 60s` per `userId` | Optional `{}` + optional `Idempotency-Key` | `{ notification, unreadCount, alreadyInState }` |
| `POST /notifications/read-all` | Caller own `USER#<caller.userId>` only | `20 / 60s` per `userId` | Optional `{}` | `{ updatedCount, unreadCount, hasMore }` |

### B. WebSocket Gateway Routes (`DoctorAppointmentWebSocketApi`)

| RouteKey | Handler Behavior |
| :--- | :--- |
| `$connect` | Reads `ticket` query parameter only (rejects JWTs in query or client-supplied `userId`/`role`). Validates format (`^[A-Za-z0-9_-]{32,64}$`), atomically redeems `WS_TICKET#<sha256>` (`used=false AND revoked=false AND expiresAt > now`), re-verifies base `USER#` (and `DOCTOR#` `APPROVED`), enforces max `10` connections/user (evicting oldest), writes `WS#<connId>`. Rejects failures with `401` and writes redacted audit `WS_CONNECT_REJECTED`. |
| `$disconnect` | Deletes `WS#<connId>` idempotently (`200`). |
| `$default` | Rejects frames `> 4096` bytes (`413`/`400`). Parses `{ action: "ping" }` -> throttled `WS#<connId>.ttl` extension + pushes `{ type: "pong", serverTime }` via `PostToConnectionCommand`. Rejects arbitrary publish/subscribe attempts (`400`); never broadcasts client-submitted payloads. |

---

## 6. Infrastructure & IAM Changes (`infra/sam_template_prod.json` — 9A)

1. **API Gateway WebSocket Integrations & Routes:**
   - `WebSocketConnectIntegration`, `WebSocketDisconnectIntegration`, `WebSocketDefaultIntegration` (`AWS::ApiGatewayV2::Integration`, `AWS_PROXY` -> `WebSocketHandlerFunction`).
   - `WebSocketConnectRoute` (`$connect`), `WebSocketDisconnectRoute` (`$disconnect`), `WebSocketDefaultRoute` (`$default`).
   - `WebSocketInvokePermission` (`AWS::Lambda::Permission`, Principal: `apigateway.amazonaws.com`, SourceArn scoped to `${DoctorAppointmentWebSocketApi}/*`).
2. **Dedicated Least-Privilege `NotificationRecoveryFunction`:**
   - `Handler: "handlers/notificationRecovery.handler"`, `Timeout: 30`, `ReservedConcurrentExecutions: 1`.
   - `Events.RecoverySchedule`: `rate(2 minutes)`, `Enabled: true`.
   - Env Vars: `DYNAMODB_TABLE_NAME`, `WEBSOCKET_ENDPOINT`, `ENABLE_NOTIFICATION_EMAILS: "false"`.
   - IAM Policies: `DynamoDBCrudPolicy` + scoped `execute-api:ManageConnections` on `${DoctorAppointmentWebSocketApi}/${StageName}/POST/@connections/*` (**no** S3, Cognito Admin, or Secrets Manager access needed).
   - Observability: `NotificationRecoveryLogGroup` (`RetentionInDays: 30`), `NotificationRecoveryDeadLetterMetricFilter`, `NotificationRecoveryErrorAlarm`, `NotificationRecoveryDeadLetterAlarm`.
3. **Existing Lambda Updates:**
   - Add `WEBSOCKET_ENDPOINT` (`Fn::Sub`: `"https://${DoctorAppointmentWebSocketApi}.execute-api.${AWS::Region}.amazonaws.com/${StageName}"`) to `WebSocketHandlerFunction`, `RestApiRouterFunction`, `PaymentRecoveryFunction`, and `ReportCleanupFunction`.
   - Add `execute-api:ManageConnections` (`POST/@connections/*` + `DELETE/@connections/*` where revocation applies on `RestApiRouterFunction` / `WebSocketHandlerFunction`) to `WebSocketHandlerFunction`, `PaymentRecoveryFunction`, and `ReportCleanupFunction`.

---

## 7. Security, Ticket Redemption & Recovery Design

1. **Ticket Anti-Replay & Single-Use Atomicity:**
   - Only `sha256(ticket)` is persisted in DynamoDB (`WS_TICKET#<hash>`).
   - `$connect` executes conditional `UpdateItem` (`SET used = :true ... WHERE attribute_exists(PK) AND used = :false AND revoked = :false AND expiresAt > :now`). Concurrent `$connect` calls with one ticket allow exactly one connection; all others fail `ConditionalCheckFailedException` -> `401`.
2. **Ticket Revocation & Doctor Suspension:**
   - Suspensions mark `WS#<connId>` deleted and close active sockets (`DeleteConnectionCommand`). Because `$connect` re-checks `USER#` & `DOCTOR#` approval even after ticket issuance, an in-flight ticket minted before suspension cannot connect.
3. **Outbox Recovery & Dead-Letter Handling:**
   - Crashed Lambda or partial push leaves `NOTIF_OUTBOX` in `PENDING` / expired `PROCESSING` lease.
   - `NotificationRecoveryFunction` retries with exponential backoff (`30s -> 60s -> 120s -> 240s ...`, `MAX_OUTBOX_ATTEMPTS = 8`).
   - Exhausted items transition to `NOTIF_OUTBOX#DEAD_LETTER`, log `NOTIFICATION_OUTBOX_DEAD_LETTER`, and trigger `NotificationRecoveryDeadLetterAlarm`.
   - Per-recipient `NOTIF_DEDUP#<userId>#<sourceHash>` ensures partially delivered recipients (e.g., Patient succeeded before crash while Doctor failed) are NOT notified twice when recovery re-runs for Doctor!

---

## 8. Increment 9B — Web & Mobile Client Designs

### A. Web Client (`doctor-appointment-web` Root — Next.js App Router)
- **Typed Config (`lib/config/env.ts`):** `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_WS_ENDPOINT` (zero secrets).
- **Cognito Auth Session (`lib/auth/session.ts` & `features/auth/`):** Email OTP login/register/confirm/refresh flow against `/auth/*`, storing short-lived memory/session tokens safely, refreshing proactively before expiry, and redirecting cleanly to `/login` when refresh fails (`401`).
- **API & WebSocket Clients (`lib/api/client.ts`, `lib/realtime/wsClient.ts`):**
  - Exchanges Cognito access token for single-use ticket via `POST /realtime/ws-ticket` immediately before opening `wss://<endpoint>?ticket=<ticket>`.
  - Jittered exponential reconnect (`1s -> 2s -> 5s -> 15s -> 30s`), 5-minute heartbeat `ping`, `visibilitychange` + `online` recovery calling `GET /notifications?since=...`, and automatic 25s visibility-aware polling fallback while socket is offline.
- **Notification Center UI (`features/notifications/`, `components/notifications/`, `app/notifications/page.tsx`):**
  - Unread badge counter (`<NotificationBell />`), accessible popover drawer (`<NotificationDrawer />`), full paginated `/notifications` view (`Load more` cursor pagination + unread filter), optimistic read/unread toggle with rollback on failure, and live connection-mode pill.

### B. Mobile Client (`doctor-appointment-mobile` — Expo `~58.1.1`)
- **Packages (Install Only When 9B Starts, via `npx expo install`):** `expo-sqlite`, `expo-secure-store`, `@react-native-community/netinfo`, `expo-crypto`, plus unit-test runner.
- **SQLite Schema & Outbox (`src/database/`):**
  - `notifications` table (`notification_id PK, user_id, category, event_type, title, message, entity_type, entity_id, appointment_id, is_read INTEGER, read_at TEXT, sync_status TEXT, created_at TEXT, updated_at TEXT`).
  - `notification_meta` table (`user_id PK, unread_count INTEGER, last_synced_created_at TEXT, updated_at TEXT`).
  - `sync_queue` table (`operation_id PK, entity_type TEXT, entity_id TEXT, action TEXT, payload_json TEXT, created_at TEXT, retry_count INTEGER, next_retry_at TEXT, status TEXT, last_error TEXT`).
- **Offline Read/Unread Safety & Conflict Rules:**
  - Rapid offline toggles coalesce inside a single SQLite transaction (superseding unstarted `'pending'` queue entries for the same `notification_id` so the user's latest state always wins).
  - Reconnect / App-Start Coordinator: resets interrupted `'syncing'` -> `'pending'`, flushes `sync_queue` (`Idempotency-Key`, backoff `5s -> 15s -> 45s`, `maxRetries = 3`), fetches missed notifications (`GET /notifications?since=...`), and protects any row with `sync_status = 'pending_sync'` from server overwrite until its queue item finishes.
  - `AppState` aware WebSocket lifecycle: closes cleanly in background; reconnects + delta-syncs immediately on foreground return.
  - `ADMIN` login on mobile displays role redirect notice to Web Admin Portal (`docs/02-role-permission-matrix.md`); Logout clears `expo-secure-store` AND wipes all SQLite notification/outbox tables.

---

## 9. Planned Automated Test Cases

### Increment 9A — Backend & SAM (`doctor-appointment-web/tests/backend/`)
1. **Unit (`notificationRepositoryAndService.test.ts`):**
   - Transactional outbox emission (`NOTIF_OUTBOX#`) across services and zero emission when `TransactionCanceledException` aborts a domain mutation.
   - `NOTIF_REF#` strongly consistent lookup succeeds with simulated GSI lag; atomic `isRead` + `NOTIF_SUMMARY.unreadCount` increments/decrements + idempotent no-op when already in state.
   - `NOTIF_DEDUP#` prevents duplicate inbox entries across partial outbox failures, webhook replays, and recovery sweeps.
   - `doctorId` (`doc-...`) resolves strictly to `doctor.userId`; suspended doctors are excluded from clinical notifications.
   - Privacy filter verifies zero `medicines`, `signedUrl`, `s3Key`, `razorpayKeySecret`, or `signature` values in persisted/pushed payloads.
2. **Unit (`websocketHandler.test.ts`):**
   - `$connect` atomic single-use ticket redemption (`401` on missing/malformed/expired/reused/revoked ticket, concurrent 2x `$connect` race allows only 1, ignores client-supplied userId/role headers).
   - Post-ticket `SUSPENDED` doctor rejected on `$connect` (`403`); max 10 connection cap prunes oldest; `$disconnect` cleanup; `$default` `ping`/`pong` & `> 4 KB` rejection.
   - `AwsApiGatewayWebSocketPublisher` deletes connections returning `410 GoneException` without failing batch delivery.
3. **Unit (`samTemplate.test.ts` additions):**
   - Verifies WebSocket `Route`/`Integration`/`Permission` (`$connect`, `$disconnect`, `$default`), `NotificationRecoveryFunction` schedule/concurrency/policies/alarms, and `WEBSOCKET_ENDPOINT` + `ManageConnections` permissions.
4. **Integration & Security (`notifications.test.ts`):**
   - Full end-to-end lifecycle outbox -> dispatch -> WS push -> REST list/`since`/read/unread/read-all across Patient, Doctor, and Admin partitions.
   - Cross-user RBAC isolation (`404` on marking another user's `:notifId`), `429` ticket/mutation throttling, SQLi/XSS query rejection, and dead-letter exhaustion after 8 failed recovery attempts.

### Increment 9B — Web & Mobile Tests
- **Web (`tests/web/`):** Ticket exchange before WS connect, expired token refresh & sign-out on `401`, visibility polling fallback, `NotificationBell` unread updates & optimistic rollback.
- **Mobile (`tests/unit/`):** SQLite `NOTIF` upsert idempotency, offline toggle coalescing (`read -> unread -> read`), cold-start `'syncing' -> 'pending'` recovery, `NetInfo` flush with `Idempotency-Key`, guarded `since` merge preserving pending edits, and full SQLite wipe on logout.

---

## 10. File-by-File Implementation Breakdown

### Increment 9A (`doctor-appointment-web` — Backend, Infra, Docs, Tests)
- **Docs & History:** `docs/03-dynamodb-and-api-contracts.md`, `docs/08-increment9-notifications-integration-plan.md` (status update), `.agents/history/phase2_backend.md`.
- **New Backend Files:**
  - `backend/src/repositories/notificationRepository.ts`
  - `backend/src/providers/websocketProvider.ts`
  - `backend/src/services/notificationService.ts`
  - `backend/src/handlers/websocket.ts`
  - `backend/src/handlers/notificationRoutes.ts`
  - `backend/src/handlers/notificationRecovery.ts`
- **Updated Backend Files:**
  - `backend/src/config/env.ts` (`ENABLE_NOTIFICATION_EMAILS`)
  - `backend/src/repositories/userRepository.ts` (`listActiveAdminUserIds`)
  - `backend/src/repositories/appointmentRepository.ts` (append outbox `Put` in `buildBookTransactionOps` & `buildTransitionTransactionOps`)
  - `backend/src/repositories/reportRepository.ts` (append outbox `Put` in `finalizeConfirmedWithOrphanGuard`)
  - `backend/src/repositories/prescriptionRepository.ts` (append outbox `Put` in `buildCreateTransactionOps` & `buildAmendTransactionOps`)
  - `backend/src/repositories/paymentRepository.ts` (append outbox `Put` in payment/refund tx builders)
  - `backend/src/repositories/doctorRepository.ts` (append outbox `Put` in `updateApprovalTransaction`)
  - `backend/src/services/appointmentService.ts`, `reportService.ts`, `prescriptionService.ts`, `paymentService.ts`, `doctorService.ts` (construct outbox event payload + trigger fast-path dispatcher callback after commit)
  - `backend/src/handlers/restRouter.ts`, `paymentRecovery.ts`, `reportCleanup.ts` (wire `NotificationService` & `WebSocketPublisher`)
- **Infra:** `infra/sam_template_prod.json`
- **Backend Tests:** `tests/backend/unit/notificationRepositoryAndService.test.ts`, `tests/backend/unit/websocketHandler.test.ts`, `tests/backend/integration/notifications.test.ts`, updates to `tests/backend/unit/samTemplate.test.ts`, `tests/backend/integration/restRouter.test.ts`.

### Increment 9B — Web (`doctor-appointment-web`) & Mobile (`doctor-appointment-mobile`)
- **Web (`doctor-appointment-web`):** `lib/config/env.ts`, `lib/auth/session.ts`, `lib/api/client.ts`, `lib/realtime/wsClient.ts`, `features/auth/*`, `features/notifications/*`, `components/notifications/*`, `app/(auth)/login/page.tsx`, `app/notifications/page.tsx`, `app/layout.tsx`, `app/page.tsx`, `tests/web/*`, `.agents/history/phase3_web_notifications.md`.
- **Mobile (`doctor-appointment-mobile`):** `package.json`, `package-lock.json`, `docs/02-increment9-mobile-notifications.md`, `.agents/history/phase2_mobile_notifications.md`, `src/database/schema.ts`, `src/database/migrations.ts`, `src/database/notificationRepository.ts`, `src/database/syncQueueRepository.ts`, `src/services/auth/secureSession.ts`, `src/services/api/apiClient.ts`, `src/services/realtime/wsClient.ts`, `src/services/sync/syncEngine.ts`, `src/features/auth/*`, `src/features/notifications/*`, `src/app/(auth)/login.tsx`, `src/app/(tabs)/notifications.tsx`, `src/app/_layout.tsx`, `src/components/app-tabs.tsx`, `tests/unit/notificationLocalRepo.test.ts`, `tests/unit/notificationSyncEngine.test.ts`.

---

## 11. Meaningful Commit Breakdown (No Artificial Commits)

Starting from **30 commits** (`24` Web + `6` Mobile):

| Stage | Repo | Commit Message (Proposed) |
| :--- | :--- | :--- |
| **9A** | `doctor-appointment-web` | `feat(notifications): add transactional notification outbox, strongly consistent lookup store, and recovery service` |
| **9A** | `doctor-appointment-web` | `feat(realtime): add WebSocket Lambda handler, ticket auth routes, and domain transaction outbox wiring` |
| **9A** | `doctor-appointment-web` | `infra(sam): configure API Gateway WebSocket routes, NotificationRecoveryFunction, IAM, and alarms` |
| **9A** | `doctor-appointment-web` | `test(notifications): add outbox recovery, atomic WS ticket, RBAC, and SAM integration tests` *(plus doc/contract sync)* |
| **9B** | `doctor-appointment-web` | `feat(web): add Cognito OTP auth client, WebSocket ticket client, and Notification Center UI` |
| **9B** | `doctor-appointment-web` | `test(web): add WebSocket reconnect, polling fallback, and notification center tests` |
| **9B** | `doctor-appointment-mobile` | `feat(mobile): add expo-sqlite notification cache, coalesced sync_queue, and SecureStore auth` |
| **9B** | `doctor-appointment-mobile` | `feat(mobile): add NetInfo auto-sync, WebSocket client, and Notification Inbox screen` |
| **9B** | `doctor-appointment-mobile` | `test(mobile): add SQLite notification persistence, offline toggle sync, and recovery tests` |

**Cumulative Meaningful Commits After 9A + 9B:** **39–40 commits** (`30` + `9` feature/test commits + `1` optional doc update), leaving Increment 10+ full Web/Mobile clinical CRUD screens & E2E well past the 40-commit threshold.

---

## 12. Manual Verification Steps

1. **9A — Outbox & Ticket Verification:** Run Vitest coverage suite; confirm outbox `Put` items appear atomically on booking/confirm/prescription/report/payment mutations and never duplicate on webhook replay. Test `POST /realtime/ws-ticket` -> `$connect` -> second `$connect` reuse fails `401`.
2. **9B Web:** Sign in via OTP on two browser sessions (Patient & Assigned Doctor); trigger booking/confirm/payment updates and verify Notification Bell, drawer, and unread badge update without refresh.
3. **9B Mobile:** Enable Airplane Mode on Android emulator -> open Notification Inbox (SQLite renders) -> toggle 2 notifications read/unread -> restart app -> verify `'pending_sync'` persists -> reconnect -> verify `NetInfo` flushes outbox, delta catch-up recovers missed items, and Web unread count matches Mobile. Logout and sign in as another user to verify SQLite wipe.

---

## 13. Unresolved Risks & Dependencies

1. **Existing Repository Tx Unit Tests:** Passing `outboxOp` cleanly as an explicit/optional parameter into repository tx builders keeps existing unit test mocks working while integration tests & services enforce outbox inclusion; we will update unit assertions cleanly where tx op counts are asserted.
2. **Web Root Test Runner Isolation:** Adding component/client tests under `doctor-appointment-web/tests/web/` must respect `tsconfig.json` (`exclude: ["backend", "tests/backend"]`) and `next build` without polluting Next.js app bundling.
3. **Live AWS & Android Native Dependencies:** `sam deploy`, live API Gateway WebSocket connections, and Android EAS / prebuild native binaries for `expo-sqlite` and `netinfo` require live AWS & Expo CLI verification when ready for cloud deployment.
4. **Future Email Activation:** When `ENABLE_NOTIFICATION_EMAILS=true` is later enabled in Increment 10+, template text will reuse `escapeHtml` and existing `AwsSesEmailProvider` without altering outbox persistence.
