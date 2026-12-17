import { domainOf, eligible, planDay, preferences, type Profile, type Rotation, type PickSlot } from './horizonRecommendations.ts';

export interface HorizonCard {
  id: string;
  field: string;
  title: string;
  term: string;
  glyph: string;
  question: string;
  summary: string;
  example: string;
  prompt: string;
  source: string;
}

export interface Note { reason: string; example: string; prompt: string }
export interface Batch {
  day: string;
  picks: PickSlot[];
  rotation: Rotation;
  notes: Record<string, Note>;
}

export interface ReadingState {
  day: string;
  daily: string[];
  current: string;
  history: string[];
  saved: string[];
  asked: string[];
  signals: Record<string, { read?: number; saved?: number; asked?: number }>;
  rotation?: Rotation;
  reasons: string[];
  notes: Record<string, Note>;
}

export function localDay(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(value => String(value).padStart(2, '0')).join('-');
}

export function restoreReading(json: string | null, cards: HorizonCard[]): ReadingState {
  const valid = new Set(cards.map(card => card.id));
  const ids = (list: unknown): string[] =>
    Array.isArray(list) ? [...new Set(list.filter(id => valid.has(id)))] : [];
  let data: Partial<ReadingState> & { known?: string[] } = {};
  try { data = JSON.parse(json ?? '{}') ?? {}; } catch { /* Start fresh after corrupt storage. */ }
  const daily = ids(data.daily).slice(0, 7);
  const signals: ReadingState['signals'] = {};
  for (const [id, signal] of Object.entries(data.signals ?? {})) {
    if (valid.has(id) && signal && typeof signal === 'object') signals[id] = signal;
  }
  return {
    day: typeof data.day === 'string' && Array.isArray(data.daily) && daily.length === data.daily.length
      ? data.day : '',
    daily,
    current: daily.includes(data.current) ? data.current : daily[0] ?? '',
    history: ids([...ids(data.history), ...ids(data.known)]),
    saved: ids(data.saved),
    asked: ids(data.asked),
    signals,
    rotation: data.rotation,
    reasons: Array.isArray(data.reasons) && data.reasons.length === daily.length
      && data.reasons.every(reason => typeof reason === 'string')
      ? data.reasons.map(reason => reason.replace(/ · (?:入门|基础|进阶|深入|专业)$/, '')) : [],
    notes: Object.fromEntries(Object.entries(data.notes ?? {}).filter(([id, note]) =>
      valid.has(id) && note && [note.reason, note.example, note.prompt].every(v => typeof v === 'string'))),
  };
}

export function startDay(state: ReadingState, cards: HorizonCard[], day: string, prefs = preferences(),
  profile?: Profile, prepared?: Batch) {
  if (state.day === day) return;
  const allowed = new Set(eligible(state, cards, prefs).map(c => c.id));
  const ready = prepared?.day === day && prepared.picks.length === Math.min(allowed.size, prefs.count)
    && new Set(prepared.picks.map(p => p.id)).size === prepared.picks.length && prepared.picks.every(p => allowed.has(p.id));
  const { picks, rotation } = ready ? prepared : planDay(state, cards, prefs, profile);
  state.day = day;
  state.rotation = rotation;
  state.daily = picks.map(item => item.id);
  state.reasons = picks.map(item => item.reason);
  state.current = state.daily[0] ?? '';
  if (ready) Object.assign(state.notes, prepared.notes);
}

export function markRead(state: ReadingState, id: string) {
  if (state.history.includes(id)) return;
  state.history.unshift(id);
  (state.signals[id] ??= {}).read = Date.now();
}

export function toggleSave(state: ReadingState, id: string) {
  const index = state.saved.indexOf(id);
  const signal = state.signals[id] ??= {};
  if (index < 0) {
    state.saved.unshift(id);
    signal.saved = Date.now();
  } else {
    state.saved.splice(index, 1);
    delete signal.saved;
  }
}

export function markAsked(state: ReadingState, id: string) {
  state.asked = [id, ...state.asked.filter(item => item !== id)];
  (state.signals[id] ??= {}).asked = Date.now();
}

// One observation per concept. Newer signals carry more weight, with a small
// denominator prior to avoid overreacting to a single impression.
export function feedbackSummary(state: ReadingState, cards: HorizonCard[], now: number) {
  const totals = new Map<string, { views: number; interest: number }>();
  const related: { title: string; time: number }[] = [];
  let samples = 0;
  for (const card of cards) {
    const signal = state.signals[card.id];
    if (!signal) continue;
    const time = Math.max(signal.saved || 0, signal.asked || 0);
    const age = (now - Math.max(time, signal.read || 0)) / 86400000;
    if (!Number.isFinite(age) || age < 0 || age >= 28) continue;
    const d = domainOf(card);
    const sum = totals.get(d) ?? { views: 0, interest: 0 };
    sum.views++;
    if (time && now - time < 28 * 86400000) {
      samples++;
      sum.interest += (signal.asked ? 1 : 0.7) * Math.pow(0.5, (now - time) / (14 * 86400000));
      related.push({ title: card.title.slice(0, 80), time });
    }
    totals.set(d, sum);
  }
  return {
    samples,
    fields: [...totals].map(([domain, v]) => ({ domain, views: v.views, interest: +(v.interest / (v.views + 4)).toFixed(3) })),
    related: related.sort((a, b) => b.time - a.time).slice(0, 5).map(v => v.title),
  };
}
