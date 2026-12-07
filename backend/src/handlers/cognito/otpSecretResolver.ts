import { loadBackendConfig } from "../../config/env.js";
import { createSecretsLoader, type SecretsLoader } from "../../config/secrets.js";
import { assertStrongSecret } from "../../security/otpCrypto.js";

/**
 * Resolves the HMAC secret for Cognito CUSTOM_AUTH OTP triggers.
 * Precedence: explicit dependency injection -> OTP_HMAC_SECRET env var -> APP_SECRETS_ARN (Secrets Manager).
 */
export function createOtpSecretResolver(deps?: {
  hmacSecret?: string;
  secretsLoader?: SecretsLoader;
}) {
  let cachedLoader: SecretsLoader | undefined = deps?.secretsLoader;

  return async function resolveOtpHmacSecret(): Promise<string> {
    if (deps?.hmacSecret !== undefined) {
      return assertStrongSecret(deps.hmacSecret, "OTP_HMAC_SECRET");
    }

    const envSecret = (process.env.OTP_HMAC_SECRET ?? "").trim();
    if (envSecret) {
      return assertStrongSecret(envSecret, "OTP_HMAC_SECRET");
    }

    const secretArn = (process.env.APP_SECRETS_ARN ?? "").trim();
    if (!cachedLoader && secretArn) {
      cachedLoader = createSecretsLoader({ config: loadBackendConfig() });
    }

    if (!cachedLoader) {
      return assertStrongSecret("", "OTP_HMAC_SECRET");
    }

    const secrets = await cachedLoader.getSecrets();
    return assertStrongSecret(secrets.otpHmacSecret ?? "", "OTP_HMAC_SECRET");
  };
}
