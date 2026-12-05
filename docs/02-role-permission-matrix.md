# Phase 1 — Role-Permission Matrix & Evidence-Based Role Mapping

## 1. Evidence from Assignment PDF & Project Instructions

1. **Assignment PDF — Section 1 (Problem C: Doctor Appointment + Report System):**
   - *"Patient books slot, doctor confirms, patient uploads PDF report, doctor adds prescription. Reports in private storage only."*
2. **Assignment PDF — Section 2 (Mandatory Functional Requirements):**
   - **Rule 2:** *"Role Access: Admin/User/Other — student blocked from Admin URL"*
   - **Rule 8:** *"Audit Log: Who changed what, when — in DynamoDB"*
   - **Rule 9:** *"Admin Dashboard Charts — daily + status-wise count"*
3. **Project Instructions (`doctor-appointment-web/.agents/skills/instructions.md` & `doctor-appointment-mobile/.agents/skills/instructions.md`):**
   - Web Section 5: *"Support the domain roles Admin, Patient/User, and Doctor/Other as decided in the domain model. Confirm role names and permissions before coding."*
   - Mobile Section 2: *"Roles: Admin, User, Other (agree exact mapping to Admin, Patient, Doctor before implementation)."*

---

## 2. Proposed Role Mapping

Because the assignment PDF uses a shared rubric across Problems A, B, and C (`Admin / User / Other`, using *"student blocked from Admin URL"* as the example from Problem A), those three generic tiers map directly to Problem C's three actors as follows:

| Assignment Generic Tier | Proposed Domain Role (`cognito:groups`) | Justification |
| :--- | :--- | :--- |
| **Admin** | `ADMIN` | Directly matches Rule 9 (*Admin Dashboard Charts*) and Rule 8 (*Audit Log* oversight). Manages platform operations, doctor onboarding, refunds, and system-wide reporting. |
| **User** | `PATIENT` | Primary self-service consumer in Problem C (analogous to "Student" in Problem A): self-registers via Email OTP, books slots, uploads own medical reports, pays, views own prescriptions. Strictly blocked from `/admin/*` URLs and APIs. |
| **Other** | `DOCTOR` | Specialized provider role in Problem C (analogous to "Recruiter" in Problem A): manages schedule slots, confirms/rejects appointments, accesses authorized patient reports, writes prescriptions. Strictly blocked from `/admin/*` URLs and APIs. |

---

## 3. Detailed Role-Permission Matrix (For User Approval)

### A. UI Routes & Navigation Isolation
| Route / Screen Area | Unauthenticated | `PATIENT` (User) | `DOCTOR` (Other) | `ADMIN` (Admin) |
| :--- | :--- | :--- | :--- | :--- |
| `/login`, `/verify-otp`, `/register` | Allow | Redirect to `/patient/dashboard` | Redirect to `/doctor/dashboard` | Redirect to `/admin/dashboard` |
| `/patient/*` (Doctors, Book, My Appointments, Reports, Prescriptions, Payments) | Redirect `/login` | **Allow** | Block (`403` / Redirect) | Block (`403` / Redirect) |
| `/doctor/*` (Schedule Slots, Assigned Appointments, Patient Reports, Write Rx) | Redirect `/login` | Block (`403` / Redirect) | **Allow** | Block (`403` / Redirect) |
| `/admin/*` (Dashboard Charts, All Appointments/Users CRUD, Doctors Setup, Audit Logs, Refunds) | Redirect `/login` | **Blocked (`403`)** | **Blocked (`403`)** | **Allow** |

### B. Approved Backend Lambda API Permissions (Enforced Server-Side via Cognito JWT Claims)

| Capability / API Action | `PATIENT` | `DOCTOR` | `ADMIN` | Enforcement Rule |
| :--- | :--- | :--- | :--- | :--- |
| Register via Email OTP | Public (creates `PATIENT` only) | No (Admin approved) | No (Provisioned) | Self-registration never accepts a `role` field; always assigns `PATIENT`. |
| Login via Email OTP | Yes | Yes | Yes | Same Cognito pool + Custom Auth OTP flow. |
| Browse & search doctors + open slots | Yes | Yes | Yes | Public or authenticated read; no sensitive patient PII. |
| Manage doctor availability slots | **403** | **Own slots only (`APPROVED` doctor)** | **403** (slots managed by doctor) | Lambda enforces `approvalStatus === "APPROVED"` in DynamoDB + `doctorId === caller.doctorId`, and uses `SCHEDULE_LOCK` transactions for overlap safety. |
| Book an appointment | **Own account only** | **403** | **403** | `patientId` derived strictly from verified JWT `sub`. |
| List / search / filter appointments | **Own appointments only** | **Assigned appointments only** | **All appointments (paginated)** | Server-side query scoping prevents horizontal privilege escalation. |
| Confirm / Reject appointment | **403** | **Assigned appointments only** | Yes (override) | Doctor can only transition `PENDING -> CONFIRMED/REJECTED` for own appointments. |
| Cancel appointment | **Own `PENDING` appt** | **403** | Yes | Enforced state machine + audit log. |
| Request pre-signed upload URL & confirm report | **Own appointment only** | **403** | **403** | Validates MIME (`PDF/JPG/PNG`), size `<= 5 MB`, ownership, and S3 `HeadObject`. |
| View / download medical report (pre-signed GET) | **Own appointment only** | **Assigned appointment only** | **Blocked (`403`) — metadata only** | Protects medical confidentiality; Admin sees permitted metadata & audit logs without downloading raw report files. |
| Add / update prescription | **403** | **Assigned confirmed appt only** | **403** | Only the treating doctor can issue prescriptions. |
| View prescriptions | **Own appointments only** | **Assigned appointments only** | Metadata only | Scoped by ownership/treating doctor. |
| Create & verify Razorpay Test payment | **Own appointment only** | **403** | **403** | Server-side HMAC-SHA256 verification required. |
| Process Razorpay Test refund | Request cancellation | **403** | **Yes** | Admin executes/approves server-side refund API + audit log. |
| View in-app notifications | **Own notifications only** | **Own notifications only** | **Own / system alerts** | Never cross-leaks notifications across users. |
| Admin Dashboard Charts & Audit Logs | **403 Forbidden** | **403 Forbidden** | **Yes** | Directly verifies Rule 2 ("blocked from Admin URL/API"). |

---

## 4. Approved RBAC & Platform Scope Decisions
1. **Role Mapping Approved:** `User -> PATIENT`, `Other -> DOCTOR`, `Admin -> ADMIN`.
2. **Admin Privacy Rule Approved:** `ADMIN` must **not** download raw medical reports by default; `ADMIN` accesses permitted metadata, audit logs, and dashboard charts only.
3. **Doctor Onboarding Approved:** `DOCTOR` accounts require `ADMIN` approval (never self-assigned during public OTP registration).
4. **Doctor Data Isolation Approved:** `DOCTOR` can access only their authorized/assigned patients' appointments, reports, and prescriptions.
5. **Mobile Platform Scope Approved:** Mobile primarily supports **`PATIENT`** and **`DOCTOR`** workflows; the **`ADMIN`** dashboard (charts + audit logs) stays Web-focused.
