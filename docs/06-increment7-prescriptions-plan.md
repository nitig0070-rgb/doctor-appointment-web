# Increment 7 — Prescriptions Management Architecture & Implementation Plan (Revised)

> **Status:** Implementation Completed — Locally Verified — Pending Commit and Push
> **Baseline Verified:** `doctor-appointment-web` on branch `main` at `95262b5` (`origin/main` synchronized, clean working tree; cumulative `26` commits across Web + Mobile).

---

## 1. Overview & Resolved Product Decisions

Implement the **Prescription Management** module in the shared serverless backend (`backend/src/*`, mounted via `handlers/restRouter.ts`) under these confirmed rules:

1. **Canonical Prescription per Appointment:** Enforce **exactly one canonical prescription** per appointment (`prescriptionId` bound 1-to-1 to `appointmentId`). All changes append immutable snapshots (`version = 2, 3, ...`) under that **same** `prescriptionId` via explicit amendment (`.../amend`) — never silent overwrites or multiple heads per appointment.
2. **Writable Appointment Lifecycle State (`CONFIRMED` Only; Historical Reads Preserved After Cancellation):** Creating (`POST /appointments/:apptId/prescriptions`) and amending (`POST .../amend`) prescriptions are permitted **only** when the appointment status is `CONFIRMED`. `COMPLETED`, `PENDING`, `REJECTED`, and `CANCELLED` appointments **must** return `409 CONFLICT`. However, **existing prescriptions remain readable** (`200 OK`) by the appointment-owning `PATIENT`, assigned `APPROVED` `DOCTOR`, and `ADMIN` (sanitized metadata only) even if the appointment subsequently transitions to `COMPLETED` or `CANCELLED`.
3. **Admin Metadata-Only Privacy Across Versions:** `ADMIN` may access prescription metadata on both single/list endpoints and `.../versions` **strictly as sanitized metadata** (`prescriptionId`, `appointmentId`, `patientId`, `doctorId`, `version` / `currentVersion`, `prescribedDate`, `medicineCount`, `createdAt`, `updatedAt`). `ADMIN` must never receive `medicines`, `diagnosisSummary`, `clinicalNotes`, `followUpDate`, `amendmentReason`, or `referencedReportIds`.

---

## 2. Architecture & Data Model (`DoctorAppointmentTable`)

### 2.1 Single-Table Entities & Corrected Lock Design

Why not `attribute_not_exists(PK)` under `PK = APPT#<apptId>`?

Because `PK = APPT#<apptId>` is a shared appointment partition containing `META` and `REPORT#<id>`. To guarantee unambiguous conditional locking across both AWS DynamoDB and `InMemoryDynamoDbAdapter` (without partition overloading confusion):
- **Dedicated lock namespace:** `PK = APPT_RX_LOCK#<apptId>, SK = META` with **`ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)"`** guarantees strictly one prescription creation can ever win for `<apptId>`.
- **Canonical deterministic prescription ID (`rxId`):** `rx_${appointmentId}` (or normalized suffix), stored at `PK = APPT#<apptId>, SK = PRESCRIPTION#<rxId>` also conditioned on **`attribute_not_exists(PK) AND attribute_not_exists(SK)"`** as a second physical barrier against duplicates.

| Entity | `PK` | `SK` | `GSI1PK` | `GSI1SK` | `GSI2PK` | `GSI2SK` | Write Condition |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Canonical Prescription Lock** | `APPT_RX_LOCK#<apptId>` | `META` | — | — | — | — | `attribute_not_exists(PK) AND attribute_not_exists(SK)` |
| **Prescription Head** | `APPT#<apptId>` | `PRESCRIPTION#<rxId>` | `PATIENT_RX#<patientId>` | `DATE#<prescribedDate>#<rxId>` | `DOCTOR_RX#<doctorId>` | `DATE#<prescribedDate>#<rxId>` | Create: `attribute_not_exists(PK) AND attribute_not_exists(SK)`; Amend: `#ver = :expectedVersion AND #doc = :doctorId AND #appt = :appointmentId` |
| **Immutable Version Snapshot** | `APPT#<apptId>` | `PRESCRIPTION_VER#<rxId>#<vPadded>` | — | — | — | — | `attribute_not_exists(PK) AND attribute_not_exists(SK)` |
| **Audit Log** | `AUDIT#<YYYY-MM-DD>` | `TS#<iso>#<auditId>` | `AUDIT#ACTOR#<actorId>` | `TS#<iso>#<auditId>` | `AUDIT#ENTITY#<rxId>` | `TS#<iso>#<auditId>` | `attribute_not_exists(PK) AND attribute_not_exists(SK)` |
| **Idempotency Guard** | `IDEMP#<userId>#<opId>` | `META` | *(uses `ttl`)* | — | — | — | `attribute_not_exists(PK)` (managed by `IdempotencyService`) |

