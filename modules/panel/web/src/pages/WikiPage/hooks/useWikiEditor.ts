import { useEffect, useRef, useState } from 'react';
import { knowledgeApi, KnowledgeApiError, type WikiEditBaseline, type WikiPage } from '@/lib/api/knowledge-api';
import { getErrorMessage } from '@/lib/error-message';
import { authorizationSessionKey, authorizationScopeCurrent, captureAuthorizationScope, invalidateAuthorization, subscribeAuthorizationInvalidation } from '@/lib/authorization-scope';
import { useAuthorizationRevalidation } from '@/lib/useAuthorizationRevalidation';

type Kind = 'page' | 'raw';
type Entry = {
  baseline: WikiEditBaseline;
  draft: string;
  editing: boolean;
  error: string;
  saving: boolean;
  operationId?: string;
  operationContent?: string;
  uncertain?: boolean;
};
const describeError = (error: unknown) => {
  const message = getErrorMessage(error);
  const code = error instanceof KnowledgeApiError ? error.rawMessage : typeof error === 'string' ? error : '';
  return /^[A-Z][A-Z0-9_]+$/.test(code) && !message.includes(code) ? `${message} (${code})` : message;
};
const pageRef = (page: WikiPage) => ((page as { id?: string }).id || page.path).replace(/^wiki\//, '').replace(/\.md$/, '');

/** A view read owns its baseline. Entering edit never upgrades an existing view. */
export function useWikiEditor(teamId: string | null | undefined, wikiId: string, userId = '') {
  const entries = useRef(new Map<string, Entry>());
  const sessionKey = authorizationSessionKey();
  const authScope = captureAuthorizationScope({ userId, teamId, assetId: wikiId });
  const scope = JSON.stringify([sessionKey, userId, teamId || '', wikiId]);
  const liveScope = useRef(scope);
  const visibleScope = useRef(scope);
  const generation = useRef(0);
  const active = useRef<{ key: string; kind: Kind; ref: string } | null>(null);
  const mounted = useRef(true);
  const [, render] = useState(0);
  const update = () => { if (mounted.current) render(n => n + 1); };
  const [selectedPage, setSelectedPage] = useState<WikiPage | null>(null);
  const [readContent, setReadContent] = useState('');
  const [readLoading, setReadLoading] = useState(false);
  const [readError, setReadError] = useState('');
  const rawActive = useRef<string | null>(null);
  const subscriptions = useRef(new Map<string, () => void>());
  const keyOf = (kind: Kind, ref: string) => JSON.stringify([scope, kind, ref]);
  useEffect(() => {
    if (subscriptions.current.has(scope)) return;
    subscriptions.current.set(scope, subscribeAuthorizationInvalidation(authScope, () => {
      for (const key of entries.current.keys()) if (JSON.parse(key)[0] === scope) entries.current.delete(key);
      if (liveScope.current === scope) {
        generation.current++; active.current = null; rawActive.current = null;
        setSelectedPage(null); setReadContent(''); setReadLoading(false); setReadError('');
      }
      update();
    }));
  }, [scope]);
  useAuthorizationRevalidation(authScope, !!selectedPage && visibleScope.current === scope, () => knowledgeApi.wiki.get(wikiId));
  if (liveScope.current !== scope) {
    liveScope.current = scope;
    generation.current++;
    active.current = null;
    rawActive.current = null;
  }
  useEffect(() => {
    visibleScope.current = scope;
    setSelectedPage(null);
    setReadContent('');
    setReadLoading(false);
    setReadError('');
  }, [scope]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false; generation.current++;
      for (const unsubscribe of subscriptions.current.values()) unsubscribe();
      subscriptions.current.clear();
    };
  }, []);

  const readTarget = async (kind: Kind, ref: string, page: WikiPage, edit: boolean) => {
    if (!teamId || !wikiId || !ref) return;
    const access = captureAuthorizationScope({ userId, teamId, assetId: wikiId });
    const key = keyOf(kind, ref), requestScope = scope, seq = ++generation.current;
    active.current = { key, kind, ref };
    rawActive.current = null;
    visibleScope.current = requestScope;
    setSelectedPage(page);
    setReadError('');
    setReadContent('');
    setReadLoading(true);
    const current = () => mounted.current && authorizationScopeCurrent(access) && liveScope.current === requestScope && generation.current === seq && active.current?.key === key;
    try {
      // Preserve even a clean viewed baseline until explicit successful save/cancel.
      let entry = entries.current.get(key);
      if (!entry) {
        const baseline = await knowledgeApi.wiki.editRead(wikiId, kind, ref);
        if (!current()) return;
        if (baseline.wiki_id !== wikiId || baseline.kind !== kind || baseline.ref !== ref || typeof baseline.content !== 'string' ||
            !Number.isSafeInteger(baseline.expected_version) || baseline.expected_version < 0 ||
            !Number.isSafeInteger(baseline.expected_asset_version) || baseline.expected_asset_version < 1 || !/^[a-f0-9]{64}$/.test(baseline.content_sha256)) {
          throw new Error('INVALID_EDIT_BASELINE');
        }
        entry = { baseline, draft: baseline.content, editing: false, error: '', saving: false };
        entries.current.set(key, entry);
      }
      if (!current()) return;
      if (edit) entry.editing = true;
      if (kind === 'raw' && entry.editing) rawActive.current = key;
      setReadContent(entry.baseline.content);
      update();
    } catch (error) {
      if (invalidateAuthorization(error, access)) return;
      if (current()) setReadError(describeError(error));
    } finally {
      if (current()) setReadLoading(false);
    }
  };
  const handleReadPage = (page: WikiPage) => {
    const raw = page.path.startsWith('raw/');
    return readTarget(raw ? 'raw' : 'page', raw ? page.path.slice(4) : pageRef(page), page, false);
  };
  const handleReadRaw = (filename: string) => readTarget('raw', filename, { path: `raw/${filename}`, title: filename, type: 'raw' } as WikiPage, false);
  const startPageEdit = (page: WikiPage) => readTarget('page', pageRef(page), page, true);
  const startRawEdit = (filename: string) => readTarget('raw', filename, { path: `raw/${filename}`, title: filename, type: 'raw' } as WikiPage, true);
  const pageEntry = active.current?.kind === 'page' ? entries.current.get(active.current.key) : undefined;
  const rawEntry = rawActive.current ? entries.current.get(rawActive.current) : undefined;
  const setEditDraft = (value: string | ((prev: string) => string)) => {
    if (!pageEntry || pageEntry.saving) return;
    pageEntry.draft = typeof value === 'function' ? value(pageEntry.draft) : value;
    update();
  };
  const updateRawEditDraft = (value: string) => {
    if (!rawEntry || rawEntry.saving) return;
    rawEntry.draft = value;
    update();
  };
  const cancel = (kind: Kind) => {
    const key = kind === 'raw' ? rawActive.current : active.current?.kind === 'page' ? active.current.key : null;
    const entry = key ? entries.current.get(key) : undefined;
    if (!entry || entry.saving) return;
    // Explicit cancel is the only non-success action that discards a draft.
    entries.current.delete(key!);
    if (kind === 'raw') rawActive.current = null;
    update();
  };
  const save = async (kind: Kind) => {
    const key = kind === 'raw' ? rawActive.current : active.current?.kind === 'page' ? active.current.key : null;
    const entry = key ? entries.current.get(key) : undefined;
    if (!entry || !key || entry.saving || !entry.editing || !teamId) return;
    if (entry.uncertain) { entry.error = getErrorMessage('EDIT_RECOVERY_REQUIRED'); update(); return; }
    const access = captureAuthorizationScope({ userId, teamId, assetId: wikiId });
    const valid = () => mounted.current && authorizationScopeCurrent(access) && entries.current.get(key) === entry;
    const snapshot = entry.baseline, content = entry.draft, requestScope = scope, seq = generation.current;
    if (!entry.operationId || entry.operationContent !== content) entry.operationId = crypto.randomUUID();
    entry.operationContent = content;
    entry.saving = true;
    entry.error = '';
    update();
    try {
      const versions = { expectedVersion: snapshot.expected_version, expectedAssetVersion: snapshot.expected_asset_version, operationId: entry.operationId };
      if (kind === 'page') await knowledgeApi.wiki.pageWrite({ wikiId: snapshot.wiki_id, pages: [{ ref: snapshot.ref, content }], ...versions });
      else await knowledgeApi.wiki.upload({ teamId, wikiId: snapshot.wiki_id, filename: snapshot.ref, content, ...versions });
      if (!valid()) return;
      entries.current.delete(key);
      if (mounted.current && liveScope.current === requestScope && generation.current === seq && active.current?.key === key) {
        if (kind === 'raw') rawActive.current = null;
        // Only a successful mutation may refresh this view's baseline.
        await readTarget(kind, snapshot.ref, selectedPage!, false);
      }
    } catch (error) {
      if (invalidateAuthorization(error, access) || !valid()) return;
      // The operation id and original expected versions remain available for recovery.
      entry.error = describeError(error);
      if (error instanceof KnowledgeApiError && error.operationId) entry.operationId = error.operationId;
      const status = (error as { code?: number }).code;
      entry.uncertain = status === undefined || status >= 500;
    } finally {
      if (valid()) { entry.saving = false; update(); }
    }
  };
  const recover = async (kind: Kind) => {
    const key = kind === 'raw' ? rawActive.current : active.current?.kind === 'page' ? active.current.key : null;
    const entry = key ? entries.current.get(key) : undefined;
    if (!entry?.operationId || entry.saving) return;
    const access = captureAuthorizationScope({ userId, teamId, assetId: wikiId });
    const valid = () => mounted.current && authorizationScopeCurrent(access) && entries.current.get(key!) === entry;
    entry.saving = true;
    update();
    try {
      const result = await knowledgeApi.wiki.editRecover(entry.baseline.wiki_id, entry.operationId);
      if (!valid()) return;
      // Do not replay the mutation or replace the draft/baseline after recovery.
      entry.uncertain = result.recovered === 'committed';
      entry.error = getErrorMessage(result.recovered === 'committed' ? 'EDIT_RECOVERED_COMMITTED' : 'EDIT_RECOVERED_ROLLED_BACK');
      if (result.recovered === 'rolled_back') entry.operationId = undefined;
    } catch (error) { if (!invalidateAuthorization(error, access) && valid()) entry.error = describeError(error); }
    finally { if (valid()) { entry.saving = false; update(); } }
  };
  return {
    selectedPage: visibleScope.current === scope ? selectedPage : null, setSelectedPage,
    readContent: visibleScope.current === scope ? readContent : '', setReadContent, readLoading, setReadLoading,
    editDraft: pageEntry?.editing ? pageEntry.draft : '', setEditDraft,
    editSaving: pageEntry?.saving ?? false,
    editingPageRef: pageEntry?.editing ? active.current?.ref || '' : '',
    editError: pageEntry?.error || readError,
    rawEdit: rawEntry?.editing ? { filename: rawEntry.baseline.ref, content: rawEntry.draft } : null,
    rawSaving: rawEntry?.saving ?? false, rawEditError: rawEntry?.error || readError,
    handleReadPage, handleReadRaw, startPageEdit, startRawEdit, updateRawEditDraft,
    cancelPageEdit: () => cancel('page'), cancelRawEdit: () => cancel('raw'),
    savePageEdit: () => save('page'), saveRawEdit: () => save('raw'),
    recoverPageEdit: () => recover('page'), recoverRawEdit: () => recover('raw'),
    editOperationId: pageEntry?.operationId, rawOperationId: rawEntry?.operationId,
    leaveEditor: () => { generation.current++; active.current = null; rawActive.current = null; setSelectedPage(null); setReadContent(''); setReadLoading(false); update(); },
  };
}
