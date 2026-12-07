# Infrastructure as Code (`/infra`)

This folder contains the AWS Serverless Application Model (SAM) / CloudFormation template for the **Doctor Appointment + Report System**.

## Files
- `sam_template_prod.json` — Production SAM template (No EC2):
  - **DynamoDB:** `DoctorAppointmentTable` (`PAY_PER_REQUEST`, `PK`/`SK`, `GSI1`, `GSI2`, `ttl`, SSE enabled)
  - **Private S3:** `MedicalReportsBucket` (all 4 `PublicAccessBlockConfiguration` flags enabled, AES256, HTTPS-only bucket policy, CORS for pre-signed PUT/GET)
  - **Cognito:** `DoctorAppointmentUserPool`, `DoctorAppointmentUserPoolClient` (`ALLOW_CUSTOM_AUTH`, `ALLOW_REFRESH_TOKEN_AUTH`), and Groups (`PATIENT`, `DOCTOR`, `ADMIN`)
  - **API Gateway:** `DoctorAppointmentRestApi` (stage throttling enabled) + `DoctorAppointmentWebSocketApi`
  - **AWS Lambda (`nodejs22.x`, `arm64`, bundled ESM under `../backend/dist-lambda/`):** Cognito Custom Auth triggers (`PreSignUp`, `DefineAuthChallenge`, `CreateAuthChallenge`, `VerifyAuthChallengeResponse`), `RestApiRouterFunction`, `WebSocketHandlerFunction`, `ReportCleanupFunction`, `PaymentRecoveryFunction`, and `NotificationRecoveryFunction`
- `samconfig.toml` — Default SAM deploy settings (`stack_name = "cspl-doctor-appointment-prod"`, `region = "ap-south-1"`)
- `scripts/bootstrap-secrets.ps1` — Provisions a KMS key + Secrets Manager secret holding `razorpayKeySecret`, `razorpayWebhookSecret`, `otpHmacSecret`, and `sessionEncryptionKey` without writing secrets to Git
- `scripts/deploy-backend.ps1` — Packages `backend/dist-lambda/`, validates `sam_template_prod.json`, deploys with SAM CLI, and prints non-secret stack outputs

## Local Validation (No AWS Account Needed)
Build the Lambda ESM bundle (verifies all 9 handlers import cleanly with production `node_modules`) and run all backend unit/security/SAM tests:
```powershell
cd ..\backend
npm run package:lambda
npm run test
```

## Windows Deployment Prerequisites (AWS Account Required)
1. **Configure AWS CLI v2 credentials** (if `aws sts get-caller-identity` is unauthenticated):
   ```powershell
   & "C:\Program Files\Amazon\AWSCLIV2\aws.exe" login
   # or: & "C:\Program Files\Amazon\AWSCLIV2\aws.exe" configure
   & "C:\Program Files\Amazon\AWSCLIV2\aws.exe" sts get-caller-identity
   ```
2. **Install AWS SAM CLI** (if `sam` is not yet installed):
   ```powershell
   winget install Amazon.SAM-CLI
   ```
3. **Verify your Amazon SES sender identity (`SesFromEmail`)** in `ap-south-1`. Login OTPs for both web and mobile are sent by the shared backend through SES, so this must be a real verified address. While your AWS account is in **Amazon SES Sandbox**, SES also requires each test recipient email address to be verified in SES Identities; passing `-SesIdentityArn "arn:aws:ses:<region>:<account>:identity/<SesFromEmail>"` upgrades Cognito sign-up confirmation emails from Cognito's 50/day default sender to SES.
4. **Provision the KMS-encrypted Secrets Manager secret** (never commit secrets or rely on CloudFormation `NoEcho` alone):
   ```powershell
   cd C:\Users\Pc\Documents\Doctor-Appointment-System\doctor-appointment-web\infra
   .\scripts\bootstrap-secrets.ps1 -StageName prod -Region ap-south-1
   ```
   Copy the non-secret `AppSecretsArn` and `AppSecretsKmsKeyArn` printed by the script.
5. **Deploy the serverless stack**:
   ```powershell
   .\scripts\deploy-backend.ps1 `
     -StageName prod `
     -Region ap-south-1 `
     -AppSecretsArn "<AppSecretsArn>" `
     -AppSecretsKmsKeyArn "<AppSecretsKmsKeyArn>" `
     -RazorpayKeyId "rzp_test_<your_key_id>" `
     -SesFromEmail "<verified-ses-sender@domain.com>" `
     -SesIdentityArn "arn:aws:ses:ap-south-1:<account-id>:identity/<verified-ses-sender@domain.com>" `
     -AllowedCorsOrigin "https://<your-web-domain>"
   ```
6. **Connect Clients & Seed Sample Data** using the stack outputs (`RestApiUrl`, `WebSocketUrl`, `DynamoTableName`):
   - Set `NEXT_PUBLIC_API_BASE_URL` / `NEXT_PUBLIC_WS_ENDPOINT` in `doctor-appointment-web/.env.local` (or hosting config)
   - Set `EXPO_PUBLIC_API_BASE_URL` / `EXPO_PUBLIC_WS_ENDPOINT` in `doctor-appointment-mobile/.env.local`
