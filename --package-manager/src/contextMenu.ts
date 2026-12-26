import { invoke } from '@tauri-apps/api/core';

export type ContextMenuIconId =
  | 'copy' | 'cut' | 'paste' | 'select-all' | 'trash' | 'clear'
  | 'external-link' | 'link' | 'edit' | 'refresh' | 'plus' | 'folder-plus'
  | 'folder-open' | 'file-text' | 'upload' | 'move' | 'pin' | 'close'
  | 'close-others' | 'close-all' | 'locate' | 'eye' | 'eye-off' | 'zoom-in'
  | 'code' | 'sparkles' | 'send' | 'stop' | 'lock' | 'shield-off' | 'key'
  | 'download' | 'check' | 'search' | 'filter-x' | 'sort' | 'sync'
  | 'chat' | 'news' | 'trending' | 'cloud' | 'settings' | 'zap'
  | 'minimize' | 'maximize' | 'hide' | 'swap' | 'info' | 'undo' | 'heading'
  | 'bold' | 'italic' | 'terminal' | 'star' | 'arrow-up' | 'arrow-down' | 'split';

export type ContextMenuEntry =
  | { type: 'separator' }
  | {
      type?: 'item';
      id: string;
      label: string;
      icon?: ContextMenuIconId;
      shortcut?: string;
      disabled?: boolean;
      danger?: boolean;
      checked?: boolean;
      checkKind?: 'checkbox' | 'radio';
      keepOpen?: boolean;
      preventFocusRestore?: boolean;
      onSelect: () => void | Promise<void>;
    };

