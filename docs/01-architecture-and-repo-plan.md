# Phase 1 — System Architecture & Repository Structure Plan (Option B)

## 1. System Overview

This system implements **Option C: Doctor Appointment + Report System** using two separate GitHub repositories connected to a shared serverless AWS backend:

- **Web Repository (`doctor-appointment-web`):** Next.js `16.5.0` (App Router), React `19.3.1`, TypeScript `^5`, Tailwind CSS `4.3.3` (`@tailwindcss/turbopack`), plus shared `/backend`, `/infra`, and `/tests`.
- **Mobile Repository (`doctor-appointment-mobile`):** React Native `0.88.1`, Expo `~58.1.1` (Expo Router `~58.0.34`), React `19.3.0`, TypeScript `~6.0.3`, with `expo-sqlite` offline storage and automatic sync queue.
- **Shared Serverless Backend (AWS Only, No EC2):**
  - **Authentication:** AWS Cognito User Pool (Passwordless Email + OTP via Custom Auth Lambda triggers + AWS SES)
  - **API Layer:** Amazon API Gateway (REST + WebSocket) + AWS Lambda (TypeScript/Node.js)
  - **Database:** Amazon DynamoDB (Single-Table Design for app data, stats, audit logs, idempotency, rate limits, and WebSocket connections)
  - **Private File Storage:** Amazon S3 Private Bucket (short-lived pre-signed PUT/GET URLs only)
  - **Payments:** Razorpay Test Mode (server-side order creation, HMAC signature verification, failure & refund flows)
  - **Infrastructure as Code:** AWS SAM JSON template at `/infra/sam_template_prod.json`

```text
+--------------------------+        +-----------------------------+
|  Next.js Web App         |        |  Expo React Native App      |
|  (doctor-appointment-web)|        |  (doctor-appointment-mobile)|
+------------+-------------+        +--------------+--------------+
             |                                     |
             | HTTPS + Cognito JWT + WSS           | HTTPS + Cognito JWT + WSS
             | Direct Pre-signed S3 PUT/GET        | SQLite Sync Queue + NetInfo
             +------------------+------------------+
                                |
                    +-----------v-----------+
                    |  Amazon API Gateway   |
                    |  (REST + WebSocket)   |
                    +-----------+-----------+
                                |
                    +-----------v-----------+
                    |      AWS Lambda       |
                    |  (Auth, RBAC, CRUD,   |
                    |   Razorpay, Pre-sign) |
                    +---+-------+-------+---+
                        |       |       |
          +-------------+       |       +-------------+
          v                     v                     v
+-------------------+ +-------------------+ +-------------------+
|  Amazon DynamoDB  | | Private S3 Bucket | | Cognito + AWS SES |
| (Data + AuditLog) | | (Medical Reports) | | (Email OTP + Mail)|
+-------------------+ +-------------------+ +-------------------+
```

---

## 2. Repository Structure Proposal (Option B — Two Existing Repositories)

Per user decision, we preserve both existing public GitHub repositories without creating a third repository or converting to a monorepo:
- `https://github.com/nitig0070-rgb/doctor-appointment-web`
- `https://github.com/nitig0070-rgb/doctor-appointment-mobile`

### Proposed Layout in `doctor-appointment-web`
Keep the existing root `app/` structure (Next.js `16.5.0` scaffold) and host the shared `/backend`, `/infra`, and `/tests` folders cleanly alongside the Web source modules:

