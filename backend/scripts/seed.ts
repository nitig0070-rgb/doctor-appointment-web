import { loadBackendConfig } from "../src/config/env.js";
import { AppointmentRepository } from "../src/repositories/appointmentRepository.js";
import { DoctorRepository } from "../src/repositories/doctorRepository.js";
import { AwsDynamoDbAdapter } from "../src/repositories/dynamoAdapter.js";
import { seedAppointmentsDataset } from "../src/repositories/seedAppointments.js";

async function main() {
  const cfg = loadBackendConfig();
  if (!cfg.DYNAMODB_ENDPOINT && cfg.NODE_ENV === "development") {
    console.log(
      `Seeding DynamoDB table '${cfg.DYNAMODB_TABLE_NAME}' in region '${cfg.AWS_REGION}'...`
    );
  }
  const db = new AwsDynamoDbAdapter({
    tableName: cfg.DYNAMODB_TABLE_NAME,
    region: cfg.AWS_REGION,
    endpoint: cfg.DYNAMODB_ENDPOINT || undefined,
  });
  const doctors = new DoctorRepository(db);
  const appointments = new AppointmentRepository(db, doctors);
  const result = await seedAppointmentsDataset(db, appointments, { count: 1050 });
  console.log("Seed complete:", JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
