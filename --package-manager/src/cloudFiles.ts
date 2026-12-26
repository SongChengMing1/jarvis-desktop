import { invoke } from '@tauri-apps/api/core';
import {
  copyTextWithToast,
  registerContextMenuProvider,
  type ContextMenuEntry,
} from './contextMenu.ts';
import { openSafeExternalUrl } from './safeUrl.ts';

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  isFolder: boolean;
  size: number;
  modifiedTime: string | null;
  parents: string[];
  webViewLink?: string | null;
}

export interface CloudFilesListing {
  currentFolderId: string | null;
  filesRootId: string | null;
  items: DriveFileItem[];
}

export type CloudFilesSortField = 'name' | 'size' | 'modifiedTime';
export type CloudFilesSortDir = 'asc' | 'desc';

export interface CloudFilesOptions {
  container: HTMLElement;
  nativeWindows: boolean;
  isConnected: () => boolean;
  onNavigateConnect: () => void;
  onCountChange?: (count: number | null) => void;
  onToast?: (message: string, title?: string) => void;
}

export interface CloudFilesController {
  refresh(): void;
  dispose(): void;
}

export const PREVIEW_FILES_ROOT_ID = 'preview-files-root';
export const FOCUS_REFRESH_COOLDOWN_MS = 5_000;

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;

const SPINNER_SVG = `<svg class="cvSpinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.2-6.9"/></svg>`;
const REFRESH_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`;
const EXTERNAL_LINK_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M10 14 20 4"/><path d="M20 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5"/></svg>`;
const FOLDER_OPEN_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1"/><path d="M3 10h16.5a1.5 1.5 0 0 1 1.46 1.84l-1.35 5.66A2 2 0 0 1 17.66 19H5a2 2 0 0 1-2-2z"/></svg>`;
const CHEVRON_RIGHT_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>`;
const ARROW_RIGHT_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>`;
const SORT_ASC_SVG = `<svg class="cfSortIco" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>`;
const SORT_DESC_SVG = `<svg class="cfSortIco" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;

interface PreviewFileRecord extends DriveFileItem {
  folderKey: string;
}

export function sanitizeDriveFolderId(id: string | null | undefined): string | null {
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (!trimmed || !DRIVE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function driveFolderWebUrl(folderId: string | null | undefined): string | null {
  const safeId = sanitizeDriveFolderId(folderId);
  if (!safeId) return null;
  return `https://drive.google.com/drive/folders/${encodeURIComponent(safeId)}`;
}

export function resolveFileParentFolderId(
  item: Pick<DriveFileItem, 'parents'>,
  currentFolderId: string | null,
  filesRootId: string | null = null,
): string | null {
  if (Array.isArray(item.parents)) {
    for (const parent of item.parents) {
      const valid = sanitizeDriveFolderId(parent);
      if (valid) return valid;
    }
  }
  return sanitizeDriveFolderId(currentFolderId) ?? sanitizeDriveFolderId(filesRootId);
}

export function driveFileParentFolderUrl(
  item: Pick<DriveFileItem, 'parents'>,
  currentFolderId: string | null,
  filesRootId: string | null = null,
): string | null {
  return driveFolderWebUrl(resolveFileParentFolderId(item, currentFolderId, filesRootId));
}

export function driveItemOpenUrl(
  item: Pick<DriveFileItem, 'id' | 'isFolder' | 'parents'>,
  currentFolderId: string | null,
  filesRootId: string | null = null,
): string | null {
  if (item.isFolder) {
    return driveFolderWebUrl(item.id);
  }
  return driveFileParentFolderUrl(item, currentFolderId, filesRootId);
}

function normalizeDriveItem(raw: unknown): DriveFileItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const id = typeof src.id === 'string' ? src.id.trim() : '';
  const name = typeof src.name === 'string' ? src.name : '';
  if (!id || !name) return null;
  const parents = Array.isArray(src.parents)
    ? src.parents.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  return {
    id,
    name,
    mimeType: typeof src.mimeType === 'string' ? src.mimeType : 'application/octet-stream',
    isFolder: Boolean(src.isFolder),
    size: typeof src.size === 'number' && Number.isFinite(src.size) ? src.size : 0,
    modifiedTime: typeof src.modifiedTime === 'string' ? src.modifiedTime : null,
    parents,
    webViewLink: typeof src.webViewLink === 'string' ? src.webViewLink : null,
  };
}

