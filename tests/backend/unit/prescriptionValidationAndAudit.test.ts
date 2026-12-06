import { describe, expect, it } from "vitest";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import {
  canonicalPrescriptionId,
  PrescriptionRepository,
} from "../../../backend/src/repositories/prescriptionRepository.js";
import {
  amendPrescriptionSchema,
  createPrescriptionSchema,
} from "../../../backend/src/services/prescriptionService.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

function keyOf(op: unknown): string {
  const rec = op as Record<string, Record<string, Record<string, string>>>;
  if (rec.conditionCheck) {
    return `${rec.conditionCheck.key!.PK}#${rec.conditionCheck.key!.SK}`;
  }
  if (rec.put) {
    return `${rec.put.item!.PK}#${rec.put.item!.SK}`;
  }
  if (rec.update) {
    return `${rec.update.key!.PK}#${rec.update.key!.SK}`;
  }
  return `${rec.delete!.key!.PK}#${rec.delete!.key!.SK}`;
}

describe("Prescription Validation, Transaction Composition & Audit Redaction", () => {
  it("validates multiple medicines strictly and rejects SQLi, XSS, empty arrays, and control characters", () => {
    const valid = createPrescriptionSchema.parse({
      medicines: [
        {
          name: "Amoxicillin",
          dosage: "500 mg",
          frequency: "Twice daily",
          duration: "5 days",
          instructions: "After food",
        },
        {
          name: "Paracetamol",
          dosage: "650 mg",
          frequency: "SOS fever",
          duration: "3 days",
        },
      ],
      prescribedDate: "2026-12-12",
      diagnosisSummary: "Upper respiratory infection",
      clinicalNotes: "Hydrate well and rest",
      followUpDate: "2026-12-19",
    });

    expect(valid.medicines).toHaveLength(2);

    // Reject empty medicines
    expect(() => createPrescriptionSchema.parse({ medicines: [] })).toThrow();

    // Reject unknown extra fields (.strict())
    expect(() =>
      createPrescriptionSchema.parse({
        medicines: [{ name: "Aspirin", dosage: "75 mg", frequency: "OD", duration: "7 days" }],
        doctorId: "spoofed_doc",
      })
    ).toThrow();

    // Reject SQLi and XSS payloads across fields
    expect(() =>
      createPrescriptionSchema.parse({
        medicines: [
          {
            name: "<script>alert(1)</script>",
            dosage: "500 mg",
            frequency: "OD",
            duration: "5 days",
          },
        ],
      })
    ).toThrow();

    expect(() =>
      createPrescriptionSchema.parse({
        medicines: [
          {
            name: "Amoxicillin",
            dosage: "500 mg",
            frequency: "OD",
            duration: "5 days",
          },
        ],
        clinicalNotes: "test' OR 1=1 --",
      })
    ).toThrow();

    expect(() =>
      amendPrescriptionSchema.parse({
        expectedVersion: 1,
        amendmentReason: "onclick=alert(1)",
        medicines: [
          { name: "Ibuprofen", dosage: "400 mg", frequency: "BD", duration: "3 days" },
        ],
      })
    ).toThrow();
  });

  it("composes 6-op create and 5-op amend transactions with distinct keys, ConditionChecks, and redacted audit operations", () => {
    const db = new InMemoryDynamoDbAdapter();
    const audits = new AuditRepository(db);
    const repo = new PrescriptionRepository(db, audits);
    const prescriptionId = canonicalPrescriptionId("appt-abc-123");
    expect(prescriptionId).toBe("rx_abc-123");

    const createOps = repo.buildCreateTransactionOps({
      appointmentId: "appt-abc-123",
      patientId: "usr_patient_1",
      doctorId: "doc_1",
      userId: "usr_doc_1",
      prescriptionId,
      prescribedDate: "2026-12-12",
      medicines: [
        { name: "Amoxicillin", dosage: "500 mg", frequency: "BD", duration: "5 days" },
      ],
      diagnosisSummary: "Acute tonsillitis",
      clinicalNotes: "Sensitive patient diagnosis notes",
      nowIso: "2026-12-12T05:00:00.000Z",
      auditContext: { ipAddress: "203.0.113.10", requestId: "req_1" },
    });

    expect(createOps).toHaveLength(6);
    expect(createOps[0]).toMatchObject({
      conditionCheck: {
        key: { PK: "APPT#appt-abc-123", SK: "META" },
        conditionExpression: "#st = :confirmed AND #doc = :doctorId",
      },
    });
    expect(createOps[1]).toMatchObject({
      conditionCheck: {
        key: { PK: "DOCTOR#doc_1", SK: "PROFILE" },
        conditionExpression: "#ap = :approved",
      },
    });
    expect(createOps[2]).toMatchObject({
      put: {
        item: { PK: "APPT_RX_LOCK#appt-abc-123", SK: "META" },
        conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      },
    });
    expect(createOps[3]).toMatchObject({
      put: {
        item: { PK: "APPT#appt-abc-123", SK: `PRESCRIPTION#${prescriptionId}` },
        conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      },
    });
    expect(createOps[4]).toMatchObject({
      put: {
        item: { PK: "APPT#appt-abc-123", SK: `PRESCRIPTION_VER#${prescriptionId}#0001` },
        conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      },
    });

    const createAuditJson = JSON.stringify(createOps[5]);
    expect(createAuditJson).toContain("PRESCRIPTION_CREATED");
    expect(createAuditJson).not.toContain("Amoxicillin");
    expect(createAuditJson).not.toContain("Acute tonsillitis");
    expect(createAuditJson).not.toContain("Sensitive patient diagnosis notes");

    // Distinctness across all 6 keys
    const createKeys = createOps.map(keyOf);
    expect(new Set(createKeys).size).toBe(6);

    const amendOps = repo.buildAmendTransactionOps({
      appointmentId: "appt-abc-123",
      patientId: "usr_patient_1",
      doctorId: "doc_1",
      userId: "usr_doc_1",
      prescriptionId,
      expectedVersion: 1,
      amendmentReason: "Dose reduction after lab check",
      prescribedDate: "2026-12-12",
      medicines: [
        { name: "Amoxicillin", dosage: "250 mg", frequency: "BD", duration: "5 days" },
      ],
      clinicalNotes: "Secret clinical note",
      nowIso: "2026-12-12T06:00:00.000Z",
      auditContext: { ipAddress: "203.0.113.10", requestId: "req_2" },
    });

    expect(amendOps).toHaveLength(5);
    expect(amendOps[0]).toMatchObject({
      conditionCheck: { key: { PK: "APPT#appt-abc-123", SK: "META" } },
    });
    expect(amendOps[1]).toMatchObject({
      conditionCheck: { key: { PK: "DOCTOR#doc_1", SK: "PROFILE" } },
    });
    expect(amendOps[2]).toMatchObject({
      update: {
        key: { PK: "APPT#appt-abc-123", SK: `PRESCRIPTION#${prescriptionId}` },
        conditionExpression:
          "#condVer = :condVer AND #condDoc = :condDoc AND #condAppt = :condAppt",
      },
    });
    expect(amendOps[3]).toMatchObject({
      put: {
        item: { PK: "APPT#appt-abc-123", SK: `PRESCRIPTION_VER#${prescriptionId}#0002` },
        conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      },
    });

    const amendAuditJson = JSON.stringify(amendOps[4]);
    expect(amendAuditJson).toContain("PRESCRIPTION_AMENDED");
    expect(amendAuditJson).not.toContain("250 mg");
    expect(amendAuditJson).not.toContain("Secret clinical note");
    expect(amendAuditJson).not.toContain("Dose reduction after lab check");

    const amendKeys = amendOps.map(keyOf);
    expect(new Set(amendKeys).size).toBe(5);
  });

  it("handles amend referencedReportIds metadata, missing head post-commit guard, and version pagination cursors", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const audits = new AuditRepository(db);
    const repo = new PrescriptionRepository(db, audits);
    const prescriptionId = canonicalPrescriptionId("appt-fallback-1");

    await db.put({
      item: {
        PK: "APPT#appt-fallback-1",
        SK: "META",
        entityKind: "APPOINTMENT",
        appointmentId: "appt-fallback-1",
        patientId: "usr_pat_1",
        doctorId: "doc_1",
        status: "CONFIRMED",
      },
    });
    await db.put({
      item: {
        PK: "DOCTOR#doc_1",
        SK: "PROFILE",
        entityKind: "DOCTOR_PROFILE",
        doctorId: "doc_1",
        approvalStatus: "APPROVED",
      },
    });

    await repo.createWithTransaction({
      appointmentId: "appt-fallback-1",
      patientId: "usr_pat_1",
      doctorId: "doc_1",
      userId: "usr_doc_1",
      prescriptionId,
      prescribedDate: "2026-12-12",
      medicines: [{ name: "Paracetamol", dosage: "500 mg", frequency: "BD", duration: "3 days" }],
      nowIso: "2026-12-12T05:00:00.000Z",
      auditContext: { ipAddress: "203.0.113.10", requestId: "req_c" },
    });

    const amended = await repo.amendWithTransaction({
      appointmentId: "appt-fallback-1",
      patientId: "usr_pat_1",
      doctorId: "doc_1",
      userId: "usr_doc_1",
      prescriptionId,
      expectedVersion: 1,
      amendmentReason: "Linked follow-up lab",
      prescribedDate: "2026-12-12",
      medicines: [{ name: "Paracetamol", dosage: "650 mg", frequency: "TDS", duration: "5 days" }],
      diagnosisSummary: "Viral fever",
      clinicalNotes: "Continue hydration",
      followUpDate: "2026-12-15",
      referencedReportIds: ["rpt_valid_1"],
      nowIso: "2026-12-12T06:00:00.000Z",
      auditContext: { ipAddress: "203.0.113.10", requestId: "req_a" },
    });
    expect(amended.referencedReportIds).toEqual(["rpt_valid_1"]);
    expect(amended.currentVersion).toBe(2);

    // Paginate versions with limit=1 so nextCursor is emitted and traversed
    const page1 = await repo.listVersions({
      appointmentId: "appt-fallback-1",
      prescriptionId,
      limit: 1,
    });
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeDefined();
    const page2 = await repo.listVersions({
      appointmentId: "appt-fallback-1",
      prescriptionId,
      limit: 1,
      cursor: page1.nextCursor,
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();

    // Cover fallback when amended head is unexpectedly absent after commit
    const vanishingDb = {
      transactWrite: async () => undefined,
      get: async () => null,
    } as unknown as InMemoryDynamoDbAdapter;
    const vanishingRepo = new PrescriptionRepository(vanishingDb, audits);
    await expect(
      vanishingRepo.amendWithTransaction({
        appointmentId: "appt-fallback-1",
        patientId: "usr_pat_1",
        doctorId: "doc_1",
        userId: "usr_doc_1",
        prescriptionId,
        expectedVersion: 1,
        amendmentReason: "Missing post commit",
        prescribedDate: "2026-12-12",
        medicines: [{ name: "Paracetamol", dosage: "500 mg", frequency: "BD", duration: "3 days" }],
        nowIso: "2026-12-12T06:00:00.000Z",
        auditContext: { ipAddress: "203.0.113.10", requestId: "req_m" },
      })
    ).rejects.toThrow("Amended prescription not found after commit");
  });
});