export interface EditableSnapshot {
  el: HTMLInputElement | HTMLTextAreaElement | HTMLElement;
  isContentEditable: boolean;
  isSensitive: boolean;
  readOnly: boolean;
  disabled: boolean;
  valueLength: number;
  selectedText: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface ContextMenuContext {
  event: MouseEvent;
  target: HTMLElement;
  view: 'main' | 'quick-chat' | 'preview';
  nativeWindows: boolean;
  keyboardTriggered: boolean;
  selectionText: string;
  editable: EditableSnapshot | null;
  sensitiveZone: boolean;
}

export interface ContextMenuProvider {
  id: string;
  priority: number;
  match(ctx: ContextMenuContext): boolean;
  build(ctx: ContextMenuContext): ContextMenuEntry[] | null;
}

export interface MenuPositionInput {
  anchorX: number;
  anchorY: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}

export interface MenuPositionResult {
  left: number;
  top: number;
  maxHeight: number;
  transformOrigin: 'top left' | 'top right' | 'bottom left' | 'bottom right';
}

export interface OpenContextMenuAnchor {
  x: number;
  y: number;
  opener?: HTMLElement | null;
  target?: HTMLElement | null;
  keyboardTriggered?: boolean;
  onBoundsChange?: (requiredHeight: number | null) => void;
}

export interface GlobalContextMenuOptions {
  view: 'main' | 'quick-chat' | 'preview';
  nativeWindows: boolean;
  toast?: (message: string) => void;
  allowDevInspect?: boolean;
  onMenuBoundsChange?: (requiredHeight: number | null) => void;
  invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

export interface SvgBlockMeta {
  source: string;
  enlarge: () => void;
  toggleView: () => void;
  isSourceShown: () => boolean;
}

export interface SvgDialogMeta {
  source: string;
  toggleBg: () => void;
  isDark: () => boolean;
  close: () => void;
}

/* ---------------- Shared WeakMap Registries (C7 · Zero Reverse Imports) ---------------- */
const codeBlockSources = new WeakMap<HTMLElement, string>();
const svgBlockMetas = new WeakMap<HTMLElement, SvgBlockMeta>();
const svgDialogMetas = new WeakMap<HTMLDialogElement, SvgDialogMeta>();

export function registerCodeBlockSource(block: HTMLElement, source: string) {
  codeBlockSources.set(block, source);
}

export function getCodeBlockSource(block: HTMLElement | null): string | null {
  return block ? (codeBlockSources.get(block) ?? null) : null;
}

export function registerSvgBlockActions(block: HTMLElement, meta: SvgBlockMeta) {
  svgBlockMetas.set(block, meta);
}

export function getSvgBlockActions(block: HTMLElement | null): SvgBlockMeta | null {
  return block ? (svgBlockMetas.get(block) ?? null) : null;
}

export function registerSvgDialogMeta(dialog: HTMLDialogElement, meta: SvgDialogMeta) {
  svgDialogMetas.set(dialog, meta);
}

export function getSvgDialogMeta(dialog: HTMLDialogElement | null): SvgDialogMeta | null {
  return dialog ? (svgDialogMetas.get(dialog) ?? null) : null;
}

/* ---------------- Linear SVG Icons (Zero Emoji · aria-hidden="true") ---------------- */
const ICON_PATHS: Record<ContextMenuIconId, string> = {
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  cut: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/>',
  paste: '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/>',
  'select-all': '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 9h8M8 13h8M8 17h5"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
  clear: '<path d="M20 5H9l-7 7 7 7h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Z"/><line x1="18" y1="9" x2="12" y2="15"/><line x1="12" y1="9" x2="18" y2="15"/>',
  'external-link': '<path d="M14 4h6v6"/><path d="M10 14 20 4"/><path d="M20 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  'folder-plus': '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6"/><path d="M9 14h6"/>',
  'folder-open': '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1"/><path d="M3 10h16.5a1.5 1.5 0 0 1 1.46 1.84l-1.35 5.66A2 2 0 0 1 17.66 19H5a2 2 0 0 1-2-2z"/>',
  'file-text': '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6"/><path d="M9 17h4"/>',
  upload: '<path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  move: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  'close-others': '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 9l6 6M15 9l-6 6"/>',
  'close-all': '<path d="M4 6h16M4 12h10M4 18h10"/><path d="m17 13 4 4m0-4-4 4"/>',
  locate: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  'eye-off': '<path d="M9.9 4.2A10.6 10.6 0 0 1 12 4c6.4 0 10 8 10 8a18.5 18.5 0 0 1-2.2 3.2"/><path d="M6.6 6.6A18.3 18.3 0 0 0 2 12s3.6 8 10 8a10.4 10.4 0 0 0 5.4-1.6"/><path d="M14.1 14.1a3 3 0 0 1-4.2-4.2"/><path d="m2 2 20 20"/>',
  'zoom-in': '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/>',
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  sparkles: '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>',
  send: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  'shield-off': '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  search: '<circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.65" y2="16.65"/>',
  'filter-x': '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
  sort: '<path d="M3 6h18M6 12h12M10 18h4"/>',
  sync: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  news: '<path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/><path d="M10 6h8M10 10h8M10 14h4"/>',
  trending: '<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  minimize: '<line x1="5" y1="12" x2="19" y2="12"/>',
  maximize: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  hide: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  swap: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  info: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>',
  heading: '<path d="M6 4v16M18 4v16M6 12h12"/>',
  bold: '<path d="M6 4h8a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"/><path d="M6 12h9a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"/>',
  italic: '<line x1="19" y1="4" x2="10" y2="4"/><line x1="14" y1="20" x2="5" y2="20"/><line x1="15" y1="4" x2="9" y2="20"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  star: '<polygon points="12 2.5 15.1 8.8 22 9.8 17 14.6 18.2 21.5 12 18.2 5.8 21.5 7 14.6 2 9.8 8.9 8.8 12 2.5"/>',
  'arrow-up': '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
  'arrow-down': '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>',
  split: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/>',
};

function renderIconSvg(id: ContextMenuIconId, cls = 'trove-ctx-ico'): string {
  const paths = ICON_PATHS[id] ?? '';
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

/* ---------------- Pure Positioning & Normalization ---------------- */
export function computeContextMenuPosition(input: MenuPositionInput): MenuPositionResult {
  const margin = input.margin ?? 8;
  const vw = Math.max(160, input.viewportWidth);
  const vh = Math.max(120, input.viewportHeight);
  const maxHeight = Math.max(120, vh - margin * 2);
  const menuW = Math.min(input.menuWidth, Math.max(120, vw - margin * 2));
  const menuH = Math.min(input.menuHeight, maxHeight);

  let originX: 'left' | 'right' = 'left';
  let left = input.anchorX;
  if (input.anchorX + menuW + margin > vw) {
    left = input.anchorX - menuW;
    originX = 'right';
  }
  left = Math.max(margin, Math.min(left, Math.max(margin, vw - menuW - margin)));

  let originY: 'top' | 'bottom' = 'top';
  let top = input.anchorY;
  if (input.anchorY + menuH + margin > vh) {
    top = input.anchorY - menuH;
    originY = 'bottom';
  }
  top = Math.max(margin, Math.min(top, Math.max(margin, vh - menuH - margin)));

  return {
    left: Math.round(left),
    top: Math.round(top),
    maxHeight: Math.round(maxHeight),
    transformOrigin: `${originY} ${originX}`,
  };
}

export function normalizeMenuEntries(entries: readonly ContextMenuEntry[]): ContextMenuEntry[] {
  const out: ContextMenuEntry[] = [];
  for (const entry of entries) {
    if (entry.type === 'separator') {
      if (out.length === 0 || out[out.length - 1].type === 'separator') continue;
      out.push(entry);
    } else {
      out.push(entry);
    }
  }
  while (out.length > 0 && out[out.length - 1].type === 'separator') {
    out.pop();
  }
  const hasAnyItem = out.some(e => e.type !== 'separator');
  return hasAnyItem ? out : [];
}

/* ---------------- Sensitive Input & Zone Detection (C5) ---------------- */
export function isSensitiveInputElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
  if (tag === 'INPUT' && (el as HTMLInputElement).type === 'password') return true;
  if (el.dataset?.sensitiveInput === 'true' || el.getAttribute?.('data-sensitive-input') === 'true') {
    return true;
  }
  if (typeof el.closest === 'function') {
    if (el.closest('.cvAirlock, #cloudVaultPwForm, .cvConflictPw')) return true;
  }
  return false;
}

export function isSensitiveZoneElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (isSensitiveInputElement(el)) return true;
  if (typeof el.closest === 'function') {
    if (el.closest('[data-vault-secret="true"], .cvAirlock, #cloudVaultPwForm')) return true;
  }
  return false;
}

const EDITABLE_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'email', 'password', 'tel', 'number']);