> `<vPadded>` is 4-digit zero-padded (`0001`, `0002`, ...) so `begins_with(SK, "PRESCRIPTION_VER#<rxId>#")` sorts chronologically inside `PK = APPT#<apptId>`.

### 2.2 Access Patterns & Pagination Strategy

1. **Appointment Prescription Read (Strongly Consistent Base Table):**
   - `Query` `PK = APPT#<apptId> AND begins_with(SK, "PRESCRIPTION#")` via `queryWithFilterPagination` (`limit`: default `20`, max `50`, opaque base64url cursor).
2. **Single Prescription Detail (Strongly Consistent Base Table):**
   - `Get` `PK = APPT#<apptId>, SK = PRESCRIPTION#<rxId>`.
3. **Immutable Version History (Strongly Consistent Base Table):**
   - `Query` `PK = APPT#<apptId> AND begins_with(SK, "PRESCRIPTION_VER#<rxId>#")` via `queryWithFilterPagination` (`limit`, `cursor`, `scanIndexForward: false` for newest-first or query parameter).
4. **Patient Prescriptions Listing (`GSI1` — Eventually Consistent Read):**
   - `Query` `GSI1PK = PATIENT_RX#<patientId>` (`GSI1SK BETWEEN DATE#<from># AND DATE#<to>#~` when date range supplied; safe `contains(#searchText, :q)` filter on non-Admin queries via `queryWithFilterPagination`).
5. **Doctor Issued Prescriptions Listing (`GSI2` — Eventually Consistent Read):**
   - `Query` `GSI2PK = DOCTOR_RX#<doctorId>` (`GSI2SK BETWEEN DATE#<from># AND DATE#<to>#~` when date range supplied; safe `contains(#searchText, :q)` via `queryWithFilterPagination`).
6. **Consistency & Non-Bypassable Base-Table Authorization Rule:**
   - **GSI query results (`GSI1`, `GSI2`) are never used as the sole authorization source.**
   - Every create, amend, and appointment-scoped read fetches authoritative base-table records (`PK = APPT#<apptId>, SK = META`, `PK = APPT#<apptId>, SK = PRESCRIPTION#<rxId>`, `USER#<userId>/PROFILE`, `DOCTOR#<doctorId>/PROFILE`) and verifies patient ownership (`appointment.patientId === caller.userId`), doctor assignment (`appointment.doctorId === doctor.doctorId`), and strongly consistent doctor approval (`doctorService.requireApprovedDoctor(caller)`).
   - For role-scoped `GSI1`/`GSI2` listings (`GET /prescriptions`), every candidate item returned from the GSI is cross-checked against its authoritative base-table appointment (`APPT#<apptId>/META`) and user/doctor approval record before inclusion, rejecting or filtering stale/mismatched GSI entries so eventual consistency or stale projections can never bypass authorization. Mutations always return the authoritative base record directly.

### 2.3 DynamoDB Adapter & In-Memory Engine Transaction Extension

Verified directly against `tests/backend/helpers/inMemoryDynamo.ts` and `backend/src/repositories/dynamoAdapter.ts`:
- Existing `TransactOperation` currently supports `{ put } | { update } | { delete }`, `AND`-only `ConditionExpression`, `begins_with`/`BETWEEN` key conditions, and `contains(...)` filters.
- **Required Pre-Step (`dynamoAdapter.ts` + `inMemoryDynamo.ts`):** Extend `TransactOperation` to add `{ conditionCheck: { key, conditionExpression, expressionAttributeNames?, expressionAttributeValues? } }` (mapping to `@aws-sdk/lib-dynamodb` `ConditionCheck` in `AwsDynamoDbAdapter`, and evaluating `checkCondition(...)` + participating in the duplicate-key `seenKeys` guard in `InMemoryDynamoDbAdapter` so combining `ConditionCheck` and `Update`/`Put`/`Delete` on the same `(PK, SK)` throws `400 ValidationException` identically to AWS DynamoDB).
- Note: Existing `checkCondition` operators (`attribute_not_exists`, `attribute_exists`, `=`, `<`, `>`, `<=`, `>=` joined by `AND`) already handle both `ConditionCheck` expressions (`#st = :confirmed AND #doc = :doctorId` and `#ap = :approved`).

