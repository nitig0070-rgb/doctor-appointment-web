import { loadBackendConfig } from "../config/env.js";
import { RateLimiter } from "../middleware/rateLimit.js";
import { AwsCognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import {
  AwsApiGatewayWebSocketPublisher,
  NoopWebSocketPublisher,
} from "../providers/websocketProvider.js";
import { AuditRepository } from "../repositories/auditRepository.js";
import { DoctorRepository } from "../repositories/doctorRepository.js";
import { AwsDynamoDbAdapter } from "../repositories/dynamoAdapter.js";
import { NotificationRepository } from "../repositories/notificationRepository.js";
import { UserRepository } from "../repositories/userRepository.js";
import { DoctorService } from "../services/doctorService.js";
import { NotificationService } from "../services/notificationService.js";

export function createDefaultNotificationServiceFromEnv(options?: {
  includeRateLimiter?: boolean;
  env?: Record<string, string | undefined>;
}): NotificationService {
  const config = loadBackendConfig(options?.env);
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
  const users = new UserRepository(db);
  const doctors = new DoctorRepository(db);
  const audits = new AuditRepository(db);
  const notifications = new NotificationRepository(db);
  const doctorService = new DoctorService({
    doctors,
    users,
    cognito,
    audit: audits,
  });
  const wsPublisher = config.WEBSOCKET_ENDPOINT
    ? new AwsApiGatewayWebSocketPublisher({
        endpoint: config.WEBSOCKET_ENDPOINT,
        region: config.AWS_REGION,
      })
    : new NoopWebSocketPublisher();

  return new NotificationService({
    notifications,
    users,
    doctors,
    doctorService,
    audits,
    wsPublisher,
    ...(options?.includeRateLimiter ? { rateLimiter: new RateLimiter(db) } : {}),
    enableNotificationEmails: config.ENABLE_NOTIFICATION_EMAILS === "true",
    wsEndpoint: config.WEBSOCKET_ENDPOINT,
  });
}
