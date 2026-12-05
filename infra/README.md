# Infrastructure as Code (`/infra`)

This folder contains the AWS Serverless Application Model (SAM) / CloudFormation template for the **Doctor Appointment + Report System**.

## Files
- `sam_template_prod.json` — Production SAM template (No EC2):
  - **DynamoDB:** `DoctorAppointmentTable` (`PAY_PER_REQUEST`, `PK`/`SK`, `GSI1`, `GSI2`, `ttl`, SSE enabled)
  - **Private S3:** `MedicalReportsBucket` (all 4 `PublicAccessBlockConfiguration` flags enabled, AES256, HTTPS-only bucket policy, CORS for pre-signed PUT/GET)
  - **Cognito:** `DoctorAppointmentUserPool`, `DoctorAppointmentUserPoolClient` (`ALLOW_CUSTOM_AUTH`, `ALLOW_REFRESH_TOKEN_AUTH`), and Groups (`PATIENT`, `DOCTOR`, `ADMIN`)
  - **API Gateway:** `DoctorAppointmentRestApi` (stage throttling enabled) + `DoctorAppointmentWebSocketApi`
  - **AWS Lambda:** Cognito Custom Auth triggers (`PreSignUp`, `DefineAuthChallenge`, `CreateAuthChallenge`, `VerifyAuthChallengeResponse`), `RestApiRouterFunction`, and `WebSocketHandlerFunction`

## Local Validation (No AWS Account Needed)
Run structural and security validation tests from `backend/`:
```bash
npm run test
```

## Deployment (Requires AWS Account + SAM CLI + SSM Secrets)
Do **not** store secrets in Git. Provision SSM parameters before deploying:
- `/doctor-appointment/prod/razorpay-key-secret`
- `/doctor-appointment/prod/otp-hmac-secret`

Then build backend and deploy with SAM:
```bash
cd ../backend && npm run build
cd ../infra && sam validate -t sam_template_prod.json && sam deploy --config-file samconfig.toml
```
