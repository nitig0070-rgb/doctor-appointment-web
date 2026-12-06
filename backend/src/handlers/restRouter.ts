import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { loadBackendConfig } from "../config/env.js";
import { createSecretsLoader, type SecretsLoader } from "../config/secrets.js";
import { createAppointmentRoutes } from "../handlers/appointmentRoutes.js";
import { createAuthRoutes } from "../handlers/authRoutes.js";
import { createDoctorRoutes } from "../handlers/doctorRoutes.js";
import { createPaymentRoutes } from "../handlers/paymentRoutes.js";
import { createPrescriptionRoutes } from "../handlers/prescriptionRoutes.js";
import { createReportRoutes } from "../handlers/reportRoutes.js";
import { createCognitoJwtVerifier, type JwtVerifier } from "../middleware/auth.js";
import { createApiRouter, toErrorResponse, type RouteDefinition } from "../middleware/http.js";
import { RateLimiter } from "../middleware/rateLimit.js";
import { AwsCognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import { HttpRazorpayProvider } from "../providers/razorpayProvider.js";
import { AwsS3StorageProvider } from "../providers/s3StorageProvider.js";
import { AppointmentRepository } from "../repositories/appointmentRepository.js";
import { AuditRepository } from "../repositories/auditRepository.js";
import { DoctorRepository } from "../repositories/doctorRepository.js";
import { AwsDynamoDbAdapter } from "../repositories/dynamoAdapter.js";
import { IdempotencyService } from "../repositories/idempotencyRepository.js";
import { PaymentRepository } from "../repositories/paymentRepository.js";
import { PrescriptionRepository } from "../repositories/prescriptionRepository.js";
import { ReportRepository } from "../repositories/reportRepository.js";
import { UserRepository } from "../repositories/userRepository.js";
import { AppointmentService } from "../services/appointmentService.js";
import { AuthService } from "../services/authService.js";
import { DoctorService } from "../services/doctorService.js";
import { PaymentService } from "../services/paymentService.js";
import { PrescriptionService } from "../services/prescriptionService.js";
import { ReportService } from "../services/reportService.js";

export interface RestRouterDependencies {
  authService: AuthService;
  doctorService: DoctorService;
  appointmentService: AppointmentService;
  reportService: ReportService;
  prescriptionService: PrescriptionService;
  paymentService: PaymentService;
  jwtVerifier: JwtVerifier;
  corsOrigin: string;
}

export function buildRestRoutes(
  deps: Pick<
    RestRouterDependencies,
    | "authService"
    | "doctorService"
    | "appointmentService"
    | "reportService"
    | "prescriptionService"
    | "paymentService"
  >
): RouteDefinition[] {
  return [
    ...createAuthRoutes(deps.authService),
    ...createDoctorRoutes(deps.doctorService),
    ...createAppointmentRoutes(deps.appointmentService),
    ...createReportRoutes(deps.reportService),
    ...createPrescriptionRoutes(deps.prescriptionService),
    ...createPaymentRoutes(deps.paymentService),
  ];
}

export function createRestRouter(deps: RestRouterDependencies) {
  return createApiRouter({
    routes: buildRestRoutes(deps),
    jwtVerifier: deps.jwtVerifier,
    corsOrigin: deps.corsOrigin,
  });
}

async function createDefaultDependencies(
  customSecretsLoader?: SecretsLoader
): Promise<RestRouterDependencies> {
  const config = loadBackendConfig();
  const secretsLoader = customSecretsLoader ?? createSecretsLoader({ config });
  const secrets = await secretsLoader.getSecrets();

  const db = new AwsDynamoDbAdapter({
    tableName: config.DYNAMODB_TABLE_NAME,
    region: config.AWS_REGION,
    ...(config.DYNAMODB_ENDPOINT ? { endpoint: config.DYNAMODB_ENDPOINT } : {}),
  });
  const cognito = new AwsCognitoAuthProvider({
    region: config.AWS_REGION,
    userPoolId: config.COGNITO_USER_POOL_ID,
    clientId: config.COGNITO_CLIENT_ID,
  });
  const storage = new AwsS3StorageProvider({
    bucketName: config.REPORTS_BUCKET_NAME,
    region: config.AWS_REGION,
  });

  const users = new UserRepository(db);
  const doctors = new DoctorRepository(db);
  const appointments = new AppointmentRepository(db, doctors);
  const reports = new ReportRepository(db);
  const audit = new AuditRepository(db);
  const prescriptions = new PrescriptionRepository(db, audit);
  const payments = new PaymentRepository(db, audit);
  const idempotency = new IdempotencyService(db);
  const rateLimiter = new RateLimiter(db);

  const authService = new AuthService({
    users,
    cognito,
    audit,
    rateLimiter,
    sessionEncryptionKey: secrets.sessionEncryptionKey ?? config.SESSION_ENCRYPTION_KEY,
  });
  const doctorService = new DoctorService({
    doctors,
    users,
    cognito,
    audit,
  });
  const appointmentService = new AppointmentService({
    appointments,
    doctors,
    doctorService,
    users,
    audit,
    idempotency,
  });
  const reportService = new ReportService({
    reports,
    appointments,
    doctorService,
    storage,
    audits: audit,
    rateLimiter,
  });
  const prescriptionService = new PrescriptionService({
    prescriptions,
    appointments,
    doctors,
    doctorService,
    reports,
    audits: audit,
    idempotency,
    rateLimiter,
  });
  const razorpay = new HttpRazorpayProvider({
    keyId: config.RAZORPAY_KEY_ID,
    getKeySecret: async () => (await secretsLoader.getSecrets()).razorpayKeySecret,
  });
  const paymentService = new PaymentService({
    payments,
    appointments,
    doctorService,
    audits: audit,
    idempotency,
    razorpay,
    secretsLoader,
    rateLimiter,
  });

  const jwtVerifier = createCognitoJwtVerifier({
    userPoolId: config.COGNITO_USER_POOL_ID,
    clientId: config.COGNITO_CLIENT_ID,
  });

  return {
    authService,
    doctorService,
    appointmentService,
    reportService,
    prescriptionService,
    paymentService,
    jwtVerifier,
    corsOrigin: config.ALLOWED_CORS_ORIGIN,
  };
}

export function createRestRouterHandler(
  deps?: RestRouterDependencies,
  options?: { secretsLoader?: SecretsLoader }
) {
  let cachedRouterPromise:
    | Promise<(event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>>
    | undefined;

  return async function handleRestApiEvent(
    event: APIGatewayProxyEvent
  ): Promise<APIGatewayProxyResult> {
    try {
      if (!cachedRouterPromise) {
        cachedRouterPromise = (async () => {
          const resolved = deps ?? (await createDefaultDependencies(options?.secretsLoader));
          return createRestRouter(resolved);
        })().catch((err) => {
          cachedRouterPromise = undefined;
          throw err;
        });
      }
      const router = await cachedRouterPromise;
      return await router(event);
    } catch (err) {
      const requestId = event.requestContext?.requestId ?? `req-${Date.now()}`;
      const corsOrigin = deps?.corsOrigin ?? loadBackendConfig().ALLOWED_CORS_ORIGIN;
      return toErrorResponse(err, requestId, corsOrigin);
    }
  };
}

export const handler = createRestRouterHandler();