export function normalizeCloudFilesListing(
  raw: unknown,
  fallbackFolderId: string | null = null,
): CloudFilesListing {
  const safeFallback = sanitizeDriveFolderId(fallbackFolderId);
  if (Array.isArray(raw)) {
    const items = raw.map(normalizeDriveItem).filter((item): item is DriveFileItem => item !== null);
    const inferredParent =
      safeFallback ??
      items.map(item => resolveFileParentFolderId(item, null)).find((id): id is string => id !== null) ??
      null;
    return {
      currentFolderId: inferredParent,
      filesRootId: safeFallback === null ? inferredParent : null,
      items,
    };
  }
  if (raw && typeof raw === 'object') {
    const src = raw as Record<string, unknown>;
    const items = Array.isArray(src.items)
      ? src.items.map(normalizeDriveItem).filter((item): item is DriveFileItem => item !== null)
      : [];
    const filesRootId = sanitizeDriveFolderId(typeof src.filesRootId === 'string' ? src.filesRootId : null);
    const currentFolderId =
      sanitizeDriveFolderId(typeof src.currentFolderId === 'string' ? src.currentFolderId : null) ??
      safeFallback ??
      filesRootId;
    return {
      currentFolderId,
      filesRootId,
      items,
    };
  }
  return {
    currentFolderId: safeFallback,
    filesRootId: null,
    items: [],
  };
}

export function sortDriveItems(
  items: readonly DriveFileItem[],
  field: CloudFilesSortField = 'name',
  dir: CloudFilesSortDir = 'asc',
): DriveFileItem[] {
  const factor = dir === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
    let cmp = 0;
    if (field === 'size') {
      cmp = a.size - b.size;
    } else if (field === 'modifiedTime') {
      const ta = a.modifiedTime ? Date.parse(a.modifiedTime) : 0;
      const tb = b.modifiedTime ? Date.parse(b.modifiedTime) : 0;
      cmp = (Number.isNaN(ta) ? 0 : ta) - (Number.isNaN(tb) ? 0 : tb);
    } else {
      cmp = a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
    }
    if (cmp !== 0) return cmp * factor;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });
}

export function getPreviewFilesDataset(): PreviewFileRecord[] {
  return [
    {
      id: 'pf-dir-ppt',
      name: 'PPT模板',
      mimeType: 'application/vnd.google-apps.folder',
      isFolder: true,
      size: 0,
      modifiedTime: '2026-12-24T08:30:00Z',
      parents: [PREVIEW_FILES_ROOT_ID],
      folderKey: PREVIEW_FILES_ROOT_ID,
    },
    {
      id: 'pf-dir-docs',
      name: '架构资料',
      mimeType: 'application/vnd.google-apps.folder',
      isFolder: true,
      size: 0,
      modifiedTime: '2026-12-23T14:20:00Z',
      parents: [PREVIEW_FILES_ROOT_ID],
      folderKey: PREVIEW_FILES_ROOT_ID,
    },
    {
      id: 'pf-spec',
      name: 'Trove-云匣规格.pdf',
      mimeType: 'application/pdf',
      isFolder: false,
      size: 1_248_000,
      modifiedTime: '2026-12-24T08:12:00Z',
      parents: [PREVIEW_FILES_ROOT_ID],
      folderKey: PREVIEW_FILES_ROOT_ID,
    },
    {
      id: 'pf-img',
      name: 'workbench-blueprint.png',
      mimeType: 'image/png',
      isFolder: false,
      size: 642_000,
      modifiedTime: '2026-12-22T11:45:00Z',
      parents: [PREVIEW_FILES_ROOT_ID],
      folderKey: PREVIEW_FILES_ROOT_ID,
    },
    {
      id: 'pf-dir-ppt-33',
      name: '33套精选PPT模板',
      mimeType: 'application/vnd.google-apps.folder',
      isFolder: true,
      size: 0,
      modifiedTime: '2026-12-24T08:35:00Z',
      parents: ['pf-dir-ppt'],
      folderKey: 'pf-dir-ppt',
    },
    {
      id: 'pf-ppt-01',
      name: '01.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      isFolder: false,
      size: 2_852_127,
      modifiedTime: '2026-12-24T08:36:00Z',
      parents: ['pf-dir-ppt-33'],
      folderKey: 'pf-dir-ppt-33',
    },
    {
      id: 'pf-ppt-02',
      name: '02.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      isFolder: false,
      size: 9_919_529,
      modifiedTime: '2026-12-24T08:37:00Z',
      parents: ['pf-dir-ppt-33'],
      folderKey: 'pf-dir-ppt-33',
    },
    {
      id: 'pf-ppt-03',
      name: '03.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      isFolder: false,
      size: 2_621_440,
      modifiedTime: '2026-12-24T08:37:00Z',
      parents: ['pf-dir-ppt-33'],
      folderKey: 'pf-dir-ppt-33',
    },
    {
      id: 'pf-doc-arch',
      name: '桌面工作台架构说明.md',
      mimeType: 'text/markdown',
      isFolder: false,
      size: 18_420,
      modifiedTime: '2026-12-23T14:25:00Z',
      parents: ['pf-dir-docs'],
      folderKey: 'pf-dir-docs',
    },
    {
      id: 'pf-doc-tokens',
      name: 'warm-ivory-tokens.json',
      mimeType: 'application/json',
      isFolder: false,
      size: 4_860,
      modifiedTime: '2026-12-23T15:10:00Z',
      parents: ['pf-dir-docs'],
      folderKey: 'pf-dir-docs',
    },
  ];
}

