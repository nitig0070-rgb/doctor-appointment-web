# Doctor Appointment + Report System

Full-stack doctor appointment platform with a Next.js web application, a shared serverless API, and a separate Expo mobile client. Patients can find doctors, book appointments, pay online, and manage their medical reports and prescriptions. Doctors manage their profiles, availability, appointments, and prescriptions. Administrators manage platform users, doctor approvals, system settings, payments, audit records, and dashboard reporting.

## Live Links & Public Deliverables

| Resource | Link | Notes |
| --- | --- | --- |
| Live Web Portal (Vercel) | [doctor-appointment-web-dxtx.vercel.app](https://doctor-appointment-web-dxtx.vercel.app) | Next.js portal (`HTTP 200`; `/admin` requires an authorized `ADMIN` session). |
| Live AWS REST API Gateway | `https://0nia0bruwh.execute-api.ap-south-1.amazonaws.com/prod` | Deployed in `ap-south-1` (`GET /doctors` returns HTTP `401` without auth). |
| Public Android APK (Google Drive) | [Download Android APK](https://drive.google.com/file/d/1B-YThP7HNvKv_MGQy8YJJG4JigbBpWbE/view?usp=drive_link) | Signed v2 APK (`com.cybernetics.doctorappointment`, v`1.0.0`, `129.3 MB`, `minSdkVersion 24`, `targetSdkVersion 36`). Also tracked on [EAS Build](https://expo.dev/accounts/doctor-appointment-system-niti/projects/doctor-appointment-system/builds/1b7705e3-3266-4e66-9255-e87e1514cd89). |
| Public Postman Collection | [Open Postman Collection](https://drive.google.com/file/d/1-iK6YUBdf2azi-5K0s_dR05HpcQe4I0G/view?usp=drive_link) | `57` requests across `8` folders using placeholder collection variables only. |
| Walkthrough Demo Video | [Open Demo Video](https://drive.google.com/file/d/1xLrdd35b24pp2O2zigAMCnw13igmIh1v/view?usp=sharing) | Public Google Drive walkthrough video (`HTTP 200`). |
| Mobile repository | [doctor-appointment-mobile on GitHub](https://github.com/nitig0070-rgb/doctor-appointment-mobile) | Expo / React Native client (`/frontend-mobile`). |
| Web and backend repository | [doctor-appointment-web on GitHub](https://github.com/nitig0070-rgb/doctor-appointment-web) | This repository. |

> **Verification Scope:** Web + Backend (`31/32` suites / `144/145` backend tests + `1` skipped `dynamoLocal` test, `31/31` Web tests, Next.js build, `sam validate --lint`), Mobile (`9/9` Jest suites / `101/101` tests, `expo lint`, `expo-doctor` `20/20`), and live Lighthouse (Desktop `100` across all 4 categories; Mobile Performance `91`, A11y/Best Practices/SEO `100`) are verified. On-device APK install/launch remains unverified locally because the host has no attached ADB device and no Android emulator system images installed.

## Applications and Roles

### Patient

- Register and sign in using email verification and one-time codes.
- Browse approved doctors, view availability, and book appointments.
- Track appointment status and payments.
- Upload and view reports attached to authorized appointments.
- View prescriptions and notifications.

### Doctor

- Register and verify an email; new doctor profiles require administrator approval.
- Manage profile details and appointment slots after approval.
- Review assigned appointments and update their status.
- Access authorized patient information, reports, and prescriptions for assigned appointments.
- Create prescriptions and amend them with version history.

### Administrator

- View dashboard charts, audit logs, users, doctors, payments, and system configuration.
- Approve or reject doctor applications and manage user status/roles.
- Manage permitted payment and refund workflows.
- Admin functionality is web-focused; the mobile client blocks `ADMIN` sign-in.

Role permissions are verified by the backend from Cognito identity claims. The API does not trust role values supplied in request bodies.

## Main Features

- Email OTP authentication, registration confirmation, session refresh, and role-aware route guards.
- Appointment discovery, slot management, booking, status transitions, and audit logging.
- Private S3 medical report storage using short-lived pre-signed upload/download URLs.
- Prescription creation, retrieval, amendment, and version history.
- Razorpay payment order, verification, failure, and refund flows. Configure the intended Razorpay environment before use.
- In-app notifications and API Gateway WebSocket updates with polling/reconnect support.
- Input validation, JWT verification, server-side role authorization, rate limits, and idempotency controls.

## Architecture

This repository contains the web frontend, the TypeScript backend, AWS SAM infrastructure, and tests. The mobile application is maintained in the separate repository linked above.

```text
Next.js Web ─────┐                 ┌── Cognito (identity and OTP)
                 ├─ HTTPS / WSS ─ API Gateway ─ Lambda services
Expo Mobile ─────┘                 ├── DynamoDB (application data)
                                   ├── Private S3 (medical reports)
                                   └── Razorpay (payments)
```

| Area | Implementation |
| --- | --- |
| Web | Next.js App Router, React, TypeScript, Tailwind CSS |
| Mobile | Expo, React Native, Expo Router; separate repository |
| API | AWS API Gateway REST and WebSocket APIs, AWS Lambda (`nodejs22.x`, `arm64`) |
| Identity | Amazon Cognito User Pool with `PATIENT`, `DOCTOR`, and `ADMIN` groups |
| Database | DynamoDB single-table design with transactional updates and TTL records |
| Reports | Private S3 bucket; clients use constrained, expiring pre-signed URLs |
| Infrastructure | AWS SAM / CloudFormation in `infra/sam_template_prod.json` |
| Payments | Razorpay integration; credentials are server-side only |

## Repository Layout & Assignment Folder Mapping

| Assignment Folder Spec | Mapped Repository Path | Contents |
| --- | --- | --- |
| `/frontend-web` | `doctor-appointment-web/` (`app/`, `components/`, `features/`, `lib/`, `public/`) | Next.js 16 App Router patient, doctor, and admin portals |
| `/frontend-mobile` | `doctor-appointment-mobile/` (`src/`, `plugins/`, `app.json`, `eas.json`) | Expo SDK 58 Android mobile app with SQLCipher offline sync, S3 picker, and Razorpay |
| `/backend` | `doctor-appointment-web/backend/` | Serverless API router, Cognito triggers, services, repositories, Brevo/SES email & maintenance scripts |
| `/infra` | `doctor-appointment-web/infra/` | AWS SAM production template (`sam_template_prod.json`), secret bootstrap, and deployment scripts |
| `/tests` | `doctor-appointment-web/tests/` + `doctor-appointment-mobile/tests/` | Unit, integration, RBAC/security, RTL React UI, and Jest mobile suites |

```text
app/                 Next.js routes and role-specific pages
components/          Shared UI components
features/            Web feature modules (auth, appointments, reports, etc.)
lib/                 API, auth, realtime, and shared client utilities
public/              Static web assets
backend/src/         API routes, Lambda handlers, services, middleware, repositories
backend/scripts/     Backend packaging, 1,050-record seeder (`seed.ts`), and admin bootstrap (`bootstrapAdmin.ts`)
infra/               SAM template, configuration, secret bootstrap and deployment scripts
tests/web/           Web API, service, guard, realtime, and UI tests
tests/backend/       Backend unit, integration, and security tests
docs/                Architecture, role matrix, API contracts, and implementation notes
```

## Requirements

- Node.js 20 or newer and npm.
- For local web work: the repository dependencies installed with `npm install`.
- For backend checks/package: backend dependencies installed in `backend/`.
- For AWS deployment: AWS CLI v2, AWS SAM CLI, an authorized AWS session, and the required non-secret stack parameters and Secrets Manager values. Deployment creates or updates AWS resources and can incur charges.

## Run the Web Application

From the repository root:

```bash
npm install
```

Create `.env.local` from `.env.example` and configure the API URLs for the environment you intend to use. Do not commit `.env.local`.

```dotenv
NEXT_PUBLIC_API_BASE_URL=https://your-api-id.execute-api.ap-south-1.amazonaws.com/prod
NEXT_PUBLIC_WS_ENDPOINT=wss://your-websocket-id.execute-api.ap-south-1.amazonaws.com/prod
```

Start Next.js:

```bash
npm run dev
```

Open `http://localhost:3000`. The local frontend needs a reachable API with compatible Cognito, CORS, and WebSocket configuration. A successful page load alone does not verify authentication or backend connectivity.

### Web Environment Variables

| Variable | Purpose | Exposure |
| --- | --- | --- |
| `NEXT_PUBLIC_API_BASE_URL` | API Gateway REST base URL | Public client configuration; never put credentials in it. |
| `NEXT_PUBLIC_WS_ENDPOINT` | API Gateway WebSocket URL | Public client configuration; never put credentials in it. |

Do not put AWS access keys, Cognito client secrets, Razorpay secrets, OTP cryptographic keys, or other private credentials in `NEXT_PUBLIC_*` variables. Keep server secrets in AWS Secrets Manager or a local, untracked environment file where appropriate.

## Backend Development and Checks

The backend has its own `package.json` and dependency tree:

```bash
cd backend
npm install
npm run typecheck
npm test
```

Useful package scripts:

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | TypeScript check without emitting files. |
| `npm test` | Run backend Vitest unit/integration/security tests. |
| `npm run test:coverage` | Run tests with coverage reporting. |
| `npm run package:lambda` | Compile and package the Lambda ESM bundle. |
| `npm run test:dynamo-local` | Run the DynamoDB Local integration test (requires the configured local service). |

Backend local configuration is documented in [`backend/.env.example`](backend/.env.example). It contains placeholders only. Local backend execution may require AWS service configuration or DynamoDB Local; tests that mock AWS do not prove connectivity to deployed AWS services.

## API Overview

REST endpoints are defined in `backend/src/handlers/*Routes.ts`. The API includes these route groups:

- **Authentication:** patient/doctor registration, email confirmation/resend, OTP request/verification, session refresh, and current profile (`/me`).
- **Doctors:** approved doctor discovery, profiles, availability slots, and patient access for assigned doctors.
- **Appointments:** create, list, read, status transition, and delete/cancel workflows.
- **Reports:** request upload URL, confirm upload, list reports, and request authorized download URL.
- **Prescriptions:** create, amend, list by appointment or caller, read details, and view versions.
- **Payments:** appointment order, payment verification/failure, refunds, reconciliation, and Razorpay webhook.
- **Notifications and realtime:** list/read state, unread count, read-all, and WebSocket ticket issuance.
- **Administration:** dashboard charts, audit logs, user/doctor management, payments, and system configuration.

Authenticated routes use a Cognito JWT in `Authorization: Bearer <token>`. Public authentication flows and the payment webhook have route-specific unauthenticated handling. Exact request validation, role requirements, and response shapes are implemented in the backend route and service modules; use those modules as the source of truth when integrating.

## Deployments

### Web on Vercel

The deployed web portal is [doctor-appointment-web-dxtx.vercel.app/admin](https://doctor-appointment-web-dxtx.vercel.app/admin). For another Vercel deployment, configure the web project with this repository as its source and set `NEXT_PUBLIC_API_BASE_URL` and `NEXT_PUBLIC_WS_ENDPOINT` to the correct deployed API outputs. Add the deployed Vercel origin to the backend CORS allowlist. Never add server secrets to Vercel `NEXT_PUBLIC_*` variables.

### Backend on AWS SAM

`infra/README.md` contains the detailed AWS setup and deployment procedure. It uses `infra/scripts/bootstrap-secrets.ps1` to provision/update the encrypted Secrets Manager payload and `infra/scripts/deploy-backend.ps1` to package and deploy the SAM stack. The default stack and region are `cspl-doctor-appointment-prod` and `ap-south-1`.

Deployment requires choosing the intended email provider, verified sender configuration where SES is used, allowed CORS origin(s), Razorpay key ID, and the Secrets Manager/KMS ARNs. Do not paste secret values into source control, README files, command history, or public issue trackers. Review the SAM change set before approving resource changes.

### Android APK

The EAS `preview` profile builds a signed internal distribution APK (`com.cybernetics.doctorappointment`, version `1.0.0`, `minSdkVersion 24`, `targetSdkVersion 36`), published for submission via the [public Google Drive APK link](https://drive.google.com/file/d/1B-YThP7HNvKv_MGQy8YJJG4JigbBpWbE/view?usp=drive_link) and tracked on [EAS Build](https://expo.dev/accounts/doctor-appointment-system-niti/projects/doctor-appointment-system/builds/1b7705e3-3266-4e66-9255-e87e1514cd89). The `production` EAS profile outputs an Android App Bundle (`.aab`) for Play Store release. On-device APK install/launch remains pending due to missing local Android emulator system images and no attached ADB device.

## AWS Cost

The architecture is **100% serverless (`0` EC2/RDS/NAT Gateway instances)** to minimize fixed monthly cost:

| Service | Pricing Model & Tier | Estimated Monthly Demo/Low-Traffic Cost |
| --- | --- | --- |
| Amazon Cognito | Free tier covers up to `50,000` MAUs (`LITE`/standard tier) | `$0.00` |
| AWS Lambda (`arm64`, `256 MB`, 9 functions) | Free tier `1M` requests + `400,000` GB-sec/month; Graviton2 ~20% cheaper than x86 | `$0.00` |
| API Gateway (REST + WebSocket) | REST `$3.50`/M + WebSocket `$1.00`/M messages after Free Tier (`1M` calls/12 mo) | `$0.00 – $0.50` |
| Amazon DynamoDB (Single Table, `PAY_PER_REQUEST`) | `25 GB` + `25 WCU/RCU` equiv. free tier, pay-per-request otherwise | `$0.00 – $0.25` |
| Amazon S3 Private Reports Bucket | Standard storage `$0.023`/GB + Lifecycle staging cleanup (1 day) | `< $0.05` |
| AWS Secrets Manager + Customer-Managed KMS Key | `$0.40`/secret/month + `$1.00`/key/month + `$0.03`/10K requests | `~$1.45` |
| Transactional Email (Brevo Free Tier / optional SES) | Brevo free plan (`300` emails/day) or SES (`$0.10`/1,000 emails) | `$0.00` |
| Web Frontend (Vercel Hobby) | Free tier | `$0.00` |
| **Total Estimated Monthly Cost** | **Serverless, scale-to-zero compute** | **`~$1.50 – $2.25/month`** *(verify live usage in AWS Billing & Cost Explorer)* |

## 1-More-Week

If one additional engineering week were available:

1. **Automated Cross-Platform E2E Suite (Days 1–2):** Run headless Playwright suites for all 3 web portals (Patient, Doctor, Admin charts/audit log/doctor approval) plus Maestro/Detox native Android tests on a cloud device farm (offline sync, S3 binary upload, Razorpay Test Mode failure/refund).
2. **Custom Domain & Branded Email Reputation (Day 3):** Attach custom authenticated sending domain (`SPF`/`DKIM`/`DMARC`) for Brevo and move Amazon SES out of sandbox if needed as an automated failover provider.
3. **Production Hardening & Compliance (Days 4–5):** Enable DynamoDB Point-in-Time Recovery (PITR), add AWS WAF rate-limiting rules on public auth/webhook endpoints, and automate CloudWatch anomaly/error budget alerts.
4. **Play Store Release & Admin Ops CLI (Days 6–7):** Publish the EAS `production` `.aab` to Google Play Internal Testing and add CI workflows gating merges on SAM linting, coverage thresholds (`>= 80%`), and Lighthouse (`> 85`).

## Security and Privacy Notes

- Medical reports are stored in a private S3 bucket; do not make the bucket or objects public.
- Use pre-signed URLs only for the authorized upload/download flow, and do not log or share those URLs.
- The server determines identity and role from verified tokens; clients must not be treated as the source of authorization.
- Keep credentials and signing keys out of Git, Postman exports, screenshots, and frontend environment variables.
- Use test payment credentials during development. Do not switch to live payments without an intentional production configuration and review.
- Avoid sending real patient information in development or test environments.

## Project Documentation

- [`infra/README.md`](infra/README.md) — AWS SAM deployment and secret bootstrap details.
- [`docs/01-architecture-and-repo-plan.md`](docs/01-architecture-and-repo-plan.md) — system architecture and repository structure.
- [`docs/02-role-permission-matrix.md`](docs/02-role-permission-matrix.md) — role and permission model.
- [`docs/03-dynamodb-and-api-contracts.md`](docs/03-dynamodb-and-api-contracts.md) — data model and API contract notes.
- [`docs/04-security-realtime-uploads-and-local-dev.md`](docs/04-security-realtime-uploads-and-local-dev.md) — security, file upload, realtime, and local development design.
