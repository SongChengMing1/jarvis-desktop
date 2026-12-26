import { invoke } from '@tauri-apps/api/core';
import type { Settings } from './chat.ts';
import {
  buildEditableMenuItems,
  copyTextWithToast,
  getCodeBlockSource,
  registerContextMenuProvider,
  type ContextMenuEntry,
} from './contextMenu.ts';
import {
  AI_MODEL_PREF_KEY,
  buildLineDiff,
  detectSensitivePatterns,
  extractAiSuggestions,
  PREVIEW_AI_MODELS,
  redactSensitivePatterns,
  startNotesAiStream,
  stripOuterMarkdownFence,
  type ActiveAiStreamHandle,
  type NotesAiAction,
  type NotesAiProposal,
  type NotesAiSelection,
  type SensitiveMatch,
} from './cloudNotesAi.ts';
import { openSafeExternalUrl } from './safeUrl.ts';
import {
  buildVaultAiContext,
  buildVaultIndex,
  noteTitleFromName,
  parseFrontmatter,
  resolveSelectedTargetFolder,
  resolveTabOpen,
  rewriteWikilinksOnRename,
  sanitizeNoteSegment,
  searchVault,
  setFrontmatterTags,
  toggleTaskLine,
  type CloudNoteNode,
  type NoteSyncState,
  type TabOpenMode,
  type VaultIndexCache,
  type VaultKnowledgeIndex,
} from './cloudNotesIndex.ts';

export type { CloudNoteNode, NoteSyncState };

const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_FILES = 100;
const MAX_IMPORT_FOLDER_NODES = 500;
const MAX_IMPORT_TOTAL_BYTES = 32 * 1024 * 1024;

type NoteViewMode = 'preview' | 'edit' | 'split';
type RailMode = 'tree' | 'search' | 'tags';
type DrawerTab = 'outline' | 'links' | 'ai';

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
  getModels?: () => Settings[];
  onOpenAiSettings?: () => void;
  onToggleFocusWide?: () => boolean;
  onCountChange?: (count: number) => void;
  onToast?: (message: string, title?: string) => void;
}

export interface CloudNotesController {
  refresh(): void;
  dispose(): void;
}

type NoteMarkdownMod = typeof import('./noteMarkdown');
let noteMdMod: NoteMarkdownMod | null = null;
let noteMdPromise: Promise<NoteMarkdownMod> | null = null;
let katexCssLoaded = false;

function loadNoteMarkdown(): Promise<NoteMarkdownMod> {
  if (noteMdMod) return Promise.resolve(noteMdMod);
  if (!katexCssLoaded && (import.meta as { env?: unknown }).env) {
    katexCssLoaded = true;
    void import('katex/dist/katex.min.css');
  }
  noteMdPromise ??= import('./noteMarkdown.ts').then(mod => {
    noteMdMod = mod;
    return mod;
  });
  return noteMdPromise;
}

const PREVIEW_NOTES_KEY = 'jarvis.cloudVault.notes.preview.v1';
const UI_STATE_KEY = 'jarvis.cloudVault.notes.ui.v1';
const SPINNER_SVG = `<svg class="cvSpinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.2-6.9"/></svg>`;
const UPLOAD_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>`;
const NEW_DIR_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6"/><path d="M9 14h6"/></svg>`;
const SYNC_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`;

interface PreviewNotesStore {
  nodes: CloudNoteNode[];
  contents: Record<string, string>;
}

interface PersistedUiState {
  openTabs?: string[];
  activeId?: string | null;
  collapsedDirs?: string[];
  viewMode?: NoteViewMode;
  railCollapsed?: boolean;
  railWidth?: number;
  drawerWidth?: number;
}

function defaultPreviewNotes(): PreviewNotesStore {
  const now = Math.floor(Date.now() / 1000);
  const arch = `---
tags: [架构, 云匣]
aliases: [CloudVault架构]
---
## 核心边界

云匣将云盘工作区隔离在专属目录，采用本地缓存优先、显式同步策略，支持标准 Markdown、KaTeX 公式与代码高亮。详见 [[离线灵感草稿]]。

$$H(X) = -\\sum_{i=1}^{n} p(x_i) \\log_2 p(x_i)$$

