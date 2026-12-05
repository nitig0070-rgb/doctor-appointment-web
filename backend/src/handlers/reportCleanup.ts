import { loadBackendConfig } from "../config/env.js";
import { AwsCognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import { AwsS3StorageProvider } from "../providers/s3StorageProvider.js";
import { AppointmentRepository } from "../repositories/appointmentRepository.js";
import { AuditRepository } from "../repositories/auditRepository.js";
import { AwsDynamoDbAdapter } from "../repositories/dynamoAdapter.js";
import { DoctorRepository } from "../repositories/doctorRepository.js";
import { ReportRepository } from "../repositories/reportRepository.js";
import { UserRepository } from "../repositories/userRepository.js";
import { DoctorService } from "../services/doctorService.js";
import { ReportService, type CleanupSweepResult } from "../services/reportService.js";

export function createReportCleanupHandler(reportService?: ReportService) {
  return async function handleReportCleanup(): Promise<CleanupSweepResult> {
    if (reportService) {
      return reportService.runCleanupSweep();
    }

    const config = loadBackendConfig();
    const db = new AwsDynamoDbAdapter({
      tableName: config.DYNAMODB_TABLE_NAME,
      region: config.AWS_REGION,
      ...(config.DYNAMODB_ENDPOINT ? { endpoint: config.DYNAMODB_ENDPOINT } : {}),
    });
    const storage = new AwsS3StorageProvider({
      bucketName: config.REPORTS_BUCKET_NAME,
      region: config.AWS_REGION,
    });
    const doctors = new DoctorRepository(db);
    const audits = new AuditRepository(db);
    const cognito = new AwsCognitoAuthProvider({
      region: config.AWS_REGION,
      userPoolId: config.COGNITO_USER_POOL_ID,
      clientId: config.COGNITO_CLIENT_ID,
    });

    const service = new ReportService({
      reports: new ReportRepository(db),
      appointments: new AppointmentRepository(db, doctors),
      doctorService: new DoctorService({
        doctors,
        users: new UserRepository(db),
        cognito,
        audit: audits,
      }),
      storage,
      audits,
    });

    return service.runCleanupSweep();
  };
}

export const handler = createReportCleanupHandler();
