# AI Agent Instructions — Doctor Appointment & Report System (Web)

## 1. Project Purpose

Build the web client for **Option C: Doctor Appointment + Report System**.

Core workflow:
1. A patient registers/signs in using email OTP.
2. A patient views doctors/availability and books an appointment slot.
3. A doctor reviews and confirms or rejects the appointment.
4. A patient uploads a medical report.
5. A doctor views the report securely and adds a prescription.
6. Users receive in-app and email notifications; appointment/payment status updates appear without a manual page refresh.

This web app is one client of a shared system. It must use the same Cognito user pool and backend APIs as the React Native app.

## 2. Non-Negotiable Assignment Requirements

Follow the assignment PDF and COE instructions. Do not silently omit requirements.

### Web
- Next.js App Router.
- Responsive on mobile and desktop.
- Target page load under 2 seconds.
- Lighthouse performance score greater than 85.

### Shared backend and platform
- All application APIs run on AWS Lambda behind API Gateway.
- DynamoDB is the primary application database. Do not use MongoDB, MySQL, or PostgreSQL.
- S3 bucket must remain private. Medical files must only be accessed through short-lived pre-signed URLs after authorization.
- AWS Cognito/JWT for authentication.
- No EC2.
- Never commit secrets, access keys, tokens, or real patient data.

### Functional requirements
- Real email OTP verification at registration and login; no fake/mock login in the submitted product.
- Roles: Admin, User, Other (define exact domain mapping, e.g. Admin, Patient, Doctor, before implementation).
- Server-side role checks. Non-admin users must be blocked from admin pages and admin APIs; hiding a link is not authorization.
- CRUD with pagination, search, and filters. Demonstrate at least 1,000 records using seeded/test data.
- Upload only PDF/JPG/PNG, maximum 5 MB.
- Real-time status updates without refreshing the page.
- Razorpay Test Mode: demonstrate success, failure, and refund flows.
- In-app and email notifications.
- Audit log in DynamoDB: who performed what action and when.
- Admin dashboard charts: daily counts and status-wise counts.
- Security: validation, rate limiting, safe authorization, and tests showing SQL injection/XSS-style payloads are rejected or safely handled. Use DynamoDB-safe query patterns; never build raw SQL.

### Code quality and submission
- At least 40 meaningful commits across the project repositories; do not create one large dump commit.
- Required top-level project folders across the solution: `/frontend-web`, `/frontend-mobile`, `/backend`, `/infra`, `/tests`. This repository is the web client; coordinate the other folders/repositories as agreed in the parent workspace.
- Backend test coverage must meet the assignment minimum of 70%; COE development instructions set a stricter target of 100% backend coverage. Aim for 100%, report actual measured coverage honestly.
- README must explain architecture, setup/run in under 10 minutes, estimated AWS cost, and “What I would do with one more week”.
- Infrastructure as Code using AWS SAM/CloudFormation, CDK, or Terraform for Lambda, DynamoDB, and S3. COE specifically asks for JSON CloudFormation/SAM template at `/infra/sam_template_prod.json`.
- Submission includes hosted web URL, APK link, public GitHub repository, public 3-minute demo video, and Postman collection for all APIs. A localhost/private/404 web link is not acceptable.

## 3. Required Technology

- Next.js App Router (use the version already scaffolded unless a deliberate upgrade is approved).
- TypeScript.
- React.
- CSS Modules or the styling system already selected in the repository; keep styling consistent.
- AWS Cognito for identity and email OTP flows.
- API Gateway + AWS Lambda for API calls.
- DynamoDB for application data.
- Private S3 for reports.
- Razorpay Test Mode for payment simulation.
- A real-time mechanism supported by the backend (evaluate API Gateway WebSocket, AppSync, or a controlled polling fallback before choosing).
- Testing: use the repository's existing test tooling; add component/integration tests where useful.

Do not introduce a second database or an Express server.

## 4. Web Architecture and Folder Structure

Use feature-oriented modules with clear separation between route composition, UI, domain logic, API access, and shared utilities. Keep Next.js route files thin.