export function captureEditableSnapshot(target: HTMLElement | null): EditableSnapshot | null {
  if (!target) return null;
  const editableEl = typeof target.closest === 'function'
    ? target.closest<HTMLElement>('input, textarea, [contenteditable="true"]')
    : target;
  if (!editableEl) return null;
  const tag = editableEl.tagName?.toUpperCase();
  if (tag === 'INPUT') {
    const inp = editableEl as HTMLInputElement;
    const type = (inp.type || 'text').toLowerCase();
    if (!EDITABLE_INPUT_TYPES.has(type)) return null;
    const val = inp.value ?? '';
    const start = typeof inp.selectionStart === 'number' ? inp.selectionStart : val.length;
    const end = typeof inp.selectionEnd === 'number' ? inp.selectionEnd : val.length;
    const s = Math.min(start, end);
    const e = Math.max(start, end);
    return {
      el: inp,
      isContentEditable: false,
      isSensitive: isSensitiveInputElement(inp),
      readOnly: Boolean(inp.readOnly),
      disabled: Boolean(inp.disabled),
      valueLength: val.length,
      selectedText: e > s ? val.slice(s, e) : '',
      selectionStart: s,
      selectionEnd: e,
    };
  }
  if (tag === 'TEXTAREA') {
    const ta = editableEl as HTMLTextAreaElement;
    const val = ta.value ?? '';
    const start = typeof ta.selectionStart === 'number' ? ta.selectionStart : val.length;
    const end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : val.length;
    const s = Math.min(start, end);
    const e = Math.max(start, end);
    return {
      el: ta,
      isContentEditable: false,
      isSensitive: isSensitiveInputElement(ta),
      readOnly: Boolean(ta.readOnly),
      disabled: Boolean(ta.disabled),
      valueLength: val.length,
      selectedText: e > s ? val.slice(s, e) : '',
      selectionStart: s,
      selectionEnd: e,
    };
  }
  if (editableEl.isContentEditable) {
    const text = editableEl.textContent ?? '';
    const sel = typeof window !== 'undefined' ? window.getSelection?.()?.toString() ?? '' : '';
    return {
      el: editableEl,
      isContentEditable: true,
      isSensitive: false,
      readOnly: false,
      disabled: false,
      valueLength: text.length,
      selectedText: sel,
      selectionStart: 0,
      selectionEnd: 0,
    };
  }
  return null;
}

/* ---------------- Clipboard & Editable Action Helpers (C1, C4) ---------------- */
let activeInvokeFn: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> = invoke;

export async function copyTextWithToast(
  text: string,
  toast?: (message: string) => void,
  successMessage = '已复制',
): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      if (successMessage) toast?.(successMessage);
      return true;
    }
  } catch {
    // fall through
  }
  toast?.('复制失败');
  return false;
}

export async function readClipboardForPaste(
  nativeWindows: boolean,
  toast?: (message: string) => void,
  invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
): Promise<string | null> {
  if (nativeWindows) {
    try {
      const call = invokeFn ?? activeInvokeFn;
      const text = await call<string>('read_clipboard_text');
      return typeof text === 'string' ? text : '';
    } catch {
      toast?.('请使用 Ctrl+V 粘贴');
      return null;
    }
  }
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function') {
      const text = await navigator.clipboard.readText();
      return typeof text === 'string' ? text : '';
    }
  } catch {
    // Browser denied clipboard read permission
  }
  toast?.('请使用 Ctrl+V 粘贴');
  return null;
}

function restoreEditableSelection(snap: EditableSnapshot) {
  const el = snap.el as HTMLInputElement | HTMLTextAreaElement;
  try { el.focus?.(); } catch { /* ignore */ }
  if (!snap.isContentEditable && typeof el.setSelectionRange === 'function') {
    try {
      const len = (el.value ?? '').length;
      const s = Math.max(0, Math.min(snap.selectionStart, len));
      const e = Math.max(s, Math.min(snap.selectionEnd, len));
      el.setSelectionRange(s, e);
    } catch { /* ignore */ }
  }
}

function insertTextIntoEditable(snap: EditableSnapshot, text: string) {
  const el = snap.el as HTMLInputElement | HTMLTextAreaElement;
  restoreEditableSelection(snap);

  // C4: Fire cancelable custom event so specialized paste handlers (e.g. Cloud Secrets) run identically.
  if (typeof CustomEvent === 'function' && typeof el.dispatchEvent === 'function') {
    const pasteEv = new CustomEvent<{ text: string }>('trove:context-paste', {
      detail: { text },
      cancelable: true,
      bubbles: false,
    });
    el.dispatchEvent(pasteEv);
    if (pasteEv.defaultPrevented) return;
  }

  let inserted = false;
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }
  }
  if (!inserted && !snap.isContentEditable) {
    const val = el.value ?? '';
    const s = Math.max(0, Math.min(snap.selectionStart, val.length));
    const e = Math.max(s, Math.min(snap.selectionEnd, val.length));
    if (typeof el.setRangeText === 'function') {
      el.setRangeText(text, s, e, 'end');
    } else {
      el.value = val.slice(0, s) + text + val.slice(e);
      if (typeof el.setSelectionRange === 'function') {
        const caret = s + text.length;
        try { el.setSelectionRange(caret, caret); } catch { /* ignore */ }
      }
    }
    el.dispatchEvent?.(new Event('input', { bubbles: true }));
  }
}

