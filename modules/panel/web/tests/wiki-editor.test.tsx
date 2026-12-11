import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWikiEditor } from '../src/pages/WikiPage/hooks/useWikiEditor';

import { captureAuthorizationScope, invalidateAuthorization, resetAuthorizationSession } from '../src/lib/authorization-scope';

const api = vi.hoisted(() => ({ get: vi.fn(), editRead: vi.fn(), pageWrite: vi.fn(), upload: vi.fn(), editRecover: vi.fn() }));
vi.mock('@/lib/api/knowledge-api', () => ({ knowledgeApi: { wiki: api }, KnowledgeApiError: class extends Error {} }));
vi.mock('@/lib/error-message', () => ({ getErrorMessage: (e: unknown) => e instanceof Error ? e.message : String(e) }));
const frontmatter = '---\ntype: concept\ntitle: Original\ntags: [a]\n---\nBody\n';
const baseline = (ref = 'concepts/a', content = frontmatter, kind: 'page' | 'raw' = 'page', version = 3) => ({
  wiki_id: 'wiki-a', kind, ref, content, expected_version: version, expected_asset_version: 8,
  content_sha256: 'a'.repeat(64), asset_status: 'draft', owner_user_id: 'owner-a',
});
const page = (path = 'concepts/a') => ({ path, title: path, type: 'concept' }) as any;
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
const roots: Root[] = [];
function mount(team = 'team-a', wiki = 'wiki-a', user = 'user-a') {
  const div = document.createElement('div'); document.body.append(div);
  const root = createRoot(div); roots.push(root);
  let value!: ReturnType<typeof useWikiEditor>;
  function Harness({ team, wiki, user }: { team: string; wiki: string; user: string }) { value = useWikiEditor(team, wiki, user); return null; }
  act(() => root.render(<Harness team={team} wiki={wiki} user={user} />));
  return { get state() { return value; }, scope(t: string, w: string, u = user) { act(() => root.render(<Harness team={t} wiki={w} user={u} />)); } };
}
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
  api.get.mockResolvedValue({ wiki_id: 'wiki-a' });
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Tests must not fetch'); }));
  api.editRead.mockImplementation(async (_wiki, kind, ref) => baseline(ref, frontmatter, kind));
  api.pageWrite.mockResolvedValue({}); api.upload.mockResolvedValue({});
});
afterEach(() => { for (const root of roots.splice(0)) act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

describe('real Wiki editor hook baseline behavior (mocked API boundary, not integration)', () => {
  it('same-scope denial clears every editor draft and late page/raw responses cannot revive content', async () => {
    const a = mount(), b = mount(), other = mount('team-b');
    await act(async () => { await a.state.startPageEdit(page()); await b.state.startRawEdit('a.md'); await other.state.startPageEdit(page()); });
    act(() => { a.state.setEditDraft('secret page'); b.state.updateRawEditDraft('secret raw'); });
    const late = deferred<ReturnType<typeof baseline>>(); api.editRead.mockReturnValue(late.promise);
    let pending!: Promise<void>, pendingRaw!: Promise<void>;
    act(() => { pending = a.state.handleReadPage(page('concepts/late')); pendingRaw = b.state.handleReadRaw('late.md'); });
    act(() => { invalidateAuthorization({ code: 403, rawMessage: 'FORBIDDEN' }, captureAuthorizationScope({ teamId: 'team-a', assetId: 'wiki-a', userId: 'user-a' })); });
    expect(a.state.readContent).toBe(''); expect(a.state.selectedPage).toBeNull(); expect(b.state.rawEdit).toBeNull();
    expect(other.state.editDraft).toBe(frontmatter);
    await act(async () => { late.resolve(baseline('concepts/late', 'late secret')); await pending; await pendingRaw; });
    expect(a.state.readContent).toBe(''); expect(a.state.selectedPage).toBeNull(); expect(b.state.readContent).toBe(''); expect(b.state.selectedPage).toBeNull();
    api.editRead.mockImplementation(async (_wiki, kind, ref) => baseline(ref, 'fresh authorized', kind));
    await act(async () => { await a.state.startPageEdit(page()); });
    expect(a.state.editDraft).toBe('fresh authorized');
  });

  it('denial also purges a previously visited inactive scope before returning to it', async () => {
    const h = mount(); await act(async () => { await h.state.startPageEdit(page()); });
    act(() => h.state.setEditDraft('cached revoked secret'));
    h.scope('team-b', 'wiki-b');
    act(() => { invalidateAuthorization({ code: 403 }, captureAuthorizationScope({ teamId: 'team-a', assetId: 'wiki-a', userId: 'user-a' })); });
    h.scope('team-a', 'wiki-a');
    await act(async () => { await h.state.startPageEdit(page()); });
    expect(h.state.editDraft).toBe(frontmatter); expect(api.editRead).toHaveBeenCalledTimes(2);
  });

  it('save denial removes page/raw drafts, but an ordinary missing page does not purge another draft', async () => {
    const h = mount(); await act(async () => { await h.state.startPageEdit(page()); });
    act(() => h.state.setEditDraft('private'));
    api.editRead.mockRejectedValue(Object.assign(new Error('PAGE_NOT_FOUND'), { code: 404 }));
    await act(async () => { await h.state.handleReadPage(page('concepts/missing')); await h.state.startPageEdit(page()); });
    expect(h.state.editDraft).toBe('private');
    api.pageWrite.mockRejectedValue(Object.assign(new Error('KNOWLEDGE_NOT_FOUND'), { code: 404, rawMessage: 'KNOWLEDGE_NOT_FOUND' }));
    await act(async () => { await h.state.savePageEdit(); });
    expect(h.state.editDraft).toBe(''); expect(h.state.readContent).toBe('');
    api.editRead.mockImplementation(async (_wiki, kind, ref) => baseline(ref, frontmatter, kind));
    await act(async () => { await h.state.startRawEdit('a.md'); });
    api.upload.mockRejectedValue(Object.assign(new Error('FORBIDDEN'), { code: 403 }));
    await act(async () => { await h.state.saveRawEdit(); });
    expect(h.state.rawEdit).toBeNull();
  });

  it('session reset purges cached drafts and invalidates a late recovery callback', async () => {
    const h = mount(); await act(async () => { await h.state.startPageEdit(page()); });
    api.pageWrite.mockRejectedValue(Object.assign(new Error('uncertain'), { code: 503 }));
    await act(async () => { await h.state.savePageEdit(); });
    const recovery = deferred<any>(); api.editRecover.mockReturnValue(recovery.promise);
    let pending!: Promise<void>; act(() => { pending = h.state.recoverPageEdit(); });
    act(() => resetAuthorizationSession());
    await act(async () => { recovery.resolve({ recovered: 'committed' }); await pending; });
    expect(h.state.editDraft).toBe(''); expect(h.state.editOperationId).toBeUndefined(); expect(h.state.readContent).toBe('');
  });

  it('focus permission recheck is serial and never refreshes the viewed CAS baseline', async () => {
    vi.useFakeTimers();
    try {
      const h = mount(); await act(async () => { await h.state.startPageEdit(page()); });
      act(() => h.state.setEditDraft('keep baseline'));
      const check = deferred<any>(); api.get.mockReturnValue(check.promise);
      await act(async () => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('focus')); });
      expect(api.get).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(45000); });
      expect(api.get).toHaveBeenCalledTimes(1);
      await act(async () => { check.resolve({ wiki_id: 'wiki-a', version: '99' }); });
      expect(h.state.editDraft).toBe('keep baseline'); expect(api.editRead).toHaveBeenCalledTimes(1);
      api.get.mockRejectedValue(Object.assign(new Error('FORBIDDEN'), { code: 403 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
      expect(h.state.readContent).toBe(''); expect(h.state.editDraft).toBe('');
    } finally { vi.useRealTimers(); }
  });

  it('two old views: A saves, B enters edit later and still sends B original expected versions', async () => {
    const a = mount(), b = mount();
    await act(async () => { await a.state.handleReadPage(page()); await b.state.handleReadPage(page()); });
    await act(async () => { await a.state.startPageEdit(page()); });
    act(() => a.state.setEditDraft(frontmatter + 'A'));
    await act(async () => { await a.state.savePageEdit(); });
    api.editRead.mockResolvedValue(baseline('concepts/a', 'A saved', 'page', 4));
    const reads = api.editRead.mock.calls.length;
    await act(async () => { await b.state.startPageEdit(page()); });
    expect(api.editRead).toHaveBeenCalledTimes(reads);
    expect(b.state.editDraft).toBe(frontmatter);
    act(() => b.state.setEditDraft(frontmatter + 'B'));
    api.pageWrite.mockRejectedValue(Object.assign(new Error('WIKI_VERSION_CONFLICT'), { code: 409 }));
    await act(async () => { await b.state.savePageEdit(); });
    expect(api.pageWrite.mock.calls[1][0]).toMatchObject({ expectedVersion: 3, expectedAssetVersion: 8, pages: [{ ref: 'concepts/a', content: frontmatter + 'B' }] });
    expect(b.state.editDraft).toBe(frontmatter + 'B');
    expect(b.state.editError).toContain('WIKI_VERSION_CONFLICT');
    expect(api.pageWrite).toHaveBeenCalledTimes(2);
    expect(api.editRead).toHaveBeenCalledTimes(reads);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('late old-page response does not overwrite a newer page', async () => {
    const old = deferred<ReturnType<typeof baseline>>();
    api.editRead.mockImplementation(async (_wiki, _kind, ref) => ref === 'concepts/old' ? old.promise : baseline(ref, 'new body'));
    const h = mount(); let pending!: Promise<void>;
    act(() => { pending = h.state.handleReadPage(page('concepts/old')); });
    await act(async () => { await h.state.handleReadPage(page('concepts/new')); });
    await act(async () => { old.resolve(baseline('concepts/old', 'old body')); await pending; });
    expect(h.state.selectedPage?.path).toBe('concepts/new'); expect(h.state.readContent).toBe('new body');
  });

  it('save completion cannot clear a different page draft, and page draft restores', async () => {
    const save = deferred<any>(); api.pageWrite.mockReturnValue(save.promise);
    const h = mount();
    await act(async () => { await h.state.startPageEdit(page()); });
    act(() => h.state.setEditDraft('first draft'));
    let pending!: Promise<void>; act(() => { pending = h.state.savePageEdit(); });
    await act(async () => { await h.state.startPageEdit(page('concepts/b')); });
    act(() => h.state.setEditDraft('second draft'));
    await act(async () => { save.resolve({}); await pending; });
    expect(h.state.editDraft).toBe('second draft');
    await act(async () => { await h.state.handleReadPage(page('concepts/c')); await h.state.handleReadPage(page('concepts/b')); });
    expect(h.state.editDraft).toBe('second draft');
  });

  it('preserves dirty drafts across wiki/team scope switches', async () => {
    const h = mount(); await act(async () => { await h.state.startPageEdit(page()); });
    act(() => h.state.setEditDraft('kept draft'));
    h.scope('team-b', 'wiki-b'); expect(h.state.editingPageRef).toBe(''); expect(h.state.readContent).toBe('');
    h.scope('team-a', 'wiki-a'); await act(async () => { await h.state.handleReadPage(page()); });
    expect(h.state.editDraft).toBe('kept draft');
  });

  it('same team/wiki after user switch never reveals another identity draft', async () => {
    const h = mount(); await act(async () => { await h.state.startPageEdit(page()); });
    act(() => h.state.setEditDraft('user-a private draft'));
    h.scope('team-a', 'wiki-a', 'user-b');
    expect(h.state.readContent).toBe(''); expect(h.state.editDraft).toBe('');
    await act(async () => { await h.state.startPageEdit(page()); });
    expect(h.state.editDraft).toBe(frontmatter);
    h.scope('team-a', 'wiki-a', 'user-a');
    await act(async () => { await h.state.handleReadPage(page()); });
    expect(h.state.editDraft).toBe('user-a private draft');
  });

  it('accepts empty content and retains full frontmatter in page write', async () => {
    const h = mount(); await act(async () => { await h.state.startPageEdit(page()); });
    expect(h.state.editDraft).toBe(frontmatter);
    await act(async () => { await h.state.savePageEdit(); });
    expect(api.pageWrite.mock.calls[0][0].pages[0].content).toBe(frontmatter);
    act(() => h.state.leaveEditor());
    api.editRead.mockResolvedValue(baseline('concepts/empty', ''));
    await act(async () => { await h.state.startPageEdit(page('concepts/empty')); });
    await act(async () => { await h.state.savePageEdit(); });
    expect(api.pageWrite.mock.calls.at(-1)?.[0].pages[0].content).toBe('');
  });

  it('raw preview baseline remains fixed at edit start and 409 preserves draft', async () => {
    const h = mount(); await act(async () => { await h.state.handleReadRaw('a.md'); });
    api.editRead.mockResolvedValue(baseline('a.md', 'new bytes', 'raw', 10));
    await act(async () => { await h.state.startRawEdit('a.md'); });
    expect(api.editRead).toHaveBeenCalledTimes(1);
    act(() => h.state.updateRawEditDraft('raw draft'));
    api.upload.mockRejectedValue(Object.assign(new Error('ASSET_VERSION_CONFLICT'), { code: 409 }));
    await act(async () => { await h.state.saveRawEdit(); });
    expect(api.upload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filename: 'a.md', content: 'raw draft', expectedVersion: 3, expectedAssetVersion: 8, operationId: expect.any(String) }));
    expect(h.state.rawEdit?.content).toBe('raw draft'); expect(h.state.rawOperationId).toBeTruthy();
    expect(api.editRead).toHaveBeenCalledTimes(1);
  });

  it('unknown save outcome blocks another mutation and recovery is explicit', async () => {
    const h = mount(); await act(async () => { await h.state.startPageEdit(page()); });
    api.pageWrite.mockRejectedValue(Object.assign(new Error('EDIT_RECOVERY_REQUIRED'), { code: 503 }));
    await act(async () => { await h.state.savePageEdit(); });
    const operationId = h.state.editOperationId;
    await act(async () => { await h.state.savePageEdit(); });
    expect(api.pageWrite).toHaveBeenCalledTimes(1); expect(api.editRecover).not.toHaveBeenCalled();
    api.editRecover.mockResolvedValue({ operation_id: operationId, recovered: 'rolled_back', version: 3, asset_version: 8, index_state: 'synced' });
    await act(async () => { await h.state.recoverPageEdit(); });
    expect(api.editRecover).toHaveBeenCalledExactlyOnceWith('wiki-a', operationId);
    expect(h.state.editDraft).toBe(frontmatter); expect(api.pageWrite).toHaveBeenCalledTimes(1);
  });
});
