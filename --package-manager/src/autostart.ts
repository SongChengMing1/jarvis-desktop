export interface AutostartStatus {
  enabled: boolean;
  supported: boolean;
  disabledBySystem: boolean;
  pathMatchesCurrent: boolean;
  isDevBuild: boolean;
  registeredCommand: string | null;
}

export type AutostartBadgeTone = 'default' | 'live' | 'cost';

export interface AutostartPresentation {
  checked: boolean;
  disabled: boolean;
  badgeText: string;
  badgeTone: AutostartBadgeTone;
  tip: string;
}

const previewStorageKey = 'hud.autostart.preview.v1';

export function defaultAutostartStatus(supported = false): AutostartStatus {
  return {
    enabled: false,
    supported,
    disabledBySystem: false,
    pathMatchesCurrent: false,
    isDevBuild: false,
    registeredCommand: null,
  };
}

export function normalizeAutostartStatus(raw: unknown, supported = true): AutostartStatus {
  const base = defaultAutostartStatus(supported);
  if (!raw || typeof raw !== 'object') return base;
  const data = raw as Record<string, unknown>;
  const registeredCommand = typeof data.registeredCommand === 'string' && data.registeredCommand.trim()
    ? data.registeredCommand.trim()
    : null;
  const disabledBySystem = typeof data.disabledBySystem === 'boolean' ? data.disabledBySystem : false;
  return {
    enabled: typeof data.enabled === 'boolean' ? data.enabled : false,
    supported: typeof data.supported === 'boolean' ? data.supported : supported,
    disabledBySystem,
    pathMatchesCurrent: typeof data.pathMatchesCurrent === 'boolean' ? data.pathMatchesCurrent : false,
    isDevBuild: typeof data.isDevBuild === 'boolean' ? data.isDevBuild : false,
    registeredCommand,
  };
}

export function describeAutostartStatus(status: AutostartStatus, native: boolean): AutostartPresentation {
  if (!native) {
    return {
      checked: status.enabled,
      disabled: false,
      badgeText: status.enabled ? '预览 · 已开启' : '预览 · 已关闭',
      badgeTone: status.enabled ? 'live' : 'default',
      tip: status.enabled
        ? '浏览器预览模式：当前仅在 localStorage 模拟开机自启动开启状态。在 Windows 桌面版中会写入当前用户 HKCU\\...\\Run 注册表，无需管理员权限。'
        : '浏览器预览模式：当前仅在 localStorage 模拟开机自启动状态。在 Windows 桌面版中切换后会即时同步至系统登录启动项。',
    };
  }

  if (!status.supported) {
    return {
      checked: false,
      disabled: true,
      badgeText: '当前环境不可用',
      badgeTone: 'default',
      tip: '当前运行环境不支持 Windows 登录自动启动设置。',
    };
  }

  const devNote = status.isDevBuild ? ' 当前为开发构建，建议安装正式版安装包验证完整重启自启。' : '';

  if (status.disabledBySystem) {
    return {
      checked: false,
      disabled: false,
      badgeText: '已被系统禁用',
      badgeTone: 'cost',
      tip: `检测到 Windows 任务管理器已禁用该启动项；重新开启此开关将自动清理禁用标记并恢复登录自启动。${devNote}`,
    };
  }

  if (status.enabled && !status.pathMatchesCurrent) {
    return {
      checked: true,
      disabled: false,
      badgeText: '指向其他路径',
      badgeTone: 'cost',
      tip: `注册表已开启自启动，但当前登记的程序路径与本实例不一致${status.registeredCommand ? `（${status.registeredCommand}）` : ''}；关闭后再开启可切换为当前实例。${devNote}`,
    };
  }

  if (status.enabled) {
    return {
      checked: true,
      disabled: false,
      badgeText: '已启用',
      badgeTone: 'live',
      tip: `Windows 登录后自动以单实例模式（--autostart）启动当前用户 HUD，无需管理员权限；关闭开关后立即移除注册表项。${devNote}`,
    };
  }

  return {
    checked: false,
    disabled: false,
    badgeText: '未启用',
    badgeTone: 'default',
    tip: `写入当前用户 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run（附带 --autostart 参数），无需管理员权限；卸载正式版时会自动清理。${devNote}`,
  };
}

export function loadPreviewAutostart(): AutostartStatus {
  try {
    const raw = JSON.parse(localStorage.getItem(previewStorageKey) ?? 'false');
    const enabled = raw === true;
    return {
      ...defaultAutostartStatus(true),
      enabled,
      pathMatchesCurrent: enabled,
    };
  } catch {
    return defaultAutostartStatus(true);
  }
}

export function savePreviewAutostart(enabled: boolean): boolean {
  try {
    localStorage.setItem(previewStorageKey, JSON.stringify(enabled));
    return true;
  } catch {
    return false;
  }
}