---

## 3. Transactional Design (`TransactWriteItems`) & Atomic Audit Composition

Add `AuditRepository.buildRecordOperation(input: RecordAuditInput)` (non-breaking additive helper reusing `redactSensitiveAuditFields`) returning `{ put: { item, conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)" } }`.

Every transaction targets **strictly distinct `(PK, SK)` items** and **never** places both `ConditionCheck` and `Update`/`Put`/`Delete` on the same item:

### 3.1 Create Prescription Transaction (6 Distinct `(PK, SK)` Items)

0. `ConditionCheck` `PK = APPT#<apptId>, SK = META`
   - `ConditionExpression: "#st = :confirmed AND #doc = :doctorId"` (`:confirmed = "CONFIRMED"`, `:doctorId = doctor.doctorId`).
   - Serializes directly against `AppointmentRepository.transitionStatusTransaction` (`Update` on `PK = APPT#<apptId>, SK = META` checking `#status = :expectedStatus AND #version = :expectedVersion`), ensuring concurrent `CONFIRMED -> CANCELLED` / `COMPLETED` and prescription creation cannot both succeed out of state.
1. `ConditionCheck` `PK = DOCTOR#<doctorId>, SK = PROFILE`
   - `ConditionExpression: "#ap = :approved"` (`:approved = "APPROVED"`).
   - Serializes directly against `DoctorRepository.updateApprovalTransaction` (`Update` on `PK = DOCTOR#<doctorId>, SK = PROFILE` setting `approvalStatus` with `#ver = :expectedVer`), blocking creation if Admin suspends the doctor mid-flight.
2. `Put` `PK = APPT_RX_LOCK#<apptId>, SK = META`
   - `ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)"`
   - Stores `{ entityKind: "PRESCRIPTION_LOCK", appointmentId, prescriptionId, doctorId, createdAt }`.
3. `Put` `PK = APPT#<apptId>, SK = PRESCRIPTION#<rxId>`
   - `ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)"`
   - Sets `currentVersion: 1`, `status: "ACTIVE"`, structured `medicines`, optional `clinicalNotes`/`diagnosisSummary`/`followUpDate`/`referencedReportIds`, `createdByDoctorId`, `createdByUserId`, `prescribedDate`, `createdAt`, `updatedAt`.
4. `Put` `PK = APPT#<apptId>, SK = PRESCRIPTION_VER#<rxId>#0001`
   - `ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)"`
   - Immutable v1 snapshot (`version: 1`).
5. `Put` `PK = AUDIT#<YYYY-MM-DD>, SK = TS#<iso>#<auditId>`
   - Returned by `AuditRepository.buildRecordOperation(...)` with `ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)"` (`action: "PRESCRIPTION_CREATED"`).

> **Concurrency & Duplicate Protection:** Two concurrent `POST /appointments/:apptId/prescriptions` calls race on `APPT_RX_LOCK#<apptId>/META` (Index 2) and `PRESCRIPTION#<rxId>` (Index 3). DynamoDB commits only the winner (writing Head, v1 snapshot, Lock, and Audit atomically); the loser fails with `TransactionCanceledException` -> mapped cleanly to `409 CONFLICT` with **zero** partial writes and **zero** duplicate audits. When `Idempotency-Key` is supplied, `IdempotencyService.execute` replays cached results (`201`/`replayed: true`) without re-executing `transactWrite`, or rejects mismatched payloads with `409 CONFLICT`.

### 3.2 Amend Prescription Transaction (5 Distinct `(PK, SK)` Items)

0. `ConditionCheck` `PK = APPT#<apptId>, SK = META`
   - `ConditionExpression: "#st = :confirmed AND #doc = :doctorId"` (`:confirmed = "CONFIRMED"`, `:doctorId = doctor.doctorId`).
1. `ConditionCheck` `PK = DOCTOR#<doctorId>, SK = PROFILE`
   - `ConditionExpression: "#ap = :approved"` (`:approved = "APPROVED"`).
2. `Update` `PK = APPT#<apptId>, SK = PRESCRIPTION#<rxId>`
   - `ConditionExpression: "#ver = :expectedVersion AND #doc = :doctorId AND #appt = :appointmentId"`
   - Atomically sets `currentVersion = expectedVersion + 1`, `status = "AMENDED"`, updated `medicines`, `prescribedDate`, optional `diagnosisSummary`/`clinicalNotes`/`followUpDate`/`referencedReportIds`, `lastAmendedByDoctorId`, `lastAmendedByUserId`, `amendmentReason`, `updatedAt`.
