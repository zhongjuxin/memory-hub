/**
 * skill-versioning — 版本递增的事务编排
 *
 * 把 skill-store 的 `appendVersion` 与 storage 的 `copyTree` 包成一组「append a new version」原语。
 * 为 SkillCore (Phase 6) 简化 6 个 manage action 的实现。
 *
 * 一次完整的"加一版"动作：
 *   1. 取 head（如果有）
 *   2. 校验：owner / version / 内容是否变更
 *   3. storage 拷贝 head 的版本目录到新版本目录（如果有 head）
 *   4. 在新版本目录上 apply 本次资源变更（write/remove）
 *   5. store.appendVersion 写 DB（事务内）
 *   6. 失败时尝试清理已写入的 storage 副本（best-effort）
 */

import { createHash, randomUUID } from "node:crypto";
import { initialBinding, nativeInitialMetadata, nativeSkillInitialRef, type SkillCreationRegistration, type NativeSkillInitialBinding, NATIVE_SKILL_WRITE_FENCE, type NativeSkillWriteFence } from "./skill-publication.js";

import type { ISkillStore } from "./skill-store.interface.js";
import { IdempotentNoOpError, SkillStoreError } from "./skill-store.interface.js";
import { SkillResourceStore, SkillResourceError, type SkillResourcePayload } from "./skill-resource-store.js";
import type { StorageAdapter } from "../storage/adapter.js";
import type { SkillManifestEntry, Skill } from "./types.js";

function computeContentHash(content: string): string {
  return createHash("md5").update(content, "utf-8").digest("hex");
}

export interface AppendVersionContext {
  [NATIVE_SKILL_WRITE_FENCE]?: NativeSkillWriteFence;
  user_id?: string;
  team_id?: string;
  agent_id?: string;
  task_id?: string;
  creation_visibility?: "private" | "team";
  prepareVersion?: (binding: NativeSkillInitialBinding) => Promise<void>;
}

export interface AppendVersionMutation {
  /** SKILL.md 全文（含 frontmatter）。所有写入路径都需要它（hash 校验幂等）。 */
  content: string;
  /** 解析后 frontmatter 提取出的 name / description。 */
  name: string;
  description: string;
  /** 资源变更：本次新增 / 覆盖的文件。 */
  resourcesToWrite?: SkillResourcePayload[];
  /** 资源变更：本次删除的相对 path。 */
  resourcesToRemove?: string[];
  /** 可选：metadata_json 直接覆盖（默认保留上一版）。 */
  metadata_json?: string;
  /** Internal authenticated draft coordinator; never parsed from body. */
  prepareVersion?: (binding: NativeSkillInitialBinding) => Promise<void>;
}

interface ReservedSkillStore extends ISkillStore {
  acquireVersionWrite?(skillId: string, token: string): void;
  releaseVersionWrite?(skillId: string, token: string): void;
  retainVersionAudit?(row: Skill): void | Promise<void>;
  appendVersionSync?(input: import("./types.js").AppendVersionInput): Skill;
}

export interface SkillVersioningOptions {
  /** Explicit operator retention policy; absent means history/body retention, not purge. */
  retentionPolicy?: { authorizePurge(row: Skill): Promise<boolean> };
  store: ISkillStore;
  resources: SkillResourceStore;
  storage: StorageAdapter;
  logger?: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
  /**
   * VDB 条数变更回调（用于向 Shark 上报用量）。
   * 每次 store.appendVersion / store.deleteVersion 成功后触发。
   * @param delta +1 表示新增了一条 VDB 文档，-N 表示删除了 N 条。
   */
  onSkillVdbChanged?: (delta: number) => void;
  /**
   * v1 首创时的资产登记钩子。
   *
   * 契约：
   *  - 在 storage 与 DB 写入之前 `await` 调用（前置一致性保护）
   *  - 抛异常 = createNewSkill 失败，storage / DB 都不会写
   *  - 上层实现须幂等（同一 skill_id 多次调用应成功且不产生副作用）
   *  - 仅 `createNewSkill` 触发；`appendNextVersion` / TTL 清理均不触发
   *    （asset 与 version 无关，只认 skill_id）
   */
  onSkillCreated?: (params: {
    skill_id: string;
    team_id?: string;
    agent_id?: string;
    user_id?: string;
    name: string;
    description: string;
    creation?: SkillCreationRegistration;
  }) => Promise<void>;
}