function deleteSelectedInEditable(snap: EditableSnapshot) {
  const el = snap.el as HTMLInputElement | HTMLTextAreaElement;
  restoreEditableSelection(snap);
  let deleted = false;
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    try {
      deleted = document.execCommand('delete', false);
    } catch {
      deleted = false;
    }
  }
  if (!deleted && !snap.isContentEditable) {
    const val = el.value ?? '';
    const s = Math.max(0, Math.min(snap.selectionStart, val.length));
    const e = Math.max(s, Math.min(snap.selectionEnd, val.length));
    if (typeof el.setRangeText === 'function') {
      el.setRangeText('', s, e, 'end');
    } else {
      el.value = val.slice(0, s) + val.slice(e);
      if (typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(s, s); } catch { /* ignore */ }
      }
    }
    el.dispatchEvent?.(new Event('input', { bubbles: true }));
  }
}

function clearAllInEditable(snap: EditableSnapshot) {
  const el = snap.el as HTMLInputElement | HTMLTextAreaElement;
  try { el.focus?.(); } catch { /* ignore */ }
  if (!snap.isContentEditable && typeof el.select === 'function') {
    el.select();
  }
  let cleared = false;
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    try {
      cleared = document.execCommand('delete', false);
    } catch {
      cleared = false;
    }
  }
  if (!cleared && !snap.isContentEditable) {
    el.value = '';
    el.dispatchEvent?.(new Event('input', { bubbles: true }));
  }
}

export function buildEditableMenuItems(
  snap: EditableSnapshot,
  opts: {
    nativeWindows: boolean;
    toast?: (message: string) => void;
    invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    includeClear?: boolean;
  },
): ContextMenuEntry[] {
  const canEdit = !snap.readOnly && !snap.disabled;
  const hasSelection = snap.selectedText.length > 0;
  const hasValue = snap.valueLength > 0;

  // A2: Sensitive / Password inputs — strict allowlist (Paste / Select All / Clear ONLY, NEVER Copy/Cut)
  if (snap.isSensitive) {
    const items: ContextMenuEntry[] = [
      {
        id: 'edit-paste',
        label: '粘贴',
        icon: 'paste',
        shortcut: 'Ctrl+V',
        disabled: !canEdit,
        preventFocusRestore: true,
        onSelect: async () => {
          const text = await readClipboardForPaste(opts.nativeWindows, opts.toast, opts.invokeFn);
          if (!text) return;
          insertTextIntoEditable(snap, text);
        },
      },
      {
        id: 'edit-select-all',
        label: '全选',
        icon: 'select-all',
        shortcut: 'Ctrl+A',
        disabled: !hasValue,
        preventFocusRestore: true,
        onSelect: () => {
          const el = snap.el as HTMLInputElement | HTMLTextAreaElement;
          el.focus?.();
          el.select?.();
        },
      },
    ];
    if (opts.includeClear !== false) {
      items.push({
        id: 'edit-clear',
        label: '清空内容',
        icon: 'clear',
        disabled: !canEdit || !hasValue,
        preventFocusRestore: true,
        onSelect: () => clearAllInEditable(snap),
      });
    }
    return items;
  }

  // A1: Normal editable inputs
  const items: ContextMenuEntry[] = [
    {
      id: 'edit-cut',
      label: '剪切',
      icon: 'cut',
      shortcut: 'Ctrl+X',
      disabled: !canEdit || !hasSelection,
      preventFocusRestore: true,
      onSelect: async () => {
        const ok = await copyTextWithToast(snap.selectedText, opts.toast, '');
        if (ok) deleteSelectedInEditable(snap);
      },
    },
    {
      id: 'edit-copy',
      label: '复制',
      icon: 'copy',
      shortcut: 'Ctrl+C',
      disabled: !hasSelection,
      onSelect: () => void copyTextWithToast(snap.selectedText, opts.toast, ''),
    },
    {
      id: 'edit-paste',
      label: '粘贴',
      icon: 'paste',
      shortcut: 'Ctrl+V',
      disabled: !canEdit,
      preventFocusRestore: true,
      onSelect: async () => {
        const text = await readClipboardForPaste(opts.nativeWindows, opts.toast, opts.invokeFn);
        if (!text) return;
        insertTextIntoEditable(snap, text);
      },
    },
    { type: 'separator' },
    {
      id: 'edit-select-all',
      label: '全选',
      icon: 'select-all',
      shortcut: 'Ctrl+A',
      disabled: !hasValue,
      preventFocusRestore: true,
      onSelect: () => {
        const el = snap.el as HTMLInputElement | HTMLTextAreaElement;
        el.focus?.();
        el.select?.();
      },
    },
  ];
  if (opts.includeClear !== false) {
    items.push({
      id: 'edit-clear',
      label: '清空内容',
      icon: 'clear',
      disabled: !canEdit || !hasValue,
      preventFocusRestore: true,
      onSelect: () => clearAllInEditable(snap),
    });
  }
  return items;
}

