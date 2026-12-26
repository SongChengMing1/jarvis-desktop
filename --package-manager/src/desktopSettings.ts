import { invoke } from '@tauri-apps/api/core';
import {
  copyTextWithToast,
  registerContextMenuProvider,
  type ContextMenuEntry,
} from './contextMenu';
import {
  defaultAutostartStatus,
  describeAutostartStatus,
  loadPreviewAutostart,
  normalizeAutostartStatus,
  savePreviewAutostart,
  type AutostartStatus,
} from './autostart';
import type { CapsuleConfig, EdgeSide } from './capsule';
import {
  defaultDiagnostics,
  formatVersionBadge,
  normalizeDiagnostics,
} from './diagnostics';
import {
  normalizeFontSize,
  normalizeTheme,
  type FontSizePreset,
  type ThemeId,
} from './preferences';
import { flashSettingsSync } from './settings';

export interface DesktopSettingsHost {
  nativeWindows: boolean;
  toast: (message: string) => void;
  getState: () => {
    capsule: CapsuleConfig;
    hotkeyEnabled: boolean;
    hotkeyRegistered: boolean;
    hotkeyError: string | null;
  };
  getAppearance: () => { theme: ThemeId; fontSize: FontSizePreset };
  onChangeTheme: (theme: ThemeId) => Promise<void>;
  onChangeFontSize: (fontSize: FontSizePreset) => Promise<void>;
  onToggleHotkey: (enabled: boolean) => Promise<void>;
  onToggleCapsule: (enabled: boolean) => Promise<void>;
  onChangeSide: (side: EdgeSide) => Promise<void>;
  onResetCapsule: () => Promise<void>;
}

let recoveryToastShown = false;

