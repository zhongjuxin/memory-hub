import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ rawList: vi.fn() }));
vi.mock('@/lib/api/knowledge-api', () => ({ knowledgeApi: { wiki: api } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify: { error: vi.fn() } } }));
vi.mock('@/lib/ui', () => ({ Button: ({ children, ...props }: any) => <button onClick={props.onClick}>{children}</button>, Card: () => null, Input: {}, StatusTip: () => null, Tag: () => null, Text: () => null }));
vi.mock('@/lib/ui-icons', () => { const Icon = () => null; return { BooksIcon: Icon, ChevronRightIcon: Icon, CloseIcon: Icon, DeleteIcon: Icon, FileIcon: Icon, FolderIcon: Icon, LayersIcon: Icon, StarIcon: Icon }; });
vi.mock('@/components/asset/AssetMarkdown', () => ({ AssetMarkdown: () => null }));
vi.mock('../src/pages/WikiPage/components/wiki-ui', () => ({ KnowledgeGraphEmbed: () => null }));
import { RawFilesSection } from '../src/pages/WikiPage/components/wiki-detail-components';
import { captureAuthorizationScope, invalidateAuthorization, resetAuthorizationSession } from '../src/lib/authorization-scope';
const roots: Root[] = [];
beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; vi.resetAllMocks(); });
afterEach(() => { for (const root of roots.splice(0)) act(() => root.unmount()); document.body.replaceChildren(); resetAuthorizationSession(); });
describe('raw file list authorization generation', () => {
  it('late raw list cannot refill after same-scope denial or team switch', async () => {
    let resolve!: (value: any) => void; api.rawList.mockReturnValueOnce(new Promise(r => { resolve = r; })).mockResolvedValue({ files: [{ filename: 'team-b-public.md', size: 1 }] });
    const div = document.createElement('div'); document.body.append(div); const root = createRoot(div); roots.push(root);
    const render = (team: string) => <RawFilesSection wikiId="wiki-a" teamId={team} userId="user-a" onRead={() => {}} onEdit={() => {}} onDelete={() => {}} />;
    await act(async () => root.render(render('team-a')));
    act(() => { invalidateAuthorization({ code: 403 }, captureAuthorizationScope({ teamId: 'team-a', assetId: 'wiki-a', userId: 'user-a' })); });
    await act(async () => { resolve({ files: [{ filename: 'revoked-secret.md', size: 5 }] }); });
    expect(div.textContent).not.toContain('revoked-secret.md');
    await act(async () => root.render(render('team-b')));
    expect(div.textContent).toContain('team-b-public.md'); expect(div.textContent).not.toContain('revoked-secret.md');
  });
  it('late delete completion cannot trigger a reload after revocation', async () => {
    api.rawList.mockResolvedValue({ files: [{ filename: 'secret.md', size: 1 }] });
    let finish!: () => void; const onDelete = () => new Promise<void>(r => { finish = r; });
    const div = document.createElement('div'); document.body.append(div); const root = createRoot(div); roots.push(root);
    await act(async () => root.render(<RawFilesSection wikiId="wiki-a" teamId="team-a" userId="user-a" onRead={() => {}} onEdit={() => {}} onDelete={onDelete} />));
    act(() => { [...div.querySelectorAll('button')].find(b => b.textContent === 'common.delete')!.click(); });
    act(() => { invalidateAuthorization({ code: 403 }, captureAuthorizationScope({ teamId: 'team-a', assetId: 'wiki-a', userId: 'user-a' })); });
    await act(async () => { finish(); });
    expect(api.rawList).toHaveBeenCalledTimes(1); expect(div.textContent).not.toContain('secret.md');
  });
});