const READABLE_ROOT_SELECTOR = '.markdown, #replyTxt, .update-dialog-notes, .cnPreview, .cnAiDiffBox, #chatLog article';

export function selectNodeContentsSafe(root: HTMLElement | null) {
  if (!root || typeof document === 'undefined' || typeof document.createRange !== 'function') return;
  const sel = window.getSelection?.();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(root);
  sel.removeAllRanges();
  sel.addRange(range);
}

export function buildReadonlySelectionMenuItems(
  ctx: ContextMenuContext,
  toast?: (message: string) => void,
): ContextMenuEntry[] {
  if (ctx.sensitiveZone || !ctx.selectionText) return [];
  const items: ContextMenuEntry[] = [
    {
      id: 'sel-copy',
      label: '复制',
      icon: 'copy',
      shortcut: 'Ctrl+C',
      onSelect: () => void copyTextWithToast(ctx.selectionText, toast, ''),
    },
  ];
  const readableRoot = typeof ctx.target.closest === 'function'
    ? ctx.target.closest<HTMLElement>(READABLE_ROOT_SELECTOR)
    : null;
  if (readableRoot) {
    items.push({
      id: 'sel-all-region',
      label: '全选当前区域',
      icon: 'select-all',
      shortcut: 'Ctrl+A',
      preventFocusRestore: true,
      onSelect: () => selectNodeContentsSafe(readableRoot),
    });
  }
  return items;
}

/* ---------------- Provider Registry & Active Menu Runtime ---------------- */
const providers: ContextMenuProvider[] = [];

export function registerContextMenuProvider(provider: ContextMenuProvider): () => void {
  const existingIdx = providers.findIndex(p => p.id === provider.id);
  if (existingIdx >= 0) providers.splice(existingIdx, 1);
  providers.push(provider);
  providers.sort((a, b) => b.priority - a.priority);
  return () => {
    const idx = providers.findIndex(p => p.id === provider.id);
    if (idx >= 0) providers.splice(idx, 1);
  };
}

export function clearContextMenuProviders() {
  providers.length = 0;
}

interface ActiveMenuState {
  el: HTMLDivElement;
  items: HTMLButtonElement[];
  entries: Exclude<ContextMenuEntry, { type: 'separator' }>[];
  opener: HTMLElement | null;
  portalDialog: HTMLDialogElement | null;
  onDialogCancel: ((e: Event) => void) | null;
  onBoundsChange?: (requiredHeight: number | null) => void;
  cleanupDynamicListeners: () => void;
}

let activeMenu: ActiveMenuState | null = null;
let installedToast: ((message: string) => void) | undefined;
let lastOutsideCloseOpener: HTMLElement | null = null;
let lastOutsideCloseAt = 0;

export function isContextMenuOpen(): boolean {
  return activeMenu !== null;
}

export function wasContextMenuJustClosedBy(opener: HTMLElement | null, windowMs = 400): boolean {
  if (!opener || lastOutsideCloseOpener !== opener) return false;
  const fresh = Date.now() - lastOutsideCloseAt <= windowMs;
  lastOutsideCloseOpener = null;
  lastOutsideCloseAt = 0;
  return fresh;
}

export function closeContextMenu(opts?: { restoreFocus?: boolean }) {
  const state = activeMenu;
  if (!state) return;
  activeMenu = null;

  state.cleanupDynamicListeners();
  if (state.portalDialog && state.onDialogCancel) {
    state.portalDialog.removeEventListener('cancel', state.onDialogCancel, true);
  }
  state.el.hidden = true;
  state.el.remove?.();
  state.onBoundsChange?.(null);

  if (opts?.restoreFocus && state.opener && typeof state.opener.focus === 'function') {
    const connected = 'isConnected' in state.opener ? state.opener.isConnected !== false : true;
    if (connected) {
      try { state.opener.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }
}

function focusItemAt(state: ActiveMenuState, idx: number) {
  const btn = state.items[idx];
  if (btn && !btn.disabled) {
    try { btn.focus(); } catch { /* ignore */ }
  }
}

function nextEnabledIndex(items: HTMLButtonElement[], startIdx: number, dir: 1 | -1): number {
  const len = items.length;
  if (!len) return -1;
  for (let step = 1; step <= len; step++) {
    const idx = (startIdx + dir * step + len) % len;
    if (!items[idx].disabled) return idx;
  }
  return -1;
}

function handleOpenMenuKeyDown(event: KeyboardEvent) {
  const state = activeMenu;
  if (!state) return;

  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    closeContextMenu({ restoreFocus: true });
    return;
  }

  if (event.key === 'Tab') {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    closeContextMenu({ restoreFocus: true });
    return;
  }

  const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLButtonElement | null) : null;
  const curIdx = activeEl ? state.items.indexOf(activeEl) : -1;

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    event.stopPropagation();
    const next = nextEnabledIndex(state.items, curIdx < 0 ? -1 : curIdx, 1);
    if (next >= 0) focusItemAt(state, next);
    return;
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault();
    event.stopPropagation();
    const prev = nextEnabledIndex(state.items, curIdx < 0 ? 0 : curIdx, -1);
    if (prev >= 0) focusItemAt(state, prev);
    return;
  }

  if (event.key === 'Home') {
    event.preventDefault();
    event.stopPropagation();
    const first = state.items.findIndex(b => !b.disabled);
    if (first >= 0) focusItemAt(state, first);
    return;
  }

  if (event.key === 'End') {
    event.preventDefault();
    event.stopPropagation();
    for (let i = state.items.length - 1; i >= 0; i--) {
      if (!state.items[i].disabled) {
        focusItemAt(state, i);
        break;
      }
    }
    return;
  }

  if (event.key === 'Enter' || event.key === ' ') {
    if (curIdx >= 0 && !state.items[curIdx].disabled) {
      event.preventDefault();
      event.stopPropagation();
      state.items[curIdx].click();
    }
  }
}