export function bindDesktopSettingsControls(host: DesktopSettingsHost) {
  const { nativeWindows, toast } = host;
  const themeGrid = document.getElementById('appearanceThemes');
  const fontSizeBlade = document.getElementById('fontSizeBlade');
  const hotkeyInput = document.getElementById('prefQuickChatHotkey') as HTMLInputElement | null;
  const hotkeyBadge = document.getElementById('hotkeyStateBadge');
  const capsuleInput = document.getElementById('prefCapsuleEnabled') as HTMLInputElement | null;
  const sideBlade = document.getElementById('capsuleSideBlade');
  const resetBtn = document.getElementById('resetCapsuleBtn') as HTMLButtonElement | null;
  const autostartInput = document.getElementById('prefAutostart') as HTMLInputElement | null;
  const autostartBadge = document.getElementById('autostartStateBadge');
  const openLogsBtn = document.getElementById('openLogsDir') as HTMLButtonElement | null;
  const versionBadge = document.getElementById('appVersionBadge');
  const statusEl = document.getElementById('desktopSettingsStatus');

  const renderDesktopState = () => {
    const st = host.getState();
    const appearance = host.getAppearance();
    if (themeGrid) {
      for (const btn of Array.from(themeGrid.querySelectorAll<HTMLButtonElement>('button[data-theme-opt]'))) {
        const active = btn.dataset.themeOpt === appearance.theme;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-checked', String(active));
      }
    }
    if (fontSizeBlade) {
      for (const btn of Array.from(fontSizeBlade.querySelectorAll<HTMLButtonElement>('button[data-font-size]'))) {
        const active = btn.dataset.fontSize === appearance.fontSize;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    }
    if (hotkeyInput) hotkeyInput.checked = st.hotkeyEnabled;
    if (hotkeyBadge) {
      if (!st.hotkeyEnabled) {
        hotkeyBadge.textContent = '已关闭';
        hotkeyBadge.dataset.tone = 'muted';
      } else if (st.hotkeyError) {
        hotkeyBadge.textContent = '热键冲突';
        hotkeyBadge.dataset.tone = 'warn';
      } else {
        hotkeyBadge.textContent = nativeWindows ? (st.hotkeyRegistered ? '已生效' : '') : '预览可用';
        hotkeyBadge.dataset.tone = 'ok';
      }
    }
    if (statusEl) {
      if (st.hotkeyError) {
        statusEl.textContent = st.hotkeyError;
        statusEl.dataset.source = 'hotkey';
      } else if (statusEl.dataset.source === 'hotkey') {
        statusEl.textContent = '';
        delete statusEl.dataset.source;
      }
    }
    if (capsuleInput) capsuleInput.checked = st.capsule.enabled;
    if (sideBlade) {
      for (const btn of Array.from(sideBlade.querySelectorAll<HTMLButtonElement>('button[data-side]'))) {
        btn.classList.toggle('active', btn.dataset.side === st.capsule.side);
      }
    }
  };

  let autostartStatus: AutostartStatus = nativeWindows
    ? defaultAutostartStatus(true)
    : loadPreviewAutostart();
  const renderAutostart = () => {
    const vm = describeAutostartStatus(autostartStatus, nativeWindows);
    if (autostartInput) {
      autostartInput.checked = vm.checked;
      autostartInput.disabled = vm.disabled;
    }
    if (autostartBadge) {
      autostartBadge.textContent = vm.badgeText;
      autostartBadge.dataset.tone = vm.badgeTone;
    }
  };

  renderDesktopState();
  renderAutostart();

  if (themeGrid) {
    for (const btn of Array.from(themeGrid.querySelectorAll<HTMLButtonElement>('button[data-theme-opt]'))) {
      btn.onclick = () => {
        const nextTheme = normalizeTheme(btn.dataset.themeOpt);
        void host.onChangeTheme(nextTheme)
          .then(() => {
            renderDesktopState();
            flashSettingsSync('✓ 已同步');
          })
          .catch(err => toast(String(err)));
      };
    }
  }

  if (fontSizeBlade) {
    for (const btn of Array.from(fontSizeBlade.querySelectorAll<HTMLButtonElement>('button[data-font-size]'))) {
      btn.onclick = () => {
        const nextSize = normalizeFontSize(btn.dataset.fontSize);
        void host.onChangeFontSize(nextSize)
          .then(() => {
            renderDesktopState();
            flashSettingsSync('✓ 已同步');
          })
          .catch(err => toast(String(err)));
      };
    }
  }

  if (nativeWindows) {
    void invoke<unknown>('get_autostart_status')
      .then(raw => { autostartStatus = normalizeAutostartStatus(raw); renderAutostart(); })
      .catch(() => {});
    void invoke<unknown>('get_app_diagnostics')
      .then(raw => {
        const diag = normalizeDiagnostics(raw, true);
        if (versionBadge) versionBadge.textContent = formatVersionBadge(diag.version);
        if (diag.configRecoveryBackup && !recoveryToastShown) {
          recoveryToastShown = true;
          toast('检测到配置文件异常，已自动备份并恢复默认设置');
        }
      })
      .catch(() => {
        if (versionBadge) versionBadge.textContent = formatVersionBadge(defaultDiagnostics(true).version);
      });
  } else if (versionBadge) {
    versionBadge.textContent = formatVersionBadge(defaultDiagnostics(false).version);
  }

  if (hotkeyInput) {
    hotkeyInput.onchange = async () => {
      const desired = hotkeyInput.checked;
      hotkeyInput.disabled = true;
      try {
        await host.onToggleHotkey(desired);
        if (statusEl) statusEl.textContent = '';
        toast(desired ? '已启用 Alt+Space 全局快捷键' : '已关闭全局快捷键');
      } catch (err) {
        if (statusEl) statusEl.textContent = typeof err === 'string' ? err : '快捷键设置失败';
        toast(typeof err === 'string' ? err : '快捷键设置失败');
      } finally {
        hotkeyInput.disabled = false;
        renderDesktopState();
      }
    };
  }

  if (capsuleInput) {
    capsuleInput.onchange = async () => {
      const desired = capsuleInput.checked;
      capsuleInput.disabled = true;
      try {
        await host.onToggleCapsule(desired);
        toast(desired ? '已显示侧边悬浮胶囊' : '已隐藏侧边悬浮胶囊');
      } catch (err) {
        toast(String(err));
      } finally {
        capsuleInput.disabled = false;
        renderDesktopState();
      }
    };
  }

  if (sideBlade) {
    for (const btn of Array.from(sideBlade.querySelectorAll<HTMLButtonElement>('button[data-side]'))) {
      btn.onclick = () => {
        const side = btn.dataset.side as EdgeSide;
        void host.onChangeSide(side)
          .then(() => {
            renderDesktopState();
            toast(`侧边胶囊已移至${side === 'left' ? '左侧' : '右侧'}边缘`);
          })
          .catch(err => toast(String(err)));
      };
    }
  }

  if (resetBtn) {
    resetBtn.onclick = () => {
      void host.onResetCapsule()
        .then(() => {
          renderDesktopState();
          toast('已重置侧边胶囊至右侧默认位置');
        })
        .catch(err => toast(String(err)));
    };
  }

  if (autostartInput) {
    autostartInput.onchange = async () => {
      const desired = autostartInput.checked;
      if (!nativeWindows) {
        savePreviewAutostart(desired);
        autostartStatus = loadPreviewAutostart();
        renderAutostart();
        toast(desired ? '已开启开机自启动（预览）' : '已关闭开机自启动（预览）');
        return;
      }
      autostartInput.disabled = true;
      try {
        const raw = await invoke<unknown>('set_autostart_enabled', { enabled: desired });
        autostartStatus = normalizeAutostartStatus(raw);
        if (statusEl) statusEl.textContent = '';
        toast(desired ? '已开启开机自启动' : '已关闭开机自启动');
      } catch (err) {
        autostartInput.checked = autostartStatus.enabled;
        if (statusEl) statusEl.textContent = typeof err === 'string' ? err : '开机自启动设置失败';
      } finally {
        renderAutostart();
      }
    };
  }

  if (openLogsBtn) {
    openLogsBtn.onclick = () => {
      if (!nativeWindows) {
        toast('浏览器预览模式下不生成本地日志');
        return;
      }
      void invoke('open_logs_dir').catch(err => toast(String(err)));
    };
  }

  registerContextMenuProvider({
    id: 'settings-diag-strip',
    priority: 60,
    match(ctx) {
      return typeof ctx.target.closest === 'function' && Boolean(ctx.target.closest('.diag-strip'));
    },
    build() {
      const checkBtn = document.getElementById('checkUpdateBtn') as HTMLButtonElement | null;
      const openUpdateBtn = document.getElementById('openUpdateDialogBtn') as HTMLButtonElement | null;
      const verText = versionBadge?.textContent?.trim() || '';
      const items: ContextMenuEntry[] = [
        {
          id: 'diag-check-update',
          label: '检查更新',
          icon: 'refresh',
          disabled: Boolean(checkBtn?.disabled),
          onSelect: () => checkBtn?.click(),
        },
      ];
      if (openUpdateBtn && !openUpdateBtn.hidden) {
        items.push({
          id: 'diag-open-update',
          label: '查看新版本详情',
          icon: 'info',
          preventFocusRestore: true,
          onSelect: () => openUpdateBtn.click(),
        });
      }
      if (verText) {
        items.push({
          id: 'diag-copy-ver',
          label: `复制当前版本号 (${verText})`,
          icon: 'copy',
          onSelect: () => void copyTextWithToast(verText, toast, '已复制版本号'),
        });
      }
      if (nativeWindows) {
        items.push({ type: 'separator' });
        items.push({
          id: 'diag-open-logs',
          label: '打开日志目录',
          icon: 'folder-open',
          onSelect: () => void invoke('open_logs_dir').catch(err => toast(String(err))),
        });
      }
      return items;
    },
  });

  return { renderDesktopState };
}