```text
doctor-appointment-web/
├── .agents/
│   ├── history/
│   └── skills/
│       ├── instructions.md
│       └── skills.yaml
├── public/
│   ├── icons/
│   └── images/
├── src/
│   ├── app/
│   │   ├── (auth)/
│   │   │   ├── login/page.tsx
│   │   │   └── verify-otp/page.tsx
│   │   ├── (patient)/
│   │   │   ├── patient/layout.tsx
│   │   │   ├── patient/dashboard/page.tsx
│   │   │   ├── patient/doctors/page.tsx
│   │   │   ├── patient/appointments/page.tsx
│   │   │   ├── patient/reports/page.tsx
│   │   │   └── patient/prescriptions/page.tsx
│   │   ├── (doctor)/
│   │   │   └── doctor/...
│   │   ├── (admin)/
│   │   │   └── admin/...
│   │   ├── api/                 # Only if a Next.js route handler/BFF is justified
│   │   ├── layout.tsx
│   │   ├── page.tsx
│   │   ├── error.tsx
│   │   ├── loading.tsx
│   │   └── not-found.tsx
│   ├── components/
│   │   ├── ui/
│   │   ├── layout/
│   │   └── feedback/
│   ├── features/
│   │   ├── auth/
│   │   ├── appointments/
│   │   ├── doctors/
│   │   ├── reports/
│   │   ├── prescriptions/
│   │   ├── payments/
│   │   ├── notifications/
│   │   └── admin-dashboard/
│   ├── lib/
│   │   ├── api/
│   │   ├── auth/
│   │   ├── config/
│   │   ├── realtime/
│   │   └── validation/
│   ├── hooks/
│   ├── types/
│   ├── utils/
│   └── styles/
├── tests/
│   ├── unit/
│   ├── integration/
│   └── e2e/
├── .env.example
├── README.md
└── package.json
```

Within each `features/<feature>/`, prefer:
```text
feature/
├── components/
├── hooks/
├── services/
├── schemas/
├── types/
└── index.ts
```

Rules:
- Server Components by default. Add `"use client"` only for interactive/browser-dependent components.
- Keep route `page.tsx` files focused on composition and data loading.
- Keep API calls in typed service modules, not scattered through components.
- Centralize validation schemas and shared types.
- Do not put AWS credentials or privileged secrets in browser code.
- Never trust a role or user ID supplied by the browser; derive identity from the verified Cognito token on the backend.
- Do not expose S3 object keys or permanent object URLs as public access.
- Avoid giant components, duplicated API logic, and unnecessary dependencies.

## 5. Authentication and Authorization

- Use the shared Cognito User Pool and the exact email OTP configuration agreed for registration and login.
- Support the domain roles Admin, Patient/User, and Doctor/Other as decided in the domain model. Confirm role names and permissions before coding.
- Store only the minimum client session state needed. Do not store passwords or OTP values.
- Every protected backend request must carry a valid Cognito access token; backend verifies token signature, issuer, audience/client, expiry, and claims.
- Protect admin routes in the UI for navigation and user experience, but enforce authorization again in Lambda.
- Handle expired sessions, sign-out, OTP resend limits, and unauthorized responses.
- Never implement a fake login or hard-coded admin account.