export function openContextMenu(
  rawEntries: readonly ContextMenuEntry[],
  anchor: OpenContextMenuAnchor,
): boolean {
  closeContextMenu({ restoreFocus: false });

  const normalized = normalizeMenuEntries(rawEntries);
  if (!normalized.length) return false;
  const hasEnabled = normalized.some(e => e.type !== 'separator' && !e.disabled);
  if (!hasEnabled) return false;

  const menuEl = document.createElement('div');
  menuEl.className = 'trove-ctx-menu';
  menuEl.setAttribute('role', 'menu');
  menuEl.setAttribute('aria-label', '快捷操作菜单');
  menuEl.tabIndex = -1;
  // P0-2: Never let clicks inside the menu bubble out to document popovers (#dockModelPop / #chatHistoryPop)
  menuEl.addEventListener('click', e => e.stopPropagation());

  const buttons: HTMLButtonElement[] = [];
  const itemEntries: Exclude<ContextMenuEntry, { type: 'separator' }>[] = [];
  const hasCheckable = normalized.some(e => e.type !== 'separator' && typeof e.checked === 'boolean');

  for (const entry of normalized) {
    if (entry.type === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'trove-ctx-sep';
      sep.setAttribute('role', 'separator');
      menuEl.append(sep);
      continue;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'trove-ctx-item'
      + (entry.danger ? ' danger' : '')
      + (entry.checked === true ? ' is-checked' : '');
    btn.dataset.menuItemId = entry.id;
    const isCheckable = typeof entry.checked === 'boolean';
    btn.setAttribute(
      'role',
      isCheckable ? (entry.checkKind === 'radio' ? 'menuitemradio' : 'menuitemcheckbox') : 'menuitem',
    );
    if (isCheckable) btn.setAttribute('aria-checked', String(entry.checked));
    if (entry.disabled) {
      btn.disabled = true;
      btn.setAttribute('aria-disabled', 'true');
    }

    // Preserve text selection & input focus when clicking a menu item
    btn.addEventListener('mousedown', e => e.preventDefault());
    // Clear stale keyboard focus highlight on sibling item when pointer hovers another item
    btn.addEventListener('pointerenter', () => {
      const cur = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
      if (cur && cur !== btn && cur !== menuEl && typeof menuEl.contains === 'function' && menuEl.contains(cur)) {
        try { menuEl.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    });

    if (entry.icon) {
      const icoWrap = document.createElement('span');
      icoWrap.className = 'trove-ctx-ico-wrap';
      icoWrap.setAttribute('aria-hidden', 'true');
      icoWrap.innerHTML = renderIconSvg(entry.icon);
      btn.append(icoWrap);
    }

    const lbl = document.createElement('span');
    lbl.className = 'trove-ctx-label';
    lbl.textContent = entry.label;
    btn.append(lbl);

    if (entry.shortcut) {
      const kbd = document.createElement('span');
      kbd.className = 'trove-ctx-kbd';
      kbd.textContent = entry.shortcut;
      btn.append(kbd);
    }

    // P1-3: Keep a uniform checkmark slot across all rows when any item is checkable so shortcut columns stay aligned
    if (hasCheckable) {
      const chk = document.createElement('span');
      chk.className = 'trove-ctx-check';
      chk.setAttribute('aria-hidden', 'true');
      if (entry.checked === true) {
        chk.innerHTML = renderIconSvg('check', 'trove-ctx-check-ico');
      }
      btn.append(chk);
    }

    btn.addEventListener('click', e => {
      // P0-2: Stop propagation BEFORE closing menu or running onSelect so document click listeners don't close newly opened popovers
      e.stopPropagation();
      if (entry.disabled) return;
      if (!entry.keepOpen) {
        closeContextMenu({ restoreFocus: !entry.preventFocusRestore });
      }
      try {
        void Promise.resolve(entry.onSelect()).catch(err => {
          if (err) installedToast?.(String(err));
        });
      } catch (err) {
        if (err) installedToast?.(String(err));
      }
    });

    buttons.push(btn);
    itemEntries.push(entry);
    menuEl.append(btn);
  }

  // Top-Layer Portal: if triggered inside an open modal <dialog>, mount inside it
  const portalDialog = anchor.target && typeof anchor.target.closest === 'function'
    ? anchor.target.closest<HTMLDialogElement>('dialog[open]:not(.wb-panel)')
    : null;
  const hostEl: HTMLElement = portalDialog ?? document.body;
  hostEl.append(menuEl);

  const vw = typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024;
  const vh = typeof window !== 'undefined' ? (window.innerHeight || 720) : 720;

  // P0-1: Temporarily lift CSS max-height: calc(100vh - 16px) when host supports dynamic height expansion
  // so compact Quick Chat (76-82px viewport) measures the true intrinsic height of the menu.
  if (anchor.onBoundsChange) {
    menuEl.style.maxHeight = 'none';
  }
  const rect = typeof menuEl.getBoundingClientRect === 'function'
    ? menuEl.getBoundingClientRect()
    : { width: 210, height: normalized.length * 32 + 12 };
  const measuredW = rect.width > 0 ? rect.width : (menuEl.offsetWidth || 210);
  const intrinsicH = Math.max(
    rect.height > 0 ? rect.height : 0,
    menuEl.scrollHeight || 0,
    menuEl.offsetHeight || 0,
  );
  const measuredH = intrinsicH > 0 ? intrinsicH : (normalized.length * 32 + 12);

  // C3 + P0-1: Quick Chat dynamic window height expansion when menu exceeds compact viewport
  let effectiveVh = vh;
  let selfExpandingHeight: number | null = null;
  let selfExpandUntil = 0;
  if (anchor.onBoundsChange && anchor.y + measuredH + 12 > vh) {
    const desiredHeight = Math.min(480, Math.ceil(anchor.y + measuredH + 16));
    effectiveVh = Math.max(vh, desiredHeight);
    selfExpandingHeight = desiredHeight;
    selfExpandUntil = Date.now() + 450;
    anchor.onBoundsChange(desiredHeight);
  }

  const applyPosition = (viewportWidth: number, viewportHeight: number) => {
    const pos = computeContextMenuPosition({
      anchorX: anchor.x,
      anchorY: anchor.y,
      menuWidth: measuredW,
      menuHeight: measuredH,
      viewportWidth,
      viewportHeight,
    });
    menuEl.style.left = `${pos.left}px`;
    menuEl.style.top = `${pos.top}px`;
    menuEl.style.maxHeight = `${pos.maxHeight}px`;
    menuEl.style.transformOrigin = pos.transformOrigin;
  };
  applyPosition(vw, effectiveVh);

  const openerEl = anchor.opener ?? (typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null);

  const onPointerDown = (e: Event) => {
    const target = e.target as Node | null;
    if (target && typeof menuEl.contains === 'function' && menuEl.contains(target)) return;
    if (
      openerEl
      && target
      && (target === openerEl || (typeof openerEl.contains === 'function' && openerEl.contains(target)))
    ) {
      lastOutsideCloseOpener = openerEl;
      lastOutsideCloseAt = Date.now();
    }
    closeContextMenu({ restoreFocus: false });
  };
  const onScroll = (e: Event) => {
    const target = e.target as Node | null;
    if (target && (target === menuEl || (typeof menuEl.contains === 'function' && menuEl.contains(target)))) return;
    closeContextMenu({ restoreFocus: false });
  };
  const onBlur = () => closeContextMenu({ restoreFocus: false });
  const onResize = () => {
    // P0-1: Ignore self-triggered programmatic vertical height expansion from Quick Chat set_quick_chat_height
    if (selfExpandingHeight !== null && Date.now() <= selfExpandUntil) {
      const curW = typeof window !== 'undefined' ? (window.innerWidth || vw) : vw;
      const curH = typeof window !== 'undefined' ? (window.innerHeight || vh) : vh;
      if (Math.abs(curW - vw) < 2 && curH >= vh) {
        applyPosition(curW, Math.max(curH, selfExpandingHeight));
        return;
      }
    }
    closeContextMenu({ restoreFocus: false });
  };
  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.hidden) {
      closeContextMenu({ restoreFocus: false });
    }
  };

  document.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onResize);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);

  let onDialogCancel: ((e: Event) => void) | null = null;
  if (portalDialog) {
    onDialogCancel = (e: Event) => {
      if (isContextMenuOpen()) {
        e.preventDefault();
        closeContextMenu({ restoreFocus: true });
      }
    };
    portalDialog.addEventListener('cancel', onDialogCancel, true);
  }

  activeMenu = {
    el: menuEl,
    items: buttons,
    entries: itemEntries,
    opener: openerEl,
    portalDialog,
    onDialogCancel,
    onBoundsChange: anchor.onBoundsChange,
    cleanupDynamicListeners() {
      if (typeof document !== 'undefined') {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('visibilitychange', onVisibility);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onResize);
        window.removeEventListener('blur', onBlur);
      }
    },
  };

  // P1-2: Focus the first enabled menuitem when opened via keyboard (Shift+F10 / ContextMenu)
  // so WCAG Focus Visible is immediately satisfied and Enter/Space works right away.
  const firstEnabled = buttons.findIndex(b => !b.disabled);
  if (anchor.keyboardTriggered && firstEnabled >= 0) {
    try { buttons[firstEnabled].focus({ preventScroll: true }); } catch { /* ignore */ }
  } else if (firstEnabled >= 0) {
    try { menuEl.focus({ preventScroll: true }); } catch { /* ignore */ }
  }

  return true;
}

