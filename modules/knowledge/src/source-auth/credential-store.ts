/**
 * CredentialStore —— 资源级凭据存取。
 *
 * 主键：(service_id, resource_type, resource_id)。凭据挂在资源上，与用户解耦。
 * cred_secret 使用 AES-256-GCM envelope，AAD 绑定 service/team/resource/provider。
 * 既有不可读凭据显式报错且不写回；运行时不解码或迁移旧 base64。
 */

import { and, eq, isNull } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { knowledgeCodeGraph, knowledgeWiki, knowledgeSourceCredential } from "../db/schema.js";
import { CredentialProtectionError, type CredentialScope, type CredentialSecretBox } from "./secretbox.js";
import { createLogger } from "../logger.js";
import { encodeSecret, decodeSecret } from "./credential-codec.js";
import type {
  CredentialKind,
  CredentialStatus,
  ICredentialStore,
  ResourceRef,
  ResourceType,
} from "./types.js";

const log = createLogger("source-auth-credential-store");

const nowIso = (): string => new Date().toISOString();

export interface CredentialStoreOptions {
  db: Db;
  /** Explicit instance-local key dependency; no environment or global key lookup. */
  secretBox?: CredentialSecretBox;
}

export function createCredentialStore(opts: CredentialStoreOptions): ICredentialStore {
  const { db, secretBox } = opts;

  const scopeFor = (ref: ResourceRef, providerId: string): CredentialScope => {
    const resource = ref.type === "code-graph"
      ? db.select({ teamId: knowledgeCodeGraph.teamId }).from(knowledgeCodeGraph).where(and(
          eq(knowledgeCodeGraph.serviceId, ref.serviceId), eq(knowledgeCodeGraph.codeGraphId, ref.resourceId),
          isNull(knowledgeCodeGraph.deletedAt),
        )).get()
      : ref.type === "wiki"
        ? db.select({ teamId: knowledgeWiki.teamId }).from(knowledgeWiki).where(and(
            eq(knowledgeWiki.serviceId, ref.serviceId), eq(knowledgeWiki.wikiId, ref.resourceId),
            isNull(knowledgeWiki.deletedAt),
          )).get()
        : undefined;
    if (!resource?.teamId || (ref.teamId !== undefined && ref.teamId !== resource.teamId)) {
      throw new CredentialProtectionError("CREDENTIAL_SCOPE_INVALID");
    }
    return { serviceId: ref.serviceId, teamId: resource.teamId, resourceType: ref.type,
      resourceId: ref.resourceId, providerId };
  };

  /** 组一个 where 三元组（复用度高）。 */
  const whereRef = (ref: ResourceRef) =>
    and(
      eq(knowledgeSourceCredential.serviceId, ref.serviceId),
      eq(knowledgeSourceCredential.resourceType, ref.type),
      eq(knowledgeSourceCredential.resourceId, ref.resourceId),
    );

  const rowToStatus = (row: {
    resourceType: string;
    resourceId: string;
    providerId: string;
    credKind: string;
    lastVerifiedAt: string | null;
    updatedAt: string;
  }): CredentialStatus => ({
    resource_type: row.resourceType as ResourceType,
    resource_id: row.resourceId,
    provider_id: row.providerId,
    cred_kind: row.credKind as CredentialKind,
    last_verified_at: row.lastVerifiedAt,
    updated_at: row.updatedAt,
  });

  return {
    get(ref) {
      const row = db
        .select()
        .from(knowledgeSourceCredential)
        .where(whereRef(ref))
        .get();
      if (!row) return null;

      const plain = decodeSecret(row.credSecret, scopeFor(ref, row.providerId), secretBox);
      try {
        const credential = JSON.parse(plain);
        if (!credential || !["bearer", "basic"].includes(credential.kind) ||
          credential.kind !== row.credKind || typeof credential.secret !== "string" || !credential.secret ||
          (credential.username !== undefined && typeof credential.username !== "string") ||
          (credential.extra !== undefined && (!credential.extra || typeof credential.extra !== "object" || Array.isArray(credential.extra)))) {
          throw new Error();
        }
        return { kind: credential.kind, secret: credential.secret,
          username: credential.username, extra: credential.extra };
      } catch {
        throw new CredentialProtectionError("CREDENTIAL_ENVELOPE_INVALID");
      }
    },

    put(ref, cred, providerId, updatedBy) {
      if (!cred || !["bearer", "basic"].includes(cred.kind) || typeof cred.secret !== "string" || !cred.secret ||
        (cred.username !== undefined && typeof cred.username !== "string") ||
        (cred.extra !== undefined && (!cred.extra || typeof cred.extra !== "object" || Array.isArray(cred.extra)))) {
        throw new CredentialProtectionError("CREDENTIAL_ENVELOPE_INVALID");
      }
      let plain: string;
      try {
        plain = JSON.stringify({ kind: cred.kind, secret: cred.secret, username: cred.username, extra: cred.extra });
      } catch {
        throw new CredentialProtectionError("CREDENTIAL_ENVELOPE_INVALID");
      }
      // Username and provider-specific fields may contain secrets too: encrypt the complete payload.
      const credSecret = encodeSecret(plain, scopeFor(ref, providerId), secretBox);
      const ts = nowIso();

      const values = {
        serviceId: ref.serviceId,
        resourceType: ref.type,
        resourceId: ref.resourceId,
        providerId,
        credKind: cred.kind,
        credSecret,
        credUsername: null,
        credExtraJson: null,
        lastVerifiedAt: null as string | null,
        createdBy: updatedBy ?? null,
        updatedBy: updatedBy ?? null,
        createdAt: ts,
        updatedAt: ts,
      };

      db.insert(knowledgeSourceCredential)
        .values(values)
        .onConflictDoUpdate({
          target: [
            knowledgeSourceCredential.serviceId,
            knowledgeSourceCredential.resourceType,
            knowledgeSourceCredential.resourceId,
          ],
          set: {
            providerId: values.providerId,
            credKind: values.credKind,
            credSecret: values.credSecret,
            credUsername: values.credUsername,
            credExtraJson: values.credExtraJson,
            updatedBy: values.updatedBy,
            updatedAt: values.updatedAt,
          },
        })
        .run();

      // 日志绝不带 secret / cred_secret；仅记归属。
      log.info("credential saved", {
        resourceType: ref.type,
        resourceId: ref.resourceId,
        providerId,
        kind: cred.kind,
      });
    },

    delete(ref) {
      const res = db.delete(knowledgeSourceCredential).where(whereRef(ref)).run();
      return (res.changes ?? 0) > 0;
    },

    status(ref) {
      const row = db
        .select({
          resourceType: knowledgeSourceCredential.resourceType,
          resourceId: knowledgeSourceCredential.resourceId,
          providerId: knowledgeSourceCredential.providerId,
          credKind: knowledgeSourceCredential.credKind,
          lastVerifiedAt: knowledgeSourceCredential.lastVerifiedAt,
          updatedAt: knowledgeSourceCredential.updatedAt,
        })
        .from(knowledgeSourceCredential)
        .where(whereRef(ref))
        .get();
      return row ? rowToStatus(row) : null;
    },

    listAllByType(type) {
      const rows = db
        .select({
          serviceId: knowledgeSourceCredential.serviceId,
          resourceId: knowledgeSourceCredential.resourceId,
        })
        .from(knowledgeSourceCredential)
        .where(eq(knowledgeSourceCredential.resourceType, type))
        .all();
      return rows.map((r) => ({ serviceId: r.serviceId, resourceId: r.resourceId }));
    },

    recordVerify(ref) {
      db.update(knowledgeSourceCredential)
        .set({ lastVerifiedAt: nowIso(), updatedAt: nowIso() })
        .where(whereRef(ref))
        .run();
    },
  };
}
