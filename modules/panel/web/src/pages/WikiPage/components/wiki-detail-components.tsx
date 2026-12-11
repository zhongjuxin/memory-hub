/**
 * wiki-detail-components —— Wiki 详情页的展示子组件。
 * 从 WikiSourcesPanel.tsx 尾部拆出（WikiActions / ResizeHandle /
 * GraphTabContent / PagesTabContent / RawFilesSection）。
 * 均为纯展示组件，数据与回调由外层注入，不含业务状态。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { authorizationScopeCurrent, captureAuthorizationScope, invalidateAuthorization, subscribeAuthorizationInvalidation } from '@/lib/authorization-scope';
import { useTranslation } from 'react-i18next';
import { Button, Card, Input, StatusTip, Tag, Text } from '@/lib/ui';
import {
  BooksIcon,
  ChevronRightIcon,
  CloseIcon,
  DeleteIcon,
  FileIcon,
  FolderIcon,
  LayersIcon as ArchitectureIcon,
  StarIcon,
} from '@/lib/ui-icons';
import { knowledgeApi, type GraphData, type GraphNode, type WikiDetail, type WikiPage } from '@/lib/api/knowledge-api';
import { useResizable } from '@/lib/useResizable';
import { tea } from '@/lib/tea-bridge';
import { AssetMarkdown } from '@/components/asset/AssetMarkdown';
import { TYPE_COLORS, TYPE_COLOR_FALLBACK, type WikiScopeTab } from '../constants/wiki-constants';
import { KnowledgeGraphEmbed } from './wiki-ui';

export function WikiActions({
  source,
  scopeTab,
  isCurrentIngesting,
  onIngest,
  onAllocate,
  onUnbind,
  onDelete,
}: {
  source: WikiDetail;
  scopeTab: WikiScopeTab;
  /** 当前这条 wiki 自身是否处于 ingest（pending / processing）状态 */
  isCurrentIngesting: boolean;
  onIngest: (wikiId: string) => void;
  onAllocate: (target: { wiki_id: string; name: string }) => void;
  onUnbind: (wikiId: string) => void;
  onDelete: (wikiId: string, name: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="_asset-wiki-actions" onClick={(event) => event.stopPropagation()}>
      <Button type="weak" disabled={isCurrentIngesting} onClick={() => onIngest(source.wiki_id)}>
        <StarIcon size={14} /> {isCurrentIngesting ? t('wiki.action.ingestBusy') : t('wiki.action.ingest')}
      </Button>
      {scopeTab === 'fixed' ? (
        <Button type="weak" onClick={() => onUnbind(source.wiki_id)}>
          {t('wiki.action.unbind')}
        </Button>
      ) : (
        <Button
          type="weak"
          disabled={source.status !== 'ready'}
          tooltip={
            source.status === 'ready'
              ? undefined
              : t('wiki.action.allocate.disabled')
          }
          onClick={() => onAllocate({ wiki_id: source.wiki_id, name: source.name })}
        >
          {t('wiki.action.allocate')}
        </Button>
      )}
      <Button
        type="icon"
        tooltip={t('wiki.action.delete')}
        onClick={() => onDelete(source.wiki_id, source.name)}
      >
        <DeleteIcon size={14} />
      </Button>
    </div>
  );
}