3. `Put` `PK = APPT#<apptId>, SK = PRESCRIPTION_VER#<rxId>#<nextPadded>`
   - `ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)"`
   - Immutable version snapshot (`version = expectedVersion + 1`).
4. `Put` `PK = AUDIT#<YYYY-MM-DD>, SK = TS#<iso>#<auditId>`
   - Returned by `AuditRepository.buildRecordOperation(...)` (`action: "PRESCRIPTION_AMENDED"`).

### 3.3 Safe Transaction Cancellation Mapping (`CancellationReasons`)

When `TransactWriteItems` throws `TransactionCanceledException`:
- Inspect `CancellationReasons` in exact operation order without exposing raw `CancellationReasons`, table names, or `PK`/`SK` keys to callers:
  - **Index 1 (`DOCTOR#<doctorId>/PROFILE`) failed (`ConditionalCheckFailed`):** return **`403 FORBIDDEN`** (`"Doctor account is not approved for clinical operations"`).
  - **Index 0 (`APPT#<apptId>/META`) failed (`ConditionalCheckFailed`):** inspect base `APPT#<apptId>/META` (or map mismatch vs state): if `doctorId !== caller.doctorId` -> **`403 FORBIDDEN`** (`"Only the assigned approved doctor can issue or amend prescriptions"`); otherwise (e.g. concurrent transition to `CANCELLED`/`COMPLETED`) -> **`409 CONFLICT`** (`"Appointment must be CONFIRMED to create or amend a prescription"`).
  - **Index 2 (`APPT_RX_LOCK` on Create or `PRESCRIPTION#<rxId>` CAS on Amend) failed (`ConditionalCheckFailed`):** return **`409 CONFLICT`** (`"Prescription already exists for this appointment"` on Create; `"Prescription was modified concurrently; retry with the latest version"` on Amend).
  - Any non-conditional failure returns sanitized `500 INTERNAL_ERROR` or `409 CONFLICT`.

---

## 4. API Request & Response Contracts

All routes require a verified Cognito JWT (`Authorization: Bearer <accessToken>`) and mount under `backend/src/handlers/restRouter.ts`.

### 4.1 `POST /appointments/:apptId/prescriptions` (Create v1)

- **Auth / Role:** Assigned `APPROVED` `DOCTOR` only (`403` else). Appointment must exist (`404` else) and have `status === "CONFIRMED"` (`409 CONFLICT` for `COMPLETED`, `PENDING`, `REJECTED`, `CANCELLED`).
- **Headers:** Optional `Idempotency-Key`.
- **Request Body (`.strict()`):**
  ```json
  {
    "medicines": [
      {
        "name": "Amoxicillin",
        "dosage": "500 mg",
        "frequency": "Twice daily",
        "duration": "5 days",
        "instructions": "Take after meals"
      }
    ],
    "prescribedDate": "2026-12-12",
    "diagnosisSummary": "Acute bacterial pharyngitis",
    "clinicalNotes": "Complete the full 5-day course.",
    "followUpDate": "2026-12-19",
    "referencedReportIds": ["rpt_abc123"]
  }
  ```
- **Response (`201 Created`, or `201`/`200` on `replayed: true`):** `{ "prescription": PrescriptionView, "replayed": false }`.

### 4.2 `POST /appointments/:apptId/prescriptions/:prescriptionId/amend` (Append vN+1)

- **Auth / Role:** Assigned `APPROVED` `DOCTOR` only (`403` else). Appointment must have `status === "CONFIRMED"` (`409 CONFLICT` for `COMPLETED`, `PENDING`, `REJECTED`, `CANCELLED`).
- **Headers:** Optional `Idempotency-Key`.
- **Request Body (`.strict()`):**
  ```json
  {
    "expectedVersion": 1,
    "amendmentReason": "Adjusted dosage based on confirmed lab report",
    "medicines": [
      {
        "name": "Amoxicillin",
        "dosage": "250 mg",
        "frequency": "Twice daily",
        "duration": "7 days",
        "instructions": "Take with water after meals"
      }
    ],
    "prescribedDate": "2026-12-12",
    "diagnosisSummary": "Acute bacterial pharyngitis",
    "clinicalNotes": "Reduced strength per renal clearance report.",
    "followUpDate": "2026-12-19",
    "referencedReportIds": ["rpt_abc123"]
  }
  ```
