import { loadBackendConfig } from "../config/env.js";
import { createSecretsLoader, type SecretsLoader } from "../config/secrets.js";
import { AwsCognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import { HttpRazorpayProvider } from "../providers/razorpayProvider.js";
import { AppointmentRepository } from "../repositories/appointmentRepository.js";
import { AuditRepository } from "../repositories/auditRepository.js";
import { DoctorRepository } from "../repositories/doctorRepository.js";
import { AwsDynamoDbAdapter } from "../repositories/dynamoAdapter.js";
import { IdempotencyService } from "../repositories/idempotencyRepository.js";
import { PaymentRepository } from "../repositories/paymentRepository.js";
import { UserRepository } from "../repositories/userRepository.js";
import { DoctorService } from "../services/doctorService.js";
import {
  PaymentService,
  type PaymentRecoverySweepResult,
} from "../services/paymentService.js";

async function createDefaultPaymentService(
  customSecretsLoader?: SecretsLoader
): Promise<PaymentService> {
  const config = loadBackendConfig();
  const secretsLoader = customSecretsLoader ?? createSecretsLoader({ config });
  await secretsLoader.getSecrets();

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

  const doctors = new DoctorRepository(db);
  const appointments = new AppointmentRepository(db, doctors);
  const audits = new AuditRepository(db);
  const payments = new PaymentRepository(db, audits);
  const idempotency = new IdempotencyService(db);
  const doctorService = new DoctorService({
    doctors,
    users: new UserRepository(db),
    cognito,
    audit: audits,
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
