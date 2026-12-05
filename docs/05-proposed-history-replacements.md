# Proposed Replacements for Obsolete `.agents/history/` Template Files

## Summary of Issue
Both `doctor-appointment-web/.agents/history/` and `doctor-appointment-mobile/.agents/history/` currently contain 3 identical starter-template files from an unrelated **Expiry Date Manager (Express + Mongoose + Swagger)** project:
1. `walkthrough.md`
2. `walkthrough_auth.md`
3. `walkthrough_logout.md`

Per project rules, **no existing files are deleted or overwritten until you review and approve**. Below is the exact proposed replacement plan.

---

## Useful Concepts Preserved
From the old walkthrough files, the reusable engineering practices preserved in our Doctor Appointment System architecture are:
- Clean layered separation (`Handler -> Service -> Repository/DAO`)
- Centralized input validation and error handling
- OpenAPI / Postman API documentation alongside every route
- Explicit post-feature verification notes before committing

---

## Proposed Replacements (For Your Approval)

### Option 1 (Recommended): Replace the 3 obsolete files in-place with clean Doctor Appointment baseline history files (or remove `walkthrough_auth.md` / `walkthrough_logout.md` until those features are built)
- In `doctor-appointment-web/.agents/history/`:
  - Replace `walkthrough.md` with **Project Initialization & Phase 1 Architecture Summary** (Next.js `16.5.0` App Router + Tailwind v4 + Option B `/backend`, `/infra`, `/tests` layout).
  - Remove `walkthrough_auth.md` and `walkthrough_logout.md` (and recreate fresh ones **only when** Web Auth OTP and Logout are actually implemented and verified in Phase 3!).
- In `doctor-appointment-mobile/.agents/history/`:
  - Replace `walkthrough.md` with **Mobile Initialization & Offline Architecture Summary** (Expo `~58.1.1` + Expo Router + `expo-sqlite` sync design).
  - Remove `walkthrough_auth.md` and `walkthrough_logout.md` (and recreate fresh ones **only when** Mobile Auth OTP and Logout are implemented and verified in Phase 4!).

### Option 2: Archive them into `.agents/history/archived_template/`
- Move all 3 old files in each repo into `.agents/history/archived_template/` with a `README.md` noting they are unused starter templates, while keeping active history files (`phase1_preparation.md`, etc.) at `.agents/history/`.

## Resolution Approved & Executed (Option 2)

Option 2 was approved:
- Moved `walkthrough.md`, `walkthrough_auth.md`, and `walkthrough_logout.md` in both repositories into `.agents/history/archived_template/` without permanently deleting them.
- Added `.agents/history/archived_template/README.md` in both repositories marking them as preserved legacy starter templates.
- Active assignment history is maintained in `.agents/history/phase1_preparation.md` (and subsequent feature history files).
