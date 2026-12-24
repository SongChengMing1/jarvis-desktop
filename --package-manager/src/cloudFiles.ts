import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { openUrl } from '@tauri-apps/plugin-opener';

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

interface TransferProgressPayload {
  kind: string;
  fileName: string;
  transferred: number;
  total: number;
  done: boolean;
}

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

const PREVIEW_FILES_KEY = 'jarvis.cloudVault.files.preview.v1';
const SPINNER_SVG = `<svg class="cvSpinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.2-6.9"/></svg>`;
const UPLOAD_ICO_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>`;
const CHEVRON_DOWN_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;

export function summarizeUploadResult(uploaded: readonly Pick<DriveFileItem, 'isFolder'>[], cancelled = false): string {
  const folders = uploaded.filter(item => item.isFolder).length;
  const files = uploaded.length - folders;
  if (!folders && !files) return '';
  const suffix = cancelled ? '（已中止其余传输）' : '';
  if (folders > 0 && files > 0) return `已上传 ${folders} 个文件夹、${files} 个文件${suffix}`;
  if (folders > 0) return `已上传 ${folders} 个文件夹${suffix}`;
  return `已上传 ${files} 个文件${suffix}`;
}

interface WebkitEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: WebkitEntryLike[]) => void, err?: (e: unknown) => void) => void;
  };
}

function isSkippedHiddenSegment(name: string): boolean {
  const lower = name.toLowerCase();
  return !name || name.startsWith('.') || lower === 'node_modules' || lower === 'thumbs.db' || lower === 'desktop.ini';
}

async function readAllDirectoryEntries(entry: WebkitEntryLike): Promise<WebkitEntryLike[]> {
  if (!entry.createReader) return [];
  const reader = entry.createReader();
  const out: WebkitEntryLike[] = [];
  for (;;) {
    const batch = await new Promise<WebkitEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (!batch.length) break;
    out.push(...batch);
  }
  return out;
}

async function collectDroppedWebkitEntries(
  items: DataTransferItemList,
): Promise<{ isFolder: boolean; segments: string[]; file?: File }[] | null> {
  const roots: WebkitEntryLike[] = [];
  for (const item of Array.from(items)) {
    const getter = (item as DataTransferItem & { webkitGetAsEntry?: () => WebkitEntryLike | null }).webkitGetAsEntry;
    if (typeof getter !== 'function') return null;
    const entry = getter.call(item);
    if (entry) roots.push(entry);
  }
  if (!roots.length) return null;

  const collected: { isFolder: boolean; segments: string[]; file?: File }[] = [];
  const walk = async (entry: WebkitEntryLike, prefix: string[], isRoot: boolean) => {
    if (!isRoot && isSkippedHiddenSegment(entry.name)) return;
    const segments = [...prefix, entry.name];
    if (entry.isDirectory) {
      collected.push({ isFolder: true, segments });
      const children = await readAllDirectoryEntries(entry);
      for (const child of children) {
        await walk(child, segments, false);
      }
    } else if (entry.isFile && entry.file) {
      const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject));
      collected.push({ isFolder: false, segments, file });
    }
  };

  for (const root of roots) {
    await walk(root, [], true);
  }
  return collected;
}

type PendingAction =
  | null
  | { kind: 'loading' }
  | { kind: 'create' }
  | { kind: 'upload' }
  | { kind: 'trash'; fileId: string }
  | { kind: 'rename'; fileId: string }
  | { kind: 'download'; fileId: string };

interface PreviewFileRecord extends DriveFileItem {
  folderKey: string;
}

function defaultPreviewFiles(): PreviewFileRecord[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'pf-dir-docs',
      name: '架构资料',
      mimeType: 'application/vnd.google-apps.folder',
      isFolder: true,
      size: 0,
      modifiedTime: now,
      parents: ['root'],
      folderKey: 'root',
      webViewLink: 'https://drive.google.com/drive/my-drive',
    },
    {
      id: 'pf-spec',
      name: 'JARVIS-云匣规格.pdf',
      mimeType: 'application/pdf',
      isFolder: false,
      size: 1_248_000,
      modifiedTime: now,
      parents: ['root'],
      folderKey: 'root',
      webViewLink: 'https://drive.google.com/drive/my-drive',
    },
    {
      id: 'pf-img',
      name: 'hud-blueprint-v2.png',
      mimeType: 'image/png',
      isFolder: false,
      size: 642_000,
      modifiedTime: now,
      parents: ['root'],
      folderKey: 'root',
      webViewLink: 'https://drive.google.com/drive/my-drive',
    },
  ];
}

function loadPreviewFiles(): PreviewFileRecord[] {
  try {
    const raw = localStorage.getItem(PREVIEW_FILES_KEY);
    if (!raw) return defaultPreviewFiles();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : defaultPreviewFiles();
  } catch {
    return defaultPreviewFiles();
  }
}

function savePreviewFiles(items: PreviewFileRecord[]) {
  try {
    localStorage.setItem(PREVIEW_FILES_KEY, JSON.stringify(items));
  } catch {
    // Ignore preview storage error.
  }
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
  const ext = item.name.split('.').pop()?.toLowerCase() ?? '';
  if (['md', 'txt', 'doc', 'docx', 'pdf'].includes(ext)) return { label: ext.toUpperCase() || 'DOC', cls: 'doc' };
  if (['ts', 'js', 'rs', 'py', 'json', 'yaml', 'yml', 'toml', 'html', 'css'].includes(ext)) {
    return { label: ext.toUpperCase(), cls: 'code' };
  }
  if (['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'].includes(ext)) return { label: 'IMG', cls: 'img' };
  return { label: (ext || 'FILE').slice(0, 4).toUpperCase(), cls: 'file' };
}

export function driveFileWebUrl(item: DriveFileItem): string {
  if (item.webViewLink && /^https:\/\//i.test(item.webViewLink)) return item.webViewLink;
  return item.isFolder
    ? `https://drive.google.com/drive/folders/${encodeURIComponent(item.id)}`
    : `https://drive.google.com/file/d/${encodeURIComponent(item.id)}/view`;
}

