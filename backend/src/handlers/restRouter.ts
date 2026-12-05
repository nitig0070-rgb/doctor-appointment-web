import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { loadBackendConfig } from "../config/env.js";
import { createAppointmentRoutes } from "../handlers/appointmentRoutes.js";
import { createAuthRoutes } from "../handlers/authRoutes.js";
import { createDoctorRoutes } from "../handlers/doctorRoutes.js";
import { createPrescriptionRoutes } from "../handlers/prescriptionRoutes.js";
import { createReportRoutes } from "../handlers/reportRoutes.js";
import { createCognitoJwtVerifier, type JwtVerifier } from "../middleware/auth.js";
import { createApiRouter, type RouteDefinition } from "../middleware/http.js";
import { RateLimiter } from "../middleware/rateLimit.js";
import { AwsCognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import { AwsS3StorageProvider } from "../providers/s3StorageProvider.js";
import { AppointmentRepository } from "../repositories/appointmentRepository.js";
import { AuditRepository } from "../repositories/auditRepository.js";
import { DoctorRepository } from "../repositories/doctorRepository.js";
import { AwsDynamoDbAdapter } from "../repositories/dynamoAdapter.js";
import { IdempotencyService } from "../repositories/idempotencyRepository.js";
import { PrescriptionRepository } from "../repositories/prescriptionRepository.js";
import { ReportRepository } from "../repositories/reportRepository.js";
import { UserRepository } from "../repositories/userRepository.js";
import { AppointmentService } from "../services/appointmentService.js";
import { AuthService } from "../services/authService.js";
import { DoctorService } from "../services/doctorService.js";
import { PrescriptionService } from "../services/prescriptionService.js";
import { ReportService } from "../services/reportService.js";

export interface RestRouterDependencies {
  authService: AuthService;
  doctorService: DoctorService;
  appointmentService: AppointmentService;
  reportService: ReportService;
  prescriptionService: PrescriptionService;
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
  >
): RouteDefinition[] {
  return [
    ...createAuthRoutes(deps.authService),
    ...createDoctorRoutes(deps.doctorService),
    ...createAppointmentRoutes(deps.appointmentService),
    ...createReportRoutes(deps.reportService),
    ...createPrescriptionRoutes(deps.prescriptionService),
  ];
}

export function createRestRouter(deps: RestRouterDependencies) {
  return createApiRouter({
    routes: buildRestRoutes(deps),
    jwtVerifier: deps.jwtVerifier,
    corsOrigin: deps.corsOrigin,
  });
}

function createDefaultDependencies(): RestRouterDependencies {
  const config = loadBackendConfig();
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
  const idempotency = new IdempotencyService(db);
  const rateLimiter = new RateLimiter(db);

  const authService = new AuthService({
    users,
    cognito,
    audit,
    rateLimiter,
    sessionEncryptionKey: config.SESSION_ENCRYPTION_KEY,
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
    jwtVerifier,
    corsOrigin: config.ALLOWED_CORS_ORIGIN,
  };
}

export function createRestRouterHandler(deps?: RestRouterDependencies) {
  let cachedRouter: ((event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>) | undefined;

  return async function handleRestApiEvent(
    event: APIGatewayProxyEvent
  ): Promise<APIGatewayProxyResult> {
    if (!cachedRouter) {
      cachedRouter = createRestRouter(deps ?? createDefaultDependencies());
    }
    return cachedRouter(event);
  };
}

export const handler = createRestRouterHandler();
