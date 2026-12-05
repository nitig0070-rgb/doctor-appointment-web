import { describe, expect, it } from "vitest";
import { loadBackendConfig } from "../../../backend/src/config/env.js";

describe("loadBackendConfig", () => {
  it("loads safe non-secret defaults when optional vars are omitted", () => {
    const cfg = loadBackendConfig({});
    expect(cfg.NODE_ENV).toBe("development");
    expect(cfg.AWS_REGION).toBe("ap-south-1");
    expect(cfg.DYNAMODB_TABLE_NAME).toBe("DoctorAppointmentTable-dev");
    expect(cfg.RAZORPAY_KEY_SECRET).toBe("");
    expect(cfg.OTP_HMAC_SECRET).toBe("");
  });

  it("parses explicit environment overrides", () => {
    const cfg = loadBackendConfig({
      NODE_ENV: "production",
      AWS_REGION: "us-east-1",
      DYNAMODB_TABLE_NAME: "DoctorAppointmentTable-prod",
      ALLOWED_CORS_ORIGIN: "https://app.example.com",
    });
    expect(cfg.NODE_ENV).toBe("production");
    expect(cfg.AWS_REGION).toBe("us-east-1");
    expect(cfg.DYNAMODB_TABLE_NAME).toBe("DoctorAppointmentTable-prod");
    expect(cfg.ALLOWED_CORS_ORIGIN).toBe("https://app.example.com");
  });

  it("rejects invalid NODE_ENV values", () => {
    expect(() => loadBackendConfig({ NODE_ENV: "invalid" })).toThrow();
  });
});
