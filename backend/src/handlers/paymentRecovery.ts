import { loadBackendConfig } from "../config/env.js";
import { createSecretsLoader, type SecretsLoader } from "../config/secrets.js";
import { AwsCognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import { resolveConfiguredEmailProvider } from "../providers/emailProvider.js";
import { HttpRazorpayProvider } from "../providers/razorpayProvider.js";
import {
  AwsApiGatewayWebSocketPublisher,
  NoopWebSocketPublisher,
} from "../providers/websocketProvider.js";
import { AppointmentRepository } from "../repositories/appointmentRepository.js";
import { AuditRepository } from "../repositories/auditRepository.js";
import { DoctorRepository } from "../repositories/doctorRepository.js";
import { AwsDynamoDbAdapter } from "../repositories/dynamoAdapter.js";
import { IdempotencyService } from "../repositories/idempotencyRepository.js";
import { NotificationRepository } from "../repositories/notificationRepository.js";
import { PaymentRepository } from "../repositories/paymentRepository.js";
import { UserRepository } from "../repositories/userRepository.js";
import { DoctorService } from "../services/doctorService.js";
import { NotificationService } from "../services/notificationService.js";
import {
  PaymentService,
  type PaymentRecoverySweepResult,
} from "../services/paymentService.js";

async function createDefaultPaymentService(
  customSecretsLoader?: SecretsLoader
): Promise<PaymentService> {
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

  const users = new UserRepository(db);
  const doctors = new DoctorRepository(db);
  const appointments = new AppointmentRepository(db, doctors);
  const audits = new AuditRepository(db);
  const payments = new PaymentRepository(db, audits);
  const idempotency = new IdempotencyService(db);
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
  const emailProvider =
    config.ENABLE_NOTIFICATION_EMAILS === "true"
      ? resolveConfiguredEmailProvider({ secrets, requireCredentials: false })
      : undefined;
  const notificationService = new NotificationService({
    notifications,
    users,
    doctors,
    doctorService,
    audits,
    wsPublisher,
    emailProvider,
    enableNotificationEmails: config.ENABLE_NOTIFICATION_EMAILS === "true",
    wsEndpoint: config.WEBSOCKET_ENDPOINT,
  });

  const razorpay = new HttpRazorpayProvider({
    keyId: config.RAZORPAY_KEY_ID,
    getKeySecret: async () => (await secretsLoader.getSecrets()).razorpayKeySecret,
  });

  return new PaymentService({
    payments,
    appointments,
    doctorService,
    audits,
    idempotency,
    razorpay,
    secretsLoader,
    onNotificationOutboxCreated: async (outboxId) => {
      await notificationService.processOutboxEvent(outboxId);
    },
  });
}

export function createPaymentRecoveryHandler(
  paymentService?: PaymentService,
  deps?: { secretsLoader?: SecretsLoader; logger?: (line: string) => void }
) {
  let cachedService: PaymentService | undefined = paymentService;
  const log = deps?.logger ?? ((line: string) => console.info(line));

  return async function handlePaymentRecovery(): Promise<PaymentRecoverySweepResult> {
    if (!cachedService) {
      cachedService = await createDefaultPaymentService(deps?.secretsLoader);
    }
    const result = await cachedService.runRecoverySweep();

    const hasExhaustedOrDeadLetter =
      result.webhooksDeadLettered > 0 ||
      result.ordersExhausted > 0 ||
      result.refundsExhausted > 0;

    log(
      JSON.stringify({
        event: hasExhaustedOrDeadLetter
          ? "PAYMENT_RECOVERY_EXHAUSTED_OR_DEAD_LETTER"
          : "PAYMENT_RECOVERY_SWEEP_COMPLETED",
        metrics: result,
      })
    );

    return result;
  };
}

export const handler = createPaymentRecoveryHandler();
