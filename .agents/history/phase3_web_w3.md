# Phase 3 Web Integration — Stage W3 History (`doctor-appointment-web`)

**Completed Locally:** Pending review & local Git commit approval  
**Built On Stage W2:** `da97063` (`feat(web): implement patient doctor and admin portals`)

---

## Summary of Changes

### W3.1 — Single-Use Ticket WebSocket Client & Types
- Added typed inbound WebSocket & connection state models (`WsConnectionState`, `WsEntityEvent`, `WsNotificationCreatedFrame`, `WsEntityUpdatedFrame`, `WsPongFrame`, `WsInboundFrame`) in [lib/types/api.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/lib/types/api.ts).
- Built [lib/realtime/wsClient.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/lib/realtime/wsClient.ts) (`RealtimeWsClient`, `computeReconnectDelayMs`, `parseWsInboundFrame`):
  - Requests fresh single-use opaque ticket via `POST /realtime/ws-ticket` immediately before opening `wss://.../?ticket=<ticket>` (never puts Cognito JWTs, `userId`, or `role` in URL query parameters).
  - Validates WebSocket endpoints via `normalizeWsEndpoint` (`wss://` or localhost `ws://` only).
  - Sends 5-minute heartbeat (`{ "action": "ping" }`) matching `$default` handler expectations.
  - Uses bounded jittered exponential backoff (`1s -> 2s -> 5s -> 15s -> 30s` + random jitter).
  - Stops reconnecting permanently on `401`/`403` ticket errors or explicit `disconnect()` on logout, and drops gracefully into `"fallback_polling"` if no WebSocket endpoint is configured.

### W3.2 — Notification Provider, Delta Recovery & 25s Visibility-Aware Fallback
- Extended [features/notifications/services/notificationsApi.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/features/notifications/services/notificationsApi.ts) with `since` cursor parameter on `listNotifications`, `issueWsTicket()`, and deduplicating `mergeNotificationItems`.
- Upgraded [features/notifications/hooks/useNotifications.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/features/notifications/hooks/useNotifications.tsx):
  - Hydrates notifications on login and connects `RealtimeWsClient`.
  - Handles `notification.created` and `entity.updated` live frames, updating unread counts and dispatching `WsEntityEvent`s cleanly.
  - Runs `GET /notifications?since=...` delta catch-up on WebSocket reconnect, `visibilitychange` -> `"visible"`, and `online` events.
  - Activates controlled 25-second visibility-aware polling fallback ONLY while WebSocket is not `"connected"` and tab is visible (`document.visibilityState !== "hidden"`).
  - Exports `useRealtimeEntityRefresh` hook for automatic view updates without manual page reload.
- Updated live connection status indicators and `/notifications` live feed in [NotificationBell.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/components/notifications/NotificationBell.tsx), [NotificationDrawer.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/components/notifications/NotificationDrawer.tsx), and [app/notifications/page.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/notifications/page.tsx).

### W3.3 — Live Portal Auto-Refresh Without Page Reload
- Wired `useRealtimeEntityRefresh` into Patient ([dashboard](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/patient/dashboard/page.tsx), [appointments](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/patient/appointments/page.tsx), [appointment detail](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/patient/appointments/[apptId]/page.tsx), [prescriptions](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/patient/prescriptions/page.tsx)), Doctor ([dashboard](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/doctor/dashboard/page.tsx), [appointments](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/doctor/appointments/page.tsx), [clinical workspace](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/doctor/appointments/[apptId]/page.tsx), [prescriptions](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/doctor/prescriptions/page.tsx)), and Admin ([dashboard](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/admin/dashboard/page.tsx), [doctors](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/admin/doctors/page.tsx), [appointments](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/admin/appointments/page.tsx), [payments](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/app/admin/payments/page.tsx)) portals while preserving Admin privacy isolation and active Doctor prescription draft editing.
