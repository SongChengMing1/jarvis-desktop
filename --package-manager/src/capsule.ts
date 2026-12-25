export type EdgeSide = 'left' | 'right';

export interface CapsuleConfig {
  enabled: boolean;
  side: EdgeSide;
  yRatio: number;
}

export const CAPSULE_META = {
  width: 36,
  height: 96,
  windowWidth: 40,
  windowHeight: 96,
} as const;

const PREVIEW_STORAGE_KEY = 'trove.capsule.v1';

export function defaultCapsuleConfig(): CapsuleConfig {
  return {
    enabled: true,
    side: 'right',
    yRatio: 0.38,
  };
}

export function normalizeSide(value: unknown, fallback: EdgeSide = 'right'): EdgeSide {
  return value === 'left' || value === 'right' ? value : fallback;
}

export function normalizeRatio(value: unknown, fallback = 0.38): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

export function normalizeCapsuleConfig(raw: unknown): CapsuleConfig {
  const base = defaultCapsuleConfig();
  if (!raw || typeof raw !== 'object') return base;
  const src = raw as Record<string, unknown>;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    side: normalizeSide(src.side, base.side),
    yRatio: normalizeRatio(src.yRatio, base.yRatio),
  };
}

export function loadPreviewCapsule(): CapsuleConfig {
  try {
    return normalizeCapsuleConfig(JSON.parse(localStorage.getItem(PREVIEW_STORAGE_KEY) ?? 'null'));
  } catch {
    return defaultCapsuleConfig();
  }
}

export function savePreviewCapsule(config: CapsuleConfig): boolean {
  try {
    localStorage.setItem(PREVIEW_STORAGE_KEY, JSON.stringify(normalizeCapsuleConfig(config)));
    return true;
  } catch {
    return false;
  }
}

export function resolveCapsuleTop(
  config: CapsuleConfig,
  workHeight: number,
  capsuleHeight = CAPSULE_META.height,
  topMargin = 54,
  bottomMargin = 24,
): number {
  const minY = topMargin;
  const maxBottom = Math.max(minY + capsuleHeight, workHeight - bottomMargin);
  const span = Math.max(0, maxBottom - minY - capsuleHeight);
  return Math.round(minY + normalizeRatio(config.yRatio) * span);
}

export function capsuleFromPointer(
  clientX: number,
  clientY: number,
  viewportWidth: number,
  workHeight: number,
  enabled = true,
  capsuleHeight = CAPSULE_META.height,
  topMargin = 54,
  bottomMargin = 24,
): CapsuleConfig {
  const side: EdgeSide = clientX < viewportWidth / 2 ? 'left' : 'right';
  const minY = topMargin;
  const maxBottom = Math.max(minY + capsuleHeight, workHeight - bottomMargin);
  const span = Math.max(1, maxBottom - minY - capsuleHeight);
  const clampedTop = Math.max(minY, Math.min(minY + span, clientY - capsuleHeight / 2));
  return {
    enabled,
    side,
    yRatio: Math.max(0, Math.min(1, (clampedTop - minY) / span)),
  };
}
