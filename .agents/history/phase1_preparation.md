# Phase 1 — Project & Architecture Preparation (Web + Shared Backend Plan)

## 1. Phase Description
Verified restored Web working tree (`git sparse-checkout disable` completed by user), audited existing Next.js `16.5.0` scaffold, and drafted Phase 1 architecture, Option B repository layout, evidence-based role-permission matrix, DynamoDB single-table design, REST + WebSocket API contracts, and local-vs-AWS execution plan.

## 2. Verified Web Repository State
- **Remote:** `https://github.com/nitig0070-rgb/doctor-appointment-web.git` (`main`, clean working tree, 2 existing commits: `e2b91de`, `5c4feb9`).
- **Sparse Checkout:** Disabled (`fatal: this worktree is not sparse`).
- **Restored Files Verified:** `app/layout.tsx`, `app/page.tsx`, `app/globals.css`, `app/favicon.ico`, `public/*.svg`, `next.config.ts`, `tsconfig.json`, `eslint.config.mjs`, `package.json`.
- **Framework Versions:** Next.js `16.5.0`, React `19.3.1`, TypeScript `^5`, Tailwind CSS `4.3.3` (`@tailwindcss/turbopack`), `cacheComponents: true`, `partialPrefetching: true`.

## 3. Phase 1 Documentation Created
- `docs/01-architecture-and-repo-plan.md` (Option B structure placing `/backend`, `/infra`, `/tests` in `doctor-appointment-web` while preserving `doctor-appointment-mobile`, plus explicit deviation mapping from PDF folder names)
- `docs/02-role-permission-matrix.md` (Evidence-based `Admin -> ADMIN`, `User -> PATIENT`, `Other -> DOCTOR` role mapping & RBAC matrix awaiting approval)
- `docs/03-dynamodb-and-api-contracts.md` (Single-table DynamoDB schema, 1,000+ record pagination/search/filter strategy, Cognito Custom Auth Email OTP flow, REST API contracts)
- `docs/04-security-realtime-uploads-and-local-dev.md` (Direct S3 pre-signed URLs vs. Multer reconciliation, API Gateway WebSocket + polling fallback, SQLi/XSS/rate-limit security plan, and Local-vs-AWS dependency matrix)
- `docs/05-proposed-history-replacements.md` (Proposal for replacing/archiving the 3 obsolete Expiry Date Manager `walkthrough*.md` files awaiting approval)
- Updated `.agents/skills/skills.yaml` from `node-backend-standards` to `nextjs-web-standards`.

## 4. Live Assignment Requirement Checklist (Baseline)

| Phase | Requirement | Status |
| :--- | :--- | :--- |
| **Phase 1** | Web permissions & sparse checkout fix | Done |
| **Phase 1** | Inspect both repos, Git state, installed versions, CLI tools | Done |
| **Phase 1** | Archive legacy `walkthrough*.md` to `.agents/history/archived_template/` & update `skills.yaml` | Done |
| **Phase 1** | Architecture, Option B repo structure, RBAC matrix, DynamoDB, API, Security, Offline docs | Done |
| **Phase 1** | User approvals recorded (Option B, Role Mapping, RBAC Rules, Option 2 Archive) | Done |
| **Phase 2** | `/infra/sam_template_prod.json`, `/backend` Lambdas, DynamoDB DAO, Postman, >=70% tests | Pending |
| **Phase 3** | Next.js Web app (Auth OTP, Patient, Doctor, Admin charts, Real-time, Razorpay UI, Lighthouse >85) | Pending |
| **Phase 4** | Expo Mobile app (Auth OTP, Patient/Doctor, `expo-sqlite` offline + sync queue, Reports, Real-time) | Pending |
| **Phase 5** | Integration, Security (SQLi/XSS/RBAC), 1,000-record CRUD QA, Lighthouse, Mobile QA | Pending |
| **Phase 6** | Live AWS deploy (once AWS account ready), Hosted Web, Android APK, 40+ commits, README, 3-min video | Pending |

## 5. Commit Progress Log (`doctor-appointment-web`)
- Existing baseline commits: `e2b91de`, `5c4feb9` (2 commits)
- Phase 1 feature-wise commits:
  1. `1e747d1` — `chore(agents): archive obsolete template walkthroughs and update web skill metadata` (pending push with Phase 1 batch)
  2. `91bdd10` — `docs(architecture): document Option B repo structure and RBAC role-permission matrix` (pending push with Phase 1 batch)
  3. `c1cdcef` — `docs(contracts): define DynamoDB single-table schema, API contracts, and security design` (pending push with Phase 1 batch)
  4. *(Current commit)* — `docs(history): record Phase 1 preparation, commit log, and viva notes`
- **Running Commit Count:** **6** commits in `doctor-appointment-web` + **6** commits in `doctor-appointment-mobile` = **12 meaningful commits** total toward the **40+ target**.

## 6. Likely Viva / Interview Questions (Phase 1)
1. **Why use Single-Table Design in DynamoDB instead of creating 8 separate tables?**
   - Single-table design co-locates related items (e.g., an appointment `APPT#<id>` with its `META`, `REPORT#`, `PRESCRIPTION#`, and `PAYMENT#` items under one partition key) so detail screens can fetch related data in a single `Query`, reducing latency and AWS cost while preserving O(page_size) cursor pagination via GSIs.
2. **Why choose Direct Pre-Signed S3 URLs instead of uploading files through Lambda/Multer?**
   - API Gateway + synchronous Lambda payloads are size-capped (10 MB / 6 MB) and routing file bytes through Lambda wastes memory and billing duration. Direct S3 pre-signed PUT URLs keep the S3 bucket completely private, enforce size/MIME constraints in the signature, and let Lambda verify actual uploaded metadata via `HeadObject`.
3. **Why can't you just check `role === 'ADMIN'` in Next.js or Expo?**
   - Client UI checks can be bypassed by calling the API Gateway URL directly with `curl` or Postman. Every protected Lambda handler must independently verify the Cognito JWT signature and check `cognito:groups` before executing any DynamoDB or S3 operation.