export class SkillVersioning {
  private static readonly writes = new Map<string, Promise<void>>();
  private readonly store: ReservedSkillStore;
  private readonly retentionPolicy?: SkillVersioningOptions["retentionPolicy"];

  private async withWrite<T>(skillId: string, fn: (token: string) => Promise<T>, fence?: NativeSkillWriteFence): Promise<T> {
    const previous = SkillVersioning.writes.get(skillId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    SkillVersioning.writes.set(skillId, current);
    await previous;
    const token = randomUUID();
    let reserved = false;
    try {
      if (fence) {
        if (!this.store.acquireVersionWrite || !this.store.releaseVersionWrite || !this.store.appendVersionSync) throw new SkillStoreError("SKILL_VERSION_STALE", "protected native writes require synchronous reservation/commit backend");
        await fence.revalidate();
        fence.admit(() => { this.store.acquireVersionWrite!(skillId, token); reserved = true; });
      } else {
        this.store.acquireVersionWrite?.(skillId, token);
      }
      reserved = true;
      return await fn(token);
    } finally {
      try { if (reserved) this.store.releaseVersionWrite?.(skillId, token); }
      finally {
        release();
        if (SkillVersioning.writes.get(skillId) === current) SkillVersioning.writes.delete(skillId);
      }
    }
  }

  private async assertFresh(skillId: string, expected: number, teamId?: string): Promise<void> {
    const current = await this.store.getHeadIncludingArchived(skillId);
    if ((current?.version ?? 0) !== expected || (current && (current.status !== "active" || current.team_id !== (teamId ?? "default")))) {
      throw new SkillStoreError("SKILL_VERSION_STALE", `expected version ${expected}, head is ${current?.version ?? 0}`);
    }
  }

  private async assertEmptyDirectory(dir: string): Promise<void> {
    const found = await this.storage.getBackend().listObjects(`${dir}/`, { recursive: true, maxKeys: 1 });
    if (found.entries.length || await this.storage.exists(dir)) {
      throw new SkillStoreError("SKILL_VERSION_STALE", `version directory already exists: ${dir}`);
    }
  }
  private readonly resources: SkillResourceStore;
  private readonly storage: StorageAdapter;
  private readonly logger?: SkillVersioningOptions["logger"];
  private readonly onSkillVdbChanged?: (delta: number) => void;
  private readonly onSkillCreated?: SkillVersioningOptions["onSkillCreated"];

  private reportVdbDelta(delta: number): void {
    // Accounting is an observer, not part of the storage/DB commit. Its failure
    // must never enter compensation and erase an already committed directory.
    try { this.onSkillVdbChanged?.(delta); }
    catch (error) { this.logger?.warn(`[skill-accounting] delta ${delta} reporting failed: ${String(error)}`); }
  }

  constructor(opts: SkillVersioningOptions) {
    this.store = opts.store;
    this.retentionPolicy = opts.retentionPolicy;
    this.resources = opts.resources;
    this.storage = opts.storage;
    this.logger = opts.logger;
    this.onSkillVdbChanged = opts.onSkillVdbChanged;
    this.onSkillCreated = opts.onSkillCreated;
  }

  /**
   * 创建一个全新 skill 的 v1。head 不存在；调用方负责生成 skill_id。
   *
   * 跨系统"事务"编排（COS + skill DB + meta_assets）：
   *
   *   1. writeResource → COS               ← 最不可靠，先做；失败零 DB 副作用
   *   2. store.appendVersion → skill DB    ← 失败：反向清 COS（cleanupVersionDir）
   *   3. onSkillCreated → meta_assets      ← 失败：反向删 skill DB (deleteSkill) + 清 COS
   *
   * 为什么这个顺序：跨 3 个系统没有真事务，只能靠"顺序 + 补偿"。原则是
   * **最容易失败的先做、失败零副作用的先做、可靠的收尾**。COS 是最脆的（网络/
   * 认证/权限），skill DB 是本地事务几乎不会失败，asset 涉及 agent 查询/team
   * 校验/多表写但也是本地 DB。原实现"asset 先写"违背了这个原则：曾出现过
   * COS 认证挂 → skill 没落库 → asset 表却已经有一行的孤儿状态。
   *
   * 极端情况（步骤 2/3 rollback 又失败）：
   *   - 孤儿 skill（skill 落库但 asset 缺）由 `onSkillAccessed` 读时自愈补登记，
   *     用户下次 get/readFile 就会补上。闭环存在。
   *   - 孤儿 COS 文件只占空间，读路径全部过 DB，永远不会被误读到。
   */
  async createNewSkill(
    skillId: string,
    ownerAgentId: string,
    ctx: AppendVersionContext,
    mut: AppendVersionMutation,
  ): Promise<Skill> {
    return this.withWrite(skillId, async (writeToken) => {
    await this.assertFresh(skillId, 0, ctx.team_id);
    const newVersion = 1;
    const storageDir = this.resources.versionDir(skillId, newVersion);
    await this.assertEmptyDirectory(storageDir);

    // 整 skill 总大小聚合校验（设计 §3.5.1：≤ 50MB）—— 纯计算，零副作用。
    if (mut.resourcesToWrite && mut.resourcesToWrite.length > 0) {
      this.resources.assertTotalSize([], mut.resourcesToWrite, []);
    }

    // ── Step 1: 写 COS（最脆的一步先做，失败零副作用）─────────────────────
    let manifest: SkillManifestEntry[] = [];
    if (mut.resourcesToWrite && mut.resourcesToWrite.length > 0) {
      try {
        for (const p of mut.resourcesToWrite) {
          const entry = await this.resources.writeResource(skillId, newVersion, p);
          manifest.push(entry);
        }
      } catch (e) {
        // 部分文件可能已写，best-effort 清理整个版本目录
        await this.cleanupVersionDir(storageDir).catch(() => { /* ignore */ });
        throw e;
      }
    }

    const visibility = ctx.creation_visibility ?? "private";
    const binding = initialBinding(1, mut.content, (mut.resourcesToWrite ?? []).map(file => ({ ...file, mime_type: manifest.find(entry=>entry.path===file.path)?.mime_type })));

    // ── Step 2: 写 skill DB（本地事务，几乎不会失败；失败反向清 COS）────
    let row: Skill;
    try {
      row = await this.store.appendVersion({
        user_id: ctx.user_id,
        team_id: ctx.team_id,
        agent_id: ctx.agent_id,
        task_id: ctx.task_id,
        skill_id: skillId,
        expected_version: 0,
        write_token: writeToken,
        name: mut.name,
        description: mut.description,
        content: mut.content,
        content_hash: computeContentHash(mut.content),
        manifest,
        storage_dir: storageDir,
        owner_agent_id: ownerAgentId,
        metadata_json: nativeInitialMetadata(mut.metadata_json, binding, visibility),
      });
    } catch (e) {
      await this.cleanupVersionDir(storageDir).catch(() => { /* ignore */ });
      throw e;
    }

    // ── Step 3: 登记 meta_assets（agent/team 校验 + createAsset + bind）──
    //  失败 → 反向删 skill DB (deleteSkill) → 反向清 COS → 抛回业务错误。
    //  onSkillCreated 未注入（如 tdai-core 未挂钩子）→ 直接跳过。
    if (this.onSkillCreated) {
      try {
        await this.onSkillCreated({
          skill_id: skillId,
          team_id: ctx.team_id,
          agent_id: ctx.agent_id,
          user_id: ctx.user_id,
          name: mut.name,
          description: mut.description,
          creation: { visibility, owner_user_id: ctx.user_id ?? "default", content_ref: nativeSkillInitialRef(skillId, binding) },
        });
      } catch (assetErr) {
        // 反向删 skill DB。deleteSkill 本身也可能失败（DB 挂了），
        // 但概率极低；即便失败，onSkillAccessed 读时自愈能收敛孤儿 skill。
        // reportVdbDelta=false：+1 从未上报过（步骤 3 之后才上报），rollback
        // 若上报 -1 会让 shark 记账出现负偏差。
        try {
          await this.deleteSkill(skillId, ctx.team_id, { reportVdbDelta: false });
        } catch (rollbackErr) {
          this.logger?.error(
            `[skill-tx] rollback deleteSkill failed for ${skillId} (team=${ctx.team_id ?? "-"}): ` +
              (rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)),
          );
        }
        // COS 目录 deleteSkill 内部已清（listVersions → rmdir），这里不重复。
        // 但如果 deleteSkill 因 DB 挂掉没跑到 storage 清理，兜底再清一次。
        await this.cleanupVersionDir(storageDir).catch(() => { /* ignore */ });
        throw assetErr;
      }
    }

    // 所有系统写入均成功 → 上报 VDB delta
    this.reportVdbDelta(1);
    return row;
    });
  }

