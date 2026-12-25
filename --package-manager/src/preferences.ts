import type { Period } from './trendingData.ts';

export type HudVisibility = 'active' | 'throttled' | 'paused';
export type ThemeId = 'ivory' | 'sage' | 'espresso' | 'slate';
export type FontSizePreset = 'compact' | 'standard' | 'comfortable' | 'large';

export interface AppearancePreferences {
  theme: ThemeId;
  fontSize: FontSizePreset;
}

export interface HudPreferences extends AppearancePreferences {
  trendingPeriod: Period;
  trendingModelId: string;
  quickChatHotkeyEnabled: boolean;
}

export const APPEARANCE_CACHE_KEY = 'trove.appearance.v1';
export const VALID_THEMES: readonly ThemeId[] = ['ivory', 'sage', 'espresso', 'slate'];
export const VALID_FONT_SIZES: readonly FontSizePreset[] = ['compact', 'standard', 'comfortable', 'large'];

const previewStorageKey = 'hud.preferences.v1';
const validPeriods: readonly Period[] = ['daily', 'weekly', 'monthly'];

export function defaultPreferences(): HudPreferences {
  return {
    trendingPeriod: 'daily',
    trendingModelId: '',
    quickChatHotkeyEnabled: true,
    theme: 'ivory',
    fontSize: 'standard',
  };
}

export function normalizePeriod(value: unknown): Period {
  return typeof value === 'string' && (validPeriods as readonly string[]).includes(value)
    ? value as Period
    : 'daily';
}

export function normalizeTheme(value: unknown): ThemeId {
  const clean = typeof value === 'string' ? value.trim() : '';
  return (VALID_THEMES as readonly string[]).includes(clean) ? clean as ThemeId : 'ivory';
}

export function normalizeFontSize(value: unknown): FontSizePreset {
  const clean = typeof value === 'string' ? value.trim() : '';
  return (VALID_FONT_SIZES as readonly string[]).includes(clean) ? clean as FontSizePreset : 'standard';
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
    theme: normalizeTheme(data.theme),
    fontSize: normalizeFontSize(data.fontSize),
  };
}

export function sameTrendingPreferences(a: HudPreferences, b: HudPreferences): boolean {
  return a.trendingPeriod === b.trendingPeriod
    && a.trendingModelId === b.trendingModelId;
}

export function loadCachedAppearance(): AppearancePreferences {
  try {
    const raw = JSON.parse(localStorage.getItem(APPEARANCE_CACHE_KEY) ?? 'null') as Record<string, unknown> | null;
    return {
      theme: normalizeTheme(raw?.theme),
      fontSize: normalizeFontSize(raw?.fontSize),
    };
  } catch {
    return { theme: 'ivory', fontSize: 'standard' };
  }
}

export function saveCachedAppearance(theme: ThemeId, fontSize: FontSizePreset): boolean {
  try {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({
      theme: normalizeTheme(theme),
      fontSize: normalizeFontSize(fontSize),
    }));
    return true;
  } catch {
    return false;
  }
}

export function applyAppearanceToDocument(
  theme: ThemeId,
  fontSize: FontSizePreset,
  doc: Pick<Document, 'documentElement'> | undefined = typeof document !== 'undefined' ? document : undefined,
): AppearancePreferences {
  const normalized: AppearancePreferences = {
    theme: normalizeTheme(theme),
    fontSize: normalizeFontSize(fontSize),
  };
  if (doc?.documentElement?.dataset) {
    doc.documentElement.dataset.theme = normalized.theme;
    doc.documentElement.dataset.fontSize = normalized.fontSize;
  }
  return normalized;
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
  const normalized = normalizePreferences(preferences);
  saveCachedAppearance(normalized.theme, normalized.fontSize);
  try {
    localStorage.setItem(previewStorageKey, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}