export function initCloudFiles(options: CloudFilesOptions): CloudFilesController {
  const { container, nativeWindows, isConnected, onNavigateConnect, onCountChange, onToast } = options;

  let stack: { id: string | null; name: string }[] = [{ id: null, name: 'Files' }];
  let items: DriveFileItem[] = [];
  let searchQuery = '';
  let busy = false;
  let pendingAction: PendingAction = null;
  let unlistenProgress: (() => void) | null = null;
  let unlistenDragDrop: (() => void) | null = null;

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
  gateBtn.className = 'h-btn primary';
  gateBtn.textContent = '前往云端连接 →';
  gateBtn.addEventListener('click', onNavigateConnect);
  gateCard.append(gateTitle, gateBtn);
  gate.append(gateCard);

  // Connected Explorer
  const explorer = document.createElement('div');
  explorer.className = 'cloudView';

  const bar = document.createElement('div');
  bar.className = 'cfBar';

  const breadcrumbs = document.createElement('div');
  breadcrumbs.className = 'cfCrumbs';

  const filterInput = document.createElement('input');
  filterInput.className = 'hud-input cfSearch';
  filterInput.type = 'search';
  filterInput.placeholder = '筛选文件名…';

  const newFolderBtn = document.createElement('button');
  newFolderBtn.type = 'button';
  newFolderBtn.className = 'h-btn';
  newFolderBtn.textContent = '＋ 文件夹';

  const uploadWrap = document.createElement('div');
  uploadWrap.className = 'cfUploadWrap';

  const uploadBtn = document.createElement('button');
  uploadBtn.type = 'button';
  uploadBtn.className = 'h-btn primary cfUploadBtn';
  uploadBtn.setAttribute('aria-haspopup', 'menu');
  uploadBtn.setAttribute('aria-expanded', 'false');
  uploadBtn.innerHTML = `${UPLOAD_ICO_SVG}<span>上传</span>${CHEVRON_DOWN_SVG}`;

  const uploadPop = document.createElement('div');
  uploadPop.className = 'cfUploadPop';
  uploadPop.setAttribute('role', 'menu');
  uploadPop.hidden = true;

  const uploadFilesItem = document.createElement('button');
  uploadFilesItem.type = 'button';
  uploadFilesItem.setAttribute('role', 'menuitem');
  uploadFilesItem.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg><span>上传文件</span>`;

  const uploadFolderItem = document.createElement('button');
  uploadFolderItem.type = 'button';
  uploadFolderItem.setAttribute('role', 'menuitem');
  uploadFolderItem.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg><span>上传文件夹</span>`;

  uploadPop.append(uploadFilesItem, uploadFolderItem);
  uploadWrap.append(uploadBtn, uploadPop);

  bar.append(breadcrumbs, filterInput, newFolderBtn, uploadWrap);

  const inlineBar = document.createElement('div');
  inlineBar.className = 'cfInlinePrompt';
  inlineBar.hidden = true;

  const progressBar = document.createElement('div');
  progressBar.className = 'cfProgress';
  progressBar.hidden = true;
  const progressText = document.createElement('span');
  progressText.className = 'num';
  const progressTrack = document.createElement('div');
  progressTrack.className = 'cfProgressTrack';
  const progressFill = document.createElement('i');
  progressTrack.append(progressFill);
  const cancelTransferBtn = document.createElement('button');
  cancelTransferBtn.type = 'button';
  cancelTransferBtn.className = 'micro-btn danger';
  cancelTransferBtn.textContent = '取消';
  progressBar.append(progressText, progressTrack, cancelTransferBtn);

  const dropArea = document.createElement('div');
  dropArea.className = 'cfDropArea';

  const previewUploadInput = document.createElement('input');
  previewUploadInput.type = 'file';
  previewUploadInput.multiple = true;
  previewUploadInput.hidden = true;

  const previewFolderInput = document.createElement('input');
  previewFolderInput.type = 'file';
  previewFolderInput.multiple = true;
  previewFolderInput.setAttribute('webkitdirectory', '');
  previewFolderInput.setAttribute('directory', '');
  previewFolderInput.hidden = true;

  explorer.append(bar, inlineBar, progressBar, dropArea, previewUploadInput, previewFolderInput);
  container.append(gate, explorer);

  const currentFolderId = () => stack[stack.length - 1]?.id ?? null;

  const renderBreadcrumbs = () => {
    breadcrumbs.innerHTML = '';
    stack.forEach((crumb, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'cfCrumbSep';
        sep.textContent = '/';
        breadcrumbs.append(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = crumb.name;
      btn.title = crumb.name;
      const isCurrent = idx === stack.length - 1;
      btn.classList.toggle('current', isCurrent);
      btn.disabled = isCurrent || busy;
      if (!isCurrent) {
        btn.addEventListener('click', () => {
          if (busy) return;
          stack = stack.slice(0, idx + 1);
          void loadList();
        });
      }
      breadcrumbs.append(btn);
    });
    if (busy) {
      const spin = document.createElement('span');
      spin.className = 'cfCrumbSpin';
      spin.setAttribute('aria-label', '处理中');
      spin.innerHTML = SPINNER_SVG;
      breadcrumbs.append(spin);
    }
  };

  const showInlinePrompt = (
    placeholder: string,
    initialValue: string,
    confirmText: string,
    busyText: string,
    onConfirm: (value: string) => Promise<void>,
  ) => {
    inlineBar.innerHTML = '';
    inlineBar.hidden = false;
    const input = document.createElement('input');
    input.className = 'hud-input';
    input.value = initialValue;
    input.placeholder = placeholder;
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'h-btn primary';
    okBtn.textContent = confirmText;
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'h-btn';
    cancelBtn.textContent = '取消';
    let submitting = false;
    const close = () => {
      if (submitting) return;
      inlineBar.hidden = true;
      inlineBar.innerHTML = '';
    };
    const submit = async () => {
      if (submitting) return;
      const value = input.value.trim();
      if (!value) return;
      submitting = true;
      input.disabled = true;
      okBtn.disabled = true;
      cancelBtn.disabled = true;
      okBtn.innerHTML = `${SPINNER_SVG}<span>${busyText}</span>`;
      try {
        await onConfirm(value);
      } finally {
        submitting = false;
        inlineBar.hidden = true;
        inlineBar.innerHTML = '';
      }
    };
    okBtn.addEventListener('click', () => void submit());
    cancelBtn.addEventListener('click', close);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') void submit();
      if (e.key === 'Escape') close();
    });
    inlineBar.append(input, okBtn, cancelBtn);
    input.focus();
    input.select();
  };

  const openInDriveBrowser = (item: DriveFileItem) => {
    const url = driveFileWebUrl(item);
    if (nativeWindows) {
      void openUrl(url).catch(() => onToast?.('无法打开默认浏览器', '云匣'));
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
      onToast?.(`已在浏览器打开：${item.name}`, '云匣');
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

    newFolderBtn.disabled = busy;
    uploadBtn.disabled = busy;
    if (pendingAction?.kind === 'create') {
      newFolderBtn.innerHTML = `${SPINNER_SVG}<span>创建中…</span>`;
    } else {
      newFolderBtn.textContent = '＋ 文件夹';
    }
    if (pendingAction?.kind === 'upload') {
      uploadBtn.innerHTML = `${SPINNER_SVG}<span>上传中…</span>`;
    } else {
      uploadBtn.innerHTML = `${UPLOAD_ICO_SVG}<span>上传</span>${CHEVRON_DOWN_SVG}`;
    }
    renderBreadcrumbs();

    const q = searchQuery.trim().toLowerCase();
    const list = (q ? items.filter(i => i.name.toLowerCase().includes(q)) : [...items]).sort((a, b) => {
      if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    dropArea.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'cfEmpty';
      if (pendingAction?.kind === 'loading') {
        empty.classList.add('cfLoading');
        empty.innerHTML = `${SPINNER_SVG}<span>正在加载云端文件…</span>`;
      } else {
        empty.textContent = q ? '无匹配文件' : '目录为空';
      }
      dropArea.append(empty);
      return;
    }

    const head = document.createElement('div');
    head.className = 'cfHead';
    head.innerHTML = `<span>名称</span><span style="text-align:right">大小</span><span style="text-align:right">修改时间</span><span style="text-align:right">操作</span>`;
    dropArea.append(head);

    for (const item of list) {
      const row = document.createElement('div');
      const isRowTrashing = pendingAction?.kind === 'trash' && pendingAction.fileId === item.id;
      const isRowRenaming = pendingAction?.kind === 'rename' && pendingAction.fileId === item.id;
      const isRowDownloading = pendingAction?.kind === 'download' && pendingAction.fileId === item.id;
      row.className = 'cfRow' + (isRowTrashing || isRowRenaming || isRowDownloading ? ' is-busy' : '');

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
      main.append(tag, name);
      if (item.isFolder) {
        main.title = '双击进入文件夹';
        const enterFolder = () => {
          if (busy) return;
          stack.push({ id: item.id, name: item.name });
          void loadList();
        };
        main.addEventListener('dblclick', enterFolder);
        main.addEventListener('keydown', e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            enterFolder();
          }
        });
      } else {
        const extHint = document.createElement('span');
        extHint.className = 'cfExtHint';
        extHint.textContent = '在 Drive 打开 ↗';
        main.append(extHint);
        main.addEventListener('click', () => openInDriveBrowser(item));
      }

      const size = document.createElement('span');
      size.className = 'cfMeta num';
      size.textContent = formatFileSize(item.size, item.isFolder);

      const time = document.createElement('span');
      time.className = 'cfMeta num';
      time.textContent = formatDateTime(item.modifiedTime);

      const acts = document.createElement('div');
      acts.className = 'cfRowActs';
      if (!item.isFolder) {
        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'cfGhostBtn';
        if (isRowDownloading) dl.innerHTML = `${SPINNER_SVG}<span>下载中</span>`;
        else dl.textContent = '下载';
        dl.disabled = busy;
        dl.addEventListener('click', () => void handleDownload(item));
        acts.append(dl);
      }
      const rn = document.createElement('button');
      rn.type = 'button';
      rn.className = 'cfGhostBtn';
      if (isRowRenaming) rn.innerHTML = `${SPINNER_SVG}<span>保存中</span>`;
      else rn.textContent = '重命名';
      rn.disabled = busy;
      rn.addEventListener('click', () => {
        showInlinePrompt('输入新名称', item.name, '保存', '保存中…', newName => handleRename(item, newName));
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cfGhostBtn';
      if (isRowTrashing) del.innerHTML = `${SPINNER_SVG}<span>删除中</span>`;
      else del.textContent = '删除';
      del.disabled = busy;
      del.addEventListener('click', () => void handleTrash(item));
      acts.append(rn, del);

      row.append(main, size, time, acts);
      dropArea.append(row);
    }
  };

  const loadList = async () => {
    if (!isConnected()) {
      items = [];
      pendingAction = null;
      busy = false;
      renderList();
      return;
    }
    busy = true;
    pendingAction = { kind: 'loading' };
    renderList();
    try {
      if (nativeWindows) {
        items = await invoke<DriveFileItem[]>('cloud_list_files', {
          folderId: currentFolderId(),
          query: null,
        });
      } else {
        const key = currentFolderId() ?? 'root';
        items = loadPreviewFiles().filter(f => f.folderKey === key);
      }
      if (stack.length === 1) onCountChange?.(items.length);
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      busy = false;
      pendingAction = null;
      renderList();
    }
  };

  const handleCreateFolder = async (name: string) => {
    busy = true;
    pendingAction = { kind: 'create' };
    renderList();
    try {
      if (nativeWindows) {
        await invoke<DriveFileItem>('cloud_create_folder', { parentId: currentFolderId(), name });
      } else {
        const all = loadPreviewFiles();
        const key = currentFolderId() ?? 'root';
        all.push({
          id: `pf-dir-${Date.now()}`,
          name,
          mimeType: 'application/vnd.google-apps.folder',
          isFolder: true,
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: [key],
          folderKey: key,
        });
        savePreviewFiles(all);
      }
      onToast?.(`已创建文件夹「${name}」`, '云端文件');
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      await loadList();
    }
  };

  const handleRename = async (item: DriveFileItem, newName: string) => {
    busy = true;
    pendingAction = { kind: 'rename', fileId: item.id };
    renderList();
    try {
      if (nativeWindows) {
        await invoke<DriveFileItem>('cloud_rename_item', { fileId: item.id, newName });
      } else {
        const all = loadPreviewFiles();
        const found = all.find(f => f.id === item.id);
        if (found) {
          found.name = newName;
          found.modifiedTime = new Date().toISOString();
          savePreviewFiles(all);
        }
      }
      onToast?.(`已重命名为「${newName}」`, '云端文件');
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      await loadList();
    }
  };

  const handleTrash = async (item: DriveFileItem) => {
    busy = true;
    pendingAction = { kind: 'trash', fileId: item.id };
    renderList();
    try {
      if (nativeWindows) {
        await invoke('cloud_trash_item', { fileId: item.id });
      } else {
        const all = loadPreviewFiles().filter(f => f.id !== item.id && f.folderKey !== item.id);
        savePreviewFiles(all);
      }
      onToast?.(`已将「${item.name}」移入回收站`, '云端文件');
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      await loadList();
    }
  };

  const closeUploadPop = () => {
    uploadPop.hidden = true;
    uploadBtn.setAttribute('aria-expanded', 'false');
  };

  const isExplorerActive = (): boolean => {
    if (!isConnected() || busy) return false;
    if (container.hidden || explorer.hidden) return false;
    const cloudDialog = container.closest<HTMLElement>('#cloudVaultDialog');
    if (cloudDialog && cloudDialog.hidden) return false;
    return true;
  };

  const importPreviewEntries = async (
    entries: { isFolder: boolean; segments: string[]; file?: File }[],
  ) => {
    if (!entries.length || busy) return;
    busy = true;
    pendingAction = { kind: 'upload' };
    renderList();
    try {
      const all = loadPreviewFiles();
      const baseKey = currentFolderId() ?? 'root';
      const now = new Date().toISOString();
      const dirMap = new Map<string, string>();
      const uploaded: PreviewFileRecord[] = [];

      const ensureDir = (segments: string[]): string => {
        let parentKey = baseKey;
        let pathKey = '';
        for (const seg of segments) {
          pathKey = pathKey ? `${pathKey}/${seg}` : seg;
          const existing = dirMap.get(pathKey);
          if (existing) {
            parentKey = existing;
            continue;
          }
          const id = `pf-dir-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
          const rec: PreviewFileRecord = {
            id,
            name: seg,
            mimeType: 'application/vnd.google-apps.folder',
            isFolder: true,
            size: 0,
            modifiedTime: now,
            parents: [parentKey],
            folderKey: parentKey,
          };
          all.push(rec);
          uploaded.push(rec);
          dirMap.set(pathKey, id);
          parentKey = id;
        }
        return parentKey;
      };

      for (const entry of entries) {
        if (!entry.segments.length) continue;
        if (entry.isFolder) {
          ensureDir(entry.segments);
        } else {
          const dirSegs = entry.segments.slice(0, -1);
          const fileName = entry.segments[entry.segments.length - 1];
          const parentKey = dirSegs.length ? ensureDir(dirSegs) : baseKey;
          const rec: PreviewFileRecord = {
            id: `pf-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
            name: fileName,
            mimeType: entry.file?.type || 'application/octet-stream',
            isFolder: false,
            size: entry.file?.size ?? 0,
            modifiedTime: now,
            parents: [parentKey],
            folderKey: parentKey,
          };
          all.push(rec);
          uploaded.push(rec);
        }
      }

      savePreviewFiles(all);
      const summary = summarizeUploadResult(uploaded);
      if (summary) onToast?.(summary, '云端文件');
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      progressBar.hidden = true;
      await loadList();
    }
  };

  const handleUploadPick = async () => {
    if (!nativeWindows) {
      previewUploadInput.click();
      return;
    }
    busy = true;
    pendingAction = { kind: 'upload' };
    renderList();
    try {
      const result = await invoke<{ uploaded: DriveFileItem[]; cancelled: boolean }>(
        'cloud_pick_and_upload_files',
        { parentId: currentFolderId() },
      );
      const summary = summarizeUploadResult(result.uploaded, result.cancelled);
      if (summary) onToast?.(summary, '云端文件');
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      progressBar.hidden = true;
      await loadList();
    }
  };

  const handleUploadFolderPick = async () => {
    if (!nativeWindows) {
      previewFolderInput.click();
      return;
    }
    busy = true;
    pendingAction = { kind: 'upload' };
    renderList();
    try {
      const result = await invoke<{ uploaded: DriveFileItem[]; cancelled: boolean }>(
        'cloud_pick_and_upload_folder',
        { parentId: currentFolderId() },
      );
      const summary = summarizeUploadResult(result.uploaded, result.cancelled);
      if (summary) onToast?.(summary, '云端文件');
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      progressBar.hidden = true;
      await loadList();
    }
  };

  const handleUploadLocalPaths = async (paths: string[]) => {
    if (!isConnected() || busy || !paths.length) return;
    busy = true;
    pendingAction = { kind: 'upload' };
    renderList();
    try {
      const result = await invoke<{ uploaded: DriveFileItem[]; cancelled: boolean }>(
        'cloud_upload_local_paths',
        { parentId: currentFolderId(), paths },
      );
      const summary = summarizeUploadResult(result.uploaded, result.cancelled);
      if (summary) onToast?.(summary, '云端文件');
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      progressBar.hidden = true;
      await loadList();
    }
  };

  const handleImportPreviewFolder = async (fileList: FileList) => {
    const entries: { isFolder: boolean; segments: string[]; file?: File }[] = [];
    for (const file of Array.from(fileList)) {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const parts = rel.split('/').filter(Boolean);
      if (!parts.length) continue;
      if (parts.slice(1).some(isSkippedHiddenSegment)) continue;
      entries.push({ isFolder: false, segments: parts, file });
    }
    await importPreviewEntries(entries);
  };

  const handleDroppedFiles = async (fileList: FileList | File[]) => {
    if (!isConnected() || busy) return;
    const files = Array.from(fileList);
    if (!files.length) return;
    if (!nativeWindows) {
      await importPreviewEntries(files.map(file => ({ isFolder: false, segments: [file.name], file })));
      return;
    }
    busy = true;
    pendingAction = { kind: 'upload' };
    renderList();
    let okCount = 0;
    try {
      for (const file of files) {
        if (file.size > 32 * 1024 * 1024) {
          onToast?.(`「${file.name}」超过 32 MB，请点击「上传」按钮`, '云端文件');
          continue;
        }
        const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
        await invoke('cloud_upload_dropped_file', {
          parentId: currentFolderId(),
          fileName: file.name,
          bytes,
        });
        okCount++;
      }
      if (okCount > 0) onToast?.(`已上传 ${okCount} 个文件`, '云端文件');
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      progressBar.hidden = true;
      await loadList();
    }
  };

  const handleDownload = async (item: DriveFileItem) => {
    if (!nativeWindows) {
      onToast?.(`已模拟下载「${item.name}」`, '云端文件');
      return;
    }
    busy = true;
    pendingAction = { kind: 'download', fileId: item.id };
    renderList();
    try {
      const saved = await invoke<string | null>('cloud_download_file', {
        fileId: item.id,
        fileName: item.name,
      });
      if (saved) {
        onToast?.(`已保存：${item.name}`, '云端文件');
        void invoke('cloud_reveal_local_file', { path: saved }).catch(() => {});
      }
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      busy = false;
      pendingAction = null;
      progressBar.hidden = true;
      renderList();
    }
  };

  const onDocPointerDown = (e: PointerEvent) => {
    if (uploadPop.hidden) return;
    const target = e.target as Node | null;
    if (target && uploadWrap.contains(target)) return;
    closeUploadPop();
  };
  const onDocKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !uploadPop.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeUploadPop();
    }
  };
  document.addEventListener('pointerdown', onDocPointerDown);
  document.addEventListener('keydown', onDocKeyDown);

  filterInput.addEventListener('input', () => {
    searchQuery = filterInput.value;
    renderList();
  });
  newFolderBtn.addEventListener('click', () => {
    closeUploadPop();
    showInlinePrompt('输入新文件夹名称', '', '创建', '创建中…', name => handleCreateFolder(name));
  });
  uploadBtn.addEventListener('click', () => {
    if (busy) return;
    const nextOpen = uploadPop.hidden;
    uploadPop.hidden = !nextOpen;
    uploadBtn.setAttribute('aria-expanded', String(nextOpen));
  });
  uploadFilesItem.addEventListener('click', () => {
    closeUploadPop();
    void handleUploadPick();
  });
  uploadFolderItem.addEventListener('click', () => {
    closeUploadPop();
    void handleUploadFolderPick();
  });
  cancelTransferBtn.addEventListener('click', () => {
    if (nativeWindows) void invoke('cloud_cancel_transfer').catch(() => {});
  });
  previewUploadInput.addEventListener('change', () => {
    if (previewUploadInput.files) void handleDroppedFiles(previewUploadInput.files);
    previewUploadInput.value = '';
  });
  previewFolderInput.addEventListener('change', () => {
    if (previewFolderInput.files) void handleImportPreviewFolder(previewFolderInput.files);
    previewFolderInput.value = '';
  });

  dropArea.addEventListener('dragover', e => {
    if (!isConnected()) return;
    e.preventDefault();
    dropArea.classList.add('dragover');
  });
  dropArea.addEventListener('dragleave', () => dropArea.classList.remove('dragover'));
  dropArea.addEventListener('drop', e => {
    e.preventDefault();
    dropArea.classList.remove('dragover');
    if (!isConnected() || busy) return;
    if (!nativeWindows && e.dataTransfer?.items?.length) {
      void collectDroppedWebkitEntries(e.dataTransfer.items)
        .then(entries => {
          if (entries && entries.length) return importPreviewEntries(entries);
          if (e.dataTransfer?.files?.length) return handleDroppedFiles(e.dataTransfer.files);
        })
        .catch(() => {
          if (e.dataTransfer?.files?.length) void handleDroppedFiles(e.dataTransfer.files);
        });
      return;
    }
    if (e.dataTransfer?.files?.length) void handleDroppedFiles(e.dataTransfer.files);
  });

  if (nativeWindows) {
    void listen<TransferProgressPayload>('cloud-transfer-progress', ({ payload }) => {
      progressBar.hidden = payload.done;
      const pct = payload.total > 0 ? Math.min(100, Math.round((payload.transferred / payload.total) * 100)) : 0;
      const label = payload.kind === 'upload' ? '上传' : '下载';
      progressText.textContent = payload.total > 0
        ? `${label} ${payload.fileName} · ${pct}%`
        : payload.transferred > 0
          ? `${label} ${payload.fileName} · ${formatFileSize(payload.transferred, false)}`
          : `${label} ${payload.fileName}`;
      progressFill.style.transform = `scaleX(${payload.total > 0 ? pct / 100 : 0.4})`;
    }).then(fn => {
      unlistenProgress = fn;
    }).catch(() => {});

    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === 'enter' || payload.type === 'over') {
        if (isExplorerActive()) dropArea.classList.add('dragover');
        else dropArea.classList.remove('dragover');
      } else if (payload.type === 'leave') {
        dropArea.classList.remove('dragover');
      } else if (payload.type === 'drop') {
        dropArea.classList.remove('dragover');
        if (isExplorerActive() && payload.paths.length > 0) {
          void handleUploadLocalPaths(payload.paths);
        }
      }
    }).then(fn => {
      unlistenDragDrop = fn;
    }).catch(() => {});
  }

  renderList();

  return {
    refresh() {
      closeUploadPop();
      stack = [{ id: null, name: 'Files' }];
      void loadList();
    },
    dispose() {
      document.removeEventListener('pointerdown', onDocPointerDown);
      document.removeEventListener('keydown', onDocKeyDown);
      unlistenProgress?.();
      unlistenProgress = null;
      unlistenDragDrop?.();
      unlistenDragDrop = null;
    },
  };
}