  /**
   * 在已有 head 之上追加新版本。head 必须存在（调用方先调 store.getHead 拿到）。
   *
   * 内容未变（content_hash 相同）且无资源变更 → 返回 head（幂等，不写 storage / DB）。
   */
  async appendNextVersion(
    head: Skill,
    ctx: AppendVersionContext,
    mut: AppendVersionMutation,
  ): Promise<Skill> {
    const fence = ctx[NATIVE_SKILL_WRITE_FENCE];
    const lineage = JSON.parse(head.metadata_json || "{}");
    if (!fence && (lineage.native_initial || lineage.native_revision)) throw new SkillStoreError("SKILL_VERSION_STALE", "governed native Skill writes require server-owned metadata fence");
    return this.withWrite(head.skill_id, async (writeToken) => {
    // Check before the no-op: a stale request must not return an obsolete head.
    await this.assertFresh(head.skill_id, head.version, ctx.team_id ?? head.team_id);
    const newVersion = head.version + 1;
    const newStorageDir = this.resources.versionDir(head.skill_id, newVersion);
    const oldStorageDir = head.storage_dir;
    const newContentHash = computeContentHash(mut.content);

    const noContentChange = newContentHash === head.content_hash;
    const noResourceChange =
      (!mut.resourcesToWrite || mut.resourcesToWrite.length === 0) &&
      (!mut.resourcesToRemove || mut.resourcesToRemove.length === 0);

    if (noContentChange && noResourceChange) {
      return head; // 幂等
    }

    // 整 skill 总大小聚合校验（设计 §3.5.1：≤ 50MB）。
    if (
      (mut.resourcesToWrite && mut.resourcesToWrite.length > 0) ||
      (mut.resourcesToRemove && mut.resourcesToRemove.length > 0)
    ) {
      this.resources.assertTotalSize(
        head.manifest,
        mut.resourcesToWrite,
        mut.resourcesToRemove,
      );
    }

    await this.assertEmptyDirectory(newStorageDir);
    // 1) 拷贝旧版本目录到新版本目录（如果旧版本有内容）
    try {
      await this.storage.copyTree(oldStorageDir, newStorageDir);
    } catch (e) {
      const msg = (e as Error).message ?? "";
      // 如果旧版本根本没目录（旧 skill 创建时无资源），跳过 copy
      if (!/STORAGE_NOT_FOUND/.test(msg) || head.manifest.length > 0) {
        // Only our reservation can own this previously empty destination.
        await this.cleanupVersionDir(newStorageDir);
        throw e;
      }
    }

    // 2) 在新版本目录上应用资源变更
    let manifest: SkillManifestEntry[] = [...head.manifest];
    try {
      if (mut.resourcesToRemove) {
        for (const p of mut.resourcesToRemove) {
          await this.resources.removeResource(head.skill_id, newVersion, p);
          manifest = manifest.filter((m) => m.path !== p);
        }
      }
      if (mut.resourcesToWrite) {
        for (const p of mut.resourcesToWrite) {
          const entry = await this.resources.writeResource(head.skill_id, newVersion, p);
          // 合并到 manifest（覆盖同 path）
          manifest = manifest.filter((m) => m.path !== entry.path);
          manifest.push(entry);
        }
      }
    } catch (e) {
      await this.cleanupVersionDir(newStorageDir).catch(() => { /* ignore */ });
      throw e;
    }

    // 3) Recompute immutable content/resource binding from actual new-version bytes.
    const bindingFiles: SkillResourcePayload[] = [];
    for (const entry of manifest) {
      const file = await this.resources.readResource(head.skill_id, newVersion, entry.path, "base64");
      if (!file) throw new Error("new Skill resource missing before commit");
      bindingFiles.push({ path: entry.path, content: file.content, encoding: "base64", mime_type: entry.mime_type, is_executable: entry.is_executable });
    }
    const binding = initialBinding(newVersion, mut.content, bindingFiles);
    let nativeCommitted = false;
    try {
      if (fence) await fence.revalidate();
      else await (mut.prepareVersion ?? ctx.prepareVersion)?.(binding);
      const input = {
        user_id: ctx.user_id,
        team_id: ctx.team_id,
        agent_id: ctx.agent_id,
        task_id: ctx.task_id,
        skill_id: head.skill_id,
        expected_version: head.version,
        write_token: writeToken,
        name: mut.name,
        description: mut.description,
        content: mut.content,
        content_hash: newContentHash,
        manifest,
        storage_dir: newStorageDir,
        owner_agent_id: head.owner_agent_id,
        metadata_json: nativeInitialMetadata(mut.metadata_json ?? head.metadata_json, binding, JSON.parse(head.metadata_json || "{}").native_creation_visibility ?? "private"),
      };
      const row = fence
        ? fence.commit(binding, () => {
            const result = this.store.appendVersionSync!(input);
            nativeCommitted = true;
            return result;
          })
        : await this.store.appendVersion(input);
      this.reportVdbDelta(1);
      return row;
    } catch (e) {
      // DB 失败 → 清理刚 copy 的新目录
      // 注：store.appendVersion 不再做 hash 幂等（由本类早期 short-circuit 处理），
      // 因此不会抛 IdempotentNoOpError；类型仍保留导出供外部 import 一处即可。
      // Metadata COMMIT may fail after the separate native DB committed.
      // Retain committed bytes; strict publication mismatch fails closed.
      if (!nativeCommitted) await this.cleanupVersionDir(newStorageDir).catch(() => { /* ignore */ });
      throw e;
    }
    }, fence);
  }