- **Response (`200 OK`):** `{ "prescription": PrescriptionView, "replayed": false }`.

### 4.3 `GET /appointments/:apptId/prescriptions`

- **Auth / Role:**
  - Owning `PATIENT` -> `{ "items": PrescriptionView[], "nextCursor"?: string }`
  - Assigned `APPROVED` `DOCTOR` -> `{ "items": PrescriptionView[], "nextCursor"?: string }`
  - `ADMIN` -> `{ "items": AdminPrescriptionMetadataView[], "nextCursor"?: string }` (clinical content omitted)
  - Unrelated `PATIENT` or unassigned/`PENDING_APPROVAL`/`SUSPENDED` `DOCTOR` -> `403 FORBIDDEN`.

### 4.4 `GET /appointments/:apptId/prescriptions/:prescriptionId`

- Returns single authoritative Head item (full `PrescriptionView` for owning `PATIENT` or assigned `APPROVED` `DOCTOR`; sanitized `AdminPrescriptionMetadataView` for `ADMIN`; `404` if not found; `403` for unauthorized caller).

### 4.5 `GET /appointments/:apptId/prescriptions/:prescriptionId/versions`

- **Auth / Role:**
  - Owning `PATIENT` & Assigned `APPROVED` `DOCTOR`: paginated immutable version history (`PrescriptionVersionView[]`, `limit`, `cursor`).
  - `ADMIN`: paginated **sanitized metadata-only version history** (`{ version, prescriptionId, appointmentId, patientId, doctorId, prescribedDate, medicineCount, createdByDoctorId, createdAt }[]`, `limit`, `cursor`) — never exposing `medicines`, `diagnosisSummary`, `clinicalNotes`, `followUpDate`, `amendmentReason`, or `referencedReportIds`.
  - Unrelated/unapproved callers -> `403 FORBIDDEN`.

### 4.6 `GET /prescriptions` (Role-Scoped Paginated Listing)

- `PATIENT` -> queries `GSI1PK = PATIENT_RX#<userId>` (`from`, `to`, `q`, `limit`, `cursor`).
- `APPROVED` `DOCTOR` -> queries `GSI2PK = DOCTOR_RX#<doctorId>` (`from`, `to`, `q`, `limit`, `cursor`).
- `ADMIN` -> blocked (`403 FORBIDDEN`) so Admin cannot search/enumerate clinical content via free-text `q`.

---

## 5. Sanitized DTOs & Role-Permission Matrix

### 5.1 Sanitized Views

- **`PrescriptionView` (Patient Owner & Assigned Approved Doctor):**
  `prescriptionId`, `appointmentId`, `patientId`, `doctorId`, `currentVersion`, `status`, `prescribedDate`, `medicines`, `diagnosisSummary?`, `clinicalNotes?`, `followUpDate?`, `referencedReportIds?`, `createdByDoctorId`, `lastAmendedByDoctorId?`, `amendmentReason?`, `createdAt`, `updatedAt`.
- **`AdminPrescriptionMetadataView` / `AdminPrescriptionVersionMetadataView` (Admin Only):**
  `prescriptionId`, `appointmentId`, `patientId`, `doctorId`, `version` / `currentVersion`, `status`, `prescribedDate`, `medicineCount`, `createdByDoctorId`, `lastAmendedByDoctorId?`, `createdAt`, `updatedAt?`.
  *(Strictly zero `medicines`, `diagnosisSummary`, `clinicalNotes`, `followUpDate`, `amendmentReason`, or `referencedReportIds`.)*

### 5.2 RBAC Matrix

| Endpoint | Unauth | `PATIENT` (Owner) | `PATIENT` (Other) | `DOCTOR` (Assigned `APPROVED`) | `DOCTOR` (Unassigned / Unapproved / Suspended) | `ADMIN` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `POST /appointments/:apptId/prescriptions` | `401` | `403` | `403` | `201` (`CONFIRMED` appt only; else `409`) | `403` | `403` |
| `POST .../prescriptions/:rxId/amend` | `401` | `403` | `403` | `200` (`CONFIRMED` appt & matching `expectedVersion`; else `409`) | `403` | `403` |
| `GET /appointments/:apptId/prescriptions` | `401` | `200` (Full) | `403` | `200` (Full) | `403` | `200` (Metadata Only) |
| `GET .../prescriptions/:rxId` | `401` | `200` (Full) | `403` | `200` (Full) | `403` | `200` (Metadata Only) |
| `GET .../prescriptions/:rxId/versions` | `401` | `200` (Full) | `403` | `200` (Full) | `403` | `200` (Metadata Only) |
| `GET /prescriptions` | `401` | `200` (Own GSI1) | — | `200` (Own GSI2) | `403` | `403` |

