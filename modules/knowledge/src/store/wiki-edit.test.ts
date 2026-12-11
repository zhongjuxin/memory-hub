import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WikiService, type EditAuthority} from './wiki-service.js';
import type {IKnowledgeStore, WikiRow} from './types.js';
import {CoreAclError, type CoreAclClient} from '../middleware/core-acl.js';
import {assertProjectReadable, beginMutationWithToken, captureEditProvenance, pendingMutation} from '../engines/wiki/provenance.js';
import {randomUUID, createHash} from 'node:crypto';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true}); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wiki-edit-')); roots.push(root);
  const row = {wiki_id:'wiki-test', service_id:'svc', team_id:'team', owner_user_id:'owner', version:2, status:'ready'} as WikiRow;
  const store = {
    getWiki: () => ({...row}), getWikiById: () => ({...row}),
    compareAndSetStatus: (_kind: string, _service: string, _id: string, version: number, statuses: string[], patch: Partial<WikiRow>) => {
      if (version !== row.version || !statuses.includes(row.status)) return false;
      Object.assign(row, patch); return true;
    },
  } as unknown as IKnowledgeStore;
  const wiki = new WikiService({store, dataRoot:root, worker:async () => {}});
  const project = wiki.dirFor('svc','team','wiki-test');
  mkdirSync(join(project,'raw','sources'), {recursive:true}); mkdirSync(join(project,'wiki'), {recursive:true});
  writeFileSync(join(project,'raw','sources','note.txt'), 'before');
  const asset: EditAuthority = {asset_id:'wiki-test', team_id:'team', asset_type:'llm_wiki', owner_user_id:'owner', version:5, status:'draft'};
  let updates = 0;
  const core = {
    actor: async () => ({user_id:'owner',auth_epoch:1}), asset: async () => {}, originalKeySha256: () => 'original-key-digest',
    post: async (route: string, body: {expected_version?: number;content_ref?: string}) => {
      if (route === 'asset/update') {
        if (body.expected_version !== asset.version) throw new CoreAclError(409,'ASSET_VERSION_CONFLICT');
        updates++; asset.version++; asset.content_ref = body.content_ref;
      }
      return {...asset};
    },
  } as unknown as CoreAclClient;
  return {wiki,row,asset,core,project,store,updates:() => updates};
}
describe('strict wiki edit contract', () => {
  it('recovers prepared pre-write crashes on either side of pending creation using only the journal token', async () => {
    for (const crash of ['before-pending', 'after-pending'] as const) {
      const f = fixture(), operationId = 'edit-token-' + crash;
      if (crash === 'before-pending') {
        const owner = f.wiki as unknown as {saveEditJournal(path: string, journal: unknown): void};
        const save = owner.saveEditJournal.bind(owner);
        vi.spyOn(owner, 'saveEditJournal').mockImplementationOnce((path, journal) => {save(path, journal); throw new Error('crash after prepared journal');});
      } else {
        vi.spyOn(f.store, 'compareAndSetStatus').mockImplementationOnce(() => {throw new Error('crash before reserve');});
      }
      await expect(f.wiki.rawWriteGoverned('svc','team','wiki-test',[{filename:'note.txt',content:'after'}],{
        operationId,expectedVersion:2,expectedAssetVersion:5,actorId:'owner',coreClient:f.core,syncIndex:() => {},
      })).rejects.toMatchObject({status:503,operationId});
      const hash = createHash('sha256').update(operationId).digest('hex');
      const journal = JSON.parse(readFileSync(join(f.project,'.llm-wiki','edit-operations',hash + '.json'),'utf8'));
      expect(journal.phase).toBe('prepared'); expect(journal.token).toMatch(/^[a-f0-9-]{36}$/);
      expect(pendingMutation(f.project)?.token).toBe(crash === 'after-pending' ? journal.token : undefined);
      expect(readFileSync(join(f.project,'raw','sources','note.txt'),'utf8')).toBe('before');
      expect(await f.wiki.editRecover('svc','team','wiki-test',operationId,f.core,() => {})).toMatchObject({recovered:'rolled_back',version:2,asset_version:5});
      expect(f.updates()).toBe(0); expect(pendingMutation(f.project)).toBeUndefined();
    }
    // A valid prepared journal must never adopt an unrelated fence.
    const f = fixture(), operationId = 'edit-unrelated-pending', token = randomUUID();
    const dir = join(f.project,'.llm-wiki','edit-operations'); mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,createHash('sha256').update(operationId).digest('hex') + '.json'),JSON.stringify({schema:1,operation_id:operationId,
      actor_id:'owner',auth_epoch:1,key_sha256:'original-key-digest',kind:'raw',expected_version:2,expected_asset_version:5,
      parent_ref:null,content_ref:'not-committed',revision_id:'none',old_status:'ready',provenance:captureEditProvenance(f.project),plans:[],phase:'prepared',token}));
    const unrelated = randomUUID(); beginMutationWithToken(f.project,'governed-edit-recovery',unrelated);
    await expect(f.wiki.editRecover('svc','team','wiki-test',operationId,f.core,() => {})).rejects.toMatchObject({message:'EDIT_RECOVERY_UNKNOWN'});
    expect(pendingMutation(f.project)?.token).toBe(unrelated);
  });
  it('rejects structural page aliases at the direct Knowledge writer without changing files or versions', async () => {
    const f = fixture(); writeFileSync(join(f.project,'wiki','index.md'),'structural baseline');
    for (const ref of ['./index', 'foo/../index', 'wiki/./index.md', 'wiki//index', '/index', 'wiki/index.md', 'index', 'foo\\\\index']) {
      await expect(f.wiki.pageWriteGoverned('svc','team','wiki-test',[{ref,content:'overwrite'}],{
        expectedVersion:2,expectedAssetVersion:5,actorId:'owner',coreClient:f.core,syncIndex:() => {},
      })).rejects.toMatchObject({status:400,message:'INVALID_EDIT_REF'});
    }
    expect(readFileSync(join(f.project,'wiki','index.md'),'utf8')).toBe('structural baseline');
    expect(f.row.version).toBe(2); expect(f.asset.version).toBe(5); expect(f.updates()).toBe(0);
    expect(pendingMutation(f.project)).toBeUndefined();
  });
  it('reads candidate and empty existing raw content, but never invents a missing baseline', async () => {
    const f = fixture(); f.asset.status = 'candidate'; writeFileSync(join(f.project,'raw','sources','note.txt'),'');
    const baseline = await f.wiki.editRead('svc','team','wiki-test','raw','note.txt',f.core);
    expect(baseline).toMatchObject({content:'',expected_version:2,expected_asset_version:5,asset_status:'candidate',owner_user_id:'owner'});
    expect(baseline.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    await expect(f.wiki.editRead('svc','team','wiki-test','raw','missing.txt',f.core)).rejects.toMatchObject({status:404});
    await expect(f.wiki.rawWriteGoverned('svc','team','wiki-test',[{filename:'note.txt',content:'after'}],{
      expectedVersion:2,expectedAssetVersion:5,actorId:'owner',coreClient:f.core,syncIndex:() => {},
    })).rejects.toMatchObject({status:409,message:'ASSET_CANDIDATE_READ_ONLY'});
    expect(f.updates()).toBe(0);
  });
  it('requires both versions at the actual raw writer', async () => {
    const f = fixture();
    await expect(f.wiki.rawWriteGoverned('svc','team','wiki-test',[{filename:'note.txt',content:'after'}],{
      expectedVersion:2,expectedAssetVersion:undefined as unknown as number,actorId:'owner',coreClient:f.core,syncIndex:() => {},
    })).rejects.toMatchObject({status:400,message:'EDIT_VERSIONS_AND_AUTHORITY_REQUIRED'});
    expect(f.row.version).toBe(2); expect(f.updates()).toBe(0);
  });
  it('retains pending after real local write/Core CAS, and recovers without a second update', async () => {
    const f = fixture(); const operationId = 'edit-recovery-test';
    await expect(f.wiki.rawWriteGoverned('svc','team','wiki-test',[{filename:'note.txt',content:'after'}],{
      operationId,expectedVersion:2,expectedAssetVersion:5,actorId:'owner',coreClient:f.core,
      syncIndex:() => {throw new Error('injected index failure');},
    })).rejects.toMatchObject({status:503,message:'EDIT_RECOVERY_REQUIRED',operationId});
    expect(() => assertProjectReadable(f.project)).toThrow(); expect(f.updates()).toBe(1);
    const recovered = await f.wiki.editRecover('svc','team','wiki-test',operationId,f.core,() => {});
    expect(recovered).toMatchObject({recovered:'committed',version:3,asset_version:6,index_state:'synced'});
    expect(() => assertProjectReadable(f.project)).not.toThrow();
    await f.wiki.editRecover('svc','team','wiki-test',operationId,f.core,() => {});
    expect(f.updates()).toBe(1); expect(f.row.version).toBe(3);
  });
});