function formatFileSize(bytes: number, isFolder: boolean): string {
  if (isFolder) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fileTypeBadge(item: DriveFileItem): { label: string; cls: string } {
  if (item.isFolder) return { label: 'DIR', cls: 'dir' };
  const dotIdx = item.name.lastIndexOf('.');
  const ext = dotIdx > 0 && dotIdx < item.name.length - 1
    ? item.name.slice(dotIdx + 1).toLowerCase()
    : '';
  if (['md', 'txt', 'doc', 'docx', 'pdf'].includes(ext)) return { label: ext.toUpperCase() || 'DOC', cls: 'doc' };
  if (['ts', 'js', 'rs', 'py', 'json', 'yaml', 'yml', 'toml', 'html', 'css'].includes(ext)) {
    return { label: ext.toUpperCase(), cls: 'code' };
  }
  if (['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'].includes(ext)) return { label: 'IMG', cls: 'img' };
  return { label: (ext || 'FILE').slice(0, 4).toUpperCase(), cls: 'file' };
}

export function initCloudFiles(options: CloudFilesOptions): CloudFilesController {
  const { container, nativeWindows, isConnected, onNavigateConnect, onCountChange, onToast } = options;

  let stack: { id: string | null; name: string }[] = [{ id: null, name: 'Files' }];
  let items: DriveFileItem[] = [];
  let currentResolvedFolderId: string | null = null;
  let filesRootId: string | null = null;
  let searchQuery = '';
  let sortField: CloudFilesSortField = 'name';
  let sortDir: CloudFilesSortDir = 'asc';
  let loading = false;
  let loadError: string | null = null;
  let loadSeq = 0;
  let lastLoadedAt = 0;
  let filterDebounceTimer: number | null = null;
  const rowMeta = new WeakMap<HTMLElement, DriveFileItem>();

  container.innerHTML = '';

  // Unconnected minimal gate
  const gate = document.createElement('div');
  gate.className = 'cloudGate';
  const gateCard = document.createElement('div');
  gateCard.className = 'cloudGateCard';
  const gateTitle = document.createElement('h3');
  gateTitle.textContent = '尚未连接 Google Drive';
  const gateBtn = document.createElement('button');
  gateBtn.type = 'button';
  gateBtn.className = 'h-btn primary cfGateBtn';
  gateBtn.innerHTML = `<span>前往云端连接</span>${ARROW_RIGHT_SVG}`;
  gateBtn.addEventListener('click', onNavigateConnect);
  gateCard.append(gateTitle, gateBtn);
  gate.append(gateCard);

  // Connected Read-Only Explorer
  const explorer = document.createElement('div');
  explorer.className = 'cloudView';

  const bar = document.createElement('div');
  bar.className = 'cfBar';

  const breadcrumbs = document.createElement('nav');
  breadcrumbs.className = 'cfCrumbs';
  breadcrumbs.setAttribute('aria-label', '云端文件夹路径');

  const countEl = document.createElement('span');
  countEl.className = 'cfCount num';
  countEl.setAttribute('aria-live', 'polite');

  const filterInput = document.createElement('input');
  filterInput.className = 'hud-input cfSearch';
  filterInput.type = 'search';
  filterInput.placeholder = '筛选文件名…';
  filterInput.setAttribute('aria-label', '筛选文件名');

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'icon-btn bordered cfRefreshBtn';
  refreshBtn.title = '刷新当前目录';
  refreshBtn.setAttribute('aria-label', '刷新当前目录');
  refreshBtn.innerHTML = REFRESH_SVG;

  const openCurrentDriveBtn = document.createElement('button');
  openCurrentDriveBtn.type = 'button';
  openCurrentDriveBtn.className = 'h-btn primary cfDriveToolbarBtn';
  openCurrentDriveBtn.title = '在 Google Drive 中打开当前文件夹';
  openCurrentDriveBtn.setAttribute('aria-label', '在 Google Drive 中打开当前文件夹');
  openCurrentDriveBtn.innerHTML = `${EXTERNAL_LINK_SVG}<span>在 Drive 中打开</span>`;

  bar.append(breadcrumbs, countEl, filterInput, refreshBtn, openCurrentDriveBtn);

  const listWrap = document.createElement('div');
  listWrap.className = 'cfList';

  explorer.append(bar, listWrap);
  container.append(gate, explorer);

  const currentFolderId = () => stack[stack.length - 1]?.id ?? null;
  const currentFolderName = () => stack[stack.length - 1]?.name ?? 'Files';
  const resolvedCurrentFolderId = () =>
    sanitizeDriveFolderId(currentFolderId()) ??
    sanitizeDriveFolderId(currentResolvedFolderId) ??
    (stack.length === 1 ? sanitizeDriveFolderId(filesRootId) : null);

  const openFolderUrlInDrive = (folderId: string | null | undefined, label: string) => {
    const url = driveFolderWebUrl(folderId);
    if (!url) {
      onToast?.('暂未获取到 Google Drive 文件夹地址，请刷新后重试', '云端文件');
      return;
    }
    if (nativeWindows) {
      void openSafeExternalUrl(url, true).catch(() => onToast?.('无法打开默认浏览器', '云端文件'));
    } else {
      void openSafeExternalUrl(url, false);
      onToast?.(`已在 Google Drive 中打开：${label}`, '云端文件');
    }
  };

  const clearFilterDebounce = () => {
    if (filterDebounceTimer !== null) {
      globalThis.clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
    }
  };

  const navigateToFolder = (nextStack: { id: string | null; name: string }[]) => {
    stack = nextStack;
    clearFilterDebounce();
    if (searchQuery) {
      searchQuery = '';
      filterInput.value = '';
    }
    loadError = null;
    void loadList();
  };

  const toggleSort = (field: CloudFilesSortField) => {
    if (sortField === field) {
      sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      sortField = field;
      sortDir = field === 'name' ? 'asc' : 'desc';
    }
    renderList();
  };

  const renderBreadcrumbs = () => {
    breadcrumbs.innerHTML = '';
    stack.forEach((crumb, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'cfCrumbSep';
        sep.setAttribute('aria-hidden', 'true');
        sep.innerHTML = CHEVRON_RIGHT_SVG;
        breadcrumbs.append(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = crumb.name;
      btn.title = crumb.name;
      const isCurrent = idx === stack.length - 1;
      btn.classList.toggle('current', isCurrent);
      if (isCurrent) btn.setAttribute('aria-current', 'location');
      btn.disabled = isCurrent || loading;
      if (!isCurrent) {
        btn.addEventListener('click', () => {
          if (loading) return;
          navigateToFolder(stack.slice(0, idx + 1));
        });
      }
      breadcrumbs.append(btn);
    });
    if (loading) {
      const spin = document.createElement('span');
      spin.className = 'cfCrumbSpin';
      spin.setAttribute('aria-label', '正在加载');
      spin.innerHTML = SPINNER_SVG;
      breadcrumbs.append(spin);
    }
  };

  const renderList = () => {
    const connected = isConnected();
    gate.hidden = connected;
    explorer.hidden = !connected;
    if (!connected) {
      onCountChange?.(null);
      return;
    }

    const activeDriveId = resolvedCurrentFolderId();
    refreshBtn.disabled = loading;
    refreshBtn.classList.toggle('is-loading', loading);
    openCurrentDriveBtn.disabled = loading || !activeDriveId;
    renderBreadcrumbs();

    const q = searchQuery.trim().toLowerCase();
    const filtered = q ? items.filter(item => item.name.toLowerCase().includes(q)) : items;
    const list = sortDriveItems(filtered, sortField, sortDir);

    if ((loading && !items.length) || loadError) {
      countEl.textContent = '';
      countEl.hidden = true;
    } else {
      countEl.hidden = false;
      countEl.textContent = q ? `${list.length} / ${items.length} 项` : `${items.length} 项`;
    }

    listWrap.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'cfEmpty';
      if (loading) {
        empty.classList.add('cfLoading');
        empty.innerHTML = `${SPINNER_SVG}<span>正在加载云端文件…</span>`;
      } else if (loadError) {
        empty.classList.add('cfError');
        const msg = document.createElement('p');
        msg.textContent = loadError;
        const actions = document.createElement('div');
        actions.className = 'cfEmptyActs';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'h-btn primary';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', () => void loadList());
        actions.append(retryBtn);
        if (stack.length > 1) {
          const backRootBtn = document.createElement('button');
          backRootBtn.type = 'button';
          backRootBtn.className = 'h-btn';
          backRootBtn.textContent = '返回 Files';
          backRootBtn.addEventListener('click', () => {
            navigateToFolder([{ id: null, name: 'Files' }]);
          });
          actions.append(backRootBtn);
        }
        empty.append(msg, actions);
      } else if (q) {
        const msg = document.createElement('p');
        msg.textContent = '无匹配文件';
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'h-btn';
        clearBtn.textContent = '清除筛选';
        clearBtn.addEventListener('click', () => {
          searchQuery = '';
          filterInput.value = '';
          renderList();
          filterInput.focus();
        });
        empty.append(msg, clearBtn);
      } else {
        const msg = document.createElement('p');
        msg.textContent = '此文件夹暂无文件';
        empty.append(msg);
        if (activeDriveId) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'h-btn cfDriveEmptyBtn';
          openBtn.innerHTML = `${EXTERNAL_LINK_SVG}<span>在 Drive 中打开</span>`;
          openBtn.addEventListener('click', () => openFolderUrlInDrive(activeDriveId, currentFolderName()));
          empty.append(openBtn);
        }
      }
      listWrap.append(empty);
      return;
    }

    const head = document.createElement('div');
    head.className = 'cfHead';

    const makeSortHead = (label: string, field: CloudFilesSortField, alignRight: boolean) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cfSortBtn' + (alignRight ? ' is-right cfMeta' : '');
      const isActive = sortField === field;
      btn.classList.toggle('active', isActive);
      btn.title = `按${label}排序`;
      btn.setAttribute(
        'aria-label',
        isActive ? `按${label}排序，当前${sortDir === 'asc' ? '升序' : '降序'}` : `按${label}排序`,
      );
      const lblSpan = document.createElement('span');
      lblSpan.textContent = label;
      btn.append(lblSpan);
      if (isActive) {
        const ico = document.createElement('span');
        ico.innerHTML = sortDir === 'asc' ? SORT_ASC_SVG : SORT_DESC_SVG;
        btn.append(ico);
      }
      btn.addEventListener('click', () => toggleSort(field));
      return btn;
    };

    const actsHead = document.createElement('span');
    actsHead.className = 'cfHeadActs';
    actsHead.textContent = '操作';

    head.append(
      makeSortHead('名称', 'name', false),
      makeSortHead('大小', 'size', true),
      makeSortHead('修改时间', 'modifiedTime', true),
      actsHead,
    );
    const useFrag = typeof document.createDocumentFragment === 'function';
    const fragHost: DocumentFragment | HTMLElement = useFrag ? document.createDocumentFragment() : listWrap;
    fragHost.append(head);

    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'cfRow' + (item.isFolder ? ' is-folder' : ' is-file');
      rowMeta.set(row, item);

      const openRowPrimary = () => {
        if (loading) return;
        if (item.isFolder) {
          navigateToFolder([...stack, { id: item.id, name: item.name }]);
        } else {
          const parentId = resolveFileParentFolderId(item, activeDriveId, filesRootId);
          openFolderUrlInDrive(parentId, `${item.name} 所在文件夹`);
        }
      };

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'cfRowMain';
      const badge = fileTypeBadge(item);
      const tag = document.createElement('span');
      tag.className = `cfTypeTag ${badge.cls}`;
      tag.textContent = badge.label;
      const name = document.createElement('span');
      name.className = 'cfName';
      name.textContent = item.name;
      name.title = item.name;
      main.append(tag, name);

      if (item.isFolder) {
        main.title = `进入文件夹「${item.name}」`;
        main.setAttribute('aria-label', `进入文件夹 ${item.name}`);
      } else {
        main.title = '在 Google Drive 所在文件夹中查看';
        main.setAttribute('aria-label', `在 Google Drive 所在文件夹中查看 ${item.name}`);
      }
      main.addEventListener('click', openRowPrimary);

      const size = document.createElement('span');
      size.className = 'cfMeta num';
      size.textContent = formatFileSize(item.size, item.isFolder);

      const time = document.createElement('span');
      time.className = 'cfMeta num';
      time.textContent = formatDateTime(item.modifiedTime);

      const acts = document.createElement('div');
      acts.className = 'cfRowActs';

      const driveBtn = document.createElement('button');
      driveBtn.type = 'button';
      driveBtn.className = 'cfGhostBtn cfDriveBtn' + (item.isFolder ? '' : ' is-file');
      driveBtn.disabled = loading;
      if (item.isFolder) {
        driveBtn.title = '在 Google Drive 中打开此文件夹';
        driveBtn.setAttribute('aria-label', `在 Google Drive 中打开文件夹 ${item.name}`);
        driveBtn.innerHTML = `${EXTERNAL_LINK_SVG}<span>在 Drive 中打开</span>`;
        driveBtn.addEventListener('click', e => {
          e.stopPropagation();
          openFolderUrlInDrive(item.id, item.name);
        });
      } else {
        driveBtn.title = '在 Google Drive 所在文件夹中查看';
        driveBtn.setAttribute('aria-label', `在 Google Drive 所在文件夹中查看 ${item.name}`);
        driveBtn.innerHTML = `${FOLDER_OPEN_SVG}<span>所在目录</span>`;
        driveBtn.addEventListener('click', e => {
          e.stopPropagation();
          const parentId = resolveFileParentFolderId(item, activeDriveId, filesRootId);
          openFolderUrlInDrive(parentId, `${item.name} 所在文件夹`);
        });
      }
      acts.append(driveBtn);

      row.addEventListener('click', e => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button')) return;
        openRowPrimary();
      });

      row.append(main, size, time, acts);
      fragHost.append(row);
    }
    if (useFrag) listWrap.append(fragHost);
  };

  const loadList = async () => {
    const seq = ++loadSeq;
    if (!isConnected()) {
      clearFilterDebounce();
      stack = [{ id: null, name: 'Files' }];
      items = [];
      currentResolvedFolderId = null;
      filesRootId = null;
      searchQuery = '';
      filterInput.value = '';
      loadError = null;
      loading = false;
      renderList();
      return;
    }

    loading = true;
    loadError = null;
    lastLoadedAt = Date.now();
    renderList();

    const requestedFolderId = currentFolderId();
    try {
      let listing: CloudFilesListing;
      if (nativeWindows) {
        const raw = await invoke<CloudFilesListing | DriveFileItem[]>('cloud_list_files', {
          folderId: requestedFolderId,
          query: null,
        });
        listing = normalizeCloudFilesListing(raw, requestedFolderId);
      } else {
        const targetKey = requestedFolderId ?? PREVIEW_FILES_ROOT_ID;
        const previewItems = getPreviewFilesDataset().filter(f => f.folderKey === targetKey);
        listing = {
          currentFolderId: targetKey,
          filesRootId: PREVIEW_FILES_ROOT_ID,
          items: previewItems,
        };
      }

      if (seq !== loadSeq) return;
      items = listing.items;
      currentResolvedFolderId = listing.currentFolderId;
      if (listing.filesRootId) {
        filesRootId = listing.filesRootId;
      }
      if (stack.length === 1) onCountChange?.(items.length);
    } catch (err) {
      if (seq !== loadSeq) return;
      const msg = String(err);
      loadError = msg;
      items = [];
      onToast?.(msg, '云端文件');
    } finally {
      if (seq === loadSeq) {
        lastLoadedAt = Date.now();
        loading = false;
        renderList();
      }
    }
  };

  const isExplorerVisible = (): boolean => {
    if (!isConnected() || container.hidden || explorer.hidden) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    let cur: HTMLElement | null = container;
    while (cur) {
      if (cur.hidden) return false;
      cur = cur.parentElement ?? null;
    }
    return true;
  };

  const onWindowFocus = () => {
    if (loading || !isExplorerVisible()) return;
    if (Date.now() - lastLoadedAt < FOCUS_REFRESH_COOLDOWN_MS) return;
    void loadList();
  };
  const handleShortcutKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !isExplorerVisible()) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      filterInput.focus();
      if (typeof filterInput.select === 'function') filterInput.select();
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowLeft' && !loading && stack.length > 1) {
      e.preventDefault();
      e.stopPropagation();
      navigateToFolder(stack.slice(0, stack.length - 1));
    }
  };
  container.addEventListener('keydown', handleShortcutKeyDown);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('keydown', handleShortcutKeyDown);
  }

  filterInput.addEventListener('input', () => {
    searchQuery = filterInput.value;
    clearFilterDebounce();
    filterDebounceTimer = Number(globalThis.setTimeout(() => {
      filterDebounceTimer = null;
      renderList();
    }, 120));
  });
  filterInput.addEventListener('keydown', e => {
    if (e.key === 'Escape' && filterInput.value) {
      e.preventDefault();
      e.stopPropagation();
      clearFilterDebounce();
      searchQuery = '';
      filterInput.value = '';
      renderList();
    }
  });
  refreshBtn.addEventListener('click', () => {
    if (!loading) void loadList();
  });
  openCurrentDriveBtn.addEventListener('click', () => {
    openFolderUrlInDrive(resolvedCurrentFolderId(), currentFolderName());
  });

  const toastMsg = (msg: string) => onToast?.(msg, '云端文件');

  const unregisterRowMenu = registerContextMenuProvider({
    id: 'cloud-files-row',
    priority: 60,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      const row = ctx.target.closest<HTMLElement>('.cfRow');
      return Boolean(row && container.contains(row));
    },
    build(ctx) {
      const row = ctx.target.closest<HTMLElement>('.cfRow');
      const item = row ? rowMeta.get(row) : null;
      if (!item) return null;
      const activeDriveId = resolvedCurrentFolderId();

      if (item.isFolder) {
        const folderUrl = driveFolderWebUrl(item.id);
        return [
          {
            id: 'cf-enter-folder',
            label: '进入文件夹',
            icon: 'folder-open',
            disabled: loading,
            onSelect: () => navigateToFolder([...stack, { id: item.id, name: item.name }]),
          },
          {
            id: 'cf-open-folder-drive',
            label: '在 Google Drive 中打开',
            icon: 'external-link',
            disabled: !folderUrl,
            onSelect: () => openFolderUrlInDrive(item.id, item.name),
          },
          { type: 'separator' },
          {
            id: 'cf-copy-folder-name',
            label: '复制文件夹名称',
            icon: 'copy',
            onSelect: () => void copyTextWithToast(item.name, toastMsg, '已复制文件夹名称'),
          },
          {
            id: 'cf-copy-folder-url',
            label: '复制 Drive 链接',
            icon: 'link',
            disabled: !folderUrl,
            onSelect: () => {
              if (folderUrl) void copyTextWithToast(folderUrl, toastMsg, '已复制 Drive 链接');
            },
          },
        ];
      }

      const parentId = resolveFileParentFolderId(item, activeDriveId, filesRootId);
      const parentUrl = driveFolderWebUrl(parentId);
      return [
        {
          id: 'cf-open-file-parent',
          label: '在 Google Drive 所在目录查看',
          icon: 'external-link',
          disabled: !parentId,
          onSelect: () => openFolderUrlInDrive(parentId, `${item.name} 所在文件夹`),
        },
        { type: 'separator' },
        {
          id: 'cf-copy-file-name',
          label: '复制文件名',
          icon: 'copy',
          onSelect: () => void copyTextWithToast(item.name, toastMsg, '已复制文件名'),
        },
        {
          id: 'cf-copy-file-parent-url',
          label: '复制所在目录 Drive 链接',
          icon: 'link',
          disabled: !parentUrl,
          onSelect: () => {
            if (parentUrl) void copyTextWithToast(parentUrl, toastMsg, '已复制所在目录链接');
          },
        },
      ];
    },
  });

  const unregisterBlankMenu = registerContextMenuProvider({
    id: 'cloud-files-blank',
    priority: 40,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (ctx.target !== container && !container.contains(ctx.target)) return false;
      return !ctx.editable && !ctx.selectionText;
    },
    build(ctx) {
      if (!isConnected() || ctx.target.closest('.cloudGate')) {
        return [
          {
            id: 'cf-gate-connect',
            label: '前往云端连接',
            icon: 'cloud',
            onSelect: () => onNavigateConnect(),
          },
        ];
      }
      const activeDriveId = resolvedCurrentFolderId();
      const sortSuffix = (field: CloudFilesSortField) =>
        sortField === field ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '';
      const items: ContextMenuEntry[] = [
        {
          id: 'cf-refresh',
          label: '刷新当前目录',
          icon: 'refresh',
          disabled: loading,
          onSelect: () => void loadList(),
        },
        {
          id: 'cf-up',
          label: '返回上一级',
          icon: 'arrow-up',
          shortcut: 'Alt+←',
          disabled: loading || stack.length <= 1,
          onSelect: () => navigateToFolder(stack.slice(0, stack.length - 1)),
        },
        {
          id: 'cf-root',
          label: '返回根目录 Files',
          icon: 'folder-open',
          disabled: loading || stack.length <= 1,
          onSelect: () => navigateToFolder([{ id: null, name: 'Files' }]),
        },
        {
          id: 'cf-open-cur-drive',
          label: '在 Google Drive 中打开当前目录',
          icon: 'external-link',
          disabled: loading || !activeDriveId,
          onSelect: () => openFolderUrlInDrive(activeDriveId, currentFolderName()),
        },
        { type: 'separator' },
        {
          id: 'cf-sort-name',
          label: `按名称排序${sortSuffix('name')}`,
          icon: 'sort',
          checked: sortField === 'name',
          checkKind: 'radio',
          onSelect: () => toggleSort('name'),
        },
        {
          id: 'cf-sort-size',
          label: `按大小排序${sortSuffix('size')}`,
          icon: 'sort',
          checked: sortField === 'size',
          checkKind: 'radio',
          onSelect: () => toggleSort('size'),
        },
        {
          id: 'cf-sort-time',
          label: `按修改时间排序${sortSuffix('modifiedTime')}`,
          icon: 'sort',
          checked: sortField === 'modifiedTime',
          checkKind: 'radio',
          onSelect: () => toggleSort('modifiedTime'),
        },
        { type: 'separator' },
        {
          id: 'cf-focus-search',
          label: '聚焦筛选框',
          icon: 'search',
          shortcut: 'Ctrl+F',
          preventFocusRestore: true,
          onSelect: () => {
            filterInput.focus();
            filterInput.select?.();
          },
        },
      ];
      if (searchQuery) {
        items.push({
          id: 'cf-clear-search',
          label: '清除筛选',
          icon: 'filter-x',
          onSelect: () => {
            clearFilterDebounce();
            searchQuery = '';
            filterInput.value = '';
            renderList();
          },
        });
      }
      return items;
    },
  });

  renderList();

  return {
    refresh() {
      if (!isConnected()) {
        stack = [{ id: null, name: 'Files' }];
      }
      void loadList();
    },
    dispose() {
      loadSeq++;
      unregisterRowMenu();
      unregisterBlankMenu();
      clearFilterDebounce();
      container.removeEventListener('keydown', handleShortcutKeyDown);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onWindowFocus);
        window.removeEventListener('keydown', handleShortcutKeyDown);
      }
    },
  };
}