// ═══════════════════════════════════════════
// Resize Handle
// ═══════════════════════════════════════════
function ResizeHandle({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) {
  return <div className="_wiki-detail-resize-handle" onMouseDown={onMouseDown} />;
}

// ═══════════════════════════════════════════
// Graph Tab (with resizable right panel)
// ═══════════════════════════════════════════
export function GraphTabContent({
  graphData,
  graphLoading,
  selectedPage,
  readLoading,
  displayContent,
  metadata,
  onNodeClick,
  onClearSelection,
}: {
  graphData: GraphData | null;
  graphLoading: boolean;
  selectedPage: WikiPage | null;
  readLoading: boolean;
  displayContent: string;
  metadata: Record<string, string> | null;
  onNodeClick: (node: GraphNode) => void;
  onClearSelection: () => void;
}) {
  const { t } = useTranslation();
  const { width: rightW, onMouseDown } = useResizable(320, 200, 500, 'right');

  return (
    <div
      className="_wiki-detail-split"
      style={{ height: 'calc(100vh - 280px)', minHeight: '400px' }}
    >
      <div className="_wiki-detail-split-main">
        <KnowledgeGraphEmbed
          data={graphData}
          loading={graphLoading}
          onNodeClick={onNodeClick}
          highlightNode={selectedPage ? (selectedPage as any).id || selectedPage.path : null}
        />
      </div>
      <ResizeHandle onMouseDown={onMouseDown} />
      <div className="_wiki-detail-split-side" style={{ width: rightW }}>
        {selectedPage ? (
          <>
            <div className="_wiki-detail-side-head">
              <Text className="_wiki-detail-side-title">{selectedPage.title}</Text>
              <Button type="text" onClick={onClearSelection}>
                <CloseIcon size={14} />
              </Button>
            </div>
            {metadata && (
              <div className="_wiki-detail-side-tags">
                {metadata.type && <Tag size="sm">{metadata.type}</Tag>}
                {metadata.tags &&
                  metadata.tags
                    .replaceAll('[', '')
                    .replaceAll(']', '')
                    .split(',')
                    .filter(Boolean)
                    .map((tag) => (
                      <Tag key={tag.trim()} size="sm">
                        {tag.trim()}
                      </Tag>
                    ))}
              </div>
            )}
            <div className="_wiki-detail-side-content">
              {readLoading ? (
                <StatusTip status="loading" />
              ) : (
                <AssetMarkdown content={displayContent} />
              )}
            </div>
          </>
        ) : (
          <div className="_wiki-detail-side-empty">
            <ArchitectureIcon size="large" />
            <Text theme="label">{t('wiki.detail.graph.clickToView')}</Text>
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
// Pages Tab (with resizable left panel)
// ═══════════════════════════════════════════
export function PagesTabContent({
  pages,
  allPages,
  types,
  typeCounts,
  pageTypeFilter,
  setPageTypeFilter,
  selectedPage,
  readLoading,
  displayContent,
  metadata,
  wikiId,
  teamId,
  userId,
  rawRefreshKey,
  editDraft,
  setEditDraft,
  editSaving,
  editingPageRef,
  editError,
  isPageEditable,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onReadPage,
  onReadRaw,
  onEditRaw,
  onDeletePage,
  onDeleteRaw,
}: {
  pages: WikiPage[];
  allPages: WikiPage[];
  types: string[];
  typeCounts: Record<string, number>;
  pageTypeFilter: string;
  setPageTypeFilter: (v: string) => void;
  selectedPage: WikiPage | null;
  readLoading: boolean;
  displayContent: string;
  metadata: Record<string, string> | null;
  wikiId: string;
  teamId?: string | null;
  userId?: string;
  rawRefreshKey: number;
  editDraft: string;
  setEditDraft: (v: string) => void;
  editSaving: boolean;
  editingPageRef: string;
  editError: string;
  isPageEditable: (p: WikiPage) => boolean;
  onStartEdit: (p: WikiPage) => void | Promise<void>;
  onSaveEdit: () => void | Promise<void>;
  onCancelEdit: () => void;
  onReadPage: (p: WikiPage) => void;
  onReadRaw: (filename: string) => void;
  onEditRaw: (filename: string) => void | Promise<void>;
  onDeletePage: (p: WikiPage) => Promise<void> | void;
  onDeleteRaw: (filename: string) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const { width: leftW, onMouseDown } = useResizable(260, 180, 400, 'left');
  const selectedRef = selectedPage
    ? (selectedPage as { id?: string }).id || selectedPage.path
    : '';
  const isEditing = !!selectedRef && editingPageRef === selectedRef;

  return (
    <div
      className="_wiki-detail-split"
      style={{ height: 'calc(100vh - 280px)', minHeight: '400px' }}
    >
      <div className="_wiki-detail-split-side-left" style={{ width: leftW }}>
        <div className="_wiki-detail-type-filter">
          <button
            className={`_wiki-detail-filter-tag${pageTypeFilter === 'all' ? ' is-active' : ''}`}
            onClick={() => setPageTypeFilter('all')}
          >
            {t('wiki.detail.pages.all', { count: allPages.length })}
          </button>
          {types.map((type) => (
            <button
              key={type}
              className={`_wiki-detail-filter-tag${pageTypeFilter === type ? ' is-active' : ''}`}
              onClick={() => setPageTypeFilter(type)}
            >
              <span
                className="_wiki-detail-type-dot"
                style={{ background: TYPE_COLORS[type] || TYPE_COLOR_FALLBACK }}
              />
              {type} {typeCounts[type]}
            </button>
          ))}
        </div>
        <div className="_wiki-detail-page-list">
          {pages.map((page) => {
            const active =
              selectedPage &&
              ((selectedPage as any).id || selectedPage.path) === ((page as any).id || page.path);
            return (
              <div
                key={(page as any).id || page.path}
                className={`_wiki-detail-page-row${active ? ' is-active' : ''}`}
              >
                <button className="_wiki-detail-page-item" onClick={() => onReadPage(page)}>
                  <span
                    className="_wiki-detail-type-dot"
                    style={{ background: TYPE_COLORS[page.type] || TYPE_COLOR_FALLBACK }}
                  />
                  <span className="_wiki-detail-page-item-title">{page.title}</span>
                </button>
                {isPageEditable(page) && (
                  <Button
                    type="text"
                    onClick={() => void onStartEdit(page)}
                    tooltip={t('wiki.detail.pages.editPage')}
                  >
                    {t('wiki.detail.pages.edit')}
                  </Button>
                )}
                <Button
                  type="text"
                  className="_wiki-detail-page-delete"
                  onClick={() => onDeletePage(page)}
                  tooltip={t('wiki.detail.pages.deletePage')}
                >
                  {t('wiki.detail.pages.delete')}
                </Button>
              </div>
            );
          })}
        </div>
        <RawFilesSection
          wikiId={wikiId}
          teamId={teamId}
          userId={userId}
          refreshKey={rawRefreshKey}
          onRead={onReadRaw}
          onEdit={onEditRaw}
          onDelete={onDeleteRaw}
        />
      </div>
      <ResizeHandle onMouseDown={onMouseDown} />
      <div className="_wiki-detail-split-content">
        {selectedPage ? (
          <div className="_wiki-detail-content-inner">
            <div className="_wiki-detail-content-head">
              <span
                className="_wiki-detail-type-dot _wiki-detail-type-dot-lg"
                style={{ background: TYPE_COLORS[selectedPage.type] || TYPE_COLOR_FALLBACK }}
              />
              <h1 className="_wiki-detail-content-title">{selectedPage.title}</h1>
            </div>
            {metadata && (
              <div className="_wiki-detail-side-tags">
                {metadata.type && <Tag size="sm">{metadata.type}</Tag>}
                {metadata.tags &&
                  metadata.tags
                    .replaceAll('[', '')
                    .replaceAll(']', '')
                    .split(',')
                    .filter(Boolean)
                    .map((tag) => (
                      <Tag key={tag.trim()} size="sm">
                        {tag.trim()}
                      </Tag>
                    ))}
                {metadata.created && <Text theme="label">{t('wiki.detail.created', { date: metadata.created })}</Text>}
              </div>
            )}
            {editError && (
              <Text theme="danger" className="_wiki-detail-edit-error">
                {editError}
              </Text>
            )}
            {isEditing ? (
              <>
                <Input.TextArea
                  size="full"
                  rows={18}
                  value={editDraft}
                  onChange={setEditDraft}
                  readOnly={editSaving}
                  placeholder={t('wiki.detail.pages.editPlaceholder')}
                />
                <div className="_wiki-detail-upload-footer" style={{ marginTop: 12 }}>
                  <Text theme="weak">{t('wiki.detail.pages.editHint')}</Text>
                  <span style={{ display: 'flex', gap: 8 }}>
                    <Button onClick={onCancelEdit} disabled={editSaving}>
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="primary"
                      onClick={() => void onSaveEdit()}
                      loading={editSaving}
                      disabled={editSaving}
                    >
                      {editSaving ? t('wiki.detail.pages.saving') : t('common.save')}
                    </Button>
                  </span>
                </div>
              </>
            ) : readLoading ? (
              <StatusTip status="loading" />
            ) : (
              <Card className="_wiki-detail-content-card">
                <Card.Body>
                  <AssetMarkdown content={displayContent} />
                </Card.Body>
              </Card>
            )}
          </div>
        ) : (
          <div className="_wiki-detail-side-empty">
            <BooksIcon size="large" />
            <Text theme="label">{t('wiki.detail.pages.selectPage')}</Text>
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
// Raw Files Section — 原始文档列表，默认展开
// ═══════════════════════════════════════════
export function RawFilesSection({
  wikiId,
  teamId,
  userId,
  refreshKey,
  onRead,
  onEdit,
  onDelete,
}: {
  wikiId: string;
  teamId?: string | null;
  userId?: string;
  refreshKey?: number;
  onRead: (filename: string) => void;
  onEdit: (filename: string) => void | Promise<void>;
  onDelete: (filename: string) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [files, setFiles] = useState<{ filename: string; size: number }[]>([]);
  const [expanded, setExpanded] = useState(true);
  const [loading, setLoading] = useState(false);

  const access = captureAuthorizationScope({ teamId, userId, assetId: wikiId });
  const scope = JSON.stringify([access.instanceId, access.session, access.userId, access.teamId, access.assetId]);
  const liveScope = useRef(scope);
  const generation = useRef(0);
  const mounted = useRef(true);
  if (liveScope.current !== scope) { liveScope.current = scope; generation.current++; }
  const [visibleScope, setVisibleScope] = useState(scope);
  useEffect(() => {
    mounted.current = true;
    const unsubscribe = subscribeAuthorizationInvalidation(access, () => {
      generation.current++; setFiles([]); setLoading(false);
    });
    return () => { mounted.current = false; generation.current++; unsubscribe(); };
  }, [scope]);
  const reload = useCallback(() => {
    const access = captureAuthorizationScope({ teamId, userId, assetId: wikiId });
    const request = ++generation.current;
    const current = () => mounted.current && liveScope.current === scope && generation.current === request && authorizationScopeCurrent(access);
    setFiles([]); setVisibleScope(scope);
    if (!wikiId || !authorizationScopeCurrent(access)) return;
    setLoading(true);
    knowledgeApi.wiki.rawList(wikiId)
      .then(r => { if (current()) setFiles(r.files || []); })
      .catch(error => { if (!invalidateAuthorization(error, access) && current()) tea.notify.error(error?.message || t('wiki.notify.loadRawFailed')); })
      .finally(() => { if (current()) setLoading(false); });
  }, [scope, wikiId]);

  useEffect(() => { reload(); }, [reload, refreshKey]);

  async function handleDelete(filename: string) {
    const request = generation.current;
    try {
      await onDelete(filename);
      if (mounted.current && liveScope.current === scope && request === generation.current && authorizationScopeCurrent(access)) reload();
    } catch (error) { if (!invalidateAuthorization(error, access) && mounted.current && liveScope.current === scope) tea.notify.error(error); }
  }
  if (visibleScope !== scope) return null;

  // 加载中显示占位提示，避免请求期间直接渲染空态（return null）导致用户无感知。
  if (loading)
    return (
      <div className="_wiki-detail-rawfiles-loading">
        <FolderIcon size={12} /> {t('wiki.detail.rawFiles.loading')}
      </div>
    );
  if (files.length === 0) return null;

  return (
    <div className="_wiki-detail-rawfiles">
      <button className="_wiki-detail-rawfiles-toggle" onClick={() => setExpanded(!expanded)}>
        <span>
          <FolderIcon size={12} /> {t('wiki.detail.rawFiles.title', { count: files.length })}
        </span>
        <ChevronRightIcon size={12} className={expanded ? 'is-open' : ''} />
      </button>
      {expanded && (
        <div className="_wiki-detail-rawfiles-list">
          {files.map((file) => (
            <div key={file.filename} className="_wiki-detail-rawfiles-item">
              <button onClick={() => onRead(file.filename)}>
                <FileIcon size={12} />
                <span>{file.filename}</span>
                <em>{(file.size / 1024).toFixed(1)}K</em>
              </button>
              <Button
                type="text"
                onClick={() => void onEdit(file.filename)}
                tooltip={t('wiki.detail.rawFiles.editRaw')}
              >
                {t('wiki.detail.rawFiles.edit')}
              </Button>
              <Button
                type="text"
                className="_wiki-detail-page-delete"
                onClick={() => void handleDelete(file.filename)}
                tooltip={t('wiki.detail.rawFiles.deleteRaw')}
              >
                {t('common.delete')}
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