/* ---------------- Global Context Menu Installer (C2) ---------------- */
function computeAnchorFromEvent(event: MouseEvent, target: HTMLElement): { x: number; y: number; keyboardTriggered: boolean } {
  const keyboardTriggered = event.button === 0 && event.clientX === 0 && event.clientY === 0;
  if (keyboardTriggered && typeof target.getBoundingClientRect === 'function') {
    const rect = target.getBoundingClientRect();
    return {
      x: Math.round(rect.left + Math.min(rect.width / 2, 24)),
      y: Math.round(rect.bottom + 4),
      keyboardTriggered: true,
    };
  }
  return { x: event.clientX, y: event.clientY, keyboardTriggered: false };
}

export function installGlobalContextMenu(options: GlobalContextMenuOptions): () => void {
  const { view, nativeWindows, toast, allowDevInspect = false, onMenuBoundsChange, invokeFn } = options;
  installedToast = toast;
  if (invokeFn) activeInvokeFn = invokeFn;

  // Built-in priority 10 fallback provider for generic editable inputs & read-only text selections
  const unregisterFallback = registerContextMenuProvider({
    id: 'builtin-editable-and-selection',
    priority: 10,
    match(ctx) {
      return Boolean(ctx.editable || (!ctx.sensitiveZone && ctx.selectionText.length > 0));
    },
    build(ctx) {
      if (ctx.editable) {
        return buildEditableMenuItems(ctx.editable, { nativeWindows, toast, invokeFn });
      }
      return buildReadonlySelectionMenuItems(ctx, toast);
    },
  });

  const onContextMenu = (event: MouseEvent) => {
    if (allowDevInspect && !nativeWindows && event.altKey && event.shiftKey) {
      return;
    }

    const rawTarget = event.target as HTMLElement | null;
    const target = rawTarget && rawTarget.nodeType === 1
      ? rawTarget
      : ((rawTarget as Node | null)?.parentElement ?? (document.activeElement as HTMLElement | null) ?? document.body);
    if (!target) return;

    // Ignore right-click directly inside our own menu
    if (typeof target.closest === 'function' && target.closest('.trove-ctx-menu')) {
      event.preventDefault();
      return;
    }

    event.preventDefault();

    const anchor = computeAnchorFromEvent(event, target);
    const editable = captureEditableSnapshot(target);
    const sensitiveZone = isSensitiveZoneElement(target) || Boolean(editable?.isSensitive);
    const selectionText = editable
      ? editable.selectedText
      : (typeof window !== 'undefined' ? (window.getSelection?.()?.toString() ?? '').trim() : '');

    const ctx: ContextMenuContext = {
      event,
      target,
      view,
      nativeWindows,
      keyboardTriggered: anchor.keyboardTriggered,
      selectionText,
      editable,
      sensitiveZone,
    };

    for (const provider of providers) {
      let matched = false;
      try { matched = provider.match(ctx); } catch { matched = false; }
      if (!matched) continue;
      let entries: ContextMenuEntry[] | null = null;
      try { entries = provider.build(ctx); } catch { entries = null; }
      if (entries && entries.length > 0) {
        const opened = openContextMenu(entries, {
          x: anchor.x,
          y: anchor.y,
          opener: (document.activeElement as HTMLElement | null) ?? target,
          target,
          keyboardTriggered: anchor.keyboardTriggered,
          onBoundsChange: onMenuBoundsChange,
        });
        if (opened) return;
      }
    }

    // Priority 0 silent fallback: native menu already prevented; close any previous menu
    closeContextMenu({ restoreFocus: false });
  };

  // C2: Lightweight permanent window-capture keydown gate registered BEFORE module listeners.
  // Zero idle cost when closed (immediate return on !activeMenu).
  const onWindowKeyDownCapture = (event: KeyboardEvent) => {
    if (activeMenu) {
      handleOpenMenuKeyDown(event);
      return;
    }
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      const target = (event.target as HTMLElement | null) ?? (document.activeElement as HTMLElement | null);
      if (!target) return;
      event.preventDefault();
      const synth = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 0,
        clientY: 0,
        button: 0,
      });
      target.dispatchEvent(synth);
    }
  };

  document.addEventListener('contextmenu', onContextMenu);
  window.addEventListener('keydown', onWindowKeyDownCapture, true);

  return () => {
    closeContextMenu({ restoreFocus: false });
    unregisterFallback();
    if (typeof document !== 'undefined') {
      document.removeEventListener('contextmenu', onContextMenu);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', onWindowKeyDownCapture, true);
    }
  };
}
