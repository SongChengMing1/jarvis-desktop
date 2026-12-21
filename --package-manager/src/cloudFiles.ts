import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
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

  const uploadBtn = document.createElement('button');
  uploadBtn.type = 'button';
  uploadBtn.className = 'h-btn primary';
  uploadBtn.textContent = '↑ 上传文件';

  bar.append(breadcrumbs, filterInput, newFolderBtn, uploadBtn);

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

  explorer.append(bar, inlineBar, progressBar, dropArea, previewUploadInput);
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
      uploadBtn.textContent = '↑ 上传文件';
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
      if (result.uploaded.length) {
        onToast?.(`已上传 ${result.uploaded.length} 个文件`, '云端文件');
      }
    } catch (err) {
      onToast?.(String(err), '云端文件');
    } finally {
      progressBar.hidden = true;
      await loadList();
    }
  };

  const handleDroppedFiles = async (fileList: FileList | File[]) => {
    if (!isConnected() || busy) return;
    const files = Array.from(fileList);
    if (!files.length) return;
    busy = true;
    pendingAction = { kind: 'upload' };
    renderList();
    let okCount = 0;
    try {
      for (const file of files) {
        if (nativeWindows) {
          if (file.size > 32 * 1024 * 1024) {
            onToast?.(`「${file.name}」超过 32 MB，请点击「上传文件」按钮`, '云端文件');
            continue;
          }
          const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
          await invoke('cloud_upload_dropped_file', {
            parentId: currentFolderId(),
            fileName: file.name,
            bytes,
          });
        } else {
          const all = loadPreviewFiles();
          const key = currentFolderId() ?? 'root';
          all.push({
            id: `pf-${Date.now()}-${okCount}`,
            name: file.name,
            mimeType: file.type || 'application/octet-stream',
            isFolder: false,
            size: file.size,
            modifiedTime: new Date().toISOString(),
            parents: [key],
            folderKey: key,
          });
          savePreviewFiles(all);
        }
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

  filterInput.addEventListener('input', () => {
    searchQuery = filterInput.value;
    renderList();
  });
  newFolderBtn.addEventListener('click', () => {
    showInlinePrompt('输入新文件夹名称', '', '创建', '创建中…', name => handleCreateFolder(name));
  });
  uploadBtn.addEventListener('click', () => void handleUploadPick());
  cancelTransferBtn.addEventListener('click', () => {
    if (nativeWindows) void invoke('cloud_cancel_transfer').catch(() => {});
  });
  previewUploadInput.addEventListener('change', () => {
    if (previewUploadInput.files) void handleDroppedFiles(previewUploadInput.files);
    previewUploadInput.value = '';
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
    if (e.dataTransfer?.files?.length) void handleDroppedFiles(e.dataTransfer.files);
  });

  if (nativeWindows) {
    void listen<TransferProgressPayload>('cloud-transfer-progress', ({ payload }) => {
      progressBar.hidden = payload.done;
      const pct = payload.total > 0 ? Math.min(100, Math.round((payload.transferred / payload.total) * 100)) : 0;
      const label = payload.kind === 'upload' ? '上传' : '下载';
      progressText.textContent = payload.total > 0
        ? `${label} ${payload.fileName} · ${pct}%`
        : `${label} ${payload.fileName} · ${formatFileSize(payload.transferred, false)}`;
      progressFill.style.transform = `scaleX(${payload.total > 0 ? pct / 100 : 0.4})`;
    }).then(fn => {
      unlistenProgress = fn;
    }).catch(() => {});
  }

  renderList();

  return {
    refresh() {
      stack = [{ id: null, name: 'Files' }];
      void loadList();
    },
    dispose() {
      unlistenProgress?.();
      unlistenProgress = null;
    },
  };
}