```text
doctor-appointment-web/
├── app/                         # Next.js App Router routes (root structure preserved)
│   ├── (auth)/
│   ├── (patient)/
│   ├── (doctor)/
│   ├── (admin)/
│   ├── globals.css
│   ├── layout.tsx
│   └── page.tsx
├── components/                  # Shared Web UI, layout, feedback components
├── features/                    # Web feature modules (auth, appointments, doctors, reports, etc.)
├── lib/                         # Web API client, Cognito helper, WebSocket client, schemas
├── public/                      # Static public assets
├── backend/                     # Shared AWS Lambda handlers, services, DynamoDB DAOs, Postman collection
│   ├── src/
│   │   ├── handlers/            # Lambda entry points (REST, WebSocket, Cognito triggers)
│   │   ├── services/            # Domain business logic (appointments, reports, razorpay, audit)
│   │   ├── repositories/        # DynamoDB DocumentClient accessors
│   │   ├── middleware/          # JWT verification, RBAC, rate limiting, validation
│   │   └── utils/
│   ├── scripts/                 # Seed script (>= 1,000 records)
│   ├── postman/                 # Postman collection JSON for all APIs
│   └── package.json             # Isolated backend dependencies & test runner
├── infra/                       # Infrastructure as Code
│   ├── sam_template_prod.json   # COE-required JSON SAM/CloudFormation template
│   └── samconfig.toml           # SAM deployment configuration template
├── tests/                       # Solution-level test suites
│   ├── backend/                 # Unit, integration, RBAC, SQLi/XSS, 1000-record pagination tests
│   └── web/                     # Web component & integration tests
├── docs/                        # Phase 1 architecture, role matrix, contracts & proposals
├── .agents/                     # Agent skills, instructions, and project history
├── .env.example
├── next.config.ts
├── tsconfig.json
└── README.md
```

### Proposed Layout in `doctor-appointment-mobile`
```text
doctor-appointment-mobile/
├── src/
│   ├── app/                     # Expo Router screens ((auth), (patient), (doctor), (admin))
│   ├── components/
│   ├── features/
│   ├── database/                # expo-sqlite schema, migrations, repositories
│   ├── services/                # API client, SecureStore auth, NetInfo sync queue, WebSocket
│   ├── hooks/
│   ├── types/
│   └── constants/
├── tests/                       # Unit + offline sync queue + repository tests
├── assets/
├── docs/
├── .agents/
├── app.json
├── eas.json                     # Android APK build profile (when EAS is configured)
├── .env.example
└── README.md
```

### Explicit Deviations from Assignment's Literal Folder Names
The assignment PDF mentions `/frontend-web`, `/frontend-mobile`, `/backend`, `/infra`, `/tests`. With two pre-existing separate repositories and preserved root `app/` layout, the exact mapping is:

| Assignment Folder | Actual Location in Our Setup | Rationale / Trade-off |
| :--- | :--- | :--- |
| `/frontend-web` | Root of `doctor-appointment-web` (`app/`, `components/`, `features/`, `lib/`, `public/`) | Preserves the existing `create-next-app` root `app/` layout, `tsconfig.json` `@/*` paths, commit history, and direct Vercel/Amplify root build without breaking changes. |
| `/frontend-mobile` | Separate repository `doctor-appointment-mobile` | Preserves the existing GitHub repository and remote (`origin/main`) without converting to a monorepo. |
| `/backend` | `doctor-appointment-web/backend/` | Keeps all Lambda APIs, Cognito triggers, DynamoDB DAOs, seed scripts, and Postman collection under version control without creating a 3rd GitHub repo. |
| `/infra` | `doctor-appointment-web/infra/` (includes `sam_template_prod.json`) | Keeps AWS SAM IaC alongside `/backend` for unified `sam validate` / `sam build` / `sam deploy`. |
| `/tests` | `doctor-appointment-web/tests/` + `doctor-appointment-mobile/tests/` | Backend, security, and Web tests reside in `doctor-appointment-web/tests/`; Mobile unit and offline-sync tests reside in `doctor-appointment-mobile/tests/`. |

*(Note: Ensure `doctor-appointment-web/tsconfig.json` and `eslint.config.mjs` cleanly isolate `backend/` if `backend/` has its own `package.json` and `tsconfig.json`, preventing Next.js typechecking/bundling from scanning Lambda server code.)*