  // ─────────────────────────────────────────────────
  //  helpers
  // ─────────────────────────────────────────────────

  private async cleanupVersionDir(dir: string): Promise<void> {
    if (!dir) return;
    // A delimiter is essential for object backends: v1 must not erase v10.
    try { await this.storage.rmdir(`${dir.replace(/\/$/, "")}/`); } catch { /* ignore */ }
  }

  // ─────────────────────────────────────────────────
  //  真删除：一次性删掉某 skill 的所有版本（含 storage 与 shark 上报）
  // ─────────────────────────────────────────────────

  /**
   * 物理删除一整个 skill（含所有版本行 + 每个版本的 storage 目录）。
   *
   * 编排语义：
   *   1. 先 listVersions 拿到所有版本的 storage_dir（DB 是权威源，先读后删）
   *   2. store.deleteAllVersions —— 一次性 DELETE 所有版本行 + 清 fts / vec
   *   3. 逐版本 rmdir storage（失败仅 warn，不回滚 DB）
   *   4. 汇总一次 `onSkillVdbChanged(-N)`（N = 实际删除的行数）
   *      —— 与 TTL 路径逐行 `onSkillVdbChanged(-1)` 不同，delete 走整块上报，
   *      减少 shark HTTP 请求；语义上都是 shark MemoryDelta 累加。
   *
   * 返回实际删除的行数。skill 不存在时返回 0，不触发上报（避免虚报）。
   *
   * 权限校验（team_id / owner / expected_version）由调用方 SkillCore.delete
   * 完成。本方法不做业务规则校验，只按 (skill_id, team_id) 做物理清理。
   */
  async deleteSkill(
    skillId: string,
    teamId?: string,
    opts?: {
      /**
       * 是否上报 VDB delta。默认 true（正常删除路径）。
       * createNewSkill 的 rollback 路径应传 false —— 因为对应的 +1 从未上报过
       * （+1 只在整个 create 三步全绿之后才发），rollback 里再上报 -N 会让
       * shark 记账出现负偏差。
       */
      reportVdbDelta?: boolean;
    },
  ): Promise<number> {
    const reportDelta = opts?.reportVdbDelta ?? true;

    // 1. 先拉全量版本元信息（拿 storage_dir）。listVersions 上限 1000,
    //    单 skill 版本数在 TTL 保护 + 业务上限下远小于此值。
    const versions = await this.store.listVersions(skillId, teamId, { limit: 1000, offset: 0 });

    // 2. 物理删 DB 行
    const deleted = await this.store.deleteAllVersions(skillId, teamId);
    if (deleted <= 0) {
      // 什么都没删（skill 不存在 / team 不匹配）→ 不上报，不清 storage
      return 0;
    }

    // 3. 清 storage 目录（失败仅 warn）—— 用 listVersions 拿到的 dir，
    //    而不是拼路径，容忍历史版本 storage_dir 命名不一致的情况。
    for (const v of versions) {
      if (!v.storage_dir) continue;
      try {
        await this.storage.rmdir(`${v.storage_dir.replace(/\/$/, "")}/`);
      } catch {
        this.logger?.warn(`[skill-delete] storage rmdir failed for ${v.storage_dir}`);
      }
    }

    // 4. 一次性上报 shark（-N）；rollback 路径下不上报（见 opts 注释）
    if (reportDelta) {
      this.reportVdbDelta(-deleted);
    }

    return deleted;
  }