---

## 6. Validation, Security & Audit Redaction Rules

1. **Zod `.strict()` Input Schemas:**
   - `medicines`: array length `1..20`; each element `.strict()` containing:
     - `name`: `safeTextSchema({ field: "medicine.name", min: 2, max: 100 })`
     - `dosage`: `safeTextSchema({ field: "medicine.dosage", min: 1, max: 60 })`
     - `frequency`: `safeTextSchema({ field: "medicine.frequency", min: 2, max: 60 })`
     - `duration`: `safeTextSchema({ field: "medicine.duration", min: 2, max: 40 })`
     - `instructions`: `safeTextSchema({ field: "medicine.instructions", min: 1, max: 200 }).optional()`
   - `prescribedDate`: strict `YYYY-MM-DD` (`parseStrictCalendarDate`); validated in `Asia/Kolkata` (`prescribedDate >= appointment.date && prescribedDate <= currentIstDate`). Defaults to `currentIstDate` if omitted, provided `appointment.date <= currentIstDate` (else explicit valid date required).
   - `diagnosisSummary`: `safeTextSchema({ field: "diagnosisSummary", min: 2, max: 200 }).optional()`.
   - `clinicalNotes`: `safeTextSchema({ field: "clinicalNotes", min: 2, max: 500 }).optional()`.
   - `followUpDate`: optional `YYYY-MM-DD` (`parseStrictCalendarDate`, enforced `>= prescribedDate`).
   - `amendmentReason`: required on amend — `safeTextSchema({ field: "amendmentReason", min: 3, max: 200 })`.
   - `expectedVersion`: required positive integer `z.number().int().positive()` on amend.
   - `referencedReportIds`: optional deduplicated array (`max 10`) verified against `APPT#<apptId>, SK = REPORT#<id>` requiring `status === "CONFIRMED"`.
2. **XSS / SQLi Rejection:** All text inputs pass through `safeTextSchema` (`stripControlChars` + `containsSuspiciousPayload`) rejecting SQLi/XSS payloads with `400 BAD_REQUEST`. DynamoDB queries strictly use parameterized `ExpressionAttributeValues`.
3. **Audit Redaction:**
   - Add `"medicines"`, `"clinicalnotes"`, `"diagnosissummary"`, `"diagnosis"`, `"dosage"`, `"instructions"`, `"amendmentreason"`, `"prescriptioncontent"` to `SENSITIVE_AUDIT_KEYS`.
   - Audit payloads (`before` / `after`) record only non-clinical operational identifiers (`appointmentId`, `prescriptionId`, `version`, `previousVersion`, `medicineCount`, `prescribedDate`, `referencedReportCount`).

---

## 7. Error Handling Matrix

| HTTP Status | Code | Trigger Conditions |
| :--- | :--- | :--- |
| `400 BAD_REQUEST` | `BAD_REQUEST` | Malformed JSON, unknown fields, empty/oversized `medicines`, invalid calendar dates, `followUpDate < prescribedDate`, `prescribedDate < appointment.date` or future IST date, invalid cursor or `Idempotency-Key`, SQLi/XSS probe payload, nonexistent `referencedReportId` |
| `401 UNAUTHORIZED` | `UNAUTHORIZED` | Missing/invalid/expired Cognito JWT |
| `403 FORBIDDEN` | `FORBIDDEN` | Non-doctor writing/amending, `PENDING_APPROVAL`/`SUSPENDED` doctor, unassigned doctor, unrelated patient, `ADMIN` calling `/prescriptions` |
| `404 NOT_FOUND` | `NOT_FOUND` | Appointment or prescription does not exist |
| `409 CONFLICT` | `CONFLICT` | Appointment is `COMPLETED`/`PENDING`/`REJECTED`/`CANCELLED` on create/amend, duplicate canonical prescription (`APPT_RX_LOCK`), stale `expectedVersion` on amend, referenced report not `CONFIRMED`, `Idempotency-Key` payload mismatch or in-progress |
| `429 TOO_MANY_REQUESTS` | `TOO_MANY_REQUESTS` | Exceeded per-doctor write rate limit (`prescription_write`, `30` req / `60s`) |

---

## 8. Cross-Increment Integration Review

