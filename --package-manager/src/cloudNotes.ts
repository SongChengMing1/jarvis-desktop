import { invoke } from '@tauri-apps/api/core';

type NoteSyncState = 'synced' | 'dirty' | 'offline_draft' | 'conflict';
type NoteViewMode = 'split' | 'edit' | 'preview';

export interface CloudNoteNode {
  id: string;
  remoteId: string | null;
  name: string;
  parentId: string | null;
  isFolder: boolean;
  syncState: NoteSyncState;
  remoteModifiedTime: string | null;
  localUpdatedAt: number;
  size: number;
}

interface CloudNotesTree {
  nodes: CloudNoteNode[];
  offline: boolean;
  notice: string | null;
}

interface CloudNoteDocument {
  node: CloudNoteNode;
  content: string;
  remoteConflictContent: string | null;
}

export interface CloudNotesOptions {
  container: HTMLElement;
  nativeWindows: boolean;
  isConnected: () => boolean;
  onCountChange?: (count: number) => void;
  onToast?: (message: string, title?: string) => void;
}

export interface CloudNotesController {
  refresh(): void;
  dispose(): void;
}

type MarkdownMod = typeof import('./markdown');
let markdownMod: MarkdownMod | null = null;
let markdownPromise: Promise<MarkdownMod> | null = null;
let katexCssLoaded = false;

function loadMarkdown(): Promise<MarkdownMod> {
  if (markdownMod) return Promise.resolve(markdownMod);
  if (!katexCssLoaded && (import.meta as { env?: unknown }).env) {
    katexCssLoaded = true;
    void import('katex/dist/katex.min.css');
  }
  markdownPromise ??= import('./markdown.ts').then(mod => {
    markdownMod = mod;
    return mod;
  });
  return markdownPromise;
}

const PREVIEW_NOTES_KEY = 'jarvis.cloudVault.notes.preview.v1';

interface PreviewNotesStore {
  nodes: CloudNoteNode[];
  contents: Record<string, string>;
}

function defaultPreviewNotes(): PreviewNotesStore {
  const now = Math.floor(Date.now() / 1000);
  const sample1 = `# 云匣架构速记\n\n支持标准 Markdown、KaTeX 公式与代码高亮，亦可点击上方上传图标直接导入本地 \`.md\` 文档。\n\n$$H(X) = -\\sum_{i=1}^{n} p(x_i) \\log_2 p(x_i)$$\n\n\`\`\`rust\nlet key = derive_key(master_password, &kdf)?;\n\`\`\`\n`;
  const sample2 = `# 待办清单\n\n- 浏览云端文件\n- 整理 Markdown 笔记\n`;
  return {
    nodes: [
      {
        id: 'pn-dir-tech',
        remoteId: 'pn-dir-tech',
        name: '技术笔记',
        parentId: null,
        isFolder: true,
        syncState: 'synced',
        remoteModifiedTime: new Date().toISOString(),
        localUpdatedAt: now,
        size: 0,
      },
      {
        id: 'pn-arch',
        remoteId: 'pn-arch',
        name: '云匣架构速记.md',
        parentId: 'pn-dir-tech',
        isFolder: false,
        syncState: 'synced',
        remoteModifiedTime: new Date().toISOString(),
        localUpdatedAt: now,
        size: sample1.length,
      },
      {
        id: 'pn-todo',
        remoteId: null,
        name: '离线灵感草稿.md',
        parentId: null,
        isFolder: false,
        syncState: 'offline_draft',
        remoteModifiedTime: null,
        localUpdatedAt: now,
        size: sample2.length,
      },
    ],
    contents: {
      'pn-arch': sample1,
      'pn-todo': sample2,
    },
  };
}

function loadPreviewNotes(): PreviewNotesStore {
  try {
    const raw = localStorage.getItem(PREVIEW_NOTES_KEY);
    if (!raw) return defaultPreviewNotes();
    const parsed = JSON.parse(raw) as PreviewNotesStore;
    if (Array.isArray(parsed?.nodes) && parsed?.contents) return parsed;
    return defaultPreviewNotes();
  } catch {
    return defaultPreviewNotes();
  }
}