  // ─────────────────────────────────────────────────
  //  版本清理：写后清理超量/过期旧版本
  // ─────────────────────────────────────────────────

  private static readonly KEEP_RECENT = 3;

  /**
   * 单次清理可处理的最多版本行数（= store.listVersions 后端的硬上限）。
   * 单 skill 版本数一旦超过 1000，1000 之外的最老版本本次看不到也删不掉，
   * 要在下几轮写路径里分批收敛。实测生产环境 Top3 版本数 < 200，够用。
   */
  private static readonly LIST_LIMIT = 1000;

  /**
   * 清理指定 skill 的旧版本（先删 DB 行，后删 storage 目录）。
   * fire-and-forget 调用，不抛异常。
   *
   * 两个维度，取并集（谁更严谁生效）：
   *  - 时间 (ttlSeconds > 0): 非 head 且 created_at < now - ttlSeconds 的被删；
   *    对最近 KEEP_RECENT 个非 head 版本保底（即使过期也不删），防止高频写时
   *    刚落下的历史版本立刻被清掉。
   *  - 数量 (maxNonHeadVersions > 0): 非 head 版本数超过 N 时，删掉最老的
   *    超出部分。注意数量维度**不受 KEEP_RECENT 保护** —— 它本身就保证了
   *    "保留最新的 N 个"，再叠 KEEP_RECENT 会让小 N 值失效。
   *  - 两者都为 0：早退，什么都不做（默认行为，向后兼容）。
   *
   * head 永不删（三个后端 deleteVersion 都硬编码了 is_head=0）；
   * archived skill 整组跳过。
   */
  async cleanupExpiredVersionsForSkill(
    skillId: string,
    ttlSeconds: number,
    maxNonHeadVersions = 0,
    now?: number,
  ): Promise<void> {
    if (ttlSeconds <= 0 && maxNonHeadVersions <= 0) return;
    // Ordinary writes must not turn a TTL setting into permission to erase audit/body.
    if (!this.retentionPolicy || !this.store.retainVersionAudit) return;
    return this.withWrite(skillId, async () => {

    // ⚠️ 必须显式传大 limit：listVersions 的后端默认是 50 条，不传 limit 会导致
    // 超过 50 版本的 skill 永远收敛不到真实上限（静默失效，不报错）。
    // 1000 是三个后端的硬上限（Math.min(..., 1000)），对齐 deleteSkill:350 的既有写法。
    const all = await this.store.listVersions(
      skillId,
      undefined,
      { limit: SkillVersioning.LIST_LIMIT, offset: 0 },
    );
    if (!all.length) return;

    // archived skill 整组保护
    const head = all.find((v) => v.is_head);
    if (!head || head.status === "archived") return;

    // version DESC —— 最新在前
    const sorted = [...all].sort((a, b) => b.version - a.version);
    const nonHeadSorted = sorted.filter((v) => !v.is_head);

    // 收集两个维度各自要删的 version 号，最后并集。
    const toDelete = new Set<number>();

    // ── 数量维度 ──
    if (maxNonHeadVersions > 0 && nonHeadSorted.length > maxNonHeadVersions) {
      for (const v of nonHeadSorted.slice(maxNonHeadVersions)) {
        toDelete.add(v.version);
      }
    }

    // ── 时间维度 ──
    if (ttlSeconds > 0) {
      const nowMs = now ?? Date.now();
      const cutoffMs = nowMs - ttlSeconds * 1000;
      // KEEP_RECENT 保护最近 N 个非 head 版本（即使过期）
      const protectedVersions = new Set(
        nonHeadSorted.slice(0, SkillVersioning.KEEP_RECENT).map((v) => v.version),
      );
      for (const v of nonHeadSorted) {
        if (protectedVersions.has(v.version)) continue;
        if (v.created_at_ms >= cutoffMs) continue;
        toDelete.add(v.version);
      }
    }

    if (toDelete.size === 0) return;

    // 并集删除（按 version 号在 nonHeadSorted 的位置回查元数据拿 storage_dir）
    const metaByVersion = new Map(nonHeadSorted.map((v) => [v.version, v]));
    for (const version of toDelete) {
      const v = metaByVersion.get(version);
      if (!v) continue;

      if (!await this.retentionPolicy!.authorizePurge(v)) continue;
      const current = await this.store.getHeadIncludingArchived(skillId);
      if (!current || current.status === "archived" || current.version === version || current.storage_dir === v.storage_dir) continue;
      await this.store.retainVersionAudit!(v);
      // Persist immutable audit before explicit operator retention removes body/resources.
      const deleted = await this.store.deleteVersion(v.skill_id, version);
      if (!deleted) continue;

      // 上报 VDB 删除（负值）
      this.reportVdbDelta(-1);

      // storage 删除失败仅记日志，不影响 DB 的正确性
      try {
        await this.storage.rmdir(`${v.storage_dir.replace(/\/$/, "")}/`);
      } catch {
        this.logger?.warn(`[skill-ttl] storage rmdir failed for ${v.storage_dir}`);
      }
    }
    });
  }

}

// 重新导出错误类型，让上层 import 一处即可
export { IdempotentNoOpError, SkillStoreError, SkillResourceError };
