import type { Period } from './trendingData.ts';

export type HudVisibility = 'active' | 'throttled' | 'paused';

export interface HudPreferences {
  trendingPeriod: Period;
  trendingModelId: string;
  quickChatHotkeyEnabled: boolean;
}

const previewStorageKey = 'hud.preferences.v1';
const validPeriods: readonly Period[] = ['daily', 'weekly', 'monthly'];

export function defaultPreferences(): HudPreferences {
  return {
    trendingPeriod: 'daily',
    trendingModelId: '',
    quickChatHotkeyEnabled: true,
  };
}

export function normalizePeriod(value: unknown): Period {
  return typeof value === 'string' && (validPeriods as readonly string[]).includes(value)
    ? value as Period
    : 'daily';
}

export function normalizePreferences(raw: unknown, legacyTrendingModelId = ''): HudPreferences {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const rawModel = typeof data.trendingModelId === 'string' ? data.trendingModelId.trim() : '';
  const fallbackModel = typeof legacyTrendingModelId === 'string' ? legacyTrendingModelId.trim() : '';
  return {
    trendingPeriod: normalizePeriod(data.trendingPeriod),
    trendingModelId: (rawModel || fallbackModel).slice(0, 128),
    quickChatHotkeyEnabled: typeof data.quickChatHotkeyEnabled === 'boolean'
      ? data.quickChatHotkeyEnabled
      : true,
  };
}

export function sameTrendingPreferences(a: HudPreferences, b: HudPreferences): boolean {
  return a.trendingPeriod === b.trendingPeriod
    && a.trendingModelId === b.trendingModelId;
}

export function loadPreviewPreferences(legacyTrendingModelId = ''): HudPreferences {
  try {
    const raw = JSON.parse(localStorage.getItem(previewStorageKey) ?? 'null');
    return normalizePreferences(raw, legacyTrendingModelId);
  } catch {
    return normalizePreferences(null, legacyTrendingModelId);
  }
}

export function savePreviewPreferences(preferences: HudPreferences): boolean {
  try {
    localStorage.setItem(previewStorageKey, JSON.stringify(preferences));
    return true;
  } catch {
    return false;
  }
}