function savePreviewNotes(store: PreviewNotesStore) {
  try {
    localStorage.setItem(PREVIEW_NOTES_KEY, JSON.stringify(store));
  } catch {
    // Ignore preview storage error.
  }
}

function syncLabel(state: NoteSyncState): { text: string; cls: string } {
  switch (state) {
    case 'synced':
      return { text: '已同步', cls: 'ok' };
    case 'dirty':
      return { text: '待同步', cls: 'warn' };
    case 'offline_draft':
      return { text: '离线草稿', cls: 'draft' };
    case 'conflict':
      return { text: '版本冲突', cls: 'err' };
  }
}

export function initCloudNotes(options: CloudNotesOptions): CloudNotesController {
  const { container, nativeWindows, isConnected, onCountChange, onToast } = options;

  let nodes: CloudNoteNode[] = [];
  let activeNote: CloudNoteNode | null = null;
  let activeContent = '';
  let selectedFolderId: string | null = null;
  let viewMode: NoteViewMode = 'split';
  let searchQuery = '';
  let autosaveTimer: number | null = null;
  let renderSeq = 0;

  container.innerHTML = '';

  const shell = document.createElement('div');
  shell.className = 'cnShell';

  // Left rail with 3 unified linear SVG icon buttons
  const rail = document.createElement('aside');
  rail.className = 'cnRail';

  const railTop = document.createElement('div');
  railTop.className = 'cnRailTop';

  const searchInput = document.createElement('input');
  searchInput.className = 'hud-input';
  searchInput.type = 'search';
  searchInput.placeholder = '搜索笔记…';

  const iconRow = document.createElement('div');
  iconRow.className = 'cnIconRow';

  const newNoteBtn = document.createElement('button');
  newNoteBtn.type = 'button';
  newNoteBtn.className = 'cnIconBtn primary';
  newNoteBtn.title = '新建笔记';
  newNoteBtn.setAttribute('aria-label', '新建笔记');
  newNoteBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M12 11v6"/><path d="M9 14h6"/></svg>`;

  const uploadMdBtn = document.createElement('button');
  uploadMdBtn.type = 'button';
  uploadMdBtn.className = 'cnIconBtn';
  uploadMdBtn.title = '上传 .md 文档';
  uploadMdBtn.setAttribute('aria-label', '上传本地 .md 文档');
  uploadMdBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>`;

  const newDirBtn = document.createElement('button');
  newDirBtn.type = 'button';
  newDirBtn.className = 'cnIconBtn';
  newDirBtn.title = '新建目录';
  newDirBtn.setAttribute('aria-label', '新建目录');
  newDirBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6"/><path d="M9 14h6"/></svg>`;

  const previewMdInput = document.createElement('input');
  previewMdInput.type = 'file';
  previewMdInput.accept = '.md,.markdown,text/markdown';
  previewMdInput.multiple = true;
  previewMdInput.hidden = true;

  iconRow.append(newNoteBtn, uploadMdBtn, newDirBtn);
  railTop.append(searchInput, iconRow);

  const sidePrompt = document.createElement('div');
  sidePrompt.className = 'cnSidePrompt';
  sidePrompt.hidden = true;

  const treeList = document.createElement('div');
  treeList.className = 'cnTree';
  rail.append(railTop, sidePrompt, treeList, previewMdInput);

  // Right stage
  const stage = document.createElement('div');
  stage.className = 'cnStage';

  const bar = document.createElement('div');
  bar.className = 'cnBar';

  const titleInput = document.createElement('input');
  titleInput.className = 'cnTitleInput';
  titleInput.placeholder = '选择或新建一篇笔记';
  titleInput.disabled = true;

  const syncPill = document.createElement('span');
  syncPill.className = 'cnSyncPill';
  syncPill.hidden = true;

  const modeSeg = document.createElement('div');
  modeSeg.className = 'seg-blade cnModeBlade';
  for (const [val, label] of [
    ['edit', '编辑'],
    ['split', '分栏'],
    ['preview', '阅读'],
  ] as [NoteViewMode, string][]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.mode = val;
    b.textContent = label;
    if (val === viewMode) b.classList.add('active');
    b.addEventListener('click', () => {
      viewMode = val;
      for (const el of modeSeg.querySelectorAll('button')) {
        el.classList.toggle('active', el.dataset.mode === viewMode);
      }
      applyViewMode();
    });
    modeSeg.append(b);
  }

  const syncBtn = document.createElement('button');
  syncBtn.type = 'button';
  syncBtn.className = 'h-btn primary';
  syncBtn.textContent = '同步';
  syncBtn.disabled = true;

  bar.append(titleInput, syncPill, modeSeg, syncBtn);

  const conflictBar = document.createElement('div');
  conflictBar.className = 'cnConflictBar';
  conflictBar.hidden = true;

  const workArea = document.createElement('div');
  workArea.className = 'cnWorkArea mode-split';

  const textarea = document.createElement('textarea');
  textarea.className = 'cnTextarea';
  textarea.placeholder = '在此输入 Markdown…';
  textarea.spellcheck = false;
  textarea.disabled = true;

  const preview = document.createElement('div');
  preview.className = 'cnPreview';

  workArea.append(textarea, preview);
  stage.append(bar, conflictBar, workArea);
  shell.append(rail, stage);
  container.append(shell);

  const applyViewMode = () => {
    workArea.className = `cnWorkArea mode-${viewMode}`;
    textarea.hidden = viewMode === 'preview';
    preview.hidden = viewMode === 'edit';
    if (viewMode !== 'edit') void renderPreview();
  };

  const renderPreview = async () => {
    const seq = ++renderSeq;
    const text = textarea.value;
    if (!activeNote || !text.trim()) {
      preview.innerHTML = '';
      return;
    }
    try {
      const mod = await loadMarkdown();
      if (seq !== renderSeq) return;
      preview.replaceChildren(mod.renderMarkdown(text, true));
    } catch {
      if (seq !== renderSeq) return;
      preview.textContent = text;
    }
  };

  const updateHeaderState = () => {
    if (!activeNote) {
      titleInput.value = '';
      titleInput.disabled = true;
      textarea.value = '';
      textarea.disabled = true;
      syncBtn.disabled = true;
      syncPill.hidden = true;
      conflictBar.hidden = true;
      return;
    }
    titleInput.disabled = false;
    textarea.disabled = false;
    syncBtn.disabled = !isConnected();
    const label = syncLabel(activeNote.syncState);
    syncPill.hidden = false;
    syncPill.textContent = label.text;
    syncPill.dataset.cls = label.cls;
    renderConflictBar();
  };

  const renderConflictBar = () => {
    conflictBar.innerHTML = '';
    if (!activeNote || activeNote.syncState !== 'conflict') {
      conflictBar.hidden = true;
      return;
    }
    conflictBar.hidden = false;
    const tip = document.createElement('span');
    tip.textContent = '云端已有新版本：';
    const overwriteBtn = document.createElement('button');
    overwriteBtn.type = 'button';
    overwriteBtn.className = 'micro-btn danger';
    overwriteBtn.textContent = '覆盖云端';
    overwriteBtn.addEventListener('click', () => void handleSync('overwrite_remote'));
    const useRemoteBtn = document.createElement('button');
    useRemoteBtn.type = 'button';
    useRemoteBtn.className = 'micro-btn accent';
    useRemoteBtn.textContent = '载入云端';
    useRemoteBtn.addEventListener('click', () => void handleSync('use_remote'));
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'micro-btn';
    copyBtn.textContent = '另存副本';
    copyBtn.addEventListener('click', () => void handleSync('save_copy'));
    conflictBar.append(tip, overwriteBtn, useRemoteBtn, copyBtn);
  };

  const promptInline = (placeholder: string, initial: string, okText: string, onOk: (val: string) => void) => {
    sidePrompt.innerHTML = '';
    sidePrompt.hidden = false;
    const input = document.createElement('input');
    input.className = 'hud-input';
    input.placeholder = placeholder;
    input.value = initial;
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'micro-btn accent';
    ok.textContent = okText;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'micro-btn';
    cancel.textContent = '取消';
    const close = () => {
      sidePrompt.hidden = true;
      sidePrompt.innerHTML = '';
    };
    const commit = () => {
      const val = input.value.trim();
      if (!val) return;
      close();
      onOk(val);
    };
    ok.addEventListener('click', commit);
    cancel.addEventListener('click', close);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') commit();
      if (e.key === 'Escape') close();
    });
    sidePrompt.append(input, ok, cancel);
    input.focus();
    input.select();
  };

  const renderTree = () => {
    onCountChange?.(nodes.filter(n => !n.isFolder).length);
    treeList.innerHTML = '';
    const q = searchQuery.trim().toLowerCase();
    const filtered = q ? nodes.filter(n => n.name.toLowerCase().includes(q)) : nodes;

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'cnEmpty';
      empty.textContent = '暂无笔记';
      treeList.append(empty);
      return;
    }

    const appendBranch = (parentId: string | null, depth: number) => {
      const children = filtered.filter(n => (q ? true : n.parentId === parentId));
      if (q && parentId !== null) return;
      for (const node of children) {
        const row = document.createElement('div');
        row.className = 'cnTreeRow';
        row.style.paddingLeft = `${8 + Math.min(depth, 4) * 14}px`;
        if (node.isFolder && selectedFolderId === node.id) row.classList.add('selected-dir');
        if (!node.isFolder && activeNote?.id === node.id) row.classList.add('active');

        const main = document.createElement('button');
        main.type = 'button';
        main.className = 'cnTreeMain';
        if (node.isFolder) {
          const glyph = document.createElement('span');
          glyph.className = 'cnFolderGlyph';
          glyph.textContent = '▾';
          main.append(glyph);
        }
        const name = document.createElement('span');
        name.className = 'cnTreeName';
        name.textContent = node.isFolder ? node.name : node.name.replace(/\.md$/i, '');
        main.append(name);
        if (!node.isFolder && node.syncState !== 'synced') {
          const dot = document.createElement('i');
          dot.className = `cnDot ${syncLabel(node.syncState).cls}`;
          dot.title = syncLabel(node.syncState).text;
          main.append(dot);
        }
        main.addEventListener('click', () => {
          if (node.isFolder) {
            selectedFolderId = selectedFolderId === node.id ? null : node.id;
            renderTree();
          } else {
            void openNote(node);
          }
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'cnTinyDel';
        delBtn.title = '移入回收站';
        delBtn.textContent = '×';
        delBtn.addEventListener('click', e => {
          e.stopPropagation();
          void handleTrash(node);
        });

        row.append(main, delBtn);
        treeList.append(row);
        if (node.isFolder && !q) appendBranch(node.id, depth + 1);
      }
    };

    appendBranch(null, 0);
  };

  const loadList = async (refreshRemote: boolean) => {
    try {
      if (nativeWindows) {
        const res = await invoke<CloudNotesTree>('cloud_notes_list', {
          refreshRemote: refreshRemote && isConnected(),
        });
        nodes = res.nodes;
      } else {
        nodes = loadPreviewNotes().nodes;
      }
      if (activeNote) {
        const fresh = nodes.find(n => n.id === activeNote?.id);
        if (fresh) {
          activeNote = fresh;
          updateHeaderState();
        }
      } else {
        const firstNote = nodes.find(n => !n.isFolder);
        if (firstNote) void openNote(firstNote);
      }
      renderTree();
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const openNote = async (node: CloudNoteNode) => {
    try {
      if (nativeWindows) {
        const doc = await invoke<CloudNoteDocument>('cloud_notes_read', { noteId: node.id });
        activeNote = doc.node;
        activeContent = doc.content;
      } else {
        const store = loadPreviewNotes();
        activeNote = store.nodes.find(n => n.id === node.id) ?? node;
        activeContent = store.contents[node.id] ?? '';
      }
      titleInput.value = activeNote.name;
      textarea.value = activeContent;
      updateHeaderState();
      renderTree();
      if (viewMode !== 'edit') void renderPreview();
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const saveLocalDraft = async () => {
    if (!activeNote) return;
    const name = titleInput.value.trim() || activeNote.name;
    const content = textarea.value;
    try {
      if (nativeWindows) {
        const updated = await invoke<CloudNoteNode>('cloud_notes_save_local', {
          noteId: activeNote.id,
          name,
          parentId: activeNote.parentId,
          content,
        });
        activeNote = updated;
        const idx = nodes.findIndex(n => n.id === updated.id);
        if (idx >= 0) nodes[idx] = updated;
        else nodes.push(updated);
      } else {
        const store = loadPreviewNotes();
        const safeName = name.toLowerCase().endsWith('.md') ? name : `${name}.md`;
        const target = store.nodes.find(n => n.id === activeNote?.id);
        if (target) {
          target.name = safeName;
          target.size = content.length;
          target.localUpdatedAt = Math.floor(Date.now() / 1000);
          target.syncState = target.remoteId ? (target.syncState === 'conflict' ? 'conflict' : 'dirty') : 'offline_draft';
        }
        store.contents[activeNote.id] = content;
        savePreviewNotes(store);
        nodes = store.nodes;
        activeNote = target ?? activeNote;
      }
      activeContent = content;
      updateHeaderState();
      renderTree();
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const handleSync = async (strategy?: 'overwrite_remote' | 'use_remote' | 'save_copy') => {
    if (!activeNote) return;
    if (!isConnected()) {
      onToast?.('尚未连接 Google Drive，草稿已本地保存', '笔记本');
      return;
    }
    if (!strategy) await saveLocalDraft();
    try {
      if (nativeWindows) {
        const doc = await invoke<CloudNoteDocument>('cloud_notes_sync', {
          noteId: activeNote.id,
          strategy: strategy ?? null,
        });
        activeNote = doc.node;
        activeContent = doc.content;
        textarea.value = doc.content;
        titleInput.value = doc.node.name;
        const idx = nodes.findIndex(n => n.id === doc.node.id);
        if (idx >= 0) nodes[idx] = doc.node;
        else nodes.push(doc.node);
        onToast?.(
          doc.node.syncState === 'conflict' ? '云端存在较新版本，请选择处理方式' : `已同步「${doc.node.name}」`,
          '笔记本',
        );
      } else {
        const store = loadPreviewNotes();
        const target = store.nodes.find(n => n.id === activeNote?.id);
        if (target) {
          target.remoteId = target.remoteId ?? target.id;
          target.syncState = 'synced';
          target.remoteModifiedTime = new Date().toISOString();
          savePreviewNotes(store);
          nodes = store.nodes;
          activeNote = target;
        }
        onToast?.(`已同步「${activeNote.name}」`, '笔记本');
      }
      updateHeaderState();
      renderTree();
      if (viewMode !== 'edit') void renderPreview();
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const handleUploadMd = async () => {
    if (!nativeWindows) {
      previewMdInput.click();
      return;
    }
    try {
      const uploaded = await invoke<CloudNoteNode[]>('cloud_notes_upload_md_files', {
        parentId: selectedFolderId,
      });
      if (!uploaded.length) return;
      for (const node of uploaded) {
        const idx = nodes.findIndex(n => n.id === node.id);
        if (idx >= 0) nodes[idx] = node;
        else nodes.push(node);
      }
      renderTree();
      await openNote(uploaded[0]);
      onToast?.(`已导入 ${uploaded.length} 篇 Markdown 笔记`, '笔记本');
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const handlePreviewMdFiles = async (files: FileList) => {
    const list = Array.from(files);
    if (!list.length) return;
    const store = loadPreviewNotes();
    let first: CloudNoteNode | null = null;
    for (const file of list) {
      const content = await file.text();
      const safeName = file.name.toLowerCase().endsWith('.md') ? file.name : `${file.name}.md`;
      const id = `pn-up-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
      const node: CloudNoteNode = {
        id,
        remoteId: isConnected() ? id : null,
        name: safeName,
        parentId: selectedFolderId,
        isFolder: false,
        syncState: isConnected() ? 'synced' : 'offline_draft',
        remoteModifiedTime: isConnected() ? new Date().toISOString() : null,
        localUpdatedAt: Math.floor(Date.now() / 1000),
        size: content.length,
      };
      store.nodes.push(node);
      store.contents[id] = content;
      first ??= node;
    }
    savePreviewNotes(store);
    nodes = store.nodes;
    renderTree();
    if (first) await openNote(first);
    onToast?.(`已导入 ${list.length} 篇 Markdown 笔记`, '笔记本');
  };

  const handleCreateNote = async (name: string) => {
    const initial = `# ${name.replace(/\.md$/i, '')}\n\n`;
    try {
      if (nativeWindows) {
        const created = await invoke<CloudNoteNode>('cloud_notes_save_local', {
          noteId: null,
          name,
          parentId: selectedFolderId,
          content: initial,
        });
        nodes.push(created);
        await openNote(created);
      } else {
        const store = loadPreviewNotes();
        const safeName = name.toLowerCase().endsWith('.md') ? name : `${name}.md`;
        const id = `pn-${Date.now()}`;
        const created: CloudNoteNode = {
          id,
          remoteId: null,
          name: safeName,
          parentId: selectedFolderId,
          isFolder: false,
          syncState: 'offline_draft',
          remoteModifiedTime: null,
          localUpdatedAt: Math.floor(Date.now() / 1000),
          size: initial.length,
        };
        store.nodes.push(created);
        store.contents[id] = initial;
        savePreviewNotes(store);
        nodes = store.nodes;
        await openNote(created);
      }
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const handleCreateFolder = async (name: string) => {
    if (!isConnected()) {
      onToast?.('新建目录需要先连接 Google Drive', '笔记本');
      return;
    }
    try {
      if (nativeWindows) {
        const dir = await invoke<CloudNoteNode>('cloud_notes_create_folder', {
          parentId: selectedFolderId,
          name,
        });
        nodes.push(dir);
      } else {
        const store = loadPreviewNotes();
        store.nodes.push({
          id: `pn-dir-${Date.now()}`,
          remoteId: `pn-dir-${Date.now()}`,
          name,
          parentId: selectedFolderId,
          isFolder: true,
          syncState: 'synced',
          remoteModifiedTime: new Date().toISOString(),
          localUpdatedAt: Math.floor(Date.now() / 1000),
          size: 0,
        });
        savePreviewNotes(store);
        nodes = store.nodes;
      }
      renderTree();
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const handleTrash = async (node: CloudNoteNode) => {
    try {
      if (nativeWindows) {
        await invoke('cloud_notes_trash', { itemId: node.id });
        nodes = nodes.filter(n => n.id !== node.id);
      } else {
        const store = loadPreviewNotes();
        store.nodes = store.nodes.filter(n => n.id !== node.id);
        delete store.contents[node.id];
        savePreviewNotes(store);
        nodes = store.nodes;
      }
      if (activeNote?.id === node.id) activeNote = null;
      updateHeaderState();
      renderTree();
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const scheduleAutosave = () => {
    if (autosaveTimer !== null) window.clearTimeout(autosaveTimer);
    autosaveTimer = window.setTimeout(() => {
      autosaveTimer = null;
      void saveLocalDraft();
    }, 600);
    if (viewMode !== 'edit') void renderPreview();
  };

  textarea.addEventListener('input', scheduleAutosave);
  titleInput.addEventListener('input', scheduleAutosave);
  textarea.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void handleSync();
    }
  });
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    renderTree();
  });
  newNoteBtn.addEventListener('click', () => {
    promptInline('输入笔记标题', '', '新建', name => void handleCreateNote(name));
  });
  uploadMdBtn.addEventListener('click', () => void handleUploadMd());
  previewMdInput.addEventListener('change', () => {
    if (previewMdInput.files) void handlePreviewMdFiles(previewMdInput.files);
    previewMdInput.value = '';
  });
  newDirBtn.addEventListener('click', () => {
    promptInline('输入目录名称', '', '新建', name => void handleCreateFolder(name));
  });
  syncBtn.addEventListener('click', () => void handleSync());

  applyViewMode();
  updateHeaderState();

  return {
    refresh() {
      void loadList(isConnected());
    },
    dispose() {
      if (autosaveTimer !== null) {
        window.clearTimeout(autosaveTimer);
        autosaveTimer = null;
      }
    },
  };
}