1. **Appointments (`appointmentService.ts` & `appointmentRepository.ts`):** Existing `transitionStatusTransaction` updates `PK = APPT#<apptId>, SK = META` conditionally (`#status = :expectedStatus AND #version = :expectedVersion`). Adding `ConditionCheck` (`#st = :confirmed AND #doc = :doctorId`) on `APPT#<apptId>/META` inside Prescription Create/Amend guarantees mutual serialization with concurrent `CONFIRMED -> CANCELLED` / `COMPLETED` transitions without modifying `appointmentService.ts`. Once cancelled, existing prescriptions remain readable by authorized callers while new writes return `409 CONFLICT`.
2. **Confirmed Medical Reports (`reportRepository.ts`):** Validates optional `referencedReportIds` exist under the same `appointmentId` and are `CONFIRMED`; never exposes S3 keys/URLs.
3. **Doctor Approval & Suspension (`doctorService.ts` & `doctorRepository.ts`):** Pre-checks `doctorService.requireApprovedDoctor(caller)` and enforces `ConditionCheck` (`#ap = :approved`) on `PK = DOCTOR#<doctorId>, SK = PROFILE`, which serializes cleanly against `DoctorRepository.updateApprovalTransaction` (`Update` on `DOCTOR#<doctorId>/PROFILE` with `#ver = :expectedVer`) so concurrent doctor suspension cleanly aborts in-flight prescription writes (`403 FORBIDDEN`).
4. **Audit & Idempotency:** Adds `AuditRepository.buildRecordOperation` without altering existing `AuditRepository.record` callers; pairs with `IdempotencyService.execute`.
5. **Upcoming Increments:** Optional `onPrescriptionChanged` callback allows Increment 9 (notifications/WebSocket) to subscribe cleanly without altering core prescription transactions.
6. **Unified REST Router (`restRouter.ts`):** Mounts `createPrescriptionRoutes` alongside auth, doctor, appointment, and report routes.

---

## 9. Testing Plan & Coverage Targets

- **Target:** Push overall backend coverage `>= 90%` and new Increment 7 modules toward `100%` (strictly zero skipped assertions).
- **Test Files:**
  1. `tests/backend/unit/prescriptionValidationAndAudit.test.ts`:
     - Zod strict schemas (multi-medicine `1..20`, control chars, SQLi/XSS rejection across every field).
     - IST date rules (`prescribedDate < appointment.date`, future IST date, `followUpDate < prescribedDate`).
     - Transaction composition & `ConditionCheck` tests:
       - 6-op Create & 5-op Amend contain strictly distinct `(PK, SK)` keys (no `ConditionCheck` + `Update`/`Put` on the same item; verified rejected as `400` if attempted).
       - Create includes `ConditionCheck` on `APPT#<apptId>/META` (`#st = :confirmed AND #doc = :doctorId`) and `DOCTOR#<doctorId>/PROFILE` (`#ap = :approved`), plus `attribute_not_exists(PK) AND attribute_not_exists(SK)` lock/head/snapshot/audit conditions.
       - Amend includes `ConditionCheck` on `APPT#<apptId>/META` and `DOCTOR#<doctorId>/PROFILE`, CAS `#ver = :expectedVersion AND #doc = :doctorId AND #appt = :appointmentId`, and audit redaction omitting clinical fields.
  2. `tests/backend/integration/prescriptions.test.ts`:
     - Multi-medicine creation on `CONFIRMED` appointment, linking `CONFIRMED` reports (`PENDING_UPLOAD`/cross-appointment rejected).
     - Lifecycle & post-cancellation retention guards:
       - `409 CONFLICT` on `COMPLETED`, `PENDING`, `REJECTED`, and `CANCELLED` appointments for both create and amend.
       - Prescription created while `CONFIRMED`, followed by appointment cancellation (`CONFIRMED -> CANCELLED`): existing prescription and immutable versions remain readable (`200 OK`) by the appointment-owning patient and assigned approved doctor (and sanitized metadata by Admin), while any new prescription creation or amendment attempt after cancellation returns `409 CONFLICT`.
     - Concurrent cross-transaction races (`Promise.all`):
       - Concurrent `POST create` vs `transitionStatus(CANCELLED)` on `CONFIRMED` appointment -> serializes on `APPT#<apptId>/META`; loser fails safely (`409` or atomic transition conflict), zero prescription created on cancelled appointment, zero partial items.
       - Concurrent `POST amend` vs `transitionStatus(CANCELLED)` -> loser fails safely (`409`); no post-cancellation amendment committed.
       - Concurrent `POST create` / `POST amend` vs Admin `updateDoctorApproval(SUSPENDED)` -> serializes on `DOCTOR#<doctorId>/PROFILE`; suspended doctor transaction fails with `403 FORBIDDEN` and rolls back all items cleanly (including audit).
       - Concurrent `Promise.all` `POST create` -> 1 `201` + 1 `409`, 1 canonical prescription, and **1** `PRESCRIPTION_CREATED` audit; `Idempotency-Key` replay returns cached response with zero duplicate audits and `409` on payload mismatch.
     - Immutable versioning & amendments: `v1 -> v2 -> v3` preserves untouched `PRESCRIPTION_VER#...#0001`, updates Head atomically with `PRESCRIPTION_AMENDED` audit, rejects stale `expectedVersion` (`409`), and verifies failed audit/transaction rolls back completely.
     - Strict RBAC, base-table authorization & Admin privacy: unrelated patient (`403`) and unassigned doctor (`403`) remain forbidden both before and after cancellation; `PENDING_APPROVAL`/`SUSPENDED` doctor (`403`), patient/admin create/amend (`403`), `ADMIN` sanitized metadata-only on list/get/`versions` (`403` on `/prescriptions`), plus test verifying `GSI1`/`GSI2` results cannot bypass authoritative base-table ownership, assignment, or doctor approval checks.
     - Cursor pagination (`limit`, `cursor`) & date-range/text filters on `GSI1` (`PATIENT_RX#`) and `GSI2` (`DOCTOR_RX#`).
  3. Extend `tests/backend/integration/restRouter.test.ts` to cover all prescription endpoints through `createRestRouterHandler`.

