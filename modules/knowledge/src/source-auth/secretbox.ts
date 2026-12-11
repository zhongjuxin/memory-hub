import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export type CredentialProtectionCode =
  | "CREDENTIAL_KEY_UNAVAILABLE" | "CREDENTIAL_KEY_INVALID"
  | "CREDENTIAL_SCOPE_INVALID" | "CREDENTIAL_AUTH_FAILED"
  | "CREDENTIAL_ENVELOPE_INVALID" | "CREDENTIAL_LEGACY_MIGRATION_REQUIRED";

/** Stable, secret-free errors. Never attach key material, ciphertext, scope or native crypto errors. */
export class CredentialProtectionError extends Error {
  constructor(readonly code: CredentialProtectionCode) {
    super(code);
    this.name = "CredentialProtectionError";
  }
}

export interface CredentialScope {
  serviceId: string;
  teamId: string;
  resourceType: "code-graph" | "wiki";
  resourceId: string;
  providerId: string;
}

export interface CredentialSecretBox {
  seal(plain: string, scope: CredentialScope): string;
  open(envelope: string, scope: CredentialScope): string;
}

export type CredentialKeyOptions =
  | { candidateDataRoot: string; createKeyIfMissing?: boolean; serverKeyFile?: never }
  | { serverKeyFile: string; candidateDataRoot?: never; createKeyIfMissing?: never };

export const CREDENTIAL_ENVELOPE_PREFIX = "ksc:aes-256-gcm:v1:";
const MAX_BYTES = 1024 * 1024;

function aad(scope: CredentialScope): Buffer {
  if (!scope || ![scope.serviceId, scope.teamId, scope.resourceId, scope.providerId].every(
    (v) => typeof v === "string" && v.length > 0 && v.length <= 4096,
  ) || !["code-graph", "wiki"].includes(scope.resourceType)) {
    throw new CredentialProtectionError("CREDENTIAL_SCOPE_INVALID");
  }
  // Ordered JSON prevents delimiter ambiguity; domain and version prevent cross-protocol replay.
  return Buffer.from(JSON.stringify(["knowledge-source-credential", 1, scope.serviceId,
    scope.teamId, scope.resourceType, scope.resourceId, scope.providerId]), "utf8");
}

function readKey(path: string): Buffer {
  let fd: number | undefined;
  try {
    if (!isAbsolute(path) || realpathSync(path) !== resolve(path)) throw new Error();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o777) !== 0o600 ||
      st.uid !== process.getuid?.() || st.size !== 32) throw new Error();
    const key = readFileSync(fd);
    if (key.length !== 32) throw new Error();
    return key;
  } catch {
    throw new CredentialProtectionError("CREDENTIAL_KEY_INVALID");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Explicit dependency injection only: never reads process.env, defaults or deployment key locations.
 * Candidate provisioning must be explicitly requested; a missing restart key is never regenerated.
 * Server keyfiles are read-only and must already be a private, owner-controlled 32-byte file.
 */
export function createCredentialSecretBox(options: CredentialKeyOptions): CredentialSecretBox {
  let key: Buffer;
  if (options.serverKeyFile && !options.candidateDataRoot) {
    key = readKey(options.serverKeyFile);
  } else if (options.candidateDataRoot && !options.serverKeyFile) {
    const root = options.candidateDataRoot;
    if (!isAbsolute(root)) throw new CredentialProtectionError("CREDENTIAL_KEY_INVALID");
    try {
      if (options.createKeyIfMissing) mkdirSync(root, { recursive: true, mode: 0o700 });
      const st = statSync(root);
      if (realpathSync(root) !== resolve(root) || !st.isDirectory() ||
        (st.mode & 0o777) !== 0o700 || st.uid !== process.getuid?.()) throw new Error();
      const path = join(root, "source-credentials.key");
      if (options.createKeyIfMissing) {
        let fd: number | undefined;
        const generated = randomBytes(32);
        try {
          fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          writeFileSync(fd, generated);
          fsyncSync(fd);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        } finally {
          generated.fill(0);
          if (fd !== undefined) closeSync(fd);
        }
      }
      key = readKey(path);
    } catch {
      throw new CredentialProtectionError("CREDENTIAL_KEY_INVALID");
    }
  } else {
    throw new CredentialProtectionError("CREDENTIAL_KEY_UNAVAILABLE");
  }

  return Object.freeze({
    seal(plain: string, scope: CredentialScope): string {
      const authData = aad(scope);
      if (typeof plain !== "string" || !plain.length || Buffer.byteLength(plain) > MAX_BYTES) {
        throw new CredentialProtectionError("CREDENTIAL_ENVELOPE_INVALID");
      }
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
      cipher.setAAD(authData);
      const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return CREDENTIAL_ENVELOPE_PREFIX + [nonce, ciphertext, cipher.getAuthTag()]
        .map((part) => part.toString("base64url")).join(":");
    },
    open(envelope: string, scope: CredentialScope): string {
      const authData = aad(scope);
      if (typeof envelope !== "string" || !envelope.startsWith(CREDENTIAL_ENVELOPE_PREFIX)) {
        throw new CredentialProtectionError(envelope && !envelope.startsWith("ksc:")
          ? "CREDENTIAL_LEGACY_MIGRATION_REQUIRED" : "CREDENTIAL_ENVELOPE_INVALID");
      }
      const parts = envelope.slice(CREDENTIAL_ENVELOPE_PREFIX.length).split(":");
      if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part) ||
        part.length > MAX_BYTES * 2)) throw new CredentialProtectionError("CREDENTIAL_ENVELOPE_INVALID");
      const [nonce, ciphertext, tag] = parts.map((part) => Buffer.from(part, "base64url"));
      if (nonce!.length !== 12 || tag!.length !== 16 || !ciphertext!.length ||
        ciphertext!.length > MAX_BYTES || parts.some((p, i) => Buffer.from(p, "base64url").toString("base64url") !== parts[i])) {
        throw new CredentialProtectionError("CREDENTIAL_ENVELOPE_INVALID");
      }
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, nonce!, { authTagLength: 16 });
        decipher.setAAD(authData);
        decipher.setAuthTag(tag!);
        return Buffer.concat([decipher.update(ciphertext!), decipher.final()]).toString("utf8");
      } catch {
        throw new CredentialProtectionError("CREDENTIAL_AUTH_FAILED");
      }
    },
  });
}
