import { normalizeUiScaleMode, type UiScaleMode } from './hudLayout.ts';
import { normalizePerformanceMode, type PerformanceMode } from './hudPerf.ts';
import { normalizeHudTheme, type HudTheme } from './theme.ts';
import type { Period } from './trendingData.ts';

export interface HudPreferences {
  theme: HudTheme;
  performanceMode: PerformanceMode;
  uiScaleMode: UiScaleMode;
  autoOcclusionPause: boolean;
  hideDesktopIcons: boolean;
  orbitRotation: boolean;
  backgroundEffects: boolean;
  trendingPeriod: Period;
  trendingModelId: string;
}

const previewStorageKey = 'hud.preferences.v1';
const validPeriods: readonly Period[] = ['daily', 'weekly', 'monthly'];

export function defaultPreferences(): HudPreferences {
  return {
    theme: 'jarvis',
    performanceMode: 'standard',
    uiScaleMode: 'auto',
    autoOcclusionPause: true,
    hideDesktopIcons: true,
    orbitRotation: true,
    backgroundEffects: true,
    trendingPeriod: 'daily',
    trendingModelId: '',
  };
}

export function normalizePeriod(value: unknown): Period {
  return typeof value === 'string' && (validPeriods as readonly string[]).includes(value)
    ? value as Period
    : 'daily';
}

export function normalizePreferences(raw: unknown, legacyTrendingModelId = ''): HudPreferences {
  const base = defaultPreferences();
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const bool = (value: unknown, fallback: boolean) => typeof value === 'boolean' ? value : fallback;
  const rawModel = typeof data.trendingModelId === 'string' ? data.trendingModelId.trim() : '';
  const fallbackModel = typeof legacyTrendingModelId === 'string' ? legacyTrendingModelId.trim() : '';
  return {
    theme: normalizeHudTheme(data.theme),
    performanceMode: normalizePerformanceMode(data.performanceMode),
    uiScaleMode: normalizeUiScaleMode(data.uiScaleMode),
    autoOcclusionPause: bool(data.autoOcclusionPause, base.autoOcclusionPause),
    hideDesktopIcons: bool(data.hideDesktopIcons, base.hideDesktopIcons),
    orbitRotation: bool(data.orbitRotation, base.orbitRotation),
    backgroundEffects: bool(data.backgroundEffects, base.backgroundEffects),
    trendingPeriod: normalizePeriod(data.trendingPeriod),
    trendingModelId: (rawModel || fallbackModel).slice(0, 128),
  };
}

export function sameDesktopPreferences(a: HudPreferences, b: HudPreferences): boolean {
  return a.theme === b.theme
    && a.performanceMode === b.performanceMode
    && a.uiScaleMode === b.uiScaleMode
    && a.autoOcclusionPause === b.autoOcclusionPause
    && a.hideDesktopIcons === b.hideDesktopIcons
    && a.orbitRotation === b.orbitRotation
    && a.backgroundEffects === b.backgroundEffects;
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
