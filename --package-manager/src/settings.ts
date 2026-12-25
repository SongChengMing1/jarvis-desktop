import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export type SettingsSection = 'models' | 'feeds' | 'trending' | 'cloud' | 'desktop';

const SECTION_LABELS: Record<SettingsSection, string> = {
  models: 'AI 模型',
  feeds: '每日新闻',
  trending: 'GitHub 热榜',
  cloud: '云端连接',
  desktop: '外观与入口',
};

const dirtySections = new Set<SettingsSection>();
const resetHandlers = new Map<SettingsSection, () => void>();
let currentSection: SettingsSection = 'models';
let pendingAction:
  | { kind: 'switch'; target: SettingsSection }
  | { kind: 'close' }
  | { kind: 'leave'; onLeave: () => void }
  | null = null;
let syncBadgeTimer: number | undefined;
let closeHandler: (() => void) | null = null;
let openHandler: ((section: SettingsSection) => void) | null = null;
let standaloneWindowMode = false;

export function configureSettingsHost(options: {
  standalone?: boolean;
  onOpen?: (section: SettingsSection) => void;
  onClose?: () => void;
}) {
  standaloneWindowMode = !!options.standalone;
  openHandler = options.onOpen ?? null;
  closeHandler = options.onClose ?? null;
}

export function flashSettingsSync(message = '✓ 已同步') {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  const badge = document.getElementById('settingsLiveSync');
  if (!badge) return;
  badge.textContent = message;
  badge.classList.add('show');
  if (typeof window !== 'undefined') {
    window.clearTimeout(syncBadgeTimer);
    syncBadgeTimer = window.setTimeout(() => badge.classList.remove('show'), 1400);
  }
}

function getDialog() {
  return typeof document.getElementById === 'function'
    ? document.getElementById('settingsDialog') as (HTMLElement & { open?: boolean; showModal?: () => void; close?: () => void }) | null
    : null;
}

function isDialogOpen(dialog: ReturnType<typeof getDialog>): boolean {
  if (!dialog) return false;
  if (standaloneWindowMode) return !dialog.hidden;
  if (typeof dialog.open === 'boolean') return dialog.open;
  return !dialog.hidden;
}

function performClose(dialog: ReturnType<typeof getDialog>) {
  if (closeHandler) {
    closeHandler();
    return;
  }
  if (dialog && typeof dialog.close === 'function') {
    dialog.close();
  } else if (dialog) {
    dialog.hidden = true;
    dialog.dispatchEvent(new Event('close'));
  }
}

function navButtons() {
  return typeof document.querySelectorAll === 'function'
    ? Array.from(document.querySelectorAll<HTMLButtonElement>('#settingsNav button'))
    : [];
}

function updateNavBadges() {
  for (const button of navButtons()) {
    const section = button.dataset.section as SettingsSection | undefined;
    if (!section) continue;
    button.dataset.dirty = dirtySections.has(section) ? 'true' : 'false';
  }
}

function hideUnsavedBanner() {
  pendingAction = null;
  const banner = document.getElementById('settingsUnsaved');
  if (banner) banner.hidden = true;
}

function showUnsavedBanner(
  sections: SettingsSection[],
  action:
    | { kind: 'switch'; target: SettingsSection }
    | { kind: 'close' }
    | { kind: 'leave'; onLeave: () => void },
) {
  pendingAction = action;
  const banner = document.getElementById('settingsUnsaved');
  const text = document.getElementById('settingsUnsavedText');
  if (!banner || !text) {
    discardPending();
    return;
  }
  const names = sections.map(section => `「${SECTION_LABELS[section]}」`).join('、');
  text.textContent = action.kind === 'close'
    ? `${names}有未保存的修改。是否放弃修改并关闭设置？`
    : action.kind === 'leave'
      ? `${names}有未保存的修改。是否放弃修改并离开设置？`
      : `${names}有未保存的修改。是否放弃修改并切换到「${SECTION_LABELS[action.target]}」？`;
  banner.hidden = false;
  const keep = document.getElementById('settingsKeepEditing') as HTMLButtonElement | null;
  keep?.focus();
}

export function applySection(section: SettingsSection) {
  currentSection = section;
  hideUnsavedBanner();
  for (const button of navButtons()) {
    const selected = button.dataset.section === section;
    button.setAttribute('aria-pressed', String(selected));
    const panelId = button.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    if (panel) panel.hidden = !selected;
  }
  const main = document.getElementById('settingsMain');
  if (main) main.scrollTop = 0;
  const dialog = getDialog();
  if (dialog) {
    dialog.scrollTop = 0;
    if (typeof CustomEvent === 'function') {
      dialog.dispatchEvent(new CustomEvent('settings-section-changed', { detail: section }));
    }
  }
}

