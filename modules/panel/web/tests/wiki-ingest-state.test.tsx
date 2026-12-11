import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWikiSources } from '../src/pages/WikiPage/hooks/useWikiSources';
import { WikiDetailView } from '../src/pages/WikiPage/components/wiki-detail-view';

// Hook/component tests reuse ReactDOM + jsdom. Mocked APIs/internal states are NOT
// BFF, product ingest, paid-model, build or browser acceptance evidence.
const mocks = vi.hoisted(() => ({
  api: { teamAssets: vi.fn(), agentFixed: vi.fn(), graph: vi.fn(), pages: vi.fn(), get: vi.fn(), importAndIngest: vi.fn(), search: vi.fn() },
  notify: { error: vi.fn(), success: vi.fn() }, agents: [] as unknown[],
  team: { activeTeamId: 'team-a', activeTeam: null },
  auth: { user_id: 'alice' }, subscriptions: new Set<(scope: any) => void>(),
  t: (key: string) => key,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock('@/lib/api/knowledge-api', () => ({
  knowledgeApi: { wiki: mocks.api, source: {} },
  wikiProgressPercent: (status: string) => status === 'ready' || status === 'failed' ? 100 : 20,
  wikiStageLabel: (status: string) => status,
}));
vi.mock('@/services', () => ({ useTeams: () => mocks.team, useAgents: () => ({ agents: mocks.agents }) }));
vi.mock('@/components/LoginGate', () => ({ readAuth: () => mocks.auth }));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify: mocks.notify }, confirmThenRun: vi.fn() }));
vi.mock('@/lib/authorization-scope', () => ({
  captureAuthorizationScope: (scope: any) => scope,
  authorizationScopeCurrent: () => true,
  subscribeAuthorizationInvalidation: (scope: any, callback: (event: any) => void) => {
    const listener = (event: any) => { if (event.teamId === scope.teamId && (!event.assetId || !scope.assetId || event.assetId === scope.assetId)) callback(event); };
    mocks.subscriptions.add(listener); return () => mocks.subscriptions.delete(listener);
  },
  invalidateAuthorization: (error: any, scope: any) => {
    if (error?.code !== 403 && !['KNOWLEDGE_NOT_FOUND', 'ASSET_NOT_FOUND'].includes(error?.message)) return false;
    for (const listener of mocks.subscriptions) listener(scope); return true;
  },
}));
vi.mock('../src/pages/WikiPage/hooks/useWikiEditor', () => ({ useWikiEditor: () => ({
  leaveEditor: vi.fn(), setSelectedPage: vi.fn(), setReadContent: vi.fn(), setReadLoading: vi.fn(),
  readContent: '', selectedPage: null,
}) }));
vi.mock('@/lib/ui', () => {
  const Box = ({ children, className }: any) => <div className={className}>{children}</div>;
  return {
    Card: Object.assign(Box, { Body: Box }), Text: Box, Button: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button>,
    Alert: ({ children, type }: any) => <div role="alert" data-type={type}>{children}</div>,
    Progress: ({ status, percent }: any) => <div data-progress={status} data-percent={percent} />,
    StatusTip: ({ emptyText, errorText, status }: any) => <div data-status={status}>{emptyText || errorText}</div>,
    Tabs: Box, TabPanel: Box, Input: Box, MetricsBoard: () => null, Modal: () => null,
    SearchBox: () => null, Select: () => null, Tag: Box,
  };
});
vi.mock('@/lib/ui-icons', () => {
  const icon = (name: string) => () => <span data-icon={name} />;
  return Object.fromEntries(['ArrowLeftIcon','AttachIcon','BooksIcon','ChartBarIcon','CheckCircleIcon','CheckIcon','CloseCircleIcon','CloseIcon','FileIcon','LayersIcon','LoadingIcon','SearchIcon'].map(name => [name, icon(name)]));
});
vi.mock('../src/pages/WikiPage/components/wiki-ui', () => ({ WikiStatusBadge: ({ status }: any) => <span data-wiki-status={status} /> }));
vi.mock('../src/pages/WikiPage/components/wiki-detail-components', () => ({ GraphTabContent: () => null, PagesTabContent: () => null }));
vi.mock('../src/pages/WikiPage/components/wiki-source-page-tree', () => ({ WikiSourcePageTree: () => null }));
vi.mock('../src/pages/WikiPage/components/import-and-ingest-modal', () => ({ ImportAndIngestModal: () => null }));