> [!TIP] 格式互通
> 所有笔记均为标准 \`.md\` 文件，支持 \`[[双链]]\`、\`#标签\` 与 Frontmatter 属性头。

## 同步待办

- [x] 本地离线缓存与知识网络索引
- [ ] 在右侧 **AI 助手** 中体验「整理并关联」

\`\`\`rust
let key = derive_key(master_password, &kdf)?;
\`\`\`
`;
  const draft = `---
tags: [灵感, 待办]
---
## 离线随记

- [x] 浏览云端文件
- [ ] 整理 Markdown 笔记并关联 [[云匣架构速记]]
- [ ] 在编辑态输入 \`[[\` 或 \`#\` 体验行内知识补全
`;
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
        size: arch.length,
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
        size: draft.length,
      },
    ],
    contents: {
      'pn-arch': arch,
      'pn-todo': draft,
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

function loadUiState(): PersistedUiState {
  try {
    const raw = localStorage.getItem(UI_STATE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as PersistedUiState;
  } catch {
    return {};
  }
}

function saveUiState(state: PersistedUiState) {
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage error.
  }
}

function syncDotClass(state: NoteSyncState): string {
  switch (state) {
    case 'synced':
      return 'ok';
    case 'dirty':
      return 'warn';
    case 'offline_draft':
      return 'draft';
    case 'conflict':
      return 'err';
  }
}

function modelDisplayName(m: Settings): string {
  return m.name.trim() || m.model;
}

interface AutocompleteState {
  type: 'link' | 'tag';
  start: number;
  items: { label: string; insert: string; meta: string }[];
  index: number;
}

export function initCloudNotes(options: CloudNotesOptions): CloudNotesController {
  const {
    container,
    nativeWindows,
    isConnected,
    getModels = () => [],
    onOpenAiSettings,
    onToggleFocusWide,
    onCountChange,
    onToast,
  } = options;

  const savedUi = loadUiState();
  let nodes: CloudNoteNode[] = [];
  const contentsMap: Record<string, string> = {};
  const vaultIndexCache: VaultIndexCache = new Map();
  let vaultIndex: VaultKnowledgeIndex = buildVaultIndex([], {}, vaultIndexCache);
  let vaultTitleSig = '';
  let lastPreviewKey = '';
  let lastPreviewPromise: Promise<void> = Promise.resolve();
  let lastOutlineKey = '';
  let lastDocHeadFmKey = '';

  let openTabs: string[] = Array.isArray(savedUi.openTabs) ? savedUi.openTabs : [];
  let previewTabId: string | null = null;
  let activeNote: CloudNoteNode | null = null;
  let activeConflictRemote: string | null = null;
  let conflictDiffOpen = false;
  let history: string[] = [];
  let histIdx = -1;

  let selectedNodeId: string | null = null;
  let selectedFolderId: string | null = null;
  const setSelectedNode = (nodeId: string | null) => {
    selectedNodeId = nodeId;
    selectedFolderId = resolveSelectedTargetFolder(nodes, nodeId);
  };
  const syncSelectionWithNodes = () => {
    if (selectedNodeId && !nodes.some(n => n.id === selectedNodeId)) {
      selectedNodeId = null;
    }
    selectedFolderId = resolveSelectedTargetFolder(nodes, selectedNodeId);
  };
  let collapsedDirs = new Set<string>(Array.isArray(savedUi.collapsedDirs) ? savedUi.collapsedDirs : []);
  let railCollapsed = Boolean(savedUi.railCollapsed);
  const DEFAULT_RAIL_WIDTH = 224;
  const DEFAULT_DRAWER_WIDTH = 288;
  let railWidth =
    typeof savedUi.railWidth === 'number' && Number.isFinite(savedUi.railWidth)
      ? Math.max(168, Math.min(420, Math.round(savedUi.railWidth)))
      : DEFAULT_RAIL_WIDTH;
  let drawerWidth =
    typeof savedUi.drawerWidth === 'number' && Number.isFinite(savedUi.drawerWidth)
      ? Math.max(240, Math.min(480, Math.round(savedUi.drawerWidth)))
      : DEFAULT_DRAWER_WIDTH;
  let railMode: RailMode = 'tree';
  let activeTagFilter: string | null = null;
  let searchQuery = '';

  let viewMode: NoteViewMode =
    savedUi.viewMode === 'edit' || savedUi.viewMode === 'split' || savedUi.viewMode === 'preview'
      ? savedUi.viewMode
      : 'preview';
  let drawerOpen = false;
  let drawerTab: DrawerTab = 'outline';

  let autosaveTimer: number | null = null;
  let editSyncTimer: number | null = null;
  let searchDebounceTimer: number | null = null;
  let hydrateYieldTimer: number | null = null;
  let aiChunkRaf = 0;
  let pendingSave: { node: CloudNoteNode; content: string } | null = null;
  let openSeq = 0;
  let renderSeq = 0;
  let hydrateSeq = 0;
  const hydrateFailedIds = new Set<string>();
  let disposed = false;

  // Busy / spinner states for async Drive & I/O operations
  let loadingTree = false;
  let openingNote = false;
  let uploadingLabel: string | null = null;
  let creatingFolder = false;
  let syncing = false;
  let syncingStrategy: 'overwrite_remote' | 'use_remote' | 'save_copy' | null = null;
  let busyNodeId: string | null = null;
  let busyNodeAction: 'rename' | 'move' | 'trash' | null = null;

  // AI Copilot state
  let selectedModelId = (() => {
    try {
      return localStorage.getItem(AI_MODEL_PREF_KEY) ?? '';
    } catch {
      return '';
    }
  })();
  let includeNeighborNotes = false;
  let aiStreaming = false;
  let activeAiStream: ActiveAiStreamHandle | null = null;
  let aiProposal: NotesAiProposal | null = null;
  let aiProposalNoteId: string | null = null;
  let pendingSensitiveAi: {
    action: NotesAiAction;
    customPrompt: string;
    hits: SensitiveMatch[];
  } | null = null;
  let aiPromptDraft = '';
  let aiUndoSnap: { noteId: string; content: string; label: string } | null = null;
  let editorSel: NotesAiSelection = { start: 0, end: 0, text: '' };
  let acState: AutocompleteState | null = null;
  let suppressNextTreeClick = false;
  let cancelPointerDrag: (() => void) | null = null;
  let cancelPaneResize: (() => void) | null = null;
  const treeRowMeta = new WeakMap<
    HTMLElement,
    {
      node: CloudNoteNode;
      openRename: () => void;
      openMove?: () => void;
      armTrash: () => void;
      delBtn: HTMLButtonElement;
    }
  >();
  const linkCardMeta = new WeakMap<
    HTMLElement,
    { title: string; noteId: string | null; heading: string }
  >();

  const canDropIntoFolder = (sourceId: string, targetFolderId: string | null): boolean => {
    const source = nodes.find(n => n.id === sourceId);
    if (!source) return false;
    if (source.id === targetFolderId) return false;
    if (source.parentId === targetFolderId) return false;
    if (source.isFolder && targetFolderId !== null) {
      let cur: string | null = targetFolderId;
      let guard = 0;
      while (cur && guard < 32) {
        if (cur === source.id) return false;
        cur = nodes.find(n => n.id === cur)?.parentId ?? null;
        guard++;
      }
    }
    return true;
  };

  const clearDragVisuals = () => {
    shell.classList.remove('cnDragging');
    railBody.classList.remove('drag-over', 'internal-drag');
    for (const el of railBody.querySelectorAll('.dragging, .drop-target')) {
      el.classList.remove('dragging', 'drop-target');
    }
    const rootZone = railBody.querySelector<HTMLElement>('.cnRootDropZone');
    if (rootZone) {
      rootZone.hidden = true;
      rootZone.classList.remove('drop-target');
    }
    shell.querySelector('.cnDragGhost')?.remove();
  };

  const TREE_DRAG_THRESHOLD_PX = 12;

  // Pointer-based internal tree drag-and-drop (works reliably in Windows WebView2
  // even when Tauri's native OS dragDropEnabled intercepts HTML5 drop events).
  const beginTreePointerDrag = (e: PointerEvent, node: CloudNoteNode, sourceRow: HTMLElement) => {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    if ((e.target as HTMLElement | null)?.closest('.cnRowActs, button, input, select')) return;
    cancelPointerDrag?.();

    const startX = e.clientX;
    const startY = e.clientY;
    const label = node.isFolder ? node.name : noteTitleFromName(node.name);
    let active = false;
    let ghost: HTMLDivElement | null = null;
    let shellRect: DOMRect | null = null;
    let scaleX = 1;
    let scaleY = 1;
    let dropTarget: { valid: boolean; parentId: string | null } = { valid: false, parentId: null };
    let lastHighlightEl: HTMLElement | null = null;
    let dragRaf = 0;
    let pendingX = startX;
    let pendingY = startY;
    let nodeById: Map<string, CloudNoteNode> | null = null;
    let rowById: Map<string, HTMLElement> | null = null;
    let rootZoneEl: HTMLElement | null = null;

    const positionGhost = (clientX: number, clientY: number) => {
      if (!ghost || !shellRect) return;
      const x = (clientX - shellRect.left) / scaleX + 12;
      const y = (clientY - shellRect.top) / scaleY + 10;
      ghost.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    };

    const clearHoverTargets = () => {
      railBody.classList.remove('drag-over');
      if (lastHighlightEl) {
        lastHighlightEl.classList.remove('drop-target');
        lastHighlightEl = null;
      }
    };

    const setHighlight = (el: HTMLElement) => {
      el.classList.add('drop-target');
      lastHighlightEl = el;
    };

    const updateHoverTarget = (clientX: number, clientY: number) => {
      clearHoverTargets();
      dropTarget = { valid: false, parentId: null };
      const hit = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
      if (!hit) return;

      const rootZone = hit.closest<HTMLElement>('.cnRootDropZone');
      if (rootZone && canDropIntoFolder(node.id, null)) {
        setHighlight(rootZone);
        dropTarget = { valid: true, parentId: null };
        return;
      }

      const targetRow = hit.closest<HTMLElement>('.cnTreeRow[data-node-id]');
      if (targetRow) {
        const targetId = targetRow.dataset.nodeId ?? '';
        const targetNode = nodeById?.get(targetId) ?? nodes.find(n => n.id === targetId);
        if (targetNode) {
          const candidateParent = targetNode.isFolder ? targetNode.id : targetNode.parentId;
          if (canDropIntoFolder(node.id, candidateParent)) {
            const highlightEl =
              !targetNode.isFolder && candidateParent
                ? rowById?.get(candidateParent) ?? targetRow
                : targetRow;
            setHighlight(highlightEl);
            dropTarget = { valid: true, parentId: candidateParent };
            return;
          }
        }
      }

      if (hit.closest('.cnTree') && canDropIntoFolder(node.id, null)) {
        if (rootZoneEl && !rootZoneEl.hidden) setHighlight(rootZoneEl);
        else railBody.classList.add('drag-over');
        dropTarget = { valid: true, parentId: null };
      }
    };

    const flushDragFrame = () => {
      dragRaf = 0;
      if (!active) return;
      positionGhost(pendingX, pendingY);
      updateHoverTarget(pendingX, pendingY);
    };

    const cleanup = () => {
      if (dragRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(dragRaf);
      }
      dragRaf = 0;
      clearHoverTargets();
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onEsc, true);
      cancelPointerDrag = null;
      clearDragVisuals();
      ghost = null;
      nodeById = null;
      rowById = null;
      rootZoneEl = null;
    };

    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < TREE_DRAG_THRESHOLD_PX) return;
        active = true;
        suppressNextTreeClick = true;
        shellRect = shell.getBoundingClientRect();
        scaleX = shell.offsetWidth > 0 ? shellRect.width / shell.offsetWidth : 1;
        scaleY = shell.offsetHeight > 0 ? shellRect.height / shell.offsetHeight : 1;
        nodeById = new Map(nodes.map(n => [n.id, n]));
        rowById = new Map();
        for (const el of railBody.querySelectorAll<HTMLElement>('.cnTreeRow[data-node-id]')) {
          if (el.dataset.nodeId) rowById.set(el.dataset.nodeId, el);
        }
        rootZoneEl = railBody.querySelector<HTMLElement>('.cnRootDropZone');
        shell.classList.add('cnDragging');
        sourceRow.classList.add('dragging');
        railBody.classList.add('internal-drag');
        if (node.parentId !== null && rootZoneEl) {
          rootZoneEl.hidden = false;
        }
        ghost = document.createElement('div');
        ghost.className = 'cnDragGhost';
        ghost.textContent = label;
        shell.append(ghost);
      }
      ev.preventDefault();
      pendingX = ev.clientX;
      pendingY = ev.clientY;
      if (typeof requestAnimationFrame === 'function') {
        if (!dragRaf) dragRaf = requestAnimationFrame(flushDragFrame);
      } else {
        flushDragFrame();
      }
    };

    const onUp = (ev: PointerEvent) => {
      const wasActive = active;
      if (wasActive) {
        updateHoverTarget(ev.clientX, ev.clientY);
      }
      const chosen = dropTarget;
      cleanup();
      if (wasActive) {
        window.setTimeout(() => {
          suppressNextTreeClick = false;
        }, 0);
        if (chosen.valid) {
          if (chosen.parentId) {
            collapsedDirs.delete(chosen.parentId);
            persistUi();
          }
          void handleMoveNode(node, chosen.parentId);
        }
      }
    };

    const onCancel = () => {
      const wasActive = active;
      cleanup();
      if (wasActive) {
        window.setTimeout(() => {
          suppressNextTreeClick = false;
        }, 0);
      }
    };

    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onCancel();
      }
    };

    cancelPointerDrag = cleanup;
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onEsc, true);
  };

  const persistUi = () => {
    saveUiState({
      openTabs: openTabs.slice(0, 12),
      activeId: activeNote?.id ?? null,
      collapsedDirs: [...collapsedDirs],
      viewMode,
      railCollapsed,
      railWidth,
      drawerWidth,
    });
  };

  const rebuildIndex = () => {
    vaultIndex = buildVaultIndex(nodes, contentsMap, vaultIndexCache);
    vaultTitleSig = [...vaultIndex.titleMap.keys()].join('\u0001');
  };

  const availableModels = (): Settings[] => (nativeWindows ? getModels() : PREVIEW_AI_MODELS);

  const resolveSelectedModel = (): Settings | null => {
    const list = availableModels();
    if (!list.length) return null;
    const found = list.find(m => m.id === selectedModelId);
    if (found) return found;
    selectedModelId = list[0].id;
    return list[0];
  };

  container.innerHTML = '';

  const shell = document.createElement('div');
  shell.className = 'cnShell';

  /* ---------------- Left Vault Rail (Collapsible · Tree / Search / Tags) ---------------- */
  const rail = document.createElement('aside');
  rail.className = 'cnRail';

  const railHead = document.createElement('div');
  railHead.className = 'cnRailHead';

  const railTabs = document.createElement('div');
  railTabs.className = 'cnRailTabs';

  const makeRailTabBtn = (mode: RailMode, title: string, svg: string) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cnHeadIconBtn';
    btn.dataset.rail = mode;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.innerHTML = svg;
    btn.addEventListener('click', () => {
      if (searchDebounceTimer !== null) {
        window.clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      railMode = mode;
      if (mode !== 'tags') activeTagFilter = null;
      renderRail();
      if (mode === 'search' || mode === 'tags') void hydrateNativeCacheIndex();
      if (mode === 'search') searchInput.focus();
    });
    return btn;
  };

  const treeTabBtn = makeRailTabBtn(
    'tree',
    '目录树',
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`,
  );
  const searchTabBtn = makeRailTabBtn(
    'search',
    '全文搜索',
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`,
  );
  const tagsTabBtn = makeRailTabBtn(
    'tags',
    '标签视图',
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h16"/><path d="M4 15h16"/><path d="M10 3 8 21"/><path d="M16 3l-2 18"/></svg>`,
  );
  railTabs.append(treeTabBtn, searchTabBtn, tagsTabBtn);

  const collapseAllBtn = document.createElement('button');
  collapseAllBtn.type = 'button';
  collapseAllBtn.className = 'cnHeadIconBtn';
  collapseAllBtn.title = '全部折叠/展开目录';
  collapseAllBtn.setAttribute('aria-label', '全部折叠或展开目录');
  collapseAllBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/></svg>`;
  collapseAllBtn.addEventListener('click', () => {
    const dirIds = nodes.filter(n => n.isFolder).map(n => n.id);
    if (collapsedDirs.size < dirIds.length) collapsedDirs = new Set(dirIds);
    else collapsedDirs.clear();
    persistUi();
    renderRail();
  });

  const railSpin = document.createElement('span');
  railSpin.className = 'cnRailSpin';
  railSpin.setAttribute('aria-label', '正在加载目录');
  railSpin.innerHTML = SPINNER_SVG;
  railSpin.hidden = true;

  railHead.append(railTabs, railSpin, collapseAllBtn);

  // Tree icon row (3 unified linear SVG icon buttons using .cnIconBtn)
  const railTop = document.createElement('div');
  railTop.className = 'cnRailTop';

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
  uploadMdBtn.title = '上传';
  uploadMdBtn.setAttribute('aria-label', '上传');
  uploadMdBtn.setAttribute('aria-haspopup', 'menu');
  uploadMdBtn.setAttribute('aria-expanded', 'false');
  uploadMdBtn.innerHTML = UPLOAD_ICON_SVG;

  const uploadPop = document.createElement('div');
  uploadPop.className = 'cnUploadPop';
  uploadPop.setAttribute('role', 'menu');
  uploadPop.hidden = true;

  const uploadFilesItem = document.createElement('button');
  uploadFilesItem.type = 'button';
  uploadFilesItem.setAttribute('role', 'menuitem');
  uploadFilesItem.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg><span>上传 .md 文档</span>`;

  const uploadFolderItem = document.createElement('button');
  uploadFolderItem.type = 'button';
  uploadFolderItem.setAttribute('role', 'menuitem');
  uploadFolderItem.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg><span>上传文件夹</span>`;

  uploadPop.append(uploadFilesItem, uploadFolderItem);

  const newDirBtn = document.createElement('button');
  newDirBtn.type = 'button';
  newDirBtn.className = 'cnIconBtn';
  newDirBtn.title = '新建目录';
  newDirBtn.setAttribute('aria-label', '新建目录');
  newDirBtn.innerHTML = NEW_DIR_ICON_SVG;

  const previewMdInput = document.createElement('input');
  previewMdInput.type = 'file';
  previewMdInput.accept = '.md,.markdown,text/markdown';
  previewMdInput.multiple = true;
  previewMdInput.hidden = true;

  const previewFolderInput = document.createElement('input');
  previewFolderInput.type = 'file';
  previewFolderInput.multiple = true;
  previewFolderInput.setAttribute('webkitdirectory', '');
  previewFolderInput.setAttribute('directory', '');
  previewFolderInput.hidden = true;

  iconRow.append(newNoteBtn, uploadMdBtn, newDirBtn);
  railTop.append(iconRow, uploadPop);

  const searchBox = document.createElement('div');
  searchBox.className = 'cnSearchBox';
  searchBox.hidden = true;
  const searchInput = document.createElement('input');
  searchInput.className = 'hud-input';
  searchInput.type = 'search';
  searchInput.placeholder = '搜索标题、正文、#标签…';
  searchInput.setAttribute('aria-label', '搜索笔记');
  searchBox.append(searchInput);

  const sidePrompt = document.createElement('div');
  sidePrompt.className = 'cnSidePrompt';
  sidePrompt.hidden = true;

  const railBusyBar = document.createElement('div');
  railBusyBar.className = 'cnBusyBar';
  railBusyBar.hidden = true;

  const railBody = document.createElement('div');
  railBody.className = 'cnTree';
  rail.append(railHead, railTop, searchBox, sidePrompt, railBusyBar, railBody, previewMdInput, previewFolderInput);

  /* ---------------- Center Stage ---------------- */
  const stage = document.createElement('div');
  stage.className = 'cnStage';

  // Multi-tab strip
  const tabsBar = document.createElement('div');
  tabsBar.className = 'cnTabs';
  tabsBar.setAttribute('role', 'tablist');
  tabsBar.setAttribute('aria-label', '已打开笔记');

  // Compact toolbar
  const bar = document.createElement('div');
  bar.className = 'cnBar';

  const toggleRailBtn = document.createElement('button');
  toggleRailBtn.type = 'button';
  toggleRailBtn.className = 'cnHeadIconBtn';
  toggleRailBtn.title = '折叠/展开目录栏 (Ctrl+\\)';
  toggleRailBtn.setAttribute('aria-label', '折叠或展开目录栏');
  toggleRailBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>`;

  const focusWideBtn = document.createElement('button');
  focusWideBtn.type = 'button';
  focusWideBtn.className = 'cnHeadIconBtn';
  focusWideBtn.title = '切换专注宽屏';
  focusWideBtn.setAttribute('aria-label', '切换专注宽屏');
  focusWideBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>`;
  if (!onToggleFocusWide) focusWideBtn.hidden = true;

  const histBackBtn = document.createElement('button');
  histBackBtn.type = 'button';
  histBackBtn.className = 'cnHeadIconBtn';
  histBackBtn.title = '后退 (Alt+←)';
  histBackBtn.setAttribute('aria-label', '后退');
  histBackBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>`;

  const histFwdBtn = document.createElement('button');
  histFwdBtn.type = 'button';
  histFwdBtn.className = 'cnHeadIconBtn';
  histFwdBtn.title = '前进 (Alt+→)';
  histFwdBtn.setAttribute('aria-label', '前进');
  histFwdBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`;

  const crumbs = document.createElement('div');
  crumbs.className = 'cnCrumbs';

  const modeSeg = document.createElement('div');
  modeSeg.className = 'seg-blade cnModeBlade';
  for (const [val, label] of [
    ['preview', '阅读'],
    ['edit', '编辑'],
    ['split', '分栏'],
  ] as [NoteViewMode, string][]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.mode = val;
    b.textContent = label;
    if (val === viewMode) b.classList.add('active');
    b.addEventListener('click', () => setViewMode(val));
    modeSeg.append(b);
  }

  const sep1 = document.createElement('span');
  sep1.className = 'cnBarSep';

  const syncBtn = document.createElement('button');
  syncBtn.type = 'button';
  syncBtn.className = 'cnHeadIconBtn cnSyncIconBtn';
  syncBtn.title = '同步笔记 (Ctrl+S)';
  syncBtn.setAttribute('aria-label', '同步笔记');
  syncBtn.innerHTML = `<span class="cnSyncIco">${SYNC_ICON_SVG}</span><span class="cnBadgeNum" hidden>0</span>`;
  const syncIcoSlot = syncBtn.querySelector('.cnSyncIco') as HTMLSpanElement;
  const dirtyBadge = syncBtn.querySelector('.cnBadgeNum') as HTMLSpanElement;

  const sep2 = document.createElement('span');
  sep2.className = 'cnBarSep';

  const makeDrawerToggleBtn = (tab: DrawerTab, title: string, svg: string) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cnHeadIconBtn';
    btn.dataset.drawer = tab;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.innerHTML = svg;
    btn.addEventListener('click', () => {
      if (drawerOpen && drawerTab === tab) drawerOpen = false;
      else {
        drawerOpen = true;
        drawerTab = tab;
      }
      renderBarState();
      renderDrawer();
      if (drawerOpen && (drawerTab === 'links' || drawerTab === 'ai')) {
        void hydrateNativeCacheIndex();
      }
    });
    return btn;
  };

  const outlineBtn = makeDrawerToggleBtn(
    'outline',
    '文档大纲',
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>`,
  );
  const linksBtn = makeDrawerToggleBtn(
    'links',
    '反向链接与关联',
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  );
  const aiBtn = makeDrawerToggleBtn(
    'ai',
    'AI 笔记助手',
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>`,
  );

  const barActs = document.createElement('div');
  barActs.className = 'cnBarActs';
  barActs.append(
    modeSeg,
    sep1,
    syncBtn,
    sep2,
    outlineBtn,
    linksBtn,
    aiBtn,
  );

  bar.append(
    toggleRailBtn,
    focusWideBtn,
    histBackBtn,
    histFwdBtn,
    crumbs,
    barActs,
  );

  // Conflict banner & side-by-side diff
  const conflictBar = document.createElement('div');
  conflictBar.className = 'cnConflictBar';
  conflictBar.hidden = true;

  const conflictDiff = document.createElement('div');
  conflictDiff.className = 'cnConflictDiff';
  conflictDiff.hidden = true;

  // AI Undo bar
  const aiUndoBar = document.createElement('div');
  aiUndoBar.className = 'cnUndoBar';
  aiUndoBar.hidden = true;

  // Inline title + Frontmatter properties
  const docHead = document.createElement('div');
  docHead.className = 'cnDocHead';

  const titleInput = document.createElement('input');
  titleInput.className = 'cnInlineTitle';
  titleInput.placeholder = '无标题笔记';
  titleInput.setAttribute('aria-label', '笔记标题');
  titleInput.disabled = true;

  const docProps = document.createElement('div');
  docProps.className = 'cnProps';
  docHead.append(titleInput, docProps);

  // Work area
  const workArea = document.createElement('div');
  workArea.className = `cnWorkArea mode-${viewMode}`;

  const editorWrap = document.createElement('div');
  editorWrap.className = 'cnEditorWrap';

  const textarea = document.createElement('textarea');
  textarea.className = 'cnTextarea';
  textarea.placeholder = '输入 Markdown… 支持 [[双链]]、#标签、- [ ] 待办';
  textarea.setAttribute('aria-label', '笔记正文编辑器');
  textarea.spellcheck = false;
  textarea.disabled = true;

  const acPop = document.createElement('div');
  acPop.className = 'cnAcPop';
  acPop.hidden = true;

  editorWrap.append(textarea, acPop);

  const preview = document.createElement('div');
  preview.className = 'cnPreview';

  workArea.append(editorWrap, preview);
  stage.append(tabsBar, bar, conflictBar, conflictDiff, aiUndoBar, docHead, workArea);

  /* ---------------- Right 3-in-1 Drawer (Outline / Backlinks / AI) ---------------- */
  const drawer = document.createElement('aside');
  drawer.className = 'cnDrawer';
  drawer.hidden = true;

  const drawerHead = document.createElement('div');
  drawerHead.className = 'cnDrawerHead';

  const drawerTabsWrap = document.createElement('div');
  drawerTabsWrap.className = 'cnDrawerTabs';

  const drawerTabBtns: Record<DrawerTab, HTMLButtonElement> = {
    outline: document.createElement('button'),
    links: document.createElement('button'),
    ai: document.createElement('button'),
  };
  for (const [tab, label] of [
    ['outline', '大纲'],
    ['links', '反链'],
    ['ai', 'AI 助手'],
  ] as [DrawerTab, string][]) {
    const b = drawerTabBtns[tab];
    b.type = 'button';
    b.className = 'cnDrawerTab';
    b.textContent = label;
    b.addEventListener('click', () => {
      drawerTab = tab;
      renderBarState();
      renderDrawer();
      if (drawerTab === 'links' || drawerTab === 'ai') {
        void hydrateNativeCacheIndex();
      }
    });
    drawerTabsWrap.append(b);
  }

  const closeDrawerBtn = document.createElement('button');
  closeDrawerBtn.type = 'button';
  closeDrawerBtn.className = 'cnHeadIconBtn';
  closeDrawerBtn.title = '收起右侧栏';
  closeDrawerBtn.setAttribute('aria-label', '收起右侧栏');
  closeDrawerBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
  closeDrawerBtn.addEventListener('click', () => {
    drawerOpen = false;
    renderBarState();
    renderDrawer();
  });

  drawerHead.append(drawerTabsWrap, closeDrawerBtn);

  const drawerBody = document.createElement('div');
  drawerBody.className = 'cnDrawerBody';
  drawer.append(drawerHead, drawerBody);

  // Draggable splitters for resizing Left Rail <-> Center Stage <-> Right Drawer
  const leftResizer = document.createElement('div');
  leftResizer.className = 'cnResizer';
  leftResizer.setAttribute('role', 'separator');
  leftResizer.setAttribute('aria-orientation', 'vertical');
  leftResizer.title = '拖动调整目录栏宽度（双击重置）';

  const rightResizer = document.createElement('div');
  rightResizer.className = 'cnResizer';
  rightResizer.setAttribute('role', 'separator');
  rightResizer.setAttribute('aria-orientation', 'vertical');
  rightResizer.title = '拖动调整右侧栏宽度（双击重置）';
  rightResizer.hidden = true;

  const applyPaneWidths = () => {
    rail.style.width = `${railWidth}px`;
    drawer.style.width = `${drawerWidth}px`;
  };

  const bindPaneResizer = (handle: HTMLElement, side: 'left' | 'right') => {
    handle.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      cancelPaneResize?.();

      const startX = e.clientX;
      const startWidth = side === 'left' ? railWidth : drawerWidth;
      const rect = shell.getBoundingClientRect();
      const totalW = shell.offsetWidth || 960;
      const scaleX = shell.offsetWidth > 0 ? rect.width / shell.offsetWidth : 1;
      let resizeRaf: number | null = null;
      let pendingWidth: number | null = null;

      handle.classList.add('active');
      shell.classList.add('cnResizing');

      const flushResizeFrame = () => {
        resizeRaf = null;
        if (pendingWidth === null) return;
        if (side === 'left') {
          railWidth = pendingWidth;
          rail.style.width = `${railWidth}px`;
        } else {
          drawerWidth = pendingWidth;
          drawer.style.width = `${drawerWidth}px`;
        }
        pendingWidth = null;
      };

      const cleanup = () => {
        if (resizeRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(resizeRaf);
          resizeRaf = null;
        }
        flushResizeFrame();
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        handle.classList.remove('active');
        shell.classList.remove('cnResizing');
        cancelPaneResize = null;
      };

      const onMove = (ev: PointerEvent) => {
        ev.preventDefault();
        const delta = (ev.clientX - startX) / scaleX;
        if (side === 'left') {
          const maxLeft = Math.min(420, Math.max(180, totalW - (drawerOpen ? drawerWidth : 0) - 320));
          pendingWidth = Math.max(168, Math.min(maxLeft, Math.round(startWidth + delta)));
        } else {
          const maxRight = Math.min(480, Math.max(240, totalW - (railCollapsed ? 0 : railWidth) - 320));
          pendingWidth = Math.max(240, Math.min(maxRight, Math.round(startWidth - delta)));
        }
        if (resizeRaf === null) {
          if (typeof requestAnimationFrame === 'function') {
            resizeRaf = requestAnimationFrame(flushResizeFrame);
          } else {
            flushResizeFrame();
          }
        }
      };

      const onUp = () => {
        cleanup();
        persistUi();
      };

      cancelPaneResize = cleanup;
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onUp, true);
    });

    handle.addEventListener('dblclick', () => {
      if (side === 'left') railWidth = DEFAULT_RAIL_WIDTH;
      else drawerWidth = DEFAULT_DRAWER_WIDTH;
      applyPaneWidths();
      persistUi();
    });
  };

  bindPaneResizer(leftResizer, 'left');
  bindPaneResizer(rightResizer, 'right');
  applyPaneWidths();

  shell.append(rail, leftResizer, stage, rightResizer, drawer);
  container.append(shell);

  /* ---------------- View / Render Helpers ---------------- */
  const setViewMode = (mode: NoteViewMode) => {
    if (editSyncTimer !== null) {
      window.clearTimeout(editSyncTimer);
      editSyncTimer = null;
      rebuildIndex();
    }
    viewMode = mode;
    workArea.className = `cnWorkArea mode-${mode}`;
    editorWrap.hidden = mode === 'preview';
    preview.hidden = mode === 'edit';
    for (const el of modeSeg.querySelectorAll('button')) {
      const isActive = el.dataset.mode === viewMode;
      el.classList.toggle('active', isActive);
      el.setAttribute('aria-pressed', String(isActive));
    }
    persistUi();
    if (mode !== 'edit') void renderPreview();
    if (mode !== 'preview' && activeNote) textarea.focus();
  };

  const renderPreview = (force = false): Promise<void> => {
    const text = textarea.value;
    if (!activeNote) {
      lastPreviewKey = '';
      preview.innerHTML = '<div class="cnEmpty">选择左侧笔记或新建一篇</div>';
      lastPreviewPromise = Promise.resolve();
      return lastPreviewPromise;
    }
    if (!text.trim()) {
      lastPreviewKey = '';
      preview.innerHTML = '';
      const emptyBtn = document.createElement('button');
      emptyBtn.type = 'button';
      emptyBtn.className = 'cnEmpty cnEmptyBtn';
      emptyBtn.textContent = '暂无内容，点击开始编写';
      emptyBtn.addEventListener('click', () => {
        if (viewMode === 'preview') setViewMode('edit');
        else textarea.focus();
      });
      preview.append(emptyBtn);
      lastPreviewPromise = Promise.resolve();
      return lastPreviewPromise;
    }
    const nextKey = `${activeNote.id}\u0000${vaultTitleSig}\u0000${text}`;
    if (!force && nextKey === lastPreviewKey) {
      return lastPreviewPromise;
    }
    lastPreviewKey = nextKey;
    const seq = ++renderSeq;
    lastPreviewPromise = (async () => {
      try {
        const mod = await loadNoteMarkdown();
        if (seq !== renderSeq || disposed) return;
        preview.replaceChildren(mod.renderNoteDocument(text, vaultIndex));
      } catch {
        if (seq !== renderSeq || disposed) return;
        preview.textContent = text;
      }
    })();
    return lastPreviewPromise;
  };

  const getFolderPath = (parentId: string | null): string[] => {
    const parts: string[] = [];
    let cur = parentId;
    let guard = 0;
    while (cur && guard < 12) {
      const folder = nodes.find(n => n.id === cur);
      if (!folder) break;
      parts.unshift(folder.name);
      cur = folder.parentId;
      guard++;
    }
    return parts;
  };

  const renderConflictArea = () => {
    conflictBar.innerHTML = '';
    conflictDiff.innerHTML = '';
    if (!activeNote || activeNote.syncState !== 'conflict') {
      conflictBar.hidden = true;
      conflictDiff.hidden = true;
      return;
    }
    conflictBar.hidden = false;
    const tip = document.createElement('span');
    tip.textContent = '云端存在较新版本';
    const toggleDiffBtn = document.createElement('button');
    toggleDiffBtn.type = 'button';
    toggleDiffBtn.className = 'micro-btn';
    toggleDiffBtn.textContent = conflictDiffOpen ? '收起差异' : '查看差异';
    toggleDiffBtn.addEventListener('click', () => {
      conflictDiffOpen = !conflictDiffOpen;
      renderConflictArea();
    });
    const spacer = document.createElement('span');
    spacer.className = 'cnSpacer';
    const overwriteBtn = document.createElement('button');
    overwriteBtn.type = 'button';
    overwriteBtn.className = 'micro-btn danger';
    overwriteBtn.disabled = syncing;
    overwriteBtn.innerHTML = syncingStrategy === 'overwrite_remote' ? `${SPINNER_SVG}<span>覆盖中…</span>` : '覆盖云端';
    overwriteBtn.addEventListener('click', () => void handleSync('overwrite_remote'));
    const useRemoteBtn = document.createElement('button');
    useRemoteBtn.type = 'button';
    useRemoteBtn.className = 'micro-btn accent';
    useRemoteBtn.disabled = syncing;
    useRemoteBtn.innerHTML = syncingStrategy === 'use_remote' ? `${SPINNER_SVG}<span>载入中…</span>` : '载入云端';
    useRemoteBtn.addEventListener('click', () => void handleSync('use_remote'));
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'micro-btn';
    copyBtn.disabled = syncing;
    copyBtn.innerHTML = syncingStrategy === 'save_copy' ? `${SPINNER_SVG}<span>另存中…</span>` : '另存副本';
    copyBtn.addEventListener('click', () => void handleSync('save_copy'));
    conflictBar.append(tip, toggleDiffBtn, spacer, overwriteBtn, useRemoteBtn, copyBtn);

    conflictDiff.hidden = !conflictDiffOpen;
    if (conflictDiffOpen) {
      const colLocal = document.createElement('div');
      colLocal.className = 'cnConflictCol';
      const hL = document.createElement('h4');
      hL.textContent = '本地版本';
      const preL = document.createElement('pre');
      preL.textContent = textarea.value;
      colLocal.append(hL, preL);

      const colRemote = document.createElement('div');
      colRemote.className = 'cnConflictCol';
      const hR = document.createElement('h4');
      hR.textContent = '云端版本';
      const preR = document.createElement('pre');
      preR.textContent = activeConflictRemote ?? '（暂无云端文本快照，可点击同步重新拉取）';
      colRemote.append(hR, preR);

      conflictDiff.append(colLocal, colRemote);
    }
  };

  const renderUndoBar = () => {
    aiUndoBar.innerHTML = '';
    if (!aiUndoSnap || !activeNote || aiUndoSnap.noteId !== activeNote.id) {
      aiUndoBar.hidden = true;
      return;
    }
    aiUndoBar.hidden = false;
    const msg = document.createElement('span');
    msg.textContent = aiUndoSnap.label;
    const spacer = document.createElement('span');
    spacer.className = 'cnSpacer';
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'micro-btn accent';
    undoBtn.textContent = '撤回修改';
    undoBtn.addEventListener('click', () => {
      if (!aiUndoSnap) return;
      const snap = aiUndoSnap;
      aiUndoSnap = null;
      applyContentMutation(snap.content, true);
      onToast?.('已撤回 AI 修改', '笔记本');
    });
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'micro-btn';
    dismissBtn.textContent = '隐藏';
    dismissBtn.addEventListener('click', () => {
      aiUndoSnap = null;
      renderUndoBar();
    });
    aiUndoBar.append(msg, spacer, undoBtn, dismissBtn);
  };

  const renderBarState = () => {
    histBackBtn.disabled = histIdx <= 0;
    histFwdBtn.disabled = histIdx >= history.length - 1;

    crumbs.innerHTML = '';
    if (activeNote) {
      for (const seg of getFolderPath(activeNote.parentId)) {
        const sp = document.createElement('span');
        sp.textContent = seg;
        sp.title = seg;
        const slash = document.createElement('span');
        slash.textContent = '/';
        crumbs.append(sp, slash);
      }
      const cur = document.createElement('span');
      cur.className = 'cur';
      const curTitle = noteTitleFromName(activeNote.name);
      cur.textContent = curTitle;
      cur.title = curTitle;
      crumbs.append(cur);
    }
    if (openingNote) {
      const spin = document.createElement('span');
      spin.className = 'cnBarSpin';
      spin.setAttribute('aria-label', '正在加载笔记');
      spin.innerHTML = SPINNER_SVG;
      crumbs.append(spin);
    }

    const pendingCount = nodes.filter(n => !n.isFolder && n.syncState !== 'synced').length;
    dirtyBadge.hidden = syncing || pendingCount === 0;
    dirtyBadge.textContent = String(pendingCount);
    const st: NoteSyncState = activeNote?.syncState ?? 'synced';
    syncBtn.dataset.state = st;
    syncBtn.disabled = syncing || (!activeNote && pendingCount === 0);
    syncIcoSlot.innerHTML = syncing ? SPINNER_SVG : SYNC_ICON_SVG;
    syncBtn.title = syncing
      ? '正在同步…'
      : !isConnected()
        ? '尚未连接云端（改动已本地保存）'
        : st === 'conflict'
          ? '存在版本冲突'
          : pendingCount > 0
            ? `同步笔记（共 ${pendingCount} 篇待上传，Ctrl+S）`
            : '已同步（点击检查更新）';

    const isWide = Boolean(container.closest('.cloudShell')?.classList.contains('focus-wide'));
    focusWideBtn.classList.toggle('active', isWide);
    focusWideBtn.setAttribute('aria-pressed', String(isWide));
    toggleRailBtn.classList.toggle('active', !railCollapsed);
    toggleRailBtn.setAttribute('aria-pressed', String(!railCollapsed));

    outlineBtn.classList.toggle('active', drawerOpen && drawerTab === 'outline');
    outlineBtn.setAttribute('aria-pressed', String(drawerOpen && drawerTab === 'outline'));
    linksBtn.classList.toggle('active', drawerOpen && drawerTab === 'links');
    linksBtn.setAttribute('aria-pressed', String(drawerOpen && drawerTab === 'links'));
    aiBtn.classList.toggle('active', drawerOpen && drawerTab === 'ai');
    aiBtn.setAttribute('aria-pressed', String(drawerOpen && drawerTab === 'ai'));
    for (const tab of ['outline', 'links', 'ai'] as DrawerTab[]) {
      const isAct = drawerTab === tab;
      drawerTabBtns[tab].classList.toggle('active', isAct);
      drawerTabBtns[tab].setAttribute('aria-pressed', String(isAct));
    }

    renderConflictArea();
    renderUndoBar();
  };

  const renderDocHead = () => {
    if (!activeNote) {
      lastDocHeadFmKey = '';
      docHead.hidden = true;
      titleInput.value = '';
      titleInput.disabled = true;
      textarea.value = '';
      textarea.disabled = true;
      docProps.innerHTML = '';
      return;
    }
    docHead.hidden = false;
    titleInput.disabled = false;
    textarea.disabled = false;
    if (document.activeElement !== titleInput) {
      titleInput.value = noteTitleFromName(activeNote.name);
    }

    const raw = textarea.value;
    const fm = parseFrontmatter(raw);
    lastDocHeadFmKey = `${activeNote.id}\u0000${fm.tags.join(',')}`;
    docProps.innerHTML = '';
    for (const tag of fm.tags) {
      const chip = document.createElement('span');
      chip.className = 'cnTagChip';
      const label = document.createElement('button');
      label.type = 'button';
      label.className = 'cnTagLabel';
      label.textContent = `#${tag}`;
      label.title = `按标签 #${tag} 筛选`;
      label.addEventListener('click', () => {
        railCollapsed = false;
        railMode = 'tags';
        activeTagFilter = tag;
        persistUi();
        renderRail();
      });
      chip.append(label);
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'cnTagRm';
      rm.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
      rm.title = '移除标签';
      rm.setAttribute('aria-label', `移除标签 ${tag}`);
      rm.addEventListener('click', e => {
        e.stopPropagation();
        applyContentMutation(setFrontmatterTags(textarea.value, fm.tags.filter(t => t !== tag)), true);
      });
      chip.append(rm);
      docProps.append(chip);
    }

    const addTagBtn = document.createElement('button');
    addTagBtn.type = 'button';
    addTagBtn.className = 'cnTagAddBtn';
    addTagBtn.textContent = '+ 标签';
    addTagBtn.addEventListener('click', () => {
      const inp = document.createElement('input');
      inp.className = 'cnTagInlineInput';
      inp.placeholder = '输入标签';
      inp.setAttribute('aria-label', '添加标签');
      let done = false;
      const commit = () => {
        if (done) return;
        done = true;
        const val = inp.value.trim().replace(/^#+/, '');
        if (val) applyContentMutation(setFrontmatterTags(textarea.value, [...fm.tags, val]), true);
        else renderDocHead();
      };
      inp.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          done = true;
          renderDocHead();
        }
      });
      inp.addEventListener('blur', commit);
      addTagBtn.replaceWith(inp);
      inp.focus();
    });
    docProps.append(addTagBtn);
  };

  const closeTabById = (id: string) => {
    if (activeNote?.id === id) {
      void flushPendingAutosave();
    }
    openTabs = openTabs.filter(t => t !== id);
    if (previewTabId === id) previewTabId = null;
    if (activeNote?.id === id) {
      const fallbackId = openTabs[openTabs.length - 1];
      const fallbackNode = fallbackId ? nodes.find(n => n.id === fallbackId) : null;
      if (fallbackNode) {
        void openNote(fallbackNode, false, '', 'preview');
      } else {
        activeNote = null;
        activeConflictRemote = null;
        pendingSensitiveAi = null;
        renderAll();
      }
    } else {
      persistUi();
      renderTabs();
    }
  };

  const closeOtherTabs = (keepId: string) => {
    if (activeNote && activeNote.id !== keepId) {
      void flushPendingAutosave();
    }
    openTabs = openTabs.filter(t => t === keepId);
    if (previewTabId && previewTabId !== keepId) previewTabId = null;
    if (activeNote?.id !== keepId) {
      const keepNode = nodes.find(n => n.id === keepId);
      if (keepNode) void openNote(keepNode, false, '', 'preview');
      else {
        activeNote = null;
        activeConflictRemote = null;
        pendingSensitiveAi = null;
        renderAll();
      }
    } else {
      persistUi();
      renderTabs();
    }
  };

  const closeTabsToRight = (id: string) => {
    const idx = openTabs.indexOf(id);
    if (idx < 0 || idx >= openTabs.length - 1) return;
    const closing = new Set(openTabs.slice(idx + 1));
    if (activeNote && closing.has(activeNote.id)) {
      void flushPendingAutosave();
    }
    openTabs = openTabs.slice(0, idx + 1);
    if (previewTabId && closing.has(previewTabId)) previewTabId = null;
    if (activeNote && closing.has(activeNote.id)) {
      const targetNode = nodes.find(n => n.id === id);
      if (targetNode) void openNote(targetNode, false, '', 'preview');
      else renderAll();
    } else {
      persistUi();
      renderTabs();
    }
  };

  const closeAllTabs = () => {
    if (activeNote) void flushPendingAutosave();
    openTabs = [];
    previewTabId = null;
    activeNote = null;
    activeConflictRemote = null;
    pendingSensitiveAi = null;
    persistUi();
    renderAll();
  };

  const revealNodeInTree = (id: string) => {
    const node = nodes.find(n => n.id === id);
    if (!node) return;
    railCollapsed = false;
    railMode = 'tree';
    activeTagFilter = null;
    let curParent = node.parentId;
    let guard = 0;
    while (curParent && guard < 32) {
      collapsedDirs.delete(curParent);
      curParent = nodes.find(n => n.id === curParent)?.parentId ?? null;
      guard++;
    }
    setSelectedNode(id);
    persistUi();
    renderRail();
    const row = Array.from(railBody.querySelectorAll<HTMLElement>('.cnTreeRow[data-node-id]'))
      .find(el => el.dataset.nodeId === id);
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
  };

  const renderTabs = () => {
    tabsBar.innerHTML = '';
    const existingIds = new Set(nodes.filter(n => !n.isFolder).map(n => n.id));
    openTabs = openTabs.filter(id => existingIds.has(id));
    if (previewTabId && !openTabs.includes(previewTabId)) previewTabId = null;

    let activeTabEl: HTMLElement | null = null;
    for (const id of openTabs) {
      const node = nodes.find(n => n.id === id);
      if (!node) continue;
      const isPreview = previewTabId === id;
      const isActive = activeNote?.id === id;
      const titleText = noteTitleFromName(node.name);
      const tab = document.createElement('div');
      tab.className = `cnTab${isActive ? ' active' : ''}${isPreview ? ' preview' : ''}`;
      tab.dataset.noteId = id;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(isActive));
      tab.tabIndex = 0;
      tab.title = isPreview ? `${titleText}（临时预览 · 双击固定标签）` : titleText;
      tab.addEventListener('click', () => void openNote(node, true, '', 'preview'));
      tab.addEventListener('dblclick', () => pinTab(id));
      tab.addEventListener('auxclick', e => {
        if (e.button === 1) {
          e.preventDefault();
          close.click();
        }
      });
      tab.addEventListener('keydown', e => {
        if ((e.target as HTMLElement | null)?.closest('button')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void openNote(node, true, '', 'preview');
        }
      });
      if (isActive) activeTabEl = tab;

      const name = document.createElement('span');
      name.className = 'cnTabTitle';
      name.textContent = titleText;
      tab.append(name);

      if (node.syncState !== 'synced') {
        const dot = document.createElement('i');
        dot.className = `cnDot ${syncDotClass(node.syncState)}`;
        tab.append(dot);
      }

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'cnTabClose';
      close.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
      close.title = '关闭标签';
      close.setAttribute('aria-label', `关闭标签 ${titleText}`);
      close.addEventListener('click', e => {
        e.stopPropagation();
        closeTabById(id);
      });
      tab.append(close);
      tabsBar.append(tab);
    }
    if (activeTabEl && typeof activeTabEl.scrollIntoView === 'function') {
      activeTabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'cnHeadIconBtn cnTabAdd';
    addBtn.title = '新建笔记';
    addBtn.setAttribute('aria-label', '新建笔记');
    addBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>`;
    addBtn.addEventListener('click', () => {
      promptInline('输入笔记标题', '', '新建', name => void handleCreateNote(name));
    });
    tabsBar.append(addBtn);
  };

  const promptInline = (
    placeholder: string,
    initial: string,
    okText: string,
    onOk: (val: string) => void,
    customControl?: HTMLElement,
  ) => {
    railCollapsed = false;
    rail.classList.remove('collapsed');
    sidePrompt.innerHTML = '';
    sidePrompt.hidden = false;
    const input = document.createElement('input');
    input.className = 'hud-input';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder || okText);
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
      if (!val && !customControl) return;
      close();
      onOk(val);
    };
    ok.addEventListener('click', commit);
    cancel.addEventListener('click', close);
    const onPromptKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    input.addEventListener('keydown', onPromptKey);
    if (customControl) {
      customControl.addEventListener('keydown', onPromptKey);
      sidePrompt.append(customControl, ok, cancel);
      customControl.focus();
    } else {
      sidePrompt.append(input, ok, cancel);
      input.focus();
      input.select();
    }
  };

  const renderRailBusyChrome = () => {
    railSpin.hidden = !loadingTree;
    uploadMdBtn.disabled = Boolean(uploadingLabel);
    uploadMdBtn.innerHTML = uploadingLabel ? SPINNER_SVG : UPLOAD_ICON_SVG;
    newDirBtn.disabled = creatingFolder;
    newDirBtn.innerHTML = creatingFolder ? SPINNER_SVG : NEW_DIR_ICON_SVG;
    if (uploadingLabel) {
      railBusyBar.hidden = false;
      railBusyBar.innerHTML = '';
      const spin = document.createElement('span');
      spin.innerHTML = SPINNER_SVG;
      const text = document.createElement('span');
      text.textContent = uploadingLabel;
      railBusyBar.append(spin, text);
    } else if (creatingFolder) {
      railBusyBar.hidden = false;
      railBusyBar.innerHTML = '';
      const spin = document.createElement('span');
      spin.innerHTML = SPINNER_SVG;
      const text = document.createElement('span');
      text.textContent = '正在新建目录…';
      railBusyBar.append(spin, text);
    } else {
      railBusyBar.hidden = true;
      railBusyBar.innerHTML = '';
    }
  };

  const renderRail = () => {
    onCountChange?.(nodes.filter(n => !n.isFolder).length);
    rail.classList.toggle('collapsed', railCollapsed);
    leftResizer.hidden = railCollapsed;
    railTop.hidden = railMode !== 'tree';
    searchBox.hidden = railMode !== 'search';
    collapseAllBtn.hidden = railMode !== 'tree';
    renderRailBusyChrome();

    treeTabBtn.classList.toggle('active', railMode === 'tree');
    treeTabBtn.setAttribute('aria-pressed', String(railMode === 'tree'));
    searchTabBtn.classList.toggle('active', railMode === 'search');
    searchTabBtn.setAttribute('aria-pressed', String(railMode === 'search'));
    tagsTabBtn.classList.toggle('active', railMode === 'tags');
    tagsTabBtn.setAttribute('aria-pressed', String(railMode === 'tags'));

    const prevScroll = railBody.scrollTop;
    railBody.innerHTML = '';

    if (railMode === 'tree') {
      if (!nodes.length) {
        const empty = document.createElement('div');
        empty.className = loadingTree ? 'cnEmpty cnLoadingEmpty' : 'cnEmpty';
        if (loadingTree) empty.innerHTML = `${SPINNER_SVG}<span>正在加载笔记…</span>`;
        else empty.textContent = '暂无笔记';
        railBody.append(empty);
        return;
      }

      const childrenByParent = new Map<string | null, CloudNoteNode[]>();
      for (const n of nodes) {
        const key = n.parentId ?? null;
        let bucket = childrenByParent.get(key);
        if (!bucket) {
          bucket = [];
          childrenByParent.set(key, bucket);
        }
        bucket.push(n);
      }
      for (const bucket of childrenByParent.values()) {
        bucket.sort((a, b) => Number(b.isFolder) - Number(a.isFolder) || a.name.localeCompare(b.name, 'zh-CN'));
      }

      const appendBranch = (parentId: string | null, host: HTMLElement | DocumentFragment, depth: number) => {
        const children = childrenByParent.get(parentId) ?? [];
        for (const node of children) {
          const isCollapsed = node.isFolder && collapsedDirs.has(node.id);
          const row = document.createElement('div');
          row.className = node.isFolder ? 'cnTreeRow is-folder' : 'cnTreeRow is-note';
          if (node.isFolder && !isCollapsed) row.classList.add('is-open');
          if (depth === 0 && !node.isFolder) row.classList.add('is-root-note');
          row.dataset.nodeId = node.id;
          const isSelected = selectedNodeId === node.id;
          if (isSelected) row.classList.add('is-selected');
          if (node.isFolder && isSelected) row.classList.add('selected-dir');
          if (!node.isFolder && isSelected) row.classList.add('active');

          const main = document.createElement('div');
          main.className = 'cnTreeMain';
          main.setAttribute('role', 'button');
          main.tabIndex = 0;

          if (node.isFolder) {
            const glyph = document.createElement('span');
            glyph.className = isCollapsed ? 'cnFolderGlyph' : 'cnFolderGlyph open';
            glyph.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;
            const folderIco = document.createElement('span');
            folderIco.className = 'cnFolderIco';
            folderIco.innerHTML = isCollapsed
              ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`
              : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>`;
            main.append(glyph, folderIco);
          } else {
            const fileIco = document.createElement('span');
            fileIco.className = 'cnFileIco';
            fileIco.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>`;
            main.append(fileIco);
          }

          const name = document.createElement('span');
          name.className = 'cnTreeName';
          const displayName = node.isFolder ? node.name : noteTitleFromName(node.name);
          name.textContent = displayName;
          name.title = displayName;
          main.append(name);

          if (!node.isFolder && node.syncState !== 'synced') {
            const dot = document.createElement('i');
            dot.className = `cnDot ${syncDotClass(node.syncState)}`;
            main.append(dot);
          }

          const activateNode = (mode: TabOpenMode) => {
            if (suppressNextTreeClick) return;
            if (node.isFolder) {
              if (mode === 'pin') return;
              if (collapsedDirs.has(node.id)) collapsedDirs.delete(node.id);
              else collapsedDirs.add(node.id);
              setSelectedNode(node.id);
              persistUi();
              renderRail();
            } else if (mode === 'pin' && activeNote?.id === node.id) {
              setSelectedNode(node.id);
              pinTab(node.id);
              renderRail();
            } else {
              setSelectedNode(node.id);
              void openNote(node, true, '', mode);
            }
          };
          row.addEventListener('click', e => {
            if ((e.target as HTMLElement | null)?.closest('.cnRowActs, button, input, select')) return;
            activateNode('preview');
          });
          row.addEventListener('dblclick', e => {
            if ((e.target as HTMLElement | null)?.closest('.cnRowActs, button, input, select')) return;
            activateNode('pin');
          });
          main.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              activateNode('preview');
            }
          });
          row.addEventListener('pointerdown', e => beginTreePointerDrag(e, node, row));

          const acts = document.createElement('div');
          acts.className = 'cnRowActs';
          const isRowBusy = busyNodeId === node.id;
          if (isRowBusy) row.classList.add('is-busy');

          const renameBtn = document.createElement('button');
          renameBtn.type = 'button';
          renameBtn.className = 'cnRowActBtn';
          renameBtn.title = '重命名';
          renameBtn.setAttribute('aria-label', '重命名');
          renameBtn.disabled = isRowBusy;
          renameBtn.innerHTML =
            isRowBusy && busyNodeAction === 'rename'
              ? SPINNER_SVG
              : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
          const openRename = () => {
            promptInline(
              '输入新名称',
              node.isFolder ? node.name : noteTitleFromName(node.name),
              '重命名',
              val => void handleRenameNode(node, val),
            );
          };
          renameBtn.addEventListener('click', e => {
            e.stopPropagation();
            openRename();
          });
          acts.append(renameBtn);

          let openMove: (() => void) | undefined;
          if (!node.isFolder) {
            const moveBtn = document.createElement('button');
            moveBtn.type = 'button';
            moveBtn.className = 'cnRowActBtn';
            moveBtn.title = '移动到目录';
            moveBtn.setAttribute('aria-label', '移动到目录');
            moveBtn.disabled = isRowBusy;
            moveBtn.innerHTML =
              isRowBusy && busyNodeAction === 'move'
                ? SPINNER_SVG
                : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`;
            openMove = () => {
              const sel = document.createElement('select');
              sel.className = 'cnSelect';
              sel.setAttribute('aria-label', '选择目标目录');
              const rootOpt = document.createElement('option');
              rootOpt.value = '';
              rootOpt.textContent = '根目录';
              sel.append(rootOpt);
              for (const dir of nodes.filter(d => d.isFolder)) {
                const opt = document.createElement('option');
                opt.value = dir.id;
                opt.textContent = dir.name;
                if (node.parentId === dir.id) opt.selected = true;
                sel.append(opt);
              }
              promptInline('', '', '移动', () => void handleMoveNode(node, sel.value || null), sel);
            };
            moveBtn.addEventListener('click', e => {
              e.stopPropagation();
              openMove?.();
            });
            acts.append(moveBtn);
          }

          const trashSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`;
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'cnRowActBtn danger';
          delBtn.title = '移入回收站';
          delBtn.setAttribute('aria-label', '移入回收站');
          delBtn.disabled = isRowBusy;
          delBtn.innerHTML = isRowBusy && busyNodeAction === 'trash' ? SPINNER_SVG : trashSvg;
          let trashArmed = false;
          let trashArmTimer: number | null = null;
          const disarmTrash = () => {
            if (!trashArmed && trashArmTimer === null) return;
            trashArmed = false;
            if (trashArmTimer !== null) {
              window.clearTimeout(trashArmTimer);
              trashArmTimer = null;
            }
            delBtn.classList.remove('is-armed');
            delBtn.title = '移入回收站';
            delBtn.setAttribute('aria-label', '移入回收站');
            delBtn.innerHTML = isRowBusy && busyNodeAction === 'trash' ? SPINNER_SVG : trashSvg;
          };
          const armTrash = () => {
            if (busyNodeId) return;
            trashArmed = true;
            delBtn.classList.add('is-armed');
            delBtn.textContent = '确认';
            const armedTitle = node.isFolder
              ? '再次点击确认移入回收站（含子目录与笔记）'
              : '再次点击确认移入回收站';
            delBtn.title = armedTitle;
            delBtn.setAttribute('aria-label', armedTitle);
            trashArmTimer = window.setTimeout(disarmTrash, 3500);
          };
          delBtn.addEventListener('blur', () => {
            if (trashArmed) disarmTrash();
          });
          delBtn.addEventListener('click', e => {
            e.stopPropagation();
            if (busyNodeId) return;
            if (!trashArmed) {
              armTrash();
              return;
            }
            disarmTrash();
            void handleTrash(node);
          });
          acts.append(delBtn);

          treeRowMeta.set(row, { node, openRename, openMove, armTrash, delBtn });
          row.append(main, acts);
          host.append(row);

          if (node.isFolder && !isCollapsed) {
            const subChildren = childrenByParent.get(node.id);
            if (subChildren && subChildren.length > 0) {
              const branch = document.createElement('div');
              branch.className = 'cnTreeChildren';
              branch.dataset.depth = String(Math.min(depth + 1, 4));
              appendBranch(node.id, branch, depth + 1);
              host.append(branch);
            }
          }
        }
      };

      const useFrag = typeof document.createDocumentFragment === 'function';
      const treeHost: HTMLElement | DocumentFragment = useFrag ? document.createDocumentFragment() : railBody;
      appendBranch(null, treeHost, 0);

      // Shown only while pointer-dragging an item from a subfolder to move back to root
      const rootZone = document.createElement('div');
      rootZone.className = 'cnRootDropZone';
      rootZone.textContent = '拖放至此移出到根目录';
      rootZone.hidden = true;
      treeHost.append(rootZone);
      if (useFrag) railBody.append(treeHost);
      railBody.scrollTop = prevScroll;
      return;
    }

    if (railMode === 'search') {
      const hits = searchVault(vaultIndex, searchQuery);
      if (!hits.length) {
        const empty = document.createElement('div');
        empty.className = 'cnEmpty';
        empty.textContent = '无匹配结果';
        railBody.append(empty);
        return;
      }
      for (const hit of hits) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cnHit';
        const titleEl = document.createElement('span');
        titleEl.className = 'cnHitTitle';
        titleEl.textContent = hit.title;
        const snipEl = document.createElement('span');
        snipEl.className = 'cnHitSnip';
        snipEl.textContent = hit.snippet;
        btn.append(titleEl, snipEl);
        btn.addEventListener('click', () => {
          const target = nodes.find(n => n.id === hit.noteId);
          if (target) void openNote(target, true, '', 'preview');
        });
        btn.addEventListener('dblclick', () => {
          const target = nodes.find(n => n.id === hit.noteId);
          if (target) void openNote(target, true, '', 'pin');
        });
        railBody.append(btn);
      }
      return;
    }

    // Tags view
    if (activeTagFilter) {
      const filterBar = document.createElement('div');
      filterBar.className = 'cnTagFilterBar';
      const lbl = document.createElement('span');
      lbl.textContent = `#${activeTagFilter}`;
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'micro-btn';
      backBtn.textContent = '全部';
      backBtn.addEventListener('click', () => {
        activeTagFilter = null;
        renderRail();
      });
      filterBar.append(lbl, backBtn);
      railBody.append(filterBar);

      const ids = [...(vaultIndex.tagMap.get(activeTagFilter) ?? [])];
      for (const id of ids) {
        const entry = vaultIndex.byId.get(id);
        if (!entry) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cnHit';
        const titleEl = document.createElement('span');
        titleEl.className = 'cnHitTitle';
        titleEl.textContent = entry.title;
        const snipEl = document.createElement('span');
        snipEl.className = 'cnHitSnip';
        snipEl.textContent = entry.tags.map(t => `#${t}`).join(' ');
        btn.append(titleEl, snipEl);
        btn.addEventListener('click', () => {
          const target = nodes.find(n => n.id === id);
          if (target) void openNote(target, true, '', 'preview');
        });
        btn.addEventListener('dblclick', () => {
          const target = nodes.find(n => n.id === id);
          if (target) void openNote(target, true, '', 'pin');
        });
        railBody.append(btn);
      }
      return;
    }

    const sortedTags = [...vaultIndex.tagMap.entries()].sort(
      (a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0], 'zh-CN'),
    );
    if (!sortedTags.length) {
      const empty = document.createElement('div');
      empty.className = 'cnEmpty';
      empty.textContent = '暂无标签';
      railBody.append(empty);
      return;
    }
    for (const [tag, set] of sortedTags) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cnTagRow';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = `#${tag}`;
      const cntSpan = document.createElement('span');
      cntSpan.className = 'cnTagCnt';
      cntSpan.textContent = String(set.size);
      btn.append(nameSpan, cntSpan);
      btn.addEventListener('click', () => {
        activeTagFilter = tag;
        renderRail();
      });
      railBody.append(btn);
    }
  };

  /* ---------------- Right Drawer (Outline / Backlinks / AI) ---------------- */
  const prefersReducedMotion = (): boolean =>
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const scrollToHeading = (headingId: string, headingLine: number) => {
    if (viewMode === 'edit') {
      const fm = parseFrontmatter(textarea.value);
      const lines = textarea.value.split('\n');
      const targetLine = Math.max(0, Math.min(lines.length - 1, fm.bodyLineOffset + headingLine));
      const pos = lines.slice(0, targetLine).join('\n').length;
      textarea.focus();
      textarea.setSelectionRange(pos, pos);
      if (lines.length > 1 && textarea.scrollHeight > textarea.clientHeight) {
        const ratio = targetLine / Math.max(1, lines.length - 1);
        textarea.scrollTop = Math.max(0, Math.round(ratio * (textarea.scrollHeight - textarea.clientHeight) - 24));
      }
      return;
    }
    if (!/^h-\d+$/.test(headingId)) return;
    let target: HTMLElement | null = null;
    for (const h of preview.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
      if (h.id === headingId) {
        target = h;
        break;
      }
    }
    if (target) {
      target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    }
  };

  const renderDrawer = () => {
    drawer.hidden = !drawerOpen;
    rightResizer.hidden = !drawerOpen;
    shell.classList.toggle('has-drawer', drawerOpen);
    if (!drawerOpen) {
      lastOutlineKey = '';
      return;
    }
    if (editSyncTimer !== null) {
      window.clearTimeout(editSyncTimer);
      editSyncTimer = null;
      rebuildIndex();
    }

    const entry = activeNote ? vaultIndex.byId.get(activeNote.id) ?? null : null;

    if (drawerTab === 'outline') {
      if (!entry || !entry.headings.length) {
        lastOutlineKey = '';
        drawerBody.innerHTML = '';
        const empty = document.createElement('div');
        empty.className = 'cnEmpty';
        empty.textContent = '当前笔记暂无标题层级';
        drawerBody.append(empty);
        return;
      }
      const nextOutlineKey = `${entry.id}\u0000${entry.headings.map(h => `${h.level}:${h.id}:${h.text}`).join('\n')}`;
      if (nextOutlineKey === lastOutlineKey && drawerBody.querySelector('.cnOutlineList')) {
        return;
      }
      lastOutlineKey = nextOutlineKey;

      const list = document.createElement('div');
      list.className = 'cnOutlineList';
      const frag = document.createDocumentFragment();
      for (const heading of entry.headings) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cnOutlineItem';
        btn.dataset.level = String(heading.level);
        btn.dataset.headingId = heading.id;
        btn.dataset.headingLine = String(heading.line);
        btn.style.paddingLeft = `${8 + Math.min(heading.level - 1, 5) * 12}px`;
        btn.title = heading.text;
        btn.textContent = heading.text;
        frag.append(btn);
      }
      list.append(frag);
      list.addEventListener('click', e => {
        const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('.cnOutlineItem');
        if (!btn) return;
        const headingId = btn.dataset.headingId ?? '';
        const headingLine = Number(btn.dataset.headingLine ?? '0');
        if (headingId) scrollToHeading(headingId, headingLine);
      });
      drawerBody.replaceChildren(list);
      return;
    }

    lastOutlineKey = '';
    drawerBody.innerHTML = '';

    if (drawerTab === 'links') {
      if (!entry) {
        const empty = document.createElement('div');
        empty.className = 'cnEmpty';
        empty.textContent = '请先打开一篇笔记';
        drawerBody.append(empty);
        return;
      }
      const backs = vaultIndex.backlinksMap.get(entry.id) ?? [];
      const h1 = document.createElement('div');
      h1.className = 'cnSecTitle';
      const s1 = document.createElement('span');
      s1.textContent = '反向链接';
      const c1 = document.createElement('span');
      c1.textContent = String(backs.length);
      h1.append(s1, c1);
      drawerBody.append(h1);

      if (!backs.length) {
        const empty = document.createElement('div');
        empty.className = 'cnEmpty';
        empty.textContent = '暂无其他笔记链接到此篇';
        drawerBody.append(empty);
      } else {
        for (const hit of backs) {
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'cnLinkCard';
          const st = document.createElement('strong');
          st.textContent = hit.fromTitle;
          const p = document.createElement('p');
          p.textContent = hit.snippet;
          card.append(st, p);
          card.addEventListener('click', () => {
            const target = nodes.find(n => n.id === hit.fromId);
            if (target) void openNote(target, true, '', 'preview');
          });
          card.addEventListener('dblclick', () => {
            const target = nodes.find(n => n.id === hit.fromId);
            if (target) void openNote(target, true, '', 'pin');
          });
          linkCardMeta.set(card, { title: hit.fromTitle, noteId: hit.fromId, heading: '' });
          drawerBody.append(card);
        }
      }

      const h2 = document.createElement('div');
      h2.className = 'cnSecTitle';
      h2.style.marginTop = '8px';
      const s2 = document.createElement('span');
      s2.textContent = '本篇出链';
      const c2 = document.createElement('span');
      c2.textContent = String(entry.links.length);
      h2.append(s2, c2);
      drawerBody.append(h2);

      if (!entry.links.length) {
        const empty = document.createElement('div');
        empty.className = 'cnEmpty';
        empty.textContent = '暂无 [[双链]]';
        drawerBody.append(empty);
      } else {
        for (const lk of entry.links) {
          const targetId = vaultIndex.titleMap.get(lk.target.toLowerCase());
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'cnLinkCard';
          const st = document.createElement('strong');
          st.textContent = lk.target;
          const p = document.createElement('p');
          p.textContent = targetId ? '已关联笔记' : '未创建 · 点击新建';
          card.append(st, p);
          card.addEventListener('click', () => {
            if (targetId) {
              const targetNode = nodes.find(n => n.id === targetId);
              if (targetNode) void openNote(targetNode, true, lk.heading, 'preview');
            } else {
              void handleCreateNote(lk.target);
            }
          });
          linkCardMeta.set(card, { title: lk.target, noteId: targetId ?? null, heading: lk.heading });
          drawerBody.append(card);
        }
      }
      return;
    }

    renderAiPanel(entry);
  };

  const stopAi = () => {
    if (aiChunkRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(aiChunkRaf);
      aiChunkRaf = 0;
    }
    activeAiStream?.stop();
    activeAiStream = null;
    aiStreaming = false;
    if (aiProposal) aiProposal.title = `${aiProposal.title}（已停止）`;
    renderDrawer();
  };

  const runAiAction = (
    action: NotesAiAction,
    customPrompt = '',
    sensitiveMode: 'check' | 'redact' | 'raw' = 'check',
  ) => {
    const model = resolveSelectedModel();
    if (!model) {
      onToast?.('请先在设置中心配置 AI 模型', '笔记本');
      return;
    }
    const rawContent = activeNote ? textarea.value : '';
    const rawSelection = action === 'rewrite' && editorSel.text ? { ...editorSel } : null;
    if (sensitiveMode === 'check') {
      const scanSource = `${rawContent}\n${rawSelection?.text ?? ''}\n${customPrompt}`;
      const hits = detectSensitivePatterns(scanSource);
      if (hits.length) {
        pendingSensitiveAi = { action, customPrompt, hits };
        renderDrawer();
        return;
      }
    }
    pendingSensitiveAi = null;
    if (aiStreaming) stopAi();
    const currentId = activeNote?.id ?? null;
    const currentTitle = activeNote ? noteTitleFromName(activeNote.name) : '新笔记';
    const currentContent = sensitiveMode === 'redact' ? redactSensitivePatterns(rawContent) : rawContent;
    const selection = rawSelection
      ? {
          ...rawSelection,
          text: sensitiveMode === 'redact' ? redactSensitivePatterns(rawSelection.text) : rawSelection.text,
        }
      : null;
    const effectivePrompt = sensitiveMode === 'redact' ? redactSensitivePatterns(customPrompt) : customPrompt;
    const vaultContext = buildVaultAiContext(vaultIndex, currentId, contentsMap, includeNeighborNotes);
    if (sensitiveMode === 'redact') {
      for (const nb of vaultContext.neighborNotes) {
        if (nb.content) nb.content = redactSensitivePatterns(nb.content);
      }
    }

    const titleMap: Record<NotesAiAction, string> = {
      organize: '知识网络整理建议',
      tags: '智能标签推荐',
      rewrite: selection ? '选区润色建议' : '全文润色建议',
      draft: '续写起草建议',
      summary: '核心要点总结',
      custom: 'AI 生成提案',
    };

    aiProposalNoteId = currentId;
    aiProposal = {
      action,
      title: titleMap[action],
      text: '',
      streamText: '',
      suggestedTags: [],
      suggestedLinks: [],
      diffMode: action === 'organize' || action === 'rewrite',
      selection,
      newNoteTitle: action === 'custom' ? effectivePrompt.slice(0, 18) || 'AI 笔记' : `${currentTitle}-AI`,
    };
    if (action === 'custom') aiPromptDraft = '';
    aiStreaming = true;
    renderDrawer();

    const currentTags = currentId ? vaultIndex.byId.get(currentId)?.tags ?? [] : [];

    activeAiStream = startNotesAiStream({
      nativeWindows,
      model,
      request: {
        action,
        noteTitle: currentTitle,
        noteContent: currentContent,
        selection,
        customPrompt: effectivePrompt,
        vaultContext,
      },
      onChunk(fullText) {
        if (!aiProposal || disposed || aiProposalNoteId !== (activeNote?.id ?? null)) return;
        aiProposal.streamText = fullText;
        const flushChunk = () => {
          aiChunkRaf = 0;
          if (!aiProposal || disposed) return;
          const box = drawerBody.querySelector('.cnAiDiffBox');
          if (box) {
            box.textContent = aiProposal.streamText;
            box.scrollTop = box.scrollHeight;
          }
        };
        if (typeof requestAnimationFrame === 'function') {
          if (!aiChunkRaf) aiChunkRaf = requestAnimationFrame(flushChunk);
        } else {
          flushChunk();
        }
      },
      onDone(fullText) {
        if (aiChunkRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(aiChunkRaf);
          aiChunkRaf = 0;
        }
        if (disposed) return;
        activeAiStream = null;
        aiStreaming = false;
        if (!aiProposal || aiProposalNoteId !== (activeNote?.id ?? null)) {
          aiProposal = null;
          aiProposalNoteId = null;
          renderDrawer();
          return;
        }
        const cleaned = stripOuterMarkdownFence(fullText);
        aiProposal.text = cleaned;
        aiProposal.streamText = cleaned;
        const { suggestedTags, suggestedLinks } = extractAiSuggestions(
          cleaned,
          vaultIndex,
          currentTags,
          action === 'tags',
        );
        aiProposal.suggestedTags = action === 'organize' || action === 'tags' || action === 'custom' ? suggestedTags : [];
        aiProposal.suggestedLinks = suggestedLinks;
        renderDrawer();
      },
      onError(message) {
        if (aiChunkRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(aiChunkRaf);
          aiChunkRaf = 0;
        }
        if (disposed) return;
        activeAiStream = null;
        aiStreaming = false;
        aiProposal = null;
        aiProposalNoteId = null;
        renderDrawer();
        onToast?.(message, 'AI 笔记助手');
      },
    });
  };

  const renderAiPanel = (entry: ReturnType<VaultKnowledgeIndex['byId']['get']> | null) => {
    const models = availableModels();
    if (!models.length) {
      const empty = document.createElement('div');
      empty.className = 'cnEmpty';
      const p = document.createElement('div');
      p.textContent = '尚未配置 AI 模型';
      empty.append(p);
      if (onOpenAiSettings) {
        const goBtn = document.createElement('button');
        goBtn.type = 'button';
        goBtn.className = 'micro-btn accent';
        goBtn.style.marginTop = '10px';
        goBtn.textContent = '前往配置模型';
        goBtn.addEventListener('click', () => onOpenAiSettings());
        empty.append(goBtn);
      }
      drawerBody.append(empty);
      return;
    }

    const activeModel = resolveSelectedModel();
    const topRow = document.createElement('div');
    topRow.className = 'cnAiTopRow';

    const modelSel = document.createElement('select');
    modelSel.className = 'cnSelect';
    modelSel.title = '选择已配置的 AI 模型';
    modelSel.setAttribute('aria-label', '选择 AI 模型');
    for (const m of models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = modelDisplayName(m);
      if (activeModel?.id === m.id) opt.selected = true;
      modelSel.append(opt);
    }
    modelSel.addEventListener('change', () => {
      selectedModelId = modelSel.value;
      try {
        localStorage.setItem(AI_MODEL_PREF_KEY, selectedModelId);
      } catch {
        // Ignore storage error.
      }
    });

    const nbToggle = document.createElement('button');
    nbToggle.type = 'button';
    nbToggle.className = includeNeighborNotes ? 'cnAiToggle on' : 'cnAiToggle';
    nbToggle.textContent = '关联参考';
    nbToggle.title = '将双链关联的邻近笔记正文一并纳入参考';
    nbToggle.setAttribute('aria-pressed', String(includeNeighborNotes));
    nbToggle.addEventListener('click', () => {
      includeNeighborNotes = !includeNeighborNotes;
      renderDrawer();
    });
    topRow.append(modelSel, nbToggle);
    drawerBody.append(topRow);

    if (includeNeighborNotes && entry) {
      const nbPreview = buildVaultAiContext(vaultIndex, entry.id, contentsMap, false).neighborNotes;
      if (nbPreview.length) {
        const nbList = document.createElement('div');
        nbList.className = 'cnAiNeighborBar';
        nbList.textContent = `附带关联参考：${nbPreview.map(n => n.title).join('、')}`;
        drawerBody.append(nbList);
      }
    }

    if (pendingSensitiveAi) {
      const pending = pendingSensitiveAi;
      const warnBox = document.createElement('div');
      warnBox.className = 'cnAiSensitiveWarn';
      warnBox.setAttribute('role', 'alert');
      const warnMsg = document.createElement('div');
      warnMsg.textContent = `检测到疑似敏感凭据（${pending.hits.map(h => h.kind).join('、')}），是否脱敏后再发送？`;
      const warnActs = document.createElement('div');
      warnActs.className = 'cnAiSensitiveActs';
      const redactBtn = document.createElement('button');
      redactBtn.type = 'button';
      redactBtn.className = 'micro-btn accent';
      redactBtn.textContent = '脱敏后发送';
      redactBtn.addEventListener('click', () => runAiAction(pending.action, pending.customPrompt, 'redact'));
      const rawBtn = document.createElement('button');
      rawBtn.type = 'button';
      rawBtn.className = 'micro-btn';
      rawBtn.textContent = '按原文发送';
      rawBtn.addEventListener('click', () => runAiAction(pending.action, pending.customPrompt, 'raw'));
      const cancelWarnBtn = document.createElement('button');
      cancelWarnBtn.type = 'button';
      cancelWarnBtn.className = 'micro-btn';
      cancelWarnBtn.textContent = '取消';
      cancelWarnBtn.addEventListener('click', () => {
        pendingSensitiveAi = null;
        renderDrawer();
      });
      warnActs.append(redactBtn, rawBtn, cancelWarnBtn);
      warnBox.append(warnMsg, warnActs);
      drawerBody.append(warnBox);
    }

    const chips = document.createElement('div');
    chips.className = 'cnAiChips';
    const quickActions: [NotesAiAction, string, boolean][] = [
      ['organize', '整理并关联', true],
      ['tags', '添加标签', false],
      ['rewrite', editorSel.text ? '润色选区' : '润色精简', false],
      ['draft', '续写起草', false],
      ['summary', '总结要点', false],
    ];
    for (const [act, label, isPrimary] of quickActions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = isPrimary ? 'cnAiChip primary' : 'cnAiChip';
      b.dataset.aiAction = act;
      b.textContent = label;
      b.disabled = aiStreaming || !entry;
      b.addEventListener('click', () => runAiAction(act));
      chips.append(b);
    }
    const selBadge = document.createElement('span');
    selBadge.className = 'cnAiSelBadge';
    selBadge.hidden = !editorSel.text;
    selBadge.textContent = editorSel.text ? `已选 ${editorSel.text.length} 字` : '';
    chips.append(selBadge);
    drawerBody.append(chips);

    const compose = document.createElement('div');
    compose.className = 'cnAiCompose';
    const input = document.createElement('textarea');
    input.placeholder = entry ? '输入写作或修改指令，AI 将自动参考现有标签与双链…' : '输入主题起草一篇新笔记…';
    input.setAttribute('aria-label', entry ? 'AI 写作或修改指令' : '新笔记起草主题');
    input.value = aiPromptDraft;
    input.addEventListener('input', () => {
      aiPromptDraft = input.value;
    });
    input.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && input.value.trim() && !aiStreaming) {
        e.preventDefault();
        runAiAction('custom', input.value.trim());
      }
    });

    const foot = document.createElement('div');
    foot.className = 'cnAiComposeFoot';
    const stat = document.createElement('span');
    stat.className = 'cnAiStat';
    stat.textContent = `${vaultIndex.byId.size} 篇笔记 · ${vaultIndex.tagMap.size} 标签`;

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = aiStreaming ? 'micro-btn danger' : 'micro-btn accent';
    sendBtn.textContent = aiStreaming ? '停止' : '发送';
    sendBtn.addEventListener('click', () => {
      if (aiStreaming) {
        stopAi();
        return;
      }
      const q = input.value.trim();
      if (!q) return;
      runAiAction('custom', q);
    });
    foot.append(stat, sendBtn);
    compose.append(input, foot);
    drawerBody.append(compose);

    if (!aiProposal) return;

    const prop = aiProposal;
    const card = document.createElement('div');
    card.className = 'cnAiProposal';

    const head = document.createElement('div');
    head.className = 'cnAiPropHead';
    const titleWrap = document.createElement('span');
    titleWrap.className = 'cnAiPropTitleWrap';
    if (aiStreaming) {
      const spin = document.createElement('span');
      spin.innerHTML = SPINNER_SVG;
      titleWrap.append(spin);
    }
    const strong = document.createElement('strong');
    strong.textContent = prop.title;
    titleWrap.append(strong);
    head.append(titleWrap);

    if (!aiStreaming && entry && prop.action !== 'summary' && prop.action !== 'draft' && prop.action !== 'tags') {
      const diffBtn = document.createElement('button');
      diffBtn.type = 'button';
      diffBtn.className = 'micro-btn';
      diffBtn.textContent = prop.diffMode ? '查看成稿' : '差异对比';
      diffBtn.addEventListener('click', () => {
        prop.diffMode = !prop.diffMode;
        renderDrawer();
      });
      head.append(diffBtn);
    }
    card.append(head);

    if (prop.suggestedTags.length) {
      const tagsWrap = document.createElement('div');
      tagsWrap.className = 'cnAiPropTags';
      for (const st of prop.suggestedTags) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = `cnAiSugTag${st.checked ? ' checked' : ''}${st.isNew ? ' new-tag' : ''}`;
        pill.title = st.isNew ? '新建标签' : '复用已有标签';
        pill.setAttribute('aria-pressed', String(st.checked));
        pill.textContent = `${st.checked ? '✓ ' : ''}#${st.name}${st.isNew ? ' +' : ''}`;
        pill.addEventListener('click', () => {
          st.checked = !st.checked;
          if (prop.action === 'organize') {
            const nextTags = prop.suggestedTags.filter(t => t.checked).map(t => t.name);
            prop.text = setFrontmatterTags(prop.text, nextTags);
            prop.streamText = prop.text;
          }
          renderDrawer();
        });
        tagsWrap.append(pill);
      }
      card.append(tagsWrap);
    }

    if (prop.suggestedLinks.length) {
      const linksWrap = document.createElement('div');
      linksWrap.className = 'cnAiPropLinks';
      for (const lk of prop.suggestedLinks) {
        const sp = document.createElement('span');
        sp.className = 'cnAiSugLink';
        sp.textContent = `[[${lk}]]`;
        linksWrap.append(sp);
      }
      card.append(linksWrap);
    }

    const showDiffBox = aiStreaming || prop.action !== 'tags' || prop.suggestedTags.length === 0;
    if (showDiffBox) {
      const diffBox = document.createElement('div');
      diffBox.className = 'cnAiDiffBox';
      if (prop.diffMode && !aiStreaming && entry) {
        const base = prop.selection ? prop.selection.text : textarea.value;
        for (const line of buildLineDiff(base, prop.text)) {
          const span = document.createElement('span');
          span.className = `cnDiffLine ${line.type}`;
          span.textContent = line.text;
          diffBox.append(span);
        }
      } else {
        diffBox.textContent = prop.streamText || (aiStreaming ? '正在生成建议…' : '');
      }
      card.append(diffBox);
    }

    if (!aiStreaming) {
      const acts = document.createElement('div');
      acts.className = 'cnAiPropActs';

      const applyWithUndo = (nextText: string, label: string) => {
        if (!activeNote) return;
        aiUndoSnap = { noteId: activeNote.id, content: textarea.value, label };
        aiProposal = null;
        applyContentMutation(nextText, true);
        renderAll();
      };

      if (prop.action === 'tags' && entry) {
        const picked = prop.suggestedTags.filter(t => t.checked).map(t => t.name);
        const b1 = document.createElement('button');
        b1.type = 'button';
        b1.className = 'micro-btn accent';
        b1.disabled = picked.length === 0;
        b1.textContent = picked.length ? `写入勾选标签 (${picked.length})` : '写入勾选标签';
        b1.addEventListener('click', () => {
          const nextPicked = prop.suggestedTags.filter(t => t.checked).map(t => t.name);
          if (!nextPicked.length) return;
          applyWithUndo(setFrontmatterTags(textarea.value, [...entry.frontmatterTags, ...nextPicked]), '已添加 AI 推荐标签');
        });
        acts.append(b1);
      } else if (prop.action === 'organize' && entry) {
        const b1 = document.createElement('button');
        b1.type = 'button';
        b1.className = 'micro-btn accent';
        b1.textContent = '应用全部整理';
        b1.addEventListener('click', () => applyWithUndo(prop.text, '已应用 AI 结构整理、标签与双链'));
        const b2 = document.createElement('button');
        b2.type = 'button';
        b2.className = 'micro-btn';
        b2.textContent = '仅写入标签';
        b2.addEventListener('click', () => {
          const picked = prop.suggestedTags.filter(t => t.checked).map(t => t.name);
          applyWithUndo(setFrontmatterTags(textarea.value, [...entry.frontmatterTags, ...picked]), '已写入 AI 推荐标签');
        });
        acts.append(b1, b2);
      } else if (prop.selection && entry) {
        const b1 = document.createElement('button');
        b1.type = 'button';
        b1.className = 'micro-btn accent';
        b1.textContent = '替换选区';
        b1.addEventListener('click', () => {
          const cur = textarea.value;
          const next = cur.slice(0, prop.selection!.start) + prop.text + cur.slice(prop.selection!.end);
          applyWithUndo(next, '已替换选中段落');
        });
        const b2 = document.createElement('button');
        b2.type = 'button';
        b2.className = 'micro-btn';
        b2.textContent = '插在下方';
        b2.addEventListener('click', () => {
          const cur = textarea.value;
          const next = `${cur.slice(0, prop.selection!.end)}\n\n${prop.text}${cur.slice(prop.selection!.end)}`;
          applyWithUndo(next, '已在选区下方插入建议内容');
        });
        acts.append(b1, b2);
      } else if ((prop.action === 'draft' || prop.action === 'summary') && entry) {
        const b1 = document.createElement('button');
        b1.type = 'button';
        b1.className = 'micro-btn accent';
        b1.textContent = '追加到文末';
        b1.addEventListener('click', () => applyWithUndo(`${textarea.value.trimEnd()}\n\n${prop.text}\n`, '已追加 AI 生成内容'));
        const b2 = document.createElement('button');
        b2.type = 'button';
        b2.className = 'micro-btn';
        b2.textContent = '新建笔记';
        b2.addEventListener('click', () => {
          aiProposal = null;
          void handleCreateNote(prop.newNoteTitle, prop.text);
        });
        acts.append(b1, b2);
      } else if (entry) {
        const b1 = document.createElement('button');
        b1.type = 'button';
        b1.className = 'micro-btn accent';
        b1.textContent = '替换全文';
        b1.addEventListener('click', () => applyWithUndo(prop.text, '已应用 AI 修改'));
        const b2 = document.createElement('button');
        b2.type = 'button';
        b2.className = 'micro-btn';
        b2.textContent = '另存新笔记';
        b2.addEventListener('click', () => {
          aiProposal = null;
          void handleCreateNote(prop.newNoteTitle, prop.text);
        });
        acts.append(b1, b2);
      } else {
        const b1 = document.createElement('button');
        b1.type = 'button';
        b1.className = 'micro-btn accent';
        b1.textContent = '新建笔记';
        b1.addEventListener('click', () => {
          aiProposal = null;
          void handleCreateNote(prop.newNoteTitle, prop.text);
        });
        acts.append(b1);
      }

      const discard = document.createElement('button');
      discard.type = 'button';
      discard.className = 'micro-btn';
      discard.textContent = '放弃';
      discard.addEventListener('click', () => {
        aiProposal = null;
        renderDrawer();
      });
      acts.append(discard);
      card.append(acts);
    }

    drawerBody.append(card);
  };

  const renderAll = () => {
    rebuildIndex();
    renderRail();
    renderTabs();
    renderBarState();
    renderDocHead();
    if (viewMode !== 'edit') void renderPreview();
    if (drawerOpen) renderDrawer();
  };

  /* ---------------- Data / Persistence Operations ---------------- */
  const HYDRATE_CONCURRENCY = 3;
  const HYDRATE_BATCH_SIZE = 24;

  const needsVaultHydration = () =>
    railMode !== 'tree' || (drawerOpen && drawerTab !== 'outline');

  const clearHydrateYieldTimer = () => {
    if (hydrateYieldTimer !== null) {
      window.clearTimeout(hydrateYieldTimer);
      hydrateYieldTimer = null;
    }
  };

  const hydrateNativeCacheIndex = async () => {
    if (!nativeWindows) return;
    clearHydrateYieldTimer();
    const seq = ++hydrateSeq;

    const runNextBatch = async (): Promise<void> => {
      if (seq !== hydrateSeq || disposed || !needsVaultHydration()) return;
      const unread = nodes.filter(
        n => !n.isFolder && contentsMap[n.id] === undefined && !hydrateFailedIds.has(n.id),
      );
      if (!unread.length) return;
      // Prioritize local dirty/offline notes first (always cached locally, zero Drive download),
      // then hydrate remaining notes in responsive batches without silently truncating large vaults.
      unread.sort((a, b) => Number(a.syncState === 'synced') - Number(b.syncState === 'synced'));
      const batch = unread.slice(0, HYDRATE_BATCH_SIZE).map(n => n.id);
      let cursor = 0;
      const worker = async () => {
        while (cursor < batch.length) {
          if (seq !== hydrateSeq || disposed) return;
          const id = batch[cursor++];
          try {
            const doc = await invoke<CloudNoteDocument>('cloud_notes_read', { noteId: id });
            if (seq !== hydrateSeq || disposed) return;
            contentsMap[id] = doc.content;
          } catch {
            // Skip unread remote-only file until opened explicitly or list reloads.
            hydrateFailedIds.add(id);
          }
        }
      };
      const workers = Array.from({ length: Math.min(HYDRATE_CONCURRENCY, batch.length) }, () => worker());
      await Promise.all(workers);
      if (seq !== hydrateSeq || disposed) return;
      rebuildIndex();
      if (railMode !== 'tree') renderRail();
      if (drawerOpen) renderDrawer();

      const hasMore = nodes.some(
        n => !n.isFolder && contentsMap[n.id] === undefined && !hydrateFailedIds.has(n.id),
      );
      if (hasMore && needsVaultHydration()) {
        hydrateYieldTimer = window.setTimeout(() => {
          hydrateYieldTimer = null;
          void runNextBatch();
        }, 60);
      }
    };

    await runNextBatch();
  };

  const loadList = async (refreshRemote: boolean) => {
    hydrateFailedIds.clear();
    loadingTree = true;
    renderRail();
    try {
      if (nativeWindows) {
        const res = await invoke<CloudNotesTree>('cloud_notes_list', {
          refreshRemote: refreshRemote && isConnected(),
        });
        nodes = res.nodes;
      } else {
        const store = loadPreviewNotes();
        nodes = store.nodes;
        Object.assign(contentsMap, store.contents);
      }
      rebuildIndex();
      syncSelectionWithNodes();

      if (activeNote) {
        const fresh = nodes.find(n => n.id === activeNote?.id);
        if (fresh) {
          activeNote = fresh;
          renderAll();
          if (railMode !== 'tree' || (drawerOpen && drawerTab !== 'outline')) {
            void hydrateNativeCacheIndex();
          }
          return;
        }
      }

      const preferred =
        (savedUi.activeId && nodes.find(n => !n.isFolder && n.id === savedUi.activeId)) ||
        nodes.find(n => !n.isFolder);
      if (preferred) {
        const initMode: TabOpenMode = openTabs.includes(preferred.id) ? 'pin' : 'preview';
        await openNote(preferred, true, '', initMode);
      } else {
        activeNote = null;
        pendingSensitiveAi = null;
        renderAll();
      }
      if (railMode !== 'tree' || (drawerOpen && drawerTab !== 'outline')) {
        void hydrateNativeCacheIndex();
      }
    } catch (err) {
      onToast?.(String(err), '笔记本');
    } finally {
      loadingTree = false;
      renderRail();
    }
  };

  const pinTab = (id: string) => {
    if (previewTabId !== id) return;
    previewTabId = null;
    persistUi();
    renderTabs();
  };

  const flushPendingAutosave = async () => {
    if (autosaveTimer !== null) {
      window.clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }
    if (editSyncTimer !== null) {
      window.clearTimeout(editSyncTimer);
      editSyncTimer = null;
    }
    if (!pendingSave) return;
    const { node, content } = pendingSave;
    pendingSave = null;
    await saveLocalDraft(node, content);
  };

  const openNote = async (
    node: CloudNoteNode,
    pushHist = true,
    scrollHeading = '',
    mode: TabOpenMode = 'pin',
  ) => {
    const seq = ++openSeq;
    const prevNoteId = activeNote?.id ?? null;
    if (prevNoteId && prevNoteId !== node.id) {
      await flushPendingAutosave();
      if (seq !== openSeq || disposed) return;
    }
    const needsRemoteWait = nativeWindows && contentsMap[node.id] === undefined;
    if (needsRemoteWait) {
      openingNote = true;
      renderBarState();
    }
    try {
      let content = '';
      let nextNode: CloudNoteNode = node;
      let nextConflictRemote: string | null = null;
      if (nativeWindows) {
        const doc = await invoke<CloudNoteDocument>('cloud_notes_read', { noteId: node.id });
        nextNode = doc.node;
        content = doc.content;
        nextConflictRemote = doc.remoteConflictContent;
      } else {
        const store = loadPreviewNotes();
        nextNode = store.nodes.find(n => n.id === node.id) ?? node;
        content = store.contents[node.id] ?? '';
      }
      if (seq !== openSeq || disposed) return;
      activeNote = nextNode;
      activeConflictRemote = nextConflictRemote;
      contentsMap[activeNote.id] = content;
      setSelectedNode(activeNote.id);
      const nextTabState = resolveTabOpen({ openTabs, previewTabId }, activeNote.id, mode);
      openTabs = nextTabState.openTabs;
      previewTabId = nextTabState.previewTabId;
      if (pushHist && history[histIdx] !== activeNote.id) {
        history = history.slice(0, histIdx + 1);
        history.push(activeNote.id);
        histIdx = history.length - 1;
      }
      textarea.value = content;
      titleInput.value = noteTitleFromName(activeNote.name);
      conflictDiffOpen = false;
      editorSel = { start: 0, end: 0, text: '' };
      if (prevNoteId !== activeNote.id) {
        if (aiStreaming && aiProposalNoteId !== activeNote.id) {
          activeAiStream?.stop();
          activeAiStream = null;
          aiStreaming = false;
        }
        aiProposal = null;
        aiProposalNoteId = null;
        pendingSensitiveAi = null;
        preview.scrollTop = 0;
        textarea.scrollTop = 0;
      }
      persistUi();
      renderAll();

      if (scrollHeading && viewMode !== 'edit') {
        await renderPreview();
        if (seq !== openSeq || disposed) return;
        const hs = preview.querySelectorAll('h1,h2,h3,h4,h5,h6');
        for (const h of hs) {
          if (h.textContent?.trim().toLowerCase() === scrollHeading.toLowerCase()) {
            h.scrollIntoView({ behavior: 'smooth', block: 'start' });
            break;
          }
        }
      }
    } catch (err) {
      if (seq === openSeq && !disposed) {
        onToast?.(String(err), '笔记本');
      }
    } finally {
      if (seq === openSeq && openingNote) {
        openingNote = false;
        renderBarState();
      }
    }
  };

  const patchRailSyncDot = (node: CloudNoteNode) => {
    if (railMode !== 'tree') return false;
    const rows = railBody.querySelectorAll<HTMLElement>('.cnTreeRow[data-node-id]');
    for (const row of rows) {
      if (row.dataset.nodeId !== node.id) continue;
      const main = row.querySelector<HTMLElement>('.cnTreeMain');
      if (!main) return false;
      const existing = main.querySelector<HTMLElement>('.cnDot');
      if (node.syncState === 'synced') {
        existing?.remove();
      } else if (existing) {
        existing.className = `cnDot ${syncDotClass(node.syncState)}`;
      } else {
        const dot = document.createElement('i');
        dot.className = `cnDot ${syncDotClass(node.syncState)}`;
        main.append(dot);
      }
      return true;
    }
    return false;
  };

  const saveLocalDraft = async (targetNode = activeNote, contentOverride?: string) => {
    if (!targetNode) return;
    const content = contentOverride ?? textarea.value;
    const name = targetNode.name;
    const existingBefore = nodes.find(n => n.id === targetNode.id);
    const prevName = existingBefore?.name ?? targetNode.name;
    const prevParentId = existingBefore?.parentId ?? targetNode.parentId;
    const prevSyncState = existingBefore?.syncState ?? targetNode.syncState;
    const existedBefore = Boolean(existingBefore);
    contentsMap[targetNode.id] = content;
    let savedNode: CloudNoteNode | null = null;
    try {
      if (nativeWindows) {
        const updated = await invoke<CloudNoteNode>('cloud_notes_save_local', {
          noteId: targetNode.id,
          name,
          parentId: targetNode.parentId,
          content,
        });
        savedNode = updated;
        if (activeNote?.id === updated.id) activeNote = updated;
        const idx = nodes.findIndex(n => n.id === updated.id);
        if (idx >= 0) nodes[idx] = updated;
        else nodes.push(updated);
      } else {
        const store = loadPreviewNotes();
        const target = store.nodes.find(n => n.id === targetNode.id);
        if (target) {
          target.name = name;
          target.size = content.length;
          target.localUpdatedAt = Math.floor(Date.now() / 1000);
          target.syncState = target.remoteId ? (target.syncState === 'conflict' ? 'conflict' : 'dirty') : 'offline_draft';
          savedNode = target;
        }
        store.contents[targetNode.id] = content;
        savePreviewNotes(store);
        nodes = store.nodes;
        if (activeNote?.id === targetNode.id && target) activeNote = target;
      }
      if (disposed) return;
      rebuildIndex();
      const metaChanged =
        !existedBefore
        || !savedNode
        || savedNode.name !== prevName
        || savedNode.parentId !== prevParentId;
      const syncStateChanged = !savedNode || savedNode.syncState !== prevSyncState;
      if (metaChanged || syncStateChanged) {
        renderTabs();
      }
      renderBarState();
      if (metaChanged || railMode !== 'tree') {
        renderRail();
      } else if (savedNode) {
        if (!patchRailSyncDot(savedNode)) renderRail();
      }
      if (drawerOpen && drawerTab !== 'ai') renderDrawer();
    } catch (err) {
      if (!disposed) onToast?.(String(err), '笔记本');
    }
  };

  let suppressTextareaInputSync = false;

  const syncAfterContentChange = (saveNow = false) => {
    if (!activeNote) return;
    if (previewTabId === activeNote.id) previewTabId = null;
    const nextContent = textarea.value;
    contentsMap[activeNote.id] = nextContent;
    const prevSyncState = activeNote.syncState;
    if (activeNote.syncState === 'synced') activeNote.syncState = 'dirty';
    rebuildIndex();
    renderDocHead();
    renderTabs();
    renderBarState();
    if (prevSyncState !== activeNote.syncState) {
      patchRailSyncDot(activeNote);
    }
    if (viewMode !== 'edit') void renderPreview();
    if (drawerOpen && drawerTab !== 'ai') renderDrawer();
    if (saveNow) {
      if (autosaveTimer !== null) {
        window.clearTimeout(autosaveTimer);
        autosaveTimer = null;
      }
      if (editSyncTimer !== null) {
        window.clearTimeout(editSyncTimer);
        editSyncTimer = null;
      }
      pendingSave = null;
      void saveLocalDraft(activeNote, nextContent);
    } else {
      scheduleAutosave();
    }
  };

  const replaceTextareaRange = (
    start: number,
    end: number,
    replacement: string,
    selStart: number,
    selEnd = selStart,
    saveNow = false,
  ) => {
    if (!activeNote) return;
    const expected = textarea.value.slice(0, start) + replacement + textarea.value.slice(end);
    textarea.focus();
    suppressTextareaInputSync = true;
    try {
      if (typeof textarea.setSelectionRange === 'function') {
        textarea.setSelectionRange(start, end);
        let applied = false;
        if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
          try {
            applied = Boolean(document.execCommand('insertText', false, replacement));
          } catch {
            applied = false;
          }
        }
        if (!applied || textarea.value !== expected) {
          if (typeof textarea.setRangeText === 'function') {
            textarea.setRangeText(replacement, start, end, 'end');
          } else {
            textarea.value = expected;
          }
        }
        textarea.setSelectionRange(selStart, selEnd);
      } else {
        textarea.value = expected;
      }
    } finally {
      suppressTextareaInputSync = false;
    }
    syncAfterContentChange(saveNow);
  };

  const applyContentMutation = (nextContent: string, saveNow = false) => {
    if (!activeNote) return;
    textarea.value = nextContent;
    syncAfterContentChange(saveNow);
  };

  const handleSync = async (strategy?: 'overwrite_remote' | 'use_remote' | 'save_copy') => {
    if (syncing) return;
    if (!isConnected()) {
      onToast?.('尚未连接 Google Drive，草稿已本地保存', '笔记本');
      return;
    }
    syncing = true;
    syncingStrategy = strategy ?? null;
    renderBarState();
    try {
      if (strategy === 'use_remote') {
        if (autosaveTimer !== null) {
          window.clearTimeout(autosaveTimer);
          autosaveTimer = null;
        }
        pendingSave = null;
      } else {
        await flushPendingAutosave();
      }
      if (strategy && activeNote) {
        if (nativeWindows) {
          const doc = await invoke<CloudNoteDocument>('cloud_notes_sync', {
            noteId: activeNote.id,
            strategy,
          });
          activeNote = doc.node;
          activeConflictRemote = doc.remoteConflictContent;
          contentsMap[doc.node.id] = doc.content;
          textarea.value = doc.content;
          titleInput.value = noteTitleFromName(doc.node.name);
          const idx = nodes.findIndex(n => n.id === doc.node.id);
          if (idx >= 0) nodes[idx] = doc.node;
          else nodes.push(doc.node);
          conflictDiffOpen = false;
          onToast?.(`已处理冲突并同步「${noteTitleFromName(doc.node.name)}」`, '笔记本');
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
          conflictDiffOpen = false;
          onToast?.(`已同步「${noteTitleFromName(activeNote.name)}」`, '笔记本');
        }
        return;
      }

      if (activeNote) await saveLocalDraft();
      const toSync = nodes.filter(n => !n.isFolder && (n.syncState === 'dirty' || n.syncState === 'offline_draft'));
      const targets = toSync.length ? toSync : activeNote ? [activeNote] : [];
      if (!targets.length) {
        onToast?.('全部笔记已是最新状态', '笔记本');
        return;
      }

      let syncedCount = 0;
      let conflictFound = false;
      for (const item of targets) {
        if (nativeWindows) {
          const doc = await invoke<CloudNoteDocument>('cloud_notes_sync', {
            noteId: item.id,
            strategy: null,
          });
          contentsMap[doc.node.id] = doc.content;
          const idx = nodes.findIndex(n => n.id === doc.node.id);
          if (idx >= 0) nodes[idx] = doc.node;
          else nodes.push(doc.node);
          if (activeNote?.id === doc.node.id) {
            activeNote = doc.node;
            activeConflictRemote = doc.remoteConflictContent;
            textarea.value = doc.content;
            titleInput.value = noteTitleFromName(doc.node.name);
          }
          if (doc.node.syncState === 'conflict') conflictFound = true;
          else syncedCount++;
        } else {
          const store = loadPreviewNotes();
          const target = store.nodes.find(n => n.id === item.id);
          if (target) {
            target.remoteId = target.remoteId ?? target.id;
            target.syncState = 'synced';
            target.remoteModifiedTime = new Date().toISOString();
            savePreviewNotes(store);
            nodes = store.nodes;
            if (activeNote?.id === target.id) activeNote = target;
            syncedCount++;
          }
        }
      }
      onToast?.(
        conflictFound
          ? '存在版本冲突，请展开差异对比后选择处理方式'
          : `已同步 ${syncedCount} 篇笔记`,
        '笔记本',
      );
    } catch (err) {
      onToast?.(String(err), '笔记本');
    } finally {
      syncing = false;
      syncingStrategy = null;
      renderAll();
    }
  };

  const handleRenameNode = async (node: CloudNoteNode, rawNewName: string) => {
    const trimmed = sanitizeNoteSegment(rawNewName);
    if (!trimmed) {
      onToast?.('名称包含无效字符或为空', '笔记本');
      if (activeNote?.id === node.id) titleInput.value = noteTitleFromName(node.name);
      return;
    }
    const oldTitle = noteTitleFromName(node.name);
    const nextFileName = node.isFolder
      ? trimmed
      : trimmed.toLowerCase().endsWith('.md')
        ? trimmed
        : `${trimmed}.md`;
    if (nextFileName === node.name) return;

    busyNodeId = node.id;
    busyNodeAction = 'rename';
    renderRail();
    try {
      if (nativeWindows) {
        const updated = await invoke<CloudNoteNode>('cloud_notes_rename', {
          itemId: node.id,
          newName: nextFileName,
        });
        const idx = nodes.findIndex(n => n.id === updated.id);
        if (idx >= 0) nodes[idx] = updated;
        if (activeNote?.id === updated.id) activeNote = updated;
      } else {
        const store = loadPreviewNotes();
        const target = store.nodes.find(n => n.id === node.id);
        if (target) {
          target.name = nextFileName;
          target.localUpdatedAt = Math.floor(Date.now() / 1000);
        }
        savePreviewNotes(store);
        nodes = store.nodes;
        if (activeNote?.id === node.id && target) activeNote = target;
      }

      // Automatically update [[wikilinks]] across cached notes when renaming a note.
      if (!node.isFolder) {
        const newTitle = noteTitleFromName(nextFileName);
        for (const other of nodes) {
          if (other.isFolder || other.id === node.id) continue;
          const prevText = contentsMap[other.id];
          if (!prevText) continue;
          const rewritten = rewriteWikilinksOnRename(prevText, oldTitle, newTitle);
          if (rewritten !== prevText) {
            await saveLocalDraft(other, rewritten);
          }
        }
      }
      onToast?.(`已重命名为「${noteTitleFromName(nextFileName)}」`, '笔记本');
    } catch (err) {
      onToast?.(String(err), '笔记本');
    } finally {
      busyNodeId = null;
      busyNodeAction = null;
      renderAll();
    }
  };

  const handleMoveNode = async (node: CloudNoteNode, targetParentId: string | null) => {
    if (node.parentId === targetParentId) return;
    busyNodeId = node.id;
    busyNodeAction = 'move';
    renderRail();
    try {
      if (nativeWindows) {
        const updated = await invoke<CloudNoteNode>('cloud_notes_move', {
          itemId: node.id,
          targetParentId,
        });
        const idx = nodes.findIndex(n => n.id === updated.id);
        if (idx >= 0) nodes[idx] = updated;
        if (activeNote?.id === updated.id) activeNote = updated;
      } else {
        const store = loadPreviewNotes();
        const target = store.nodes.find(n => n.id === node.id);
        if (target) {
          target.parentId = targetParentId;
          target.localUpdatedAt = Math.floor(Date.now() / 1000);
          if (target.syncState === 'synced') target.syncState = 'dirty';
        }
        savePreviewNotes(store);
        nodes = store.nodes;
        if (activeNote?.id === node.id && target) activeNote = target;
      }
      onToast?.('已移动笔记位置', '笔记本');
    } catch (err) {
      onToast?.(String(err), '笔记本');
    } finally {
      busyNodeId = null;
      busyNodeAction = null;
      syncSelectionWithNodes();
      renderAll();
    }
  };

  const handleCreateNote = async (name: string, initialContent?: string) => {
    const clean = sanitizeNoteSegment(name.trim().replace(/\.md$/i, ''));
    if (!clean) {
      onToast?.('请输入有效的笔记名称', '笔记本');
      return;
    }
    const initial = initialContent ?? `---\ntags: []\n---\n\n`;
    const targetParentId = resolveSelectedTargetFolder(nodes, selectedNodeId);
    try {
      if (nativeWindows) {
        const created = await invoke<CloudNoteNode>('cloud_notes_save_local', {
          noteId: null,
          name: clean,
          parentId: targetParentId,
          content: initial,
        });
        nodes.push(created);
        contentsMap[created.id] = initial;
        if (targetParentId) {
          collapsedDirs.delete(targetParentId);
          persistUi();
        }
        await openNote(created);
      } else {
        const store = loadPreviewNotes();
        const id = `pn-${Date.now()}-${Math.random().toString(16).slice(2, 5)}`;
        const created: CloudNoteNode = {
          id,
          remoteId: null,
          name: `${clean}.md`,
          parentId: targetParentId,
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
        contentsMap[id] = initial;
        if (targetParentId) {
          collapsedDirs.delete(targetParentId);
          persistUi();
        }
        await openNote(created);
      }
      if (!initialContent && viewMode === 'preview') setViewMode('edit');
    } catch (err) {
      onToast?.(String(err), '笔记本');
    }
  };

  const handleCreateFolder = async (name: string) => {
    const clean = sanitizeNoteSegment(name);
    if (!clean || creatingFolder) {
      if (!clean) onToast?.('请输入有效的目录名称', '笔记本');
      return;
    }
    creatingFolder = true;
    renderRailBusyChrome();
    const targetParentId = resolveSelectedTargetFolder(nodes, selectedNodeId);
    try {
      let createdDirId: string | null = null;
      if (nativeWindows) {
        const dir = await invoke<CloudNoteNode>('cloud_notes_create_folder', {
          parentId: targetParentId,
          name: clean,
        });
        nodes.push(dir);
        createdDirId = dir.id;
      } else {
        const store = loadPreviewNotes();
        const id = `pn-dir-${Date.now()}`;
        store.nodes.push({
          id,
          remoteId: isConnected() ? id : null,
          name: clean,
          parentId: targetParentId,
          isFolder: true,
          syncState: isConnected() ? 'synced' : 'offline_draft',
          remoteModifiedTime: isConnected() ? new Date().toISOString() : null,
          localUpdatedAt: Math.floor(Date.now() / 1000),
          size: 0,
        });
        savePreviewNotes(store);
        nodes = store.nodes;
        createdDirId = id;
      }
      if (targetParentId) {
        collapsedDirs.delete(targetParentId);
        persistUi();
      }
      if (createdDirId) setSelectedNode(createdDirId);
    } catch (err) {
      onToast?.(String(err), '笔记本');
    } finally {
      creatingFolder = false;
      renderRail();
    }
  };

  const handleUploadMd = async () => {
    if (uploadingLabel) return;
    if (!nativeWindows) {
      previewMdInput.click();
      return;
    }
    const targetParentId = resolveSelectedTargetFolder(nodes, selectedNodeId);
    uploadingLabel = '正在上传文档…';
    renderRailBusyChrome();
    try {
      const uploaded = await invoke<CloudNoteNode[]>('cloud_notes_upload_md_files', {
        parentId: targetParentId,
      });
      if (!uploaded.length) return;
      for (const node of uploaded) {
        const idx = nodes.findIndex(n => n.id === node.id);
        if (idx >= 0) nodes[idx] = node;
        else nodes.push(node);
      }
      if (targetParentId) {
        collapsedDirs.delete(targetParentId);
        persistUi();
      }
      await openNote(uploaded[0]);
      onToast?.(`已导入 ${uploaded.length} 篇 Markdown 笔记`, '笔记本');
    } catch (err) {
      onToast?.(String(err), '笔记本');
    } finally {
      uploadingLabel = null;
      renderRailBusyChrome();
    }
  };

  const handleUploadFolder = async () => {
    if (uploadingLabel) return;
    if (!nativeWindows) {
      previewFolderInput.click();
      return;
    }
    const targetParentId = resolveSelectedTargetFolder(nodes, selectedNodeId);
    uploadingLabel = '正在上传文件夹…';
    renderRailBusyChrome();
    try {
      const uploaded = await invoke<CloudNoteNode[]>('cloud_notes_upload_folder', {
        parentId: targetParentId,
      });
      if (!uploaded.length) return;
      for (const node of uploaded) {
        const idx = nodes.findIndex(n => n.id === node.id);
        if (idx >= 0) nodes[idx] = node;
        else nodes.push(node);
      }
      const folders = uploaded.filter(n => n.isFolder);
      const notes = uploaded.filter(n => !n.isFolder);
      if (targetParentId) collapsedDirs.delete(targetParentId);
      if (folders[0]) collapsedDirs.delete(folders[0].id);
      if (targetParentId || folders[0]) persistUi();
      if (notes[0]) {
        await openNote(notes[0]);
      } else {
        if (folders[0]) setSelectedNode(folders[0].id);
        renderAll();
      }
      void hydrateNativeCacheIndex();
      const rootName = folders[0]?.name ?? '文件夹';
      onToast?.(
        notes.length
          ? `已导入「${rootName}」（${folders.length} 个目录，${notes.length} 篇笔记）`
          : `已导入空目录「${rootName}」`,
        '笔记本',
      );
    } catch (err) {
      onToast?.(String(err), '笔记本');
    } finally {
      uploadingLabel = null;
      renderRailBusyChrome();
    }
  };

  const handleImportFolderFiles = async (files: FileList) => {
    const all = Array.from(files);
    if (!all.length || uploadingLabel) return;
    const targetParentId = resolveSelectedTargetFolder(nodes, selectedNodeId);
    uploadingLabel = '正在上传文件夹…';
    renderRailBusyChrome();
    try {
      const store = loadPreviewNotes();
      const now = Math.floor(Date.now() / 1000);
      const connected = isConnected();
      const dirMap = new Map<string, string>();
      let folderCount = 0;
      let noteCount = 0;
      let totalBytes = 0;
      let skippedCount = 0;
      let firstNote: CloudNoteNode | null = null;
      let rootFolderName = '';
      let rootFolderId: string | null = null;

      const ensureFolder = (segments: string[]): string | null => {
        let parentId = targetParentId;
        let pathKey = '';
        for (const rawSeg of segments) {
          if (!rawSeg || rawSeg.startsWith('.') || rawSeg.toLowerCase() === 'node_modules') return null;
          const seg = sanitizeNoteSegment(rawSeg);
          if (!seg) return null;
          pathKey = pathKey ? `${pathKey}/${seg}` : seg;
          const existing = dirMap.get(pathKey);
          if (existing) {
            parentId = existing;
            continue;
          }
          if (folderCount + noteCount >= MAX_IMPORT_FOLDER_NODES) return null;
          const id = `pn-dir-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
          store.nodes.push({
            id,
            remoteId: connected ? id : null,
            name: seg,
            parentId,
            isFolder: true,
            syncState: connected ? 'synced' : 'offline_draft',
            remoteModifiedTime: connected ? new Date().toISOString() : null,
            localUpdatedAt: now,
            size: 0,
          });
          dirMap.set(pathKey, id);
          folderCount++;
          if (!rootFolderName) {
            rootFolderName = seg;
            rootFolderId = id;
          }
          parentId = id;
        }
        return parentId;
      };

      for (const file of all) {
        if (folderCount + noteCount >= MAX_IMPORT_FOLDER_NODES) {
          skippedCount++;
          continue;
        }
        const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        const parts = rel.split('/').filter(Boolean);
        if (parts.length < 2) continue;
        const dirSegs = parts.slice(0, -1);
        const fileName = parts[parts.length - 1];
        if (dirSegs.some(s => s.startsWith('.') || s.toLowerCase() === 'node_modules')) continue;
        const parentId = ensureFolder(dirSegs);
        if (!parentId && dirSegs.length) {
          skippedCount++;
          continue;
        }
        if (!/\.(md|markdown)$/i.test(fileName)) continue;
        if (file.size > MAX_IMPORT_FILE_BYTES || totalBytes + file.size > MAX_IMPORT_TOTAL_BYTES) {
          skippedCount++;
          continue;
        }
        const stem = sanitizeNoteSegment(fileName.replace(/\.(md|markdown)$/i, ''));
        if (!stem) {
          skippedCount++;
          continue;
        }

        const content = await file.text();
        if (content.length > MAX_IMPORT_FILE_BYTES || totalBytes + content.length > MAX_IMPORT_TOTAL_BYTES) {
          skippedCount++;
          continue;
        }
        totalBytes += content.length;
        const safeName = `${stem}.md`;
        const id = `pn-up-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
        const node: CloudNoteNode = {
          id,
          remoteId: connected ? id : null,
          name: safeName,
          parentId,
          isFolder: false,
          syncState: connected ? 'synced' : 'offline_draft',
          remoteModifiedTime: connected ? new Date().toISOString() : null,
          localUpdatedAt: now,
          size: content.length,
        };
        store.nodes.push(node);
        store.contents[id] = content;
        contentsMap[id] = content;
        noteCount++;
        firstNote ??= node;
      }

      if (!folderCount && !noteCount) {
        onToast?.(skippedCount ? '导入文件超出大小或命名限制' : '所选文件夹中未找到可导入的内容', '笔记本');
        return;
      }
      savePreviewNotes(store);
      nodes = store.nodes;
      if (targetParentId) collapsedDirs.delete(targetParentId);
      if (rootFolderId) collapsedDirs.delete(rootFolderId);
      if (targetParentId || rootFolderId) persistUi();
      if (firstNote) await openNote(firstNote);
      else {
        if (rootFolderId) setSelectedNode(rootFolderId);
        renderAll();
      }
      const skipSuffix = skippedCount ? `（已跳过 ${skippedCount} 个超限或非法项）` : '';
      onToast?.(
        noteCount
          ? `已导入「${rootFolderName || '文件夹'}」（${folderCount} 个目录，${noteCount} 篇笔记）${skipSuffix}`
          : `已导入空目录「${rootFolderName || '文件夹'}」${skipSuffix}`,
        '笔记本',
      );
    } finally {
      uploadingLabel = null;
      renderRailBusyChrome();
    }
  };

  const handleImportFiles = async (files: FileList) => {
    const list = Array.from(files).filter(f => /\.(md|markdown)$/i.test(f.name) || f.type === 'text/markdown');
    if (!list.length || uploadingLabel) return;
    if (list.length > MAX_IMPORT_FILES) {
      onToast?.(`单次最多导入 ${MAX_IMPORT_FILES} 篇 Markdown 笔记`, '笔记本');
      return;
    }
    const targetParentId = resolveSelectedTargetFolder(nodes, selectedNodeId);
    uploadingLabel = '正在导入笔记…';
    renderRailBusyChrome();
    try {
      let first: CloudNoteNode | null = null;
      let importedCount = 0;
      let skippedCount = 0;
      let totalBytes = 0;
      for (const file of list) {
        if (file.size > MAX_IMPORT_FILE_BYTES || totalBytes + file.size > MAX_IMPORT_TOTAL_BYTES) {
          skippedCount++;
          continue;
        }
        const stem = sanitizeNoteSegment(file.name.replace(/\.(md|markdown)$/i, ''));
        if (!stem) {
          skippedCount++;
          continue;
        }
        const safeName = `${stem}.md`;
        const content = await file.text();
        if (content.length > MAX_IMPORT_FILE_BYTES || totalBytes + content.length > MAX_IMPORT_TOTAL_BYTES) {
          skippedCount++;
          continue;
        }
        totalBytes += content.length;
        if (nativeWindows) {
          const created = await invoke<CloudNoteNode>('cloud_notes_save_local', {
            noteId: null,
            name: safeName,
            parentId: targetParentId,
            content,
          });
          nodes.push(created);
          contentsMap[created.id] = content;
          first ??= created;
        } else {
          const store = loadPreviewNotes();
          const id = `pn-up-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
          const node: CloudNoteNode = {
            id,
            remoteId: isConnected() ? id : null,
            name: safeName,
            parentId: targetParentId,
            isFolder: false,
            syncState: isConnected() ? 'synced' : 'offline_draft',
            remoteModifiedTime: isConnected() ? new Date().toISOString() : null,
            localUpdatedAt: Math.floor(Date.now() / 1000),
            size: content.length,
          };
          store.nodes.push(node);
          store.contents[id] = content;
          savePreviewNotes(store);
          nodes = store.nodes;
          contentsMap[id] = content;
          first ??= node;
        }
        importedCount++;
      }
      if (targetParentId) {
        collapsedDirs.delete(targetParentId);
        persistUi();
      }
      if (first) await openNote(first);
      if (importedCount) {
        const skipNote = skippedCount ? `（已跳过 ${skippedCount} 个超限或非法文件）` : '';
        onToast?.(`已导入 ${importedCount} 篇 Markdown 笔记${skipNote}`, '笔记本');
      } else {
        onToast?.('所选文件超出单篇 2 MB / 总量 32 MB 限制或文件名非法', '笔记本');
      }
    } finally {
      uploadingLabel = null;
      renderRailBusyChrome();
    }
  };

  const handleTrash = async (node: CloudNoteNode) => {
    if (busyNodeId) return;
    busyNodeId = node.id;
    busyNodeAction = 'trash';
    renderRail();
    try {
      const idsToRemove = new Set<string>([node.id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const n of nodes) {
          if (n.parentId && idsToRemove.has(n.parentId) && !idsToRemove.has(n.id)) {
            idsToRemove.add(n.id);
            grew = true;
          }
        }
      }

      if (nativeWindows) {
        await invoke('cloud_notes_trash', { itemId: node.id });
        nodes = nodes.filter(n => !idsToRemove.has(n.id));
      } else {
        const store = loadPreviewNotes();
        store.nodes = store.nodes.filter(n => !idsToRemove.has(n.id));
        for (const id of idsToRemove) delete store.contents[id];
        savePreviewNotes(store);
        nodes = store.nodes;
      }
      for (const id of idsToRemove) delete contentsMap[id];
      openTabs = openTabs.filter(id => !idsToRemove.has(id));
      if (previewTabId && idsToRemove.has(previewTabId)) previewTabId = null;
      if (selectedNodeId && idsToRemove.has(selectedNodeId)) setSelectedNode(null);
      else syncSelectionWithNodes();
      busyNodeId = null;
      busyNodeAction = null;
      if (activeNote && idsToRemove.has(activeNote.id)) {
        const nextId = openTabs[openTabs.length - 1] ?? nodes.find(n => !n.isFolder)?.id ?? null;
        const nextNode = nextId ? nodes.find(n => n.id === nextId) : null;
        if (nextNode) {
          await openNote(nextNode, false, '', 'preview');
        } else {
          activeNote = null;
          activeConflictRemote = null;
          pendingSensitiveAi = null;
          renderAll();
        }
      } else {
        renderAll();
      }
      onToast?.(`已移入回收站「${noteTitleFromName(node.name)}」`, '笔记本');
    } catch (err) {
      busyNodeId = null;
      busyNodeAction = null;
      renderRail();
      onToast?.(String(err), '笔记本');
    }
  };

  /* ---------------- Route A Editor Enhancements & Autocomplete ---------------- */
  const hideAutocomplete = () => {
    acState = null;
    acPop.hidden = true;
    acPop.innerHTML = '';
  };

  const applyAutocomplete = (idx: number) => {
    if (!acState) return;
    const item = acState.items[idx];
    if (!item) return;
    const val = textarea.value;
    const start = acState.start;
    const end = textarea.selectionStart;
    const skipClose = acState.type === 'link' && val.slice(end, end + 2) === ']]' ? 2 : 0;
    const caret = start + item.insert.length;
    hideAutocomplete();
    replaceTextareaRange(start, end + skipClose, item.insert, caret, caret, false);
  };

  const renderAutocomplete = () => {
    if (!acState) return;
    acPop.hidden = false;
    acPop.innerHTML = '';
    acState.items.forEach((item, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = i === acState!.index ? 'cnAcItem active' : 'cnAcItem';
      const lbl = document.createElement('span');
      lbl.textContent = item.label;
      const meta = document.createElement('small');
      meta.textContent = item.meta;
      btn.append(lbl, meta);
      btn.addEventListener('mousedown', e => {
        e.preventDefault();
        applyAutocomplete(i);
      });
      acPop.append(btn);
    });
    const activeItem = acPop.querySelector<HTMLElement>('.cnAcItem.active');
    if (activeItem && typeof activeItem.scrollIntoView === 'function') {
      activeItem.scrollIntoView({ block: 'nearest' });
    }
  };

  const updateAutocomplete = () => {
    const pos = textarea.selectionStart;
    const sliceStart = Math.max(0, pos - 200);
    const before = textarea.value.slice(sliceStart, pos);
    const wikiM = before.match(/\[\[([^\]\n]*)$/);
    const tagM = !wikiM ? before.match(/(?:^|[\s(（【\[])#([\p{L}\p{N}_/-]*)$/u) : null;

    if (wikiM) {
      const q = wikiM[1].toLowerCase();
      const items = [...vaultIndex.byId.values()]
        .filter(e => e.id !== activeNote?.id && (!q || e.title.toLowerCase().includes(q)))
        .slice(0, 8)
        .map(e => ({ label: e.title, insert: `${e.title}]]`, meta: e.tags[0] ? `#${e.tags[0]}` : '' }));
      if (!items.length) {
        hideAutocomplete();
        return;
      }
      acState = { type: 'link', start: pos - wikiM[1].length, items, index: 0 };
      renderAutocomplete();
      return;
    }

    if (tagM) {
      const q = tagM[1].toLowerCase();
      const items = [...vaultIndex.tagMap.entries()]
        .filter(([t]) => !q || t.toLowerCase().includes(q))
        .slice(0, 8)
        .map(([t, set]) => ({ label: `#${t}`, insert: `${t} `, meta: String(set.size) }));
      if (!items.length) {
        hideAutocomplete();
        return;
      }
      acState = { type: 'tag', start: pos - tagM[1].length, items, index: 0 };
      renderAutocomplete();
      return;
    }

    hideAutocomplete();
  };

  const wrapSelection = (left: string, right = left) => {
    const s = textarea.selectionStart;
    const e = textarea.selectionEnd;
    const val = textarea.value;
    const sel = val.slice(s, e) || '文本';
    replaceTextareaRange(s, e, left + sel + right, s + left.length, s + left.length + sel.length, false);
  };

  const scheduleEditSync = () => {
    if (editSyncTimer !== null) window.clearTimeout(editSyncTimer);
    editSyncTimer = window.setTimeout(() => {
      editSyncTimer = null;
      if (disposed || !activeNote) return;
      rebuildIndex();
      const fm = parseFrontmatter(textarea.value);
      const nextFmKey = `${activeNote.id}\u0000${fm.tags.join(',')}`;
      if (nextFmKey !== lastDocHeadFmKey) {
        lastDocHeadFmKey = nextFmKey;
        renderDocHead();
      }
      if (viewMode !== 'edit') void renderPreview();
      if (drawerOpen && drawerTab !== 'ai') renderDrawer();
    }, 160);
  };

  const scheduleAutosave = () => {
    if (autosaveTimer !== null) window.clearTimeout(autosaveTimer);
    pendingSave = activeNote ? { node: activeNote, content: textarea.value } : null;
    autosaveTimer = window.setTimeout(() => {
      autosaveTimer = null;
      const target = pendingSave;
      pendingSave = null;
      if (target) void saveLocalDraft(target.node, target.content);
    }, 600);
  };

  const trackSelection = () => {
    const s = textarea.selectionStart;
    const e = textarea.selectionEnd;
    const text = e > s ? textarea.value.slice(s, e).trim() : '';
    if (text !== editorSel.text) {
      editorSel = { start: s, end: e, text };
      if (drawerOpen && drawerTab === 'ai') {
        const rewriteChip = drawerBody.querySelector<HTMLButtonElement>('.cnAiChip[data-ai-action="rewrite"]');
        if (rewriteChip) rewriteChip.textContent = text ? '润色选区' : '润色精简';
        const badge = drawerBody.querySelector<HTMLElement>('.cnAiSelBadge');
        if (badge) {
          badge.hidden = !text;
          badge.textContent = text ? `已选 ${text.length} 字` : '';
        }
      }
    }
  };

  textarea.addEventListener('input', () => {
    if (suppressTextareaInputSync || !activeNote) return;
    const prevPreviewTab = previewTabId;
    const prevSyncState = activeNote.syncState;
    if (previewTabId === activeNote.id) previewTabId = null;
    contentsMap[activeNote.id] = textarea.value;
    if (activeNote.syncState === 'synced') activeNote.syncState = 'dirty';
    if (prevPreviewTab !== previewTabId || prevSyncState !== activeNote.syncState) {
      renderTabs();
      renderBarState();
      if (prevSyncState !== activeNote.syncState) {
        patchRailSyncDot(activeNote);
      }
    }
    scheduleEditSync();
    scheduleAutosave();
    updateAutocomplete();
  });
  textarea.addEventListener('mouseup', trackSelection);
  textarea.addEventListener('keyup', trackSelection);
  textarea.addEventListener('blur', hideAutocomplete);

  textarea.addEventListener('keydown', e => {
    if (acState) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        acState.index = (acState.index + 1) % acState.items.length;
        renderAutocomplete();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        acState.index = (acState.index - 1 + acState.items.length) % acState.items.length;
        renderAutocomplete();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyAutocomplete(acState.index);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hideAutocomplete();
        return;
      }
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      void handleSync();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      e.stopPropagation();
      wrapSelection('**');
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i') {
      e.preventDefault();
      e.stopPropagation();
      wrapSelection('*');
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      e.stopPropagation();
      wrapSelection('[', '](https://)');
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      const s = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const val = textarea.value;
      const lineStart = val.lastIndexOf('\n', s - 1) + 1;
      if (s === end) {
        if (e.shiftKey) {
          if (val.slice(lineStart, lineStart + 2) === '  ') {
            const caret = Math.max(lineStart, s - 2);
            replaceTextareaRange(lineStart, lineStart + 2, '', caret, caret, false);
          }
        } else {
          replaceTextareaRange(lineStart, lineStart, '  ', s + 2, s + 2, false);
        }
      } else {
        const block = val.slice(lineStart, end);
        const transformed = e.shiftKey
          ? block.replace(/^  /gm, '')
          : block.replace(/^/gm, '  ');
        replaceTextareaRange(lineStart, end, transformed, lineStart, lineStart + transformed.length, false);
      }
      return;
    }

    if (e.key === 'Enter') {
      const s = textarea.selectionStart;
      const val = textarea.value;
      const lineStart = val.lastIndexOf('\n', s - 1) + 1;
      const line = val.slice(lineStart, s);
      const taskM = line.match(/^(\s*[-*]\s+\[[ xX]\]\s+)(.*)$/);
      const ulM = !taskM ? line.match(/^(\s*[-*]\s+)(.*)$/) : null;
      const olM = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
      const bqM = line.match(/^(\s*>\s+)(.*)$/);
      const m = taskM || ulM || bqM;
      if (m) {
        e.preventDefault();
        if (!m[2].trim()) {
          replaceTextareaRange(lineStart, s, '', lineStart, lineStart, false);
        } else {
          const prefix = taskM ? m[1].replace(/\[[xX]\]/, '[ ]') : m[1];
          const ins = `\n${prefix}`;
          replaceTextareaRange(s, s, ins, s + ins.length, s + ins.length, false);
        }
      } else if (olM) {
        e.preventDefault();
        if (!olM[3].trim()) {
          replaceTextareaRange(lineStart, s, '', lineStart, lineStart, false);
        } else {
          const ins = `\n${olM[1]}${Number(olM[2]) + 1}. `;
          replaceTextareaRange(s, s, ins, s + ins.length, s + ins.length, false);
        }
      }
    }
  });

  // Synchronized scroll in split mode
  let syncingScroll = false;
  textarea.addEventListener('scroll', () => {
    if (viewMode !== 'split' || syncingScroll) return;
    syncingScroll = true;
    const ratio = textarea.scrollTop / Math.max(1, textarea.scrollHeight - textarea.clientHeight);
    preview.scrollTop = ratio * (preview.scrollHeight - preview.clientHeight);
    requestAnimationFrame(() => {
      syncingScroll = false;
    });
  });

  /* ---------------- Preview Canvas Interactive Handlers ---------------- */
  preview.addEventListener('change', e => {
    const target = e.target as HTMLElement | null;
    const cb = target?.closest('input[data-task-line]') as HTMLInputElement | null;
    if (!cb || !activeNote) return;
    const absLine = Number(cb.dataset.taskLine);
    const updated = toggleTaskLine(textarea.value, absLine, cb.checked);
    if (updated !== textarea.value) {
      applyContentMutation(updated, true);
    }
  });

  preview.addEventListener('click', e => {
    const target = e.target as HTMLElement | null;
    const wiki = target?.closest('[data-wiki]') as HTMLElement | null;
    if (wiki) {
      e.preventDefault();
      const targetName = wiki.dataset.wiki ?? '';
      const heading = wiki.dataset.heading ?? '';
      const tid = vaultIndex.titleMap.get(targetName.toLowerCase());
      if (tid) {
        const node = nodes.find(n => n.id === tid);
        if (node) void openNote(node, true, heading, 'preview');
      } else if (targetName) {
        void handleCreateNote(targetName);
        onToast?.(`已创建并打开「${targetName}」`, '笔记本');
      }
      return;
    }

    const tagEl = target?.closest('[data-tag]') as HTMLElement | null;
    if (tagEl?.dataset.tag) {
      railCollapsed = false;
      railMode = 'tags';
      activeTagFilter = tagEl.dataset.tag;
      persistUi();
      renderRail();
      return;
    }

    const ext = target?.closest('[data-ext-url]') as HTMLElement | null;
    if (ext?.dataset.extUrl) {
      e.preventDefault();
      const url = ext.dataset.extUrl;
      void openSafeExternalUrl(url, nativeWindows)
        .then(ok => {
          if (!ok) onToast?.('链接地址不受支持', '笔记本');
        })
        .catch(() => onToast?.('无法在浏览器中打开链接', '笔记本'));
    }
  });

  preview.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const target = e.target as HTMLElement | null;
    const tagEl = target?.closest('[data-tag]') as HTMLElement | null;
    if (tagEl?.dataset.tag) {
      e.preventDefault();
      railCollapsed = false;
      railMode = 'tags';
      activeTagFilter = tagEl.dataset.tag;
      persistUi();
      renderRail();
    }
  });

  /* ---------------- Inline Title / Controls / Drag-Drop / Shortcuts ---------------- */
  let cancelTitleEdit = false;
  const commitTitleRename = () => {
    const target = activeNote;
    if (!target) return;
    if (cancelTitleEdit) {
      cancelTitleEdit = false;
      titleInput.value = noteTitleFromName(target.name);
      return;
    }
    if (previewTabId === target.id) previewTabId = null;
    const val = titleInput.value.trim();
    if (!val) {
      titleInput.value = noteTitleFromName(target.name);
      return;
    }
    void handleRenameNode(target, val);
  };
  titleInput.addEventListener('blur', commitTitleRename);
  titleInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      titleInput.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelTitleEdit = true;
      titleInput.blur();
    }
  });

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    if (searchDebounceTimer !== null) window.clearTimeout(searchDebounceTimer);
    searchDebounceTimer = window.setTimeout(() => {
      searchDebounceTimer = null;
      renderRail();
    }, 120);
  });
  searchInput.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (searchInput.value) {
        e.preventDefault();
        if (searchDebounceTimer !== null) {
          window.clearTimeout(searchDebounceTimer);
          searchDebounceTimer = null;
        }
        searchQuery = '';
        searchInput.value = '';
        renderRail();
      }
    }
  });
  newNoteBtn.addEventListener('click', () => {
    promptInline('输入笔记标题', '', '新建', name => void handleCreateNote(name));
  });
  const closeUploadPop = () => {
    uploadPop.hidden = true;
    uploadMdBtn.setAttribute('aria-expanded', 'false');
  };
  const onDocPointerDown = (e: PointerEvent) => {
    if (uploadPop.hidden) return;
    const target = e.target as Node | null;
    if (target && (uploadPop.contains(target) || uploadMdBtn.contains(target))) return;
    closeUploadPop();
  };
  document.addEventListener('pointerdown', onDocPointerDown);

  uploadMdBtn.addEventListener('click', () => {
    const nextOpen = uploadPop.hidden;
    uploadPop.hidden = !nextOpen;
    uploadMdBtn.setAttribute('aria-expanded', String(nextOpen));
  });
  uploadFilesItem.addEventListener('click', () => {
    closeUploadPop();
    void handleUploadMd();
  });
  uploadFolderItem.addEventListener('click', () => {
    closeUploadPop();
    void handleUploadFolder();
  });
  previewMdInput.addEventListener('change', () => {
    if (previewMdInput.files) void handleImportFiles(previewMdInput.files);
    previewMdInput.value = '';
  });
  previewFolderInput.addEventListener('change', () => {
    if (previewFolderInput.files) void handleImportFolderFiles(previewFolderInput.files);
    previewFolderInput.value = '';
  });
  newDirBtn.addEventListener('click', () => {
    promptInline('输入目录名称', '', '新建', name => void handleCreateFolder(name));
  });

  railBody.addEventListener('click', e => {
    if (suppressNextTreeClick || railMode !== 'tree') return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('.cnTreeRow')) return;
    if (selectedNodeId !== null || selectedFolderId !== null) {
      setSelectedNode(null);
      renderRail();
    }
  });

  railBody.addEventListener('dragover', e => {
    e.preventDefault();
    railBody.classList.add('drag-over');
  });
  railBody.addEventListener('dragleave', e => {
    if (e.target === railBody) railBody.classList.remove('drag-over');
  });
  railBody.addEventListener('drop', e => {
    e.preventDefault();
    clearDragVisuals();
    if (e.dataTransfer?.files?.length) void handleImportFiles(e.dataTransfer.files);
  });

  toggleRailBtn.addEventListener('click', () => {
    railCollapsed = !railCollapsed;
    persistUi();
    renderRail();
  });
  focusWideBtn.addEventListener('click', () => {
    if (!onToggleFocusWide) return;
    const isWide = onToggleFocusWide();
    focusWideBtn.classList.toggle('active', isWide);
  });
  histBackBtn.addEventListener('click', () => {
    if (histIdx <= 0) return;
    histIdx--;
    const node = nodes.find(n => n.id === history[histIdx]);
    if (node) void openNote(node, false, '', 'preview');
  });
  histFwdBtn.addEventListener('click', () => {
    if (histIdx >= history.length - 1) return;
    histIdx++;
    const node = nodes.find(n => n.id === history[histIdx]);
    if (node) void openNote(node, false, '', 'preview');
  });
  syncBtn.addEventListener('click', () => void handleSync());

  const isNotesVisible = (): boolean => {
    if (container.hidden) return false;
    let cur: HTMLElement | null = container;
    while (cur) {
      if (cur.hidden) return false;
      cur = cur.parentElement ?? null;
    }
    return true;
  };

  const openNotesSearch = () => {
    railCollapsed = false;
    railMode = 'search';
    persistUi();
    renderRail();
    void hydrateNativeCacheIndex();
    searchInput.focus();
    if (typeof searchInput.select === 'function') searchInput.select();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!isNotesVisible()) return;
    if (e.key === 'Escape' && !uploadPop.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeUploadPop();
      return;
    }
    if (e.key === 'Escape' && !sidePrompt.hidden) {
      e.preventDefault();
      e.stopPropagation();
      sidePrompt.hidden = true;
      sidePrompt.innerHTML = '';
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      openNotesSearch();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      setViewMode(viewMode === 'preview' ? 'edit' : 'preview');
    } else if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
      e.preventDefault();
      railCollapsed = !railCollapsed;
      persistUi();
      renderRail();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      void handleSync();
    } else if (e.altKey && e.key === 'ArrowLeft' && histIdx > 0) {
      e.preventDefault();
      histIdx--;
      const node = nodes.find(n => n.id === history[histIdx]);
      if (node) void openNote(node, false, '', 'preview');
    } else if (e.altKey && e.key === 'ArrowRight' && histIdx < history.length - 1) {
      e.preventDefault();
      histIdx++;
      const node = nodes.find(n => n.id === history[histIdx]);
      if (node) void openNote(node, false, '', 'preview');
    }
  };
  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !isNotesVisible()) return;
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      openNotesSearch();
    }
  };
  shell.addEventListener('keydown', onKeyDown);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeyDown);
  }

  const toastNotes = (msg: string) => onToast?.(msg, '笔记本');

  const unregisterPreviewEntities = registerContextMenuProvider({
    id: 'cloud-notes-preview-entities',
    priority: 80,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (!container.contains(ctx.target)) return false;
      const inPreview = Boolean(ctx.target.closest('.cnPreview'));
      if (!inPreview) return false;
      return Boolean(ctx.target.closest('a.cnExtLink[data-ext-url], a.cnWikilink[data-wiki], .codeBlock, .cnInlineTag[data-tag]'));
    },
    build(ctx) {
      const extLink = ctx.target.closest<HTMLAnchorElement>('a.cnExtLink[data-ext-url]');
      if (extLink) {
        const url = extLink.dataset.extUrl || extLink.href || '';
        const text = extLink.textContent?.trim() || url;
        return [
          {
            id: 'cn-ext-open',
            label: '在浏览器打开链接',
            icon: 'external-link',
            disabled: !url,
            onSelect: () => void openSafeExternalUrl(url, nativeWindows).catch(() => toastNotes('无法打开链接')),
          },
          {
            id: 'cn-ext-copy-url',
            label: '复制链接地址',
            icon: 'link',
            disabled: !url,
            onSelect: () => void copyTextWithToast(url, toastNotes, '已复制链接地址'),
          },
          {
            id: 'cn-ext-copy-text',
            label: '复制链接文字',
            icon: 'copy',
            disabled: !text,
            onSelect: () => void copyTextWithToast(text, toastNotes, '已复制链接文字'),
          },
        ];
      }

      const wikiLink = ctx.target.closest<HTMLAnchorElement>('a.cnWikilink[data-wiki]');
      if (wikiLink) {
        const targetTitle = wikiLink.dataset.wiki ?? '';
        const heading = wikiLink.dataset.heading ?? '';
        const targetId = vaultIndex.titleMap.get(targetTitle.toLowerCase()) ?? null;
        const targetNode = targetId ? nodes.find(n => n.id === targetId) ?? null : null;
        const rawWiki = heading ? `[[${targetTitle}#${heading}]]` : `[[${targetTitle}]]`;
        const items: ContextMenuEntry[] = [
          {
            id: 'cn-wiki-open',
            label: targetNode ? '打开关联笔记' : '创建并打开关联笔记',
            icon: targetNode ? 'file-text' : 'plus',
            onSelect: () => {
              if (targetNode) void openNote(targetNode, true, heading, 'preview');
              else void handleCreateNote(targetTitle);
            },
          },
        ];
        if (targetNode) {
          items.push({
            id: 'cn-wiki-pin',
            label: '在固定标签页打开',
            icon: 'pin',
            onSelect: () => void openNote(targetNode, true, heading, 'pin'),
          });
        }
        items.push({
          id: 'cn-wiki-copy',
          label: `复制 ${rawWiki}`,
          icon: 'link',
          onSelect: () => void copyTextWithToast(rawWiki, toastNotes, '已复制双链语法'),
        });
        return items;
      }

      const codeBlock = ctx.target.closest<HTMLElement>('.codeBlock');
      if (codeBlock) {
        const source = getCodeBlockSource(codeBlock) ?? codeBlock.querySelector('code')?.textContent ?? '';
        const items: ContextMenuEntry[] = [];
        if (ctx.selectionText) {
          items.push({
            id: 'cn-code-copy-sel',
            label: '复制选中代码',
            icon: 'copy',
            shortcut: 'Ctrl+C',
            onSelect: () => void copyTextWithToast(ctx.selectionText, toastNotes, '已复制选中代码'),
          });
        }
        items.push({
          id: 'cn-code-copy-all',
          label: '复制全部代码',
          icon: 'code',
          disabled: !source,
          onSelect: () => void copyTextWithToast(source, toastNotes, '已复制代码'),
        });
        return items;
      }

      const tagEl = ctx.target.closest<HTMLElement>('.cnInlineTag[data-tag]');
      if (tagEl) {
        const tag = tagEl.dataset.tag ?? '';
        if (!tag) return null;
        return [
          {
            id: 'cn-tag-filter',
            label: `按 #${tag} 筛选笔记`,
            icon: 'search',
            onSelect: () => {
              railCollapsed = false;
              railMode = 'tags';
              activeTagFilter = tag;
              persistUi();
              renderRail();
              void hydrateNativeCacheIndex();
            },
          },
          {
            id: 'cn-tag-copy',
            label: `复制 #${tag}`,
            icon: 'copy',
            onSelect: () => void copyTextWithToast(`#${tag}`, toastNotes, '已复制标签'),
          },
        ];
      }
      return null;
    },
  });

  const unregisterNotesElements = registerContextMenuProvider({
    id: 'cloud-notes-elements',
    priority: 60,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (!container.contains(ctx.target)) return false;
      return Boolean(
        ctx.target.closest('.cnTreeRow, .cnTab, .cnTextarea, .cnPreview, .cnOutlineItem, .cnLinkCard, .cnAiCompose textarea, .cnAiProposal'),
      );
    },
    build(ctx) {
      // G1: Tree row (folder or note)
      const treeRow = ctx.target.closest<HTMLElement>('.cnTreeRow');
      if (treeRow) {
        const meta = treeRowMeta.get(treeRow);
        if (!meta) return null;
        const { node } = meta;
        if (node.isFolder) {
          const isCollapsed = collapsedDirs.has(node.id);
          return [
            {
              id: 'cn-dir-toggle',
              label: isCollapsed ? '展开文件夹' : '折叠文件夹',
              icon: 'folder-open',
              onSelect: () => {
                if (collapsedDirs.has(node.id)) collapsedDirs.delete(node.id);
                else collapsedDirs.add(node.id);
                setSelectedNode(node.id);
                persistUi();
                renderRail();
              },
            },
            {
              id: 'cn-dir-new-note',
              label: '在此目录新建笔记',
              icon: 'plus',
              preventFocusRestore: true,
              onSelect: () => {
                setSelectedNode(node.id);
                promptInline('输入笔记标题', '', '新建', name => void handleCreateNote(name));
              },
            },
            {
              id: 'cn-dir-new-dir',
              label: '在此目录新建子目录',
              icon: 'folder-plus',
              preventFocusRestore: true,
              onSelect: () => {
                setSelectedNode(node.id);
                promptInline('输入目录名称', '', '新建', name => void handleCreateFolder(name));
              },
            },
            { type: 'separator' },
            {
              id: 'cn-dir-rename',
              label: '重命名',
              icon: 'edit',
              disabled: Boolean(busyNodeId),
              preventFocusRestore: true,
              onSelect: () => meta.openRename(),
            },
            {
              id: 'cn-dir-copy-name',
              label: '复制目录名称',
              icon: 'copy',
              onSelect: () => void copyTextWithToast(node.name, toastNotes, '已复制目录名称'),
            },
            { type: 'separator' },
            {
              id: 'cn-dir-trash',
              label: '移入回收站',
              icon: 'trash',
              danger: true,
              disabled: Boolean(busyNodeId),
              preventFocusRestore: true,
              onSelect: () => {
                meta.armTrash();
                meta.delBtn.focus();
              },
            },
          ];
        }

        const title = noteTitleFromName(node.name);
        return [
          {
            id: 'cn-note-open',
            label: '打开笔记',
            icon: 'file-text',
            onSelect: () => {
              setSelectedNode(node.id);
              void openNote(node, true, '', 'preview');
            },
          },
          {
            id: 'cn-note-pin',
            label: '固定标签页打开',
            icon: 'pin',
            onSelect: () => {
              setSelectedNode(node.id);
              void openNote(node, true, '', 'pin');
            },
          },
          { type: 'separator' },
          {
            id: 'cn-note-rename',
            label: '重命名',
            icon: 'edit',
            disabled: Boolean(busyNodeId),
            preventFocusRestore: true,
            onSelect: () => meta.openRename(),
          },
          {
            id: 'cn-note-move',
            label: '移动到目录…',
            icon: 'move',
            disabled: Boolean(busyNodeId),
            preventFocusRestore: true,
            onSelect: () => meta.openMove?.(),
          },
          {
            id: 'cn-note-copy-title',
            label: '复制笔记标题',
            icon: 'copy',
            onSelect: () => void copyTextWithToast(title, toastNotes, '已复制笔记标题'),
          },
          {
            id: 'cn-note-copy-wiki',
            label: `复制双链 [[${title}]]`,
            icon: 'link',
            onSelect: () => void copyTextWithToast(`[[${title}]]`, toastNotes, '已复制双链语法'),
          },
          { type: 'separator' },
          {
            id: 'cn-note-trash',
            label: '移入回收站',
            icon: 'trash',
            danger: true,
            disabled: Boolean(busyNodeId),
            preventFocusRestore: true,
            onSelect: () => {
              meta.armTrash();
              meta.delBtn.focus();
            },
          },
        ];
      }

      // G2: Single tab
      const tabEl = ctx.target.closest<HTMLElement>('.cnTab[data-note-id]');
      if (tabEl) {
        const id = tabEl.dataset.noteId ?? '';
        const node = nodes.find(n => n.id === id);
        if (!id || !node) return null;
        const idx = openTabs.indexOf(id);
        const title = noteTitleFromName(node.name);
        const items: ContextMenuEntry[] = [];
        if (previewTabId === id) {
          items.push({
            id: 'cn-tab-pin',
            label: '固定标签页',
            icon: 'pin',
            onSelect: () => pinTab(id),
          });
        }
        items.push(
          {
            id: 'cn-tab-close',
            label: '关闭当前标签',
            icon: 'close',
            onSelect: () => closeTabById(id),
          },
          {
            id: 'cn-tab-close-others',
            label: '关闭其他标签',
            icon: 'close-others',
            disabled: openTabs.length <= 1,
            onSelect: () => closeOtherTabs(id),
          },
          {
            id: 'cn-tab-close-right',
            label: '关闭右侧标签',
            icon: 'close-all',
            disabled: idx < 0 || idx >= openTabs.length - 1,
            onSelect: () => closeTabsToRight(id),
          },
          {
            id: 'cn-tab-close-all',
            label: '关闭全部标签',
            icon: 'close-all',
            onSelect: () => closeAllTabs(),
          },
          { type: 'separator' },
          {
            id: 'cn-tab-reveal',
            label: '在目录树中定位',
            icon: 'locate',
            onSelect: () => revealNodeInTree(id),
          },
          {
            id: 'cn-tab-copy-title',
            label: '复制笔记标题',
            icon: 'copy',
            onSelect: () => void copyTextWithToast(title, toastNotes, '已复制笔记标题'),
          },
        );
        return items;
      }

      // G3: Markdown editor textarea
      if (ctx.target.closest('.cnTextarea') && ctx.editable) {
        const items = buildEditableMenuItems(ctx.editable, {
          nativeWindows,
          toast: toastNotes,
          includeClear: false,
        });
        const disabled = Boolean(textarea.disabled);
        items.push(
          { type: 'separator' },
          {
            id: 'cn-ed-bold',
            label: '加粗',
            icon: 'bold',
            shortcut: 'Ctrl+B',
            disabled,
            preventFocusRestore: true,
            onSelect: () => wrapSelection('**'),
          },
          {
            id: 'cn-ed-italic',
            label: '斜体',
            icon: 'italic',
            shortcut: 'Ctrl+I',
            disabled,
            preventFocusRestore: true,
            onSelect: () => wrapSelection('*'),
          },
          {
            id: 'cn-ed-code',
            label: '行内代码',
            icon: 'code',
            disabled,
            preventFocusRestore: true,
            onSelect: () => wrapSelection('`'),
          },
          {
            id: 'cn-ed-link',
            label: '插入链接',
            icon: 'link',
            shortcut: 'Ctrl+K',
            disabled,
            preventFocusRestore: true,
            onSelect: () => wrapSelection('[', '](https://)'),
          },
          {
            id: 'cn-ed-wiki',
            label: '插入双链 [[...]]',
            icon: 'link',
            disabled,
            preventFocusRestore: true,
            onSelect: () => wrapSelection('[[', ']]'),
          },
          { type: 'separator' },
        );
        if (ctx.editable.selectedText.trim() && availableModels().length > 0 && !aiStreaming) {
          const snapSel = {
            start: ctx.editable.selectionStart,
            end: ctx.editable.selectionEnd,
            text: ctx.editable.selectedText.trim(),
          };
          items.push({
            id: 'cn-ed-ai-rewrite',
            label: 'AI 润色选中段落',
            icon: 'sparkles',
            onSelect: () => {
              editorSel = snapSel;
              drawerOpen = true;
              drawerTab = 'ai';
              renderDrawer();
              runAiAction('rewrite');
            },
          });
        }
        items.push(
          {
            id: 'cn-ed-view-mode',
            label: viewMode === 'edit' ? '切换至分栏视图' : '切换至阅读视图',
            icon: 'split',
            shortcut: 'Ctrl+E',
            onSelect: () => setViewMode(viewMode === 'edit' ? 'split' : 'preview'),
          },
          {
            id: 'cn-ed-sync',
            label: '同步笔记',
            icon: 'sync',
            shortcut: 'Ctrl+S',
            disabled: !activeNote,
            onSelect: () => void handleSync(),
          },
        );
        return items;
      }

      // G4: Markdown preview text / blank
      if (ctx.target.closest('.cnPreview')) {
        const items: ContextMenuEntry[] = [];
        if (ctx.selectionText) {
          items.push({
            id: 'cn-prev-copy-sel',
            label: '复制选中内容',
            icon: 'copy',
            shortcut: 'Ctrl+C',
            onSelect: () => void copyTextWithToast(ctx.selectionText, toastNotes, '已复制'),
          });
        }
        items.push(
          {
            id: 'cn-prev-copy-md',
            label: '复制全文 Markdown 源码',
            icon: 'copy',
            disabled: !activeNote,
            onSelect: () => void copyTextWithToast(textarea.value, toastNotes, '已复制 Markdown 源码'),
          },
          { type: 'separator' },
          {
            id: 'cn-prev-edit',
            label: '切换到编辑模式',
            icon: 'edit',
            shortcut: 'Ctrl+E',
            onSelect: () => setViewMode('edit'),
          },
          {
            id: 'cn-prev-split',
            label: '切换到分栏模式',
            icon: 'split',
            onSelect: () => setViewMode('split'),
          },
        );
        if (onToggleFocusWide) {
          items.push({
            id: 'cn-prev-wide',
            label: '切换专注宽屏',
            icon: 'maximize',
            onSelect: () => focusWideBtn.click(),
          });
        }
        items.push({
          id: 'cn-prev-sync',
          label: '同步笔记',
          icon: 'sync',
          shortcut: 'Ctrl+S',
          disabled: !activeNote,
          onSelect: () => void handleSync(),
        });
        return items;
      }

      // G5: Outline item
      const outlineItem = ctx.target.closest<HTMLElement>('.cnOutlineItem');
      if (outlineItem) {
        const headingId = outlineItem.dataset.headingId ?? '';
        const headingLine = Number(outlineItem.dataset.headingLine ?? '0');
        const text = outlineItem.textContent?.trim() ?? '';
        const curTitle = activeNote ? noteTitleFromName(activeNote.name) : '';
        return [
          {
            id: 'cn-out-jump',
            label: '跳转到此标题',
            icon: 'heading',
            onSelect: () => { if (headingId) scrollToHeading(headingId, headingLine); },
          },
          {
            id: 'cn-out-copy',
            label: '复制标题文本',
            icon: 'copy',
            disabled: !text,
            onSelect: () => void copyTextWithToast(text, toastNotes, '已复制标题'),
          },
          {
            id: 'cn-out-copy-wiki',
            label: '复制标题双链',
            icon: 'link',
            disabled: !text || !curTitle,
            onSelect: () => void copyTextWithToast(`[[${curTitle}#${text}]]`, toastNotes, '已复制标题双链'),
          },
        ];
      }

      // G5: Backlink / Outlink card
      const linkCard = ctx.target.closest<HTMLElement>('.cnLinkCard');
      if (linkCard) {
        const meta = linkCardMeta.get(linkCard);
        if (!meta) return null;
        const targetNode = meta.noteId ? nodes.find(n => n.id === meta.noteId) ?? null : null;
        if (targetNode) {
          return [
            {
              id: 'cn-link-open',
              label: '打开笔记',
              icon: 'file-text',
              onSelect: () => void openNote(targetNode, true, meta.heading, 'preview'),
            },
            {
              id: 'cn-link-pin',
              label: '在固定标签页打开',
              icon: 'pin',
              onSelect: () => void openNote(targetNode, true, meta.heading, 'pin'),
            },
            {
              id: 'cn-link-copy-title',
              label: '复制笔记标题',
              icon: 'copy',
              onSelect: () => void copyTextWithToast(meta.title, toastNotes, '已复制笔记标题'),
            },
          ];
        }
        return [
          {
            id: 'cn-link-create',
            label: '新建并打开此笔记',
            icon: 'plus',
            onSelect: () => void handleCreateNote(meta.title),
          },
          {
            id: 'cn-link-copy-missing',
            label: '复制笔记标题',
            icon: 'copy',
            onSelect: () => void copyTextWithToast(meta.title, toastNotes, '已复制笔记标题'),
          },
        ];
      }

      // G6: AI Compose textarea
      const aiTa = ctx.target.closest<HTMLTextAreaElement>('.cnAiCompose textarea');
      if (aiTa && ctx.editable) {
        const items = buildEditableMenuItems(ctx.editable, { nativeWindows, toast: toastNotes });
        items.push({ type: 'separator' });
        if (aiStreaming) {
          items.push({
            id: 'cn-ai-in-stop',
            label: '停止生成',
            icon: 'stop',
            danger: true,
            onSelect: () => stopAi(),
          });
        } else {
          items.push({
            id: 'cn-ai-in-send',
            label: '发送指令',
            icon: 'send',
            shortcut: 'Ctrl+Enter',
            disabled: !aiTa.value.trim(),
            onSelect: () => runAiAction('custom', aiTa.value.trim()),
          });
        }
        return items;
      }

      // G6: AI Proposal card
      if (ctx.target.closest('.cnAiProposal') && aiProposal) {
        const prop = aiProposal;
        const fullText = prop.text || prop.streamText || '';
        const items: ContextMenuEntry[] = [];
        if (ctx.selectionText) {
          items.push({
            id: 'cn-prop-copy-sel',
            label: '复制选中内容',
            icon: 'copy',
            shortcut: 'Ctrl+C',
            onSelect: () => void copyTextWithToast(ctx.selectionText, toastNotes, '已复制'),
          });
        }
        items.push({
          id: 'cn-prop-copy-all',
          label: '复制 AI 建议全文',
          icon: 'copy',
          disabled: !fullText,
          onSelect: () => void copyTextWithToast(fullText, toastNotes, '已复制 AI 建议'),
        });
        if (!aiStreaming && activeNote && prop.action !== 'summary' && prop.action !== 'draft' && prop.action !== 'tags') {
          items.push({
            id: 'cn-prop-diff',
            label: prop.diffMode ? '查看成稿' : '切换差异对比',
            icon: 'split',
            onSelect: () => {
              prop.diffMode = !prop.diffMode;
              renderDrawer();
            },
          });
        }
        if (!aiStreaming && prop.text) {
          items.push({
            id: 'cn-prop-save-new',
            label: '另存为新笔记',
            icon: 'plus',
            onSelect: () => void handleCreateNote(prop.newNoteTitle, prop.text),
          });
        }
        items.push({ type: 'separator' });
        if (aiStreaming) {
          items.push({
            id: 'cn-prop-stop',
            label: '停止生成',
            icon: 'stop',
            danger: true,
            onSelect: () => stopAi(),
          });
        } else {
          items.push({
            id: 'cn-prop-discard',
            label: '放弃建议',
            icon: 'trash',
            danger: true,
            onSelect: () => {
              aiProposal = null;
              aiProposalNoteId = null;
              renderDrawer();
            },
          });
        }
        return items;
      }

      return null;
    },
  });

  const unregisterNotesBlanks = registerContextMenuProvider({
    id: 'cloud-notes-blanks',
    priority: 40,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (!container.contains(ctx.target)) return false;
      if (ctx.editable || ctx.selectionText) return false;
      return Boolean(ctx.target.closest('.cnTree, .cnTabs'));
    },
    build(ctx) {
      if (ctx.target.closest('.cnTabs')) {
        return [
          {
            id: 'cn-tabs-new',
            label: '新建笔记',
            icon: 'plus',
            preventFocusRestore: true,
            onSelect: () => promptInline('输入笔记标题', '', '新建', name => void handleCreateNote(name)),
          },
          {
            id: 'cn-tabs-close-all',
            label: '关闭全部标签',
            icon: 'close-all',
            disabled: openTabs.length === 0,
            onSelect: () => closeAllTabs(),
          },
        ];
      }

      const dirIds = nodes.filter(n => n.isFolder).map(n => n.id);
      const willCollapse = collapsedDirs.size < dirIds.length;
      return [
        {
          id: 'cn-tree-new-note',
          label: '新建笔记（根目录）',
          icon: 'plus',
          preventFocusRestore: true,
          onSelect: () => {
            setSelectedNode(null);
            promptInline('输入笔记标题', '', '新建', name => void handleCreateNote(name));
          },
        },
        {
          id: 'cn-tree-new-dir',
          label: '新建目录（根目录）',
          icon: 'folder-plus',
          preventFocusRestore: true,
          onSelect: () => {
            setSelectedNode(null);
            promptInline('输入目录名称', '', '新建', name => void handleCreateFolder(name));
          },
        },
        {
          id: 'cn-tree-upload-md',
          label: '上传 .md 文档',
          icon: 'upload',
          disabled: Boolean(uploadingLabel),
          onSelect: () => void handleUploadMd(),
        },
        {
          id: 'cn-tree-upload-dir',
          label: '上传文件夹',
          icon: 'upload',
          disabled: Boolean(uploadingLabel),
          onSelect: () => void handleUploadFolder(),
        },
        { type: 'separator' },
        {
          id: 'cn-tree-toggle-all',
          label: willCollapse ? '全部折叠目录' : '全部展开目录',
          icon: 'folder-open',
          disabled: dirIds.length === 0,
          onSelect: () => collapseAllBtn.click(),
        },
        {
          id: 'cn-tree-sync',
          label: '同步笔记',
          icon: 'sync',
          shortcut: 'Ctrl+S',
          onSelect: () => void handleSync(),
        },
        {
          id: 'cn-tree-refresh',
          label: '刷新笔记列表',
          icon: 'refresh',
          onSelect: () => void loadList(isConnected()),
        },
      ];
    },
  });

  setViewMode(viewMode);
  renderAll();

  return {
    refresh() {
      void loadList(isConnected());
    },
    dispose() {
      unregisterPreviewEntities();
      unregisterNotesElements();
      unregisterNotesBlanks();
      if (pendingSave) {
        void flushPendingAutosave();
      }
      disposed = true;
      cancelPointerDrag?.();
      cancelPaneResize?.();
      if (autosaveTimer !== null) {
        window.clearTimeout(autosaveTimer);
        autosaveTimer = null;
      }
      if (editSyncTimer !== null) {
        window.clearTimeout(editSyncTimer);
        editSyncTimer = null;
      }
      if (searchDebounceTimer !== null) {
        window.clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      clearHydrateYieldTimer();
      if (aiChunkRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(aiChunkRaf);
        aiChunkRaf = 0;
      }
      activeAiStream?.stop();
      activeAiStream = null;
      document.removeEventListener('pointerdown', onDocPointerDown);
      shell.removeEventListener('keydown', onKeyDown);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onWindowKeyDown);
      }
    },
  };
}
