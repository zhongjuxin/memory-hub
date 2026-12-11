/** Authenticated credential envelope only. Legacy base64 is never decoded on runtime paths. */
import { CredentialProtectionError, type CredentialScope, type CredentialSecretBox } from "./secretbox.js";
export { createCredentialSecretBox, CredentialProtectionError } from "./secretbox.js";
export type { CredentialScope, CredentialSecretBox, CredentialKeyOptions } from "./secretbox.js";

export function encodeSecret(plain: string, scope: CredentialScope, box?: CredentialSecretBox): string {
  if (!box) throw new CredentialProtectionError("CREDENTIAL_KEY_UNAVAILABLE");
  return box.seal(plain, scope);
}

/** Missing rows are handled by the store; an unreadable existing credential is an explicit error. */
export function decodeSecret(envelope: string, scope: CredentialScope, box?: CredentialSecretBox): string {
  if (envelope && !envelope.startsWith("ksc:")) {
    throw new CredentialProtectionError("CREDENTIAL_LEGACY_MIGRATION_REQUIRED");
  }
  if (!box) throw new CredentialProtectionError("CREDENTIAL_KEY_UNAVAILABLE");
  return box.open(envelope, scope);
}
