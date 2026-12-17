import type { HorizonCard, ReadingState } from './horizonData.ts';
import type { Settings } from './chat.ts';

// Group the finer source disciplines for settings without changing card labels.
const subjects = {
  人工智能: ['人工智能'],
  计算机科学: ['计算机科学', '系统设计'],
  工具与生产力: ['软件工具', '管理方法'],
  数学与统计: ['数学', '数学与估算', '统计学'],
  物理与工程: ['物理学', '物理与天文学', '天文学', '工程学', '化学工程', '能源', '材料科学'],
  生物与生命科学: ['生物学', '医学', '农业与生物学', '生物化学与遗传学', '免疫与微生物学', '神经科学',
    '护理学', '药学与毒理学', '兽医学', '口腔医学', '健康科学'],
  心理与认知科学: ['认知心理学', '心理学'],
  经济与商业: ['经济学', '商业与管理'],
  哲学与逻辑: ['哲学与逻辑'],
  社会与历史: ['社会科学', '历史学', '语言学'],
  艺术与设计: ['视觉设计', '交互设计', '人文艺术', '艺术与设计'],
  思维模型与方法论: ['学习方法', '决策科学', '系统科学'],
  化学与地球科学: ['化学', '地球科学', '地球与行星科学', '环境科学'],
  综合知识: ['综合知识'],
};
export type Domain = keyof typeof subjects;
export const domains = Object.keys(subjects) as Domain[];
const bySubject = new Map<string, Domain>();
for (const domain of domains) {
  bySubject.set(domain, domain);
  for (const subject of subjects[domain]) bySubject.set(subject, domain);
}

export const labels = { direct: '职业直接相关', cross: '跨领域职业启发', general: '全领域通识', explore: '随机探索' };
export type Lane = keyof typeof labels;
export const lanes = Object.keys(labels) as Lane[];
export type Shares = Record<Lane, number>;
export const balanced: Shares = { direct: 20, cross: 40, general: 20, explore: 20 };
const general: Shares = { direct: 0, cross: 0, general: 80, explore: 20 };
export const weights = ['排除', '少看', '常规', '多看'];
export interface Preferences {
  version: 2;
  job: string;
  work: string;
  focus: string;
  mode: 'balanced' | 'custom' | 'dynamic';
  shares: Shares;
  count: number;
  fields: Record<Domain, { weight: number }>;
  ai: boolean;
  model?: Settings;
  feedback: boolean;
  discovery: boolean;
  budget: number;
}

export interface Profile {
  updated: number;
  tasks: string;
  needs: string;
  potential: string;
  transfer: string;
  unfamiliar: string;
  fields: Record<Domain, { score: number; reason: string; kind: 'direct' | 'cross' | 'general' }>;
  shares?: Shares;
}

export function validShares(value: Shares, dynamic = false) {
  return lanes.every((k, i) => Number.isInteger(value?.[k]) && value[k] >= (dynamic ? [10, 20, 10, 15][i] : 0)
    && value[k] <= (dynamic ? [40, 50, 40, 40][i] : 100)) && lanes.reduce((sum, k) => sum + value[k], 0) === 100;
}

export function preferences(data?: Partial<Preferences>): Preferences {
  const text = (v: unknown, max = 240) => typeof v === 'string' ? v.trim().slice(0, max) : '';
  const job = text(data?.job, 60);
  const legacy = data?.version !== 2;
  const fields = {} as Preferences['fields'];
  for (const d of domains) {
    const w = data?.fields?.[d]?.weight;
    fields[d] = { weight: Number.isInteger(w) && w >= 0 && w <= 3 && !(legacy && w === 2) ? w : -1 };
  }
  if (domains.every(d => fields[d].weight === 0)) for (const d of domains) fields[d].weight = -1;
  const ai = !legacy && data.ai === true && !!data.model?.id;
  return {
    version: 2, job, work: job ? text(data.work) : '', focus: job ? text(data.focus) : '',
    fields, ai, model: ai ? data.model : undefined, feedback: ai && data.feedback === true,
    discovery: ai && data.discovery === true,
    budget: [2, 4, 6, 8].includes(data?.budget) ? data.budget : 4,
    count: [3, 5, 7].includes(data?.count) ? data.count : 5,
    mode: data?.mode === 'custom' || (ai && data?.mode === 'dynamic') ? data.mode : 'balanced',
    shares: { ...(validShares(data?.shares) ? data.shares : balanced) },
  };
}

export function mix(p: Preferences, profile?: Profile) {
  if (p.mode === 'custom') return p.job ? p.shares : { ...general, general: 100 - p.shares.explore, explore: p.shares.explore };
  if (!p.job) return general;
  return p.mode === 'dynamic' && validShares(profile?.shares, true) ? profile.shares : balanced;
}

export interface Rotation {
  share: Shares;
  balance: Shares;
}

export function allocate(count: number, share: Shares, previous?: Rotation) {
  const balance = { direct: 0, cross: 0, general: 0, explore: 0 };
  if (previous && lanes.every(k => previous.share?.[k] === share[k] && Number.isInteger(previous.balance?.[k])
    && Math.abs(previous.balance[k]) <= 100 && (share[k] || !previous.balance[k]))
    && lanes.reduce((sum, k) => sum + previous.balance[k], 0) === 0) {
    for (const k of lanes) balance[k] = previous.balance[k];
  }
  const order: Lane[] = [];
  for (let i = 0; i < count; i++) {
    for (const k of lanes) balance[k] += share[k];
    const next = lanes.reduce((best, k) => balance[k] > balance[best] ? k : best);
    order.push(next);
    balance[next] -= 100;
  }
  return { order, rotation: { share, balance } };
}

