import type { HorizonCard, ReadingState } from './horizonData.ts';
import { modelKey, type Advisor } from './horizonAi.ts';
import { registerSectionReset, setSectionDirty } from './settings.ts';
import { domains, labels, lanes, mix, planDay, preferences, validShares, weights, type Preferences } from './horizonRecommendations.ts';

export function setupHorizonSettings(state: ReadingState, candidates: () => HorizonCard[], advisor: Advisor) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const form = el<HTMLFormElement>('horizonSettings');
  const job = el<HTMLInputElement>('horizonJob');
  const work = el<HTMLInputElement>('horizonDuties');
  const focus = el<HTMLInputElement>('horizonFocus');
  const ai = el<HTMLInputElement>('horizonAi');
  const discovery = el<HTMLInputElement>('horizonDiscovery');
  const feedback = el<HTMLInputElement>('horizonFeedback');
  const model = el<HTMLSelectElement>('horizonModel');
  const budget = el<HTMLSelectElement>('horizonBudget');
  const count = el<HTMLSelectElement>('horizonQuantity');
  const mode = el<HTMLSelectElement>('horizonMode');
  const status = el('horizonSettingsStatus');
  const submit = el<HTMLButtonElement>('horizonApply');
  const analyze = el<HTMLButtonElement>('horizonAnalyze');
  const prepare = el<HTMLButtonElement>('horizonPrepare');
  let draft: Preferences;
  let dirty = false;

  function currentProfile() {
    const saved = advisor.prefs;
    return draft.ai && draft.job && draft.job === saved.job && draft.work === saved.work && draft.focus === saved.focus
      && modelKey(draft.model) === modelKey(saved.model) && !(saved.feedback && !draft.feedback) ? advisor.profile : undefined;
  }

  function displayProfile() {
    const profile = currentProfile();
    const panel = el('horizonProfile');
    panel.replaceChildren();
    if (profile) {
      for (const [key, title] of [['tasks', '工作任务'], ['needs', '直接需求'], ['potential', '潜在需求'],
        ['transfer', '迁移方向'], ['unfamiliar', '陌生方向']] as const) {
        const line = document.createElement('p');
        const label = document.createElement('strong');
        label.textContent = title;
        line.append(label, profile[key]);
        panel.append(line);
      }
    } else panel.textContent = '保存后将使用所选模型分析职业。';
    el('horizonFields').replaceChildren(...domains.map(domain => {
      const row = document.createElement('div');
      row.className = 'horizonFieldRow';
      const label = document.createElement('span');
      label.textContent = domain;
      const field = profile?.fields[domain];
      const score = document.createElement('button');
      score.type = 'button';
      score.disabled = !field;
      score.textContent = field ? String(field.score) : '—';
      const reason = document.createElement('p');
      reason.hidden = true;
      reason.textContent = field?.reason ?? '';
      score.setAttribute('aria-label', domain + ' · ' + score.textContent + ' · 查看理由');
      score.onclick = () => {
        reason.hidden = !reason.hidden;
        score.setAttribute('aria-expanded', String(!reason.hidden));
      };
      const input = document.createElement('select');
      input.setAttribute('aria-label', domain + '权重');
      ['自动', ...weights].forEach((name, i) => input.add(new Option(name, String(i - 1))));
      input.value = String(draft.fields[domain].weight);
      input.onchange = () => {
        draft.fields[domain].weight = Number(input.value);
        update();
      };
      row.append(label, score, input, reason);
      return row;
    }));
  }

  function ratios() {
    const redrawAll: (() => void)[] = [];
    el('horizonRatios').replaceChildren(...lanes.map(k => {
      const row = document.createElement('label');
      row.className = 'horizonRatio';
      const input = document.createElement('input');
      input.type = 'range';
      input.step = '5';
      input.min = '0';
      input.max = '100';
      const value = document.createElement('span');
      const redraw = () => {
        input.value = String(mix(draft)[k]);
        input.disabled = !draft.job && k !== 'explore';
        value.textContent = input.value + '%';
      };
      input.oninput = () => {
        draft.shares[k] = Number(input.value);
        redrawAll.forEach(refresh => refresh());
        update();
      };
      redrawAll.push(redraw);
      redraw();
      row.append(labels[k], input, value);
      return row;
    }));
  }

  function update(changed = true) {
    if (changed) dirty = true;
    setSectionDirty('horizon', dirty);
    const profile = currentProfile();
    const share = mix(draft, profile);
    const valid = validShares(share);
    const total = lanes.reduce((sum, k) => sum + share[k], 0);
    const enabled = domains.some(d => draft.fields[d].weight !== 0);
    const unavailable = draft.ai && !draft.model;
    const dynamic = draft.mode === 'dynamic';
    if (mode.options) mode.options[2].disabled = !draft.ai || !draft.job || !draft.feedback;
    const needData = dynamic && !(draft.job && draft.ai && draft.feedback);
    const invalid = unavailable ? '请先选择推荐模型' : !enabled ? '至少保留一个领域' :
      !valid ? '比例合计 ' + total + '%，需为 100%' : needData ? '动态模式需要职业、AI 和反馈授权' : '';
    submit.disabled = !!invalid;
    status.textContent = invalid || (dirty ? '保存后下批生效' : '今日顺序不变');
    el('horizonWork').hidden = !draft.job;
    el('horizonAiOptions').hidden = !draft.ai;
    el('horizonProfilePanel').hidden = !draft.ai || !draft.job;
    el('horizonRunPanel').hidden = !draft.ai;
    el('horizonRatios').hidden = draft.mode !== 'custom';
    syncHorizonBlades();
    el('horizonMix').textContent = ['直接', '跨领域', '通识', '探索'].map((name, i) => name + ' ' + share[lanes[i]] + '%').join('　');
    const bars = el('horizonMixBar').children;
    lanes.forEach((k, i) => { (bars[i] as HTMLElement).style.width = share[k] + '%'; });
    const picks = valid && enabled ? planDay(state, candidates(), draft, profile, true).picks : [];
    el('horizonEstimate').textContent = invalid || (!picks.length ? '暂无符合条件的新卡，可同步知识源。' :
      '预计 · ' + lanes.map(k => labels[k] + ' ' + picks.filter(v => v.lane === k).length).join('　'));
    updateRun();
  }

  function updateRun() {
    el('horizonRunStatus').textContent = advisor.summary();
    analyze.disabled = prepare.disabled = dirty || advisor.busy || !advisor.prefs.ai;
  }
  function change() {
    const previous = currentProfile();
    const hadJob = !!draft.job;
    draft.job = job.value.trim();
    if (!draft.job) work.value = focus.value = '';
    draft.work = work.value.trim();
    draft.focus = focus.value.trim();
    draft.ai = ai.checked;
    draft.model = advisor.models().find(m => modelKey(m) === model.value);
    draft.feedback = feedback.checked;
    draft.discovery = discovery.checked;
    draft.count = Number(count.value);
    draft.budget = Number(budget.value);
    draft.mode = mode.value as Preferences['mode'];
    if ((!draft.ai || !draft.job || !draft.feedback) && draft.mode === 'dynamic') mode.value = draft.mode = 'balanced';
    if (previous !== currentProfile()) displayProfile();
    if (hadJob !== !!draft.job) ratios();
    update();
  }

  function syncModelOptions(preferred?: Preferences['model']) {
    const selectedKey = modelKey(preferred);
    model.replaceChildren();
    model.add(new Option('请选择模型', ''));
    for (const m of advisor.models()) {
      model.add(new Option(m.name === '浏览器模拟' ? m.name : (m.name || m.model) + ' · ' + new URL(m.baseUrl).host, modelKey(m)));
    }
    draft.model = advisor.models().find(m => modelKey(m) === selectedKey);
    model.value = modelKey(draft.model) ?? '';
  }

  function render(value: Preferences) {
    draft = preferences(value);
    job.value = draft.job;
    work.value = draft.work;
    focus.value = draft.focus;
    ai.checked = draft.ai;
    feedback.checked = draft.feedback;
    discovery.checked = draft.discovery;
    mode.value = draft.mode;
    budget.value = String(draft.budget);
    count.value = String(draft.count);
    syncModelOptions(value.model);
    displayProfile();
    ratios();
    update(false);
    setSectionDirty('horizon', dirty);
  }

  function syncHorizonBlades() {
    if (typeof document.querySelectorAll !== 'function') return;
    const dynamicDisabled = !draft || !draft.ai || !draft.job || !draft.feedback;
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#horizonModeBlade button'))) {
      btn.classList.toggle('active', btn.dataset.value === mode.value);
      if (btn.dataset.value === 'dynamic') btn.disabled = dynamicDisabled;
    }
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#horizonQuantityBlade button'))) {
      btn.classList.toggle('active', btn.dataset.value === count.value);
    }
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#horizonBudgetBlade button'))) {
      btn.classList.toggle('active', btn.dataset.value === budget.value);
    }
  }

  if (typeof document.querySelectorAll === 'function') {
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#horizonModeBlade button'))) {
      btn.onclick = () => {
        if (btn.disabled || !btn.dataset.value) return;
        mode.value = btn.dataset.value;
        change();
      };
    }
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#horizonQuantityBlade button'))) {
      btn.onclick = () => {
        if (!btn.dataset.value) return;
        count.value = btn.dataset.value;
        change();
      };
    }
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#horizonBudgetBlade button'))) {
      btn.onclick = () => {
        if (!btn.dataset.value) return;
        budget.value = btn.dataset.value;
        change();
      };
    }
  }

  for (const input of [job, work, focus]) {
    input.oninput = event => { if (!(event as InputEvent).isComposing) change(); };
    input.addEventListener('compositionend', change);
  }
  for (const input of [ai, discovery, feedback, budget, count, model, mode]) input.onchange = change;
  el('horizonClearJob').onclick = () => { job.value = ''; change(); job.focus(); };
  el('horizonDefaults').onclick = () => { dirty = true; render(preferences()); };
  analyze.onclick = () => void advisor.run('profile');
  prepare.onclick = () => void advisor.run('next');
  form.onsubmit = event => {
    event.preventDefault();
    change();
    if (submit.disabled) return;
    try {
      const changed = advisor.save(draft);
      dirty = false;
      render(advisor.prefs);
      status.textContent = '已保存，今日顺序不变';
      if (changed) void advisor.run('save');
    } catch { status.textContent = '保存失败，请检查存储空间'; }
  };
  const prepareHorizon = () => {
    dirty = false;
    el<HTMLDetailsElement>('horizonCustom').open = false;
    render(advisor.prefs);
  };
  const settingsDialog = el<HTMLDialogElement>('settingsDialog');
  settingsDialog.addEventListener('prepare-settings', prepareHorizon);
  settingsDialog.addEventListener('models-changed', () => {
    if (!settingsDialog.open || !draft) return;
    syncModelOptions(draft.model);
    update(false);
  });
  registerSectionReset('horizon', prepareHorizon);
  advisor.onUpdate(() => {
    if (!draft) return;
    if (!dirty && !advisor.busy) { displayProfile(); update(false); }
    else updateRun();
  });
}