Illustrative client-side API call (adapt to the chosen Cognito library and token provider):
```ts
export async function apiRequest<T>(
  path: string,
  accessToken: string,
  init: RequestInit = {}
): Promise<T> {
  const response = await fetch(`${process.env.NEXT_PUBLIC_API_BASE_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      ...init.headers,
    },
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error(`API request failed: ${response.status}`);
  }
  return response.json() as Promise<T>;
}
```
Do not assume this example handles file uploads; multipart and pre-signed upload requests need separate handling.

## 6. API and Data Contract Rules

- The backend is the source of truth. Do not invent endpoints or DynamoDB access in the browser.
- Agree request/response schemas with the backend before implementing each feature.
- Use typed request/response DTOs and consistent error responses.
- Support pagination using opaque cursors where appropriate; do not load thousands of records in one request.
- Search/filter parameters must be validated by the backend.
- Include loading, empty, success, validation-error, unauthorized, and server-error UI states.
- Generate/update the Postman collection JSON for every API as part of backend delivery; keep the collection in the shared project or `/backend/postman/` as agreed.
- Document each endpoint, method, auth requirement, request body, response, and error codes.

## 7. Reports and Secure File Upload

- Accept only PDF, JPG, and PNG; maximum 5 MB.
- Validate file size and type in the UI for immediate feedback, but repeat all validation on the backend.
- Keep the S3 bucket private.
- Upload/download only through short-lived pre-signed URLs issued after backend authorization.
- Store the S3 object key and metadata in DynamoDB; never store file bytes in DynamoDB.
- Do not log report contents, signed URLs, or sensitive patient information.
- COE notes Multer for file handling. This needs an explicit architecture decision because direct browser-to-S3 pre-signed upload does not require Multer in the Lambda request path. Before implementation, present options and get approval; preserve the assignment's private S3 + pre-signed URL security requirement.

## 8. Realtime, Payments, and Notifications

- Status changes must appear without a manual refresh. Before coding, compare WebSocket/API Gateway, AppSync, and polling options; recommend one based on implementation time, AWS cost, and mobile/web support.
- Razorpay must remain in Test Mode for the assignment. Never trust a client-side payment-success flag. Verify payment signatures/server-side status and implement success, failure, and refund handling through backend APIs.
- Show payment and appointment states clearly.
- Display in-app notifications and reflect email notification status where supported. Do not expose private notification data across users.

## 9. Performance, Accessibility, and Security

- Target under 2-second load and Lighthouse score above 85; measure rather than claim.
- Use optimized images, sensible code splitting, server rendering where suitable, and avoid unnecessary client bundles.
- Use semantic HTML, keyboard-accessible controls, visible focus, labels, and responsive layouts.
- Validate and encode untrusted data; avoid unsafe HTML rendering and `dangerouslySetInnerHTML`.
- Never put secrets in `NEXT_PUBLIC_*` variables.
- Handle rate-limit responses and avoid aggressive retry loops.
- Do not reveal whether another user's private report exists or expose another user's appointment details.
- Add tests for role bypass attempts, invalid inputs, oversized/unsupported uploads, and XSS-like payloads.

## 10. Development Workflow — Follow Every Time

At the beginning of every new AI chat:
1. Read `.agents/skills/skills.yaml`.
2. Read this `instructions.md` completely.
3. Summarize the rules and confirm understanding before coding.

For each feature:
1. Discuss requirements first. Do not implement immediately.
2. List feasible approaches, trade-offs, and a recommendation in a Markdown file so the student can learn.
3. Identify data model/API dependencies and setup accounts/secrets required.
4. Implement database/infrastructure and backend API first; coordinate with backend repository.
5. Then implement the web client.
6. Write/update tests and run them.
7. Ask the student to manually verify the feature.
8. Do not commit until the student confirms manual verification and explicitly approves the commit.
9. Update `.agents/history/` with what changed, design decisions, commands/setup, tests/results, and likely interview/viva questions with concise answers.

Always obtain explicit approval before modifying files, installing dependencies, changing configuration, deploying infrastructure, or committing. Never claim tests/deployments passed unless actually run and verified.

## 11. Environment and Secrets

- Keep local secrets in ignored `.env.local`; provide `.env.example` with placeholder names only.
- Typical public config may include `NEXT_PUBLIC_API_BASE_URL` and Cognito public identifiers if required by the chosen SDK. Never put AWS secret keys, Razorpay secret, or privileged credentials in client-exposed variables.
- Verify `.env*` secrets are ignored by Git.
- Use separate development/test/production configuration.
- Do not ask the user to paste secrets into chat.

## 12. Testing and Definition of Done

For each feature:
- Unit-test validation and feature logic.
- Test API integration against a development/test backend.
- Test role-specific screens and forbidden access.
- Test responsive layouts and loading/error/empty states.
- Run lint, typecheck, and production build.
- Measure Lighthouse on the deployed or representative build.
- Report actual results, unresolved issues, and manual test steps.

A feature is not done until the student manually verifies it and approves the commit.

## 13. Required Documentation and Deliverables

Maintain:
- README: architecture, setup under 10 minutes, environment variables, AWS cost estimate, deployment, and one-more-week note.
- Architecture diagram and API contract.
- Postman collection JSON for all backend APIs.
- `.agents/history/` implementation notes and viva questions.
- Deployment notes with actual hosted web URL after successful deployment.
- Demo checklist for the 3-minute public video: two roles, offline behavior demonstrated on mobile, report upload, and payment failure.
