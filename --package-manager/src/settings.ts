import { listen } from '@tauri-apps/api/event';

export type SettingsSection = 'models' | 'feeds' | 'trending' | 'horizon' | 'desktop';

const SECTION_LABELS: Record<SettingsSection, string> = {
  models: 'AI 模型',
  feeds: '新闻资讯',
  trending: 'GitHub 趋势',
  horizon: '认知视界',
  desktop: '桌面与性能',
};

const dirtySections = new Set<SettingsSection>();
const resetHandlers = new Map<SettingsSection, () => void>();
let currentSection: SettingsSection = 'models';
let pendingAction: { kind: 'switch'; target: SettingsSection } | { kind: 'close' } | null = null;
let syncBadgeTimer: number | undefined;
const DEFAULT_INSPECTOR_TIP = '悬停或聚焦任意配置项，此处即时显示技术规格、隐私边界与性能说明。';

export function flashSettingsSync(message = '✓ 已即时同步至桌面') {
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

export function setInspectorTip(tip: string) {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  const text = document.getElementById('settingsInspectorText');
  if (text) text.textContent = tip || DEFAULT_INSPECTOR_TIP;
}

function getDialog() {
  return typeof document.getElementById === 'function'
    ? document.getElementById('settingsDialog') as HTMLDialogElement | null
    : null;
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

function showUnsavedBanner(sections: SettingsSection[], action: { kind: 'switch'; target: SettingsSection } | { kind: 'close' }) {
  pendingAction = action;
  const banner = document.getElementById('settingsUnsaved');
  const text = document.getElementById('settingsUnsavedText');
  if (!banner || !text) {
    // Fallback when running in minimal test DOMs without the banner element.
    discardPending();
    return;
  }
  const names = sections.map(section => `「${SECTION_LABELS[section]}」`).join('、');
  text.textContent = action.kind === 'close'
    ? `${names}有未保存的修改。是否放弃修改并关闭设置？`
    : `${names}有未保存的修改。是否放弃修改并切换到「${SECTION_LABELS[action.target]}」？`;
  banner.hidden = false;
  const keep = document.getElementById('settingsKeepEditing') as HTMLButtonElement | null;
  keep?.focus();
}

function applySection(section: SettingsSection) {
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
  getDialog()?.close();
}

export function setSectionDirty(section: SettingsSection, dirty: boolean) {
  if (dirty) dirtySections.add(section);
  else dirtySections.delete(section);
  updateNavBadges();
  if (!dirty && pendingAction) {
    if (pendingAction.kind === 'switch' && !dirtySections.has(currentSection)) hideUnsavedBanner();
    else if (pendingAction.kind === 'close' && dirtySections.size === 0) hideUnsavedBanner();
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
  if (!dialog?.open) return;
  if (dirtySections.size > 0) {
    showUnsavedBanner([...dirtySections], { kind: 'close' });
    return;
  }
  hideUnsavedBanner();
  dialog.close();
}

export function openSettings(section: SettingsSection = 'models') {
  const dialog = getDialog();
  if (!dialog) return;
  if (!dialog.open) {
    dirtySections.clear();
    updateNavBadges();
    hideUnsavedBanner();
    dialog.dispatchEvent(new Event('prepare-settings'));
    dialog.showModal();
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
    setInspectorTip(DEFAULT_INSPECTOR_TIP);
  });

  // Telemetry Inspector Bar: show contextual engineering/privacy spec on hover or focus.
  const inspectTarget = (event: Event) => {
    const target = event.target;
    if (!(target && typeof (target as HTMLElement).closest === 'function')) return;
    const host = (target as HTMLElement).closest<HTMLElement>('[data-tip]');
    if (host?.dataset?.tip) setInspectorTip(host.dataset.tip);
  };
  dialog?.addEventListener('mouseover', inspectTarget);
  dialog?.addEventListener('focusin', inspectTarget);
  dialog?.addEventListener('mouseleave', () => setInspectorTip(DEFAULT_INSPECTOR_TIP));

  if (native) void listen('open-settings', () => openSettings()).catch(() => toast('托盘设置入口不可用'));
}