const row = (status = 'ready', wiki_id = 'wiki-a') => ({ wiki_id, name: wiki_id, status, version: '1', page_count: 1 });
function deferred<T>() { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const roots: Root[] = [];
function mount() {
  const div = document.createElement('div'); document.body.append(div);
  const root = createRoot(div); roots.push(root);
  let state!: ReturnType<typeof useWikiSources>;
  function Harness() { state = useWikiSources(); return null; }
  act(() => root.render(<Harness />));
  return { get state() { return state; }, rerender() { act(() => root.render(<Harness />)); } };
}
async function loaded() {
  const h = mount(); await act(async () => {});
  act(() => h.state.openDetail('wiki-a')); await act(async () => {});
  return h;
}
function renderView(overrides: any) {
  const div = document.createElement('div'); document.body.append(div);
  const root = createRoot(div); roots.push(root);
  const store: any = { sources: [row('failed')], selectedWikiId: 'wiki-a', activeTab: 'search', pages: [], types: [], typeCounts: {}, edgeCount: 0, filteredPages: [], sourceProviders: [], selectedPageIds: [], mdDocs: [], pendingFiles: [], searchResults: [], searchState: 'idle', searchQuery: 'query',
    displayIngestState: { wikiId: 'wiki-a', wiki: 'wiki-a', status: 'failed', active: false, submissionPending: false, detail: 'failure', done: 100, total: 100, log: [] }, ...overrides };
  act(() => root.render(<WikiDetailView store={store} />)); return div;
}
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks(); mocks.subscriptions.clear(); mocks.team.activeTeamId = 'team-a'; mocks.auth.user_id = 'alice';
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Tests must not fetch'); }));
  mocks.api.teamAssets.mockResolvedValue([row(), row('ready', 'wiki-b')]); mocks.api.agentFixed.mockResolvedValue([]);
  mocks.api.graph.mockResolvedValue({ nodes: [], edges: [] }); mocks.api.pages.mockResolvedValue([]);
  mocks.api.get.mockResolvedValue(row()); mocks.api.importAndIngest.mockResolvedValue({ ok: true });
  mocks.api.search.mockResolvedValue({ results: [], count: 0 });
});
afterEach(() => { for (const root of roots.splice(0)) act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('ingest submission vs actual task truth, mocked boundary only', () => {
  it.each(['okfalse', 'exception'])('candidate %s rejection settles submission without inventing a processing task', async kind => {
    const h = await loaded();
    if (kind === 'okfalse') mocks.api.importAndIngest.mockResolvedValue({ ok: false, error_message: 'CANDIDATE_NOT_EDITABLE' });
    else mocks.api.importAndIngest.mockRejectedValue(new Error('CANDIDATE_NOT_EDITABLE'));
    await act(async () => { await h.state.submitAddAndIngest({ wikiId: 'wiki-a', mode: 'reingest' }); });
    expect(h.state.displayIngestState.submissionPending).toBe(false); expect(h.state.displayIngestState.active).toBe(false);
    expect(h.state.displayIngestState.status).toBe('ready'); expect(mocks.notify.error).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['ready', 'failed'])('fast %s terminal settles without ever observing processing', async status => {
    const h = await loaded(); mocks.api.get.mockResolvedValue({ ...row(status), sync_error: status === 'failed' ? 'EXTRACTION_FAILED' : null });
    await act(async () => { await h.state.submitAddAndIngest({ wikiId: 'wiki-a', mode: 'reingest' }); });
    expect(h.state.displayIngestState.submissionPending).toBe(false); expect(h.state.displayIngestState.active).toBe(false);
    expect(h.state.displayIngestState.status).toBe(status);
    if (status === 'failed') expect(h.state.displayIngestState.detail).toBe('EXTRACTION_FAILED');
  });
  it('submitting is not processing and a late rejected attempt cannot clear a newer pending attempt', async () => {
    const h = await loaded(), old = deferred<any>(), fresh = deferred<any>();
    mocks.api.importAndIngest.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    let a!: Promise<void>, b!: Promise<void>;
    act(() => { a = h.state.submitAddAndIngest({ wikiId: 'wiki-a', mode: 'reingest' }); });
    act(() => { b = h.state.submitAddAndIngest({ wikiId: 'wiki-a', mode: 'reingest' }); });
    expect(h.state.displayIngestState.submissionPending).toBe(true); expect(h.state.displayIngestState.status).toBe('ready');
    expect(h.state.displayIngestState.done).toBe(0); expect(h.state.displayIngestState.detail).toBe('wiki.register.importing');
    await act(async () => { old.reject(new Error('old refusal')); await a; });
    expect(h.state.displayIngestState.submissionPending).toBe(true); expect(mocks.notify.error).not.toHaveBeenCalled();
    await act(async () => { fresh.resolve({ ok: true }); await b; });
    expect(h.state.displayIngestState.submissionPending).toBe(false);
  });
  it('late old truth cannot overwrite a newer attempt terminal or clear its submitting state', async () => {
    const h = await loaded(), oldTruth = deferred<any>(), newSubmit = deferred<any>();
    // Make the old attempt's post-submit truth read deliberately slow.
    mocks.api.get.mockReturnValue(oldTruth.promise);
    let old!: Promise<void>; act(() => { old = h.state.submitAddAndIngest({ wikiId: 'wiki-a', mode: 'reingest' }); });
    await act(async () => {});
    mocks.api.importAndIngest.mockReturnValueOnce(newSubmit.promise);
    let fresh!: Promise<void>; act(() => { fresh = h.state.submitAddAndIngest({ wikiId: 'wiki-a', mode: 'reingest' }); });
    await act(async () => { oldTruth.resolve(row('failed')); await old; });
    expect(h.state.displayIngestState.submissionPending).toBe(true); expect(h.state.displayIngestState.status).toBe('ready');
    mocks.api.get.mockResolvedValue(row('ready'));
    await act(async () => { newSubmit.resolve({ ok: true }); await fresh; });
    expect(h.state.displayIngestState.status).toBe('ready'); expect(h.state.displayIngestState.submissionPending).toBe(false);
  });
  it('accepted processing task uses true poll progress and settles at failed', async () => {
    vi.useFakeTimers();
    const h = await loaded(); mocks.api.get.mockResolvedValue(row('processing'));
    await act(async () => { await h.state.submitAddAndIngest({ wikiId: 'wiki-a', mode: 'reingest' }); });
    expect(h.state.displayIngestState.submissionPending).toBe(false); expect(h.state.displayIngestState.active).toBe(true);
    expect(h.state.displayIngestState.status).toBe('processing');
    expect(h.state.displayIngestState.checkCount).toBeGreaterThan(0);
    mocks.api.get.mockResolvedValue({ ...row('failed'), sync_error: 'task failed' });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(h.state.displayIngestState.active).toBe(false); expect(h.state.displayIngestState.detail).toBe('task failed');
  });
  it('failed card uses failure icon and exception progress, never green success', () => {
    const div = renderView({});
    expect(div.querySelector('._wiki-detail-ingest [data-icon="CloseCircleIcon"]')).not.toBeNull();
    expect(div.querySelector('._wiki-detail-ingest [data-icon="CheckCircleIcon"]')).toBeNull();
    expect(div.querySelector('[data-progress="exception"][data-percent="100"]')).not.toBeNull();
  });
});

describe('search preserves actual not_ready, success, zero-hit and failure states', () => {
  it.each([
    [{ results: [], links: [], count: 0, not_ready: true }, 'not_ready', 0],
    [{ results: [], links: [], count: 0 }, 'ready', 0],
    [{ results: [{ path: 'concepts/a', title: 'Match', score: 1, snippet: 'needle', type: 'concept' }], links: [], count: 1 }, 'ready', 1],
  ])('retains server response semantics %j', async (response, state, count) => {
    const h = await loaded(); mocks.api.search.mockResolvedValue(response);
    act(() => h.state.setSearchQuery('needle'));
    await act(async () => { await h.state.handleSearch(); });
    expect(h.state.searchState).toBe(state); expect(h.state.searchResults).toHaveLength(count);
  });
  it('failure does not claim zero matches and late result cannot revive an invalidated scope', async () => {
    const h = await loaded(); act(() => h.state.setSearchQuery('needle'));
    mocks.api.search.mockRejectedValueOnce(new Error('upstream down'));
    await act(async () => { await h.state.handleSearch(); }); expect(h.state.searchState).toBe('error');
    const pending = deferred<any>(); mocks.api.search.mockReturnValue(pending.promise);
    let search!: Promise<void>; act(() => { search = h.state.handleSearch(); });
    act(() => { for (const listener of mocks.subscriptions) listener({ teamId: 'team-a', assetId: 'wiki-a' }); });
    await act(async () => { pending.resolve({ results: [{ id: 'secret' }] }); await search; });
    expect(h.state.searchState).toBe('forbidden'); expect(h.state.searchResults).toEqual([]);
    expect(h.state.sources.some(s => s.wiki_id === 'wiki-a')).toBe(false); expect(h.state.pages).toEqual([]);
  });
  it('late search cannot populate a newly selected wiki', async () => {
    const h = await loaded(), pending = deferred<any>(); mocks.api.search.mockReturnValue(pending.promise);
    act(() => h.state.setSearchQuery('old')); let old!: Promise<void>; act(() => { old = h.state.handleSearch(); });
    act(() => h.state.openDetail('wiki-b'));
    await act(async () => { pending.resolve({ results: [{ id: 'private-old' }] }); await old; });
    expect(h.state.selectedWikiId).toBe('wiki-b'); expect(h.state.searchState).toBe('idle'); expect(h.state.searchResults).toEqual([]);
  });
  it('older query response cannot overwrite newer query results', async () => {
    const h = await loaded(), pending = deferred<any>();
    mocks.api.search.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ results: [], count: 0 });
    act(() => h.state.setSearchQuery('old')); let old!: Promise<void>; act(() => { old = h.state.handleSearch(); });
    act(() => h.state.setSearchQuery('new')); await act(async () => { await h.state.handleSearch(); });
    await act(async () => { pending.resolve({ results: [{ id: 'old' }] }); await old; });
    expect(h.state.searchState).toBe('ready'); expect(h.state.searchResults).toEqual([]);
  });
  it.each(['not_ready', 'error', 'forbidden'])('%s renders explicit message, not true zero-hit text', searchState => {
    const div = renderView({ searchState });
    const key = searchState === 'not_ready' ? 'notReady' : searchState;
    expect(div.textContent).toContain(`wiki.detail.search.${key}`);
    expect(div.textContent).not.toContain('wiki.detail.search.empty');
  });
  it('only a ready zero-hit response renders zero-hit text', () => {
    expect(renderView({ searchState: 'ready' }).textContent).toContain('wiki.detail.search.empty');
    expect(renderView({ searchState: 'idle' }).textContent).not.toContain('wiki.detail.search.empty');
  });
});