function discardPending() {
  const action = pendingAction;
  hideUnsavedBanner();
  if (!action) return;
  if (action.kind === 'switch') {
    resetHandlers.get(currentSection)?.();
    dirtySections.delete(currentSection);
    updateNavBadges();
    applySection(action.target);
    return;
  }
  for (const section of [...dirtySections]) {
    resetHandlers.get(section)?.();
    dirtySections.delete(section);
  }
  updateNavBadges();
  if (action.kind === 'leave') {
    action.onLeave();
    return;
  }
  performClose(getDialog());
}

export function setSectionDirty(section: SettingsSection, dirty: boolean) {
  if (dirty) dirtySections.add(section);
  else dirtySections.delete(section);
  updateNavBadges();
  if (!dirty && pendingAction) {
    if (pendingAction.kind === 'switch' && !dirtySections.has(currentSection)) hideUnsavedBanner();
    else if ((pendingAction.kind === 'close' || pendingAction.kind === 'leave') && dirtySections.size === 0) hideUnsavedBanner();
  }
}

export function registerSectionReset(section: SettingsSection, handler: () => void) {
  resetHandlers.set(section, handler);
}

export function notifyModelsChanged() {
  const dialog = getDialog();
  dialog?.dispatchEvent(new Event('models-changed'));
}

export function requestSectionChange(target: SettingsSection) {
  if (target === currentSection) {
    hideUnsavedBanner();
    return;
  }
  if (dirtySections.has(currentSection)) {
    showUnsavedBanner([currentSection], { kind: 'switch', target });
    return;
  }
  applySection(target);
}

export function requestCloseSettings() {
  const dialog = getDialog();
  if (!isDialogOpen(dialog)) return;
  if (dirtySections.size > 0) {
    showUnsavedBanner([...dirtySections], { kind: 'close' });
    return;
  }
  hideUnsavedBanner();
  performClose(dialog);
}

export function requestLeaveSettings(onLeave: () => void) {
  if (dirtySections.size > 0) {
    showUnsavedBanner([...dirtySections], { kind: 'leave', onLeave });
    return;
  }
  hideUnsavedBanner();
  onLeave();
}

export function openSettings(section: SettingsSection = 'models') {
  if (openHandler) {
    openHandler(section);
    return;
  }
  const dialog = getDialog();
  if (!dialog) {
    void invoke('show_main_workbench', { tab: 'settings', section }).catch(() => {});
    return;
  }
  if (!isDialogOpen(dialog)) {
    dirtySections.clear();
    updateNavBadges();
    hideUnsavedBanner();
    dialog.dispatchEvent(new Event('prepare-settings'));
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.hidden = false;
    applySection(section);
    return;
  }
  requestSectionChange(section);
}

export function setupSettings(native: boolean, toast: (message: string) => void) {
  const dialog = getDialog();
  const openBtn = document.getElementById('openSettings');
  const closeBtn = document.getElementById('closeSettings');
  const keepBtn = document.getElementById('settingsKeepEditing');
  const discardBtn = document.getElementById('settingsDiscardChanges');

  if (openBtn) openBtn.onclick = () => openSettings();
  if (closeBtn) closeBtn.onclick = () => requestCloseSettings();
  if (keepBtn) keepBtn.onclick = () => hideUnsavedBanner();
  if (discardBtn) discardBtn.onclick = () => discardPending();

  for (const button of navButtons()) {
    button.onclick = () => requestSectionChange(button.dataset.section as SettingsSection);
  }

  dialog?.addEventListener('cancel', event => {
    if (dirtySections.size > 0) {
      event.preventDefault();
      showUnsavedBanner([...dirtySections], { kind: 'close' });
    }
  });
  dialog?.addEventListener('close', () => {
    dirtySections.clear();
    updateNavBadges();
    hideUnsavedBanner();
  });

  if (native) {
    void listen<string>('jarvis:navigate-section', event => {
      const target = event.payload as SettingsSection;
      if (target && target in SECTION_LABELS) {
        dirtySections.clear();
        updateNavBadges();
        dialog?.dispatchEvent(new Event('prepare-settings'));
        applySection(target);
      }
    }).catch(() => toast('设置页签同步不可用'));
  }
}