export function domainOf(card: HorizonCard) {
  return bySubject.get(card.field) ?? '综合知识';
}

// Offline defaults are only used until a matching profile is available.
const localRoles: [RegExp, Domain[], Domain[]][] = [
  [/软件|开发|编程|程序员|前端|算法|software|developer/i, ['计算机科学','人工智能','工具与生产力'], ['艺术与设计','心理与认知科学','数学与统计','思维模型与方法论']],
  [/设计|美术|摄影|design/i, ['艺术与设计'], ['心理与认知科学','计算机科学','社会与历史']],
  [/医|健康|护理|doctor/i, ['生物与生命科学'], ['数学与统计','心理与认知科学','思维模型与方法论']],
  [/教师|教学|老师|教育|学生|teacher/i, ['心理与认知科学','思维模型与方法论'], ['艺术与设计','工具与生产力','社会与历史']],
  [/经理|运营|市场|营销|财务|金融|产品|管理/i, ['经济与商业','工具与生产力'], ['数学与统计','心理与认知科学','艺术与设计','思维模型与方法论']],
  [/工程|机械|建筑|硬件|制造|engineer/i, ['物理与工程'], ['数学与统计','计算机科学','生物与生命科学']],
];

export function eligible(state: ReadingState, cards: HorizonCard[], prefs: Preferences) {
  const excluded = new Set(state.history);
  const names = new Set<string>();
  const aliases = (c: HorizonCard) => [c.title,
    c.id.startsWith('openalex:') || c.id.startsWith('verified:') ? '' : c.term]
    .filter(Boolean).map(name => name.normalize('NFKC').toLowerCase().replace(/[\s_·.-]+/g, ''));
  for (const card of cards) if (excluded.has(card.id)) aliases(card).forEach(k => names.add(k));
  return [...new Map(cards.map(c => [c.id, c])).values()].filter(card => {
    if (excluded.has(card.id) || prefs.fields[domainOf(card)].weight === 0) return false;
    const keys = aliases(card);
    if (keys.some(k => names.has(k))) return false;
    keys.forEach(k => names.add(k));
    return true;
  });
}

export interface PickSlot {
  id: string;
  lane: Lane;
  reason: string;
  options: string[];
}

export function planDay(state: ReadingState, cards: HorizonCard[], p: Preferences, profile?: Profile, preview = false) {
  const pool = eligible(state, cards, p);
  const { order, rotation } = allocate(Math.min(pool.length, p.count), mix(p, profile), state.rotation);
  const recent = new Set(state.history.slice(0, 20));
  const seen = cards.filter(c => recent.has(c.id)).map(domainOf);
  const role = localRoles.find(([pattern]) => pattern.test(p.job));
  const kind = (d: Domain) => profile?.fields[d].kind ??
    (role?.[1].includes(d) ? 'direct' : role?.[2].includes(d) ? 'cross' : 'general');
  const weight = (d: Domain) => {
    const locked = p.fields[d].weight;
    return locked >= 0 ? locked : profile ? 0.5 + profile.fields[d].score / 40 : 2;
  };
  const used = new Set<Domain>();
  const picks: PickSlot[] = [];
  const random = () => preview ? 0 : Math.random();
  // Reserve the constrained slots first. The model may only choose among eligible
  // alternatives from the same domain. Exploration stays entirely local.
  for (const target of ['direct', 'cross', 'explore', 'general'] as const) {
    order.forEach((lane, index) => {
      if (lane !== target) return;
      const all = [...new Set(pool.map(domainOf))];
      let choices = all.filter(d => lane === 'general' || lane === 'explore' || kind(d) === lane);
      if (!choices.length) return;
      const fresh = choices.filter(d => !used.has(d));
      if (fresh.length) choices = fresh;
      if (lane === 'explore') {
        const frequency = (d: Domain) => seen.filter(item => item === d).length;
        const min = Math.min(...choices.map(frequency));
        choices = choices.filter(d => frequency(d) === min);
      }
      const score = (d: Domain) => lane === 'explore' ? 1 : weight(d);
      let ticket = random() * choices.reduce((sum, d) => sum + score(d), 0);
      const d = choices.find(v => (ticket -= score(v)) < 0) ?? choices[0];
      const group = pool.filter(c => domainOf(c) === d);
      const item = group[Math.floor(random() * group.length)];
      pool.splice(pool.indexOf(item), 1);
      used.add(d);
      picks[index] = { id: item.id, lane, reason: labels[lane] + ' · ' + d, options: [item.id] };
    });
    if (target === 'cross') order.forEach((lane, i) => {
      if ((lane === 'direct' || lane === 'cross') && !picks[i]) order[i] = 'general';
    });
  }
  if (!preview) {
    const index = new Map(cards.map(c => [c.id, domainOf(c)]));
    for (const slot of picks) {
      if (slot.lane === 'explore') continue;
      const extra = pool.filter(c => domainOf(c) === index.get(slot.id));
      while (extra.length && slot.options.length < 7) {
        slot.options.push(extra.splice(Math.floor(random() * extra.length), 1)[0].id);
      }
    }
  }
  return { picks, rotation };
}