---

## 10. Implementation Sequence & Proposed Logical Commits

1. Extend `backend/src/repositories/dynamoAdapter.ts` (`TransactOperation` + `AwsDynamoDbAdapter.transactWrite`) and `tests/backend/helpers/inMemoryDynamo.ts` to support `conditionCheck` cleanly (preserving distinct-key validation).
2. Update `backend/src/repositories/auditRepository.ts` (`SENSITIVE_AUDIT_KEYS` + `buildRecordOperation`) and `docs/03-dynamodb-and-api-contracts.md` with finalized Increment 7 key/API details.
3. Implement `backend/src/repositories/prescriptionRepository.ts` (6-op Create & 5-op Amend with `ConditionCheck` on `APPT#<apptId>/META` + `DOCTOR#<doctorId>/PROFILE`, `CancellationReasons` mapping, `APPT_RX_LOCK#<apptId>/META`, `PRESCRIPTION#<rxId>`, `PRESCRIPTION_VER#<rxId>#<vPadded>`, `GSI1`/`GSI2` paginated queries).
4. Implement `backend/src/services/prescriptionService.ts`.
5. Implement `backend/src/handlers/prescriptionRoutes.ts` and mount in `backend/src/handlers/restRouter.ts`.
6. Add unit, transaction-composition, cross-transaction concurrency (`create/amend` vs `cancel` / `suspend`), RBAC, Admin-redaction, pagination, and unified router tests; run `typecheck`, `build`, `test:coverage`, and root checks.

**Proposed Commits (after implementation & user review):**
1. `feat(prescriptions): implement canonical versioned prescriptions, transactional audit, RBAC, and REST routes`
2. `test(prescriptions): add validation, concurrency, version immutability, RBAC, and router integration tests`

---

## 11. Resolved Decisions Log (All Blockers Cleared)

- **Admin version history access:** Resolved — `ADMIN` receives sanitized metadata only on `.../versions`, matching `GET .../prescriptions` (`medicines`, notes, diagnosis, and report IDs redacted).
- **Canonical prescription multiplicity:** Resolved — Strictly **1 canonical prescription per appointment** enforced by `APPT_RX_LOCK#<apptId>/META` (`attribute_not_exists(PK) AND attribute_not_exists(SK)`) + deterministic canonical `prescriptionId`; changes append immutable snapshots (`v2, v3, ...`) under that same `prescriptionId`.
- **Writable & readable appointment states:** Resolved — Strictly **`CONFIRMED`** appointments allow creation and amendments (`COMPLETED`, `PENDING`, `REJECTED`, `CANCELLED` return `409 CONFLICT`); existing prescriptions remain readable even after an appointment transitions to `COMPLETED` or `CANCELLED`, with authorization always enforced against authoritative base-table records rather than GSI results alone.
