import { openUrl } from '@tauri-apps/plugin-opener';
import { createAdvisor } from './horizonAi.ts';
import type { Settings } from './chat.ts';
import { setupHorizonSettings } from './horizonSettings.ts';
import { createSources, sourceNames, type Source } from './horizonSources.ts';
import { localDay, markAsked, markRead, restoreReading, startDay, toggleSave } from './horizonData.ts';

const storageKey = 'horizon.reading.v1';

export function setupHorizon(native: boolean, toast: (message: string) => void,
  askQuestion: (question: string, onSend: () => void) => void, getModels: () => Settings[] = () => []) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = el<HTMLDialogElement>('horizonDialog');
  const library = el<HTMLDialogElement>('horizonLibrary');
  const steps = el('horizonSteps');
  let raw: string | null = null;
  try { raw = localStorage.getItem(storageKey); }
  catch { toast('无法读取本地阅读记录'); }
  const sources = createSources(native, toast);
  const state = restoreReading(raw, [...sources.data.cards.values()]);
  const advisor = createAdvisor(native, getModels, state, sources, persist, toast, refill);
  setupHorizonSettings(state, sources.candidates, advisor);
  let storageError = false;
  let reading = '';
  let detailIds: string[] = [];
  let timer: number | undefined;
  let active = false;
  let initialized = false;

  function persist() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(state));
      storageError = false;
    } catch {
      if (!storageError) toast('阅读记录保存失败，本次修改仅在当前会话有效');
      storageError = true;
    }
  }

  function updateMarks() {
    for (const [name, id] of [['horizonSave', state.current], ['horizonDetailSave', reading]]) {
      if (!id) continue;
      const button = el(name);
      const marked = state.saved.includes(id);
      button.setAttribute('aria-pressed', String(marked));
      button.classList?.toggle('active', marked);
      button.title = marked ? '取消收藏' : '收藏';
      button.setAttribute('aria-label', marked ? '取消收藏' : '收藏');
      if (!button.querySelector?.('svg')) {
        button.textContent = marked ? '★ 已收藏' : '☆ 收藏';
      }
      button.onclick = () => {
        toggleSave(state, id);
        persist();
        updateMarks();
      };
    }
  }

  function renderDaily() {
    const card = sources.data.cards.get(state.current);
    const number = state.daily.indexOf(state.current) + 1;
    const count = [number, state.daily.length].map(n => String(n).padStart(2, '0')).join(' / ');
    el('horizonCount').textContent = card ? '今日 ' + count : '已读完';
    el('horizonActions').hidden = !card;
    el('horizonField').textContent = card?.field ?? '本地知识库';
    el('horizonTitle').textContent = card?.title ?? '今日暂无新卡';
    el('horizonTerm').textContent = card?.term ?? '';
    el('horizonTitle').title = card?.title ?? '';
    el('horizonTitle').lang = (sources.data.openalex.has(state.current) || sources.data.verified.has(state.current)) ? 'en' : 'zh-CN';
    el('horizonTerm').title = card?.term ?? '';
    el('horizonQuestion').textContent = card?.question ?? '想再看一次之前的发现？';
    el('horizonSummary').textContent = card?.summary ?? '在「阅读记录」中回看旧卡，或从百科、OpenAlex 同步新的推荐内容。';
    el('horizonGlyph').setAttribute('d', card?.glyph ?? '');
    if (!card) return;

    markRead(state, card.id);
    steps.replaceChildren(...state.daily.map((id, idx) => {
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.className = 'seg';
      marker.classList.toggle('current', id === state.current);
      const c = sources.data.cards.get(id);
      marker.title = c ? `${idx + 1}. ${c.title}` : `第 ${idx + 1} 张`;
      marker.setAttribute('aria-label', marker.title);
      marker.onclick = () => {
        if (id === state.current) return;
        state.current = id;
        renderDaily();
        persist();
      };
      return marker;
    }));
    for (const id of ['horizonPrev', 'horizonNext']) el<HTMLButtonElement>(id).disabled = state.daily.length < 2;
    updateMarks();
  }

  function move(delta: number) {
    const ids = dialog.open ? detailIds : state.daily;
    if (ids.length < 2) return;
    const current = dialog.open ? reading : state.current;
    const next = ids[(ids.indexOf(current) + delta + ids.length) % ids.length];
    if (!library.open) {
      state.current = next;
      renderDaily();
      persist();
    }
    if (dialog.open) renderDetail(next);
  }

  for (const prefix of ['horizon', 'horizonDetail']) {
    el(prefix + 'Prev').onclick = () => move(-1);
    el(prefix + 'Next').onclick = () => move(1);
  }
  function onArrow(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    move(event.key === 'ArrowLeft' ? -1 : 1);
  }
  el('horizon').onkeydown = onArrow;
  dialog.onkeydown = onArrow;

  function openReference(url: string) {
    if (native) void openUrl(url).catch(() => {
      el('horizonLinkError').textContent = '无法打开参考资料，请检查默认浏览器';
    });
    else window.open(url, '_blank', 'noopener,noreferrer');
  }

  function expand(id: string) {
    // Keep this reading order stable while marks or cached sources change.
    detailIds = library.open ? [...recordIds()] : state.daily;
    renderDetail(id);
    dialog.showModal();
  }

  function renderDetail(id: string) {
    const card = sources.data.cards.get(id);
    if (!card) return;
    const articleBody = dialog.querySelector('article')!;
    // An inline reference or relation button may disappear on the next card.
    if (dialog.open && articleBody.contains(document.activeElement)) articleBody.focus({ preventScroll: true });
    reading = id;
    el('horizonDetailCount').textContent = (detailIds.indexOf(id) + 1) + ' / ' + detailIds.length;
    for (const button of ['horizonDetailPrev', 'horizonDetailNext']) {
      el<HTMLButtonElement>(button).disabled = detailIds.length < 2;
    }
    if (!state.history.includes(id)) {
      markRead(state, id);
      persist();
    }
    const article = sources.data.wiki.get(id);
    const external = article === card;
    el('horizonLinkError').textContent = '';
    const topic = sources.data.openalex.get(id);
    const verified = sources.data.verified.get(id);
    const note = advisor.prefs.ai ? state.notes[id] : undefined;
    const job = advisor.prefs.job;
    el('horizonAiBadge').hidden = !note;
    el('horizonResearch').hidden = !topic?.keywords.length;
    el('horizonKeywords').textContent = topic?.keywords.join(' · ') ?? '';
    const entity = sources.enabled.wikidata && sources.data.wikidata.get(id);
    el('horizonRelations').hidden = !entity;
    if (entity) {
      el('horizonAliases').textContent = entity.aliases.length ? '别名 · ' + entity.aliases.join('、') : '';
      const links = [...entity.links, { id: entity.id, kind: '查看实体', label: entity.id }];
      el('horizonLinks').replaceChildren(...links.map(link => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = link.kind + ' · ' + link.label + ' ↗';
        button.onclick = () => openReference('https://www.wikidata.org/wiki/' + link.id);
        return button;
      }));
    }
    el('horizonCredit').hidden = !native || !(external || verified?.source.startsWith('https://en.wikipedia.org/wiki/'));
    el('horizonLicense').onclick = () => openReference('https://creativecommons.org/licenses/by-sa/4.0/');
    const extra = el('horizonExtraSource');
    extra.hidden = !article || external;
    if (!extra.hidden) {
      extra.textContent = '中文维基百科 · ' + article.title + ' ↗';
      extra.onclick = () => openReference(article.source);
    }
    el('horizonHeading').textContent = card.title;
    el('horizonDetailField').textContent = topic || (native && verified)
      ? [card.field, topic?.subfield, '英文原文'].filter(Boolean).join(' · ') : card.field;
    const reason = state.reasons[state.daily.indexOf(id)];
    const category = reason ? '今日推荐 · ' + reason : '阅读记录 · ' + card.field;
    el('horizonReason').textContent = note ? category + '　' + note.reason : category;
    el('horizonDetailQuestion').textContent = card.question;
    el('horizonIntro').textContent = card.summary;
    const task = advisor.prefs.work || advisor.profile?.tasks || '日常方案评审';
    const example = job
      ? `以${job}的「${task}」为例，先记录一次实际遇到的瓶颈，再用「${card.title}」提出一个备选方案。用同一任务对比耗时和返工次数，检验是否有帮助。`
      : card.example || `选一个日常场景，尝试用「${card.title}」解释观察到的现象，再核对原文中的适用条件。`;
    el('horizonExample').textContent = note?.example ?? example;
    el('horizonPrompt').textContent = note?.prompt ?? card.prompt;
    const source = el('horizonSource');
    const reference = verified ? new URL(verified.source).hostname + ' · ' + verified.title : topic ? 'OpenAlex · ' + topic.id : external ? '中文维基百科 · ' + card.title
      : card.source.startsWith('https://threejs.org/') ? 'Three.js · Rendering on Demand'
        : 'Wikipedia · ' + card.term;
    source.textContent = '参考资料 · ' + reference + ' ↗';
    source.title = card.source;
    source.onclick = () => openReference(card.source);
    updateMarks();
    articleBody.scrollTop = 0;
  }

  function ask(id: string) {
    const card = sources.data.cards.get(id);
    if (!card) return;
    const prompt = advisor.prefs.ai && state.notes[id]?.prompt || card.prompt;
    const question = prompt.includes(card.title) ? prompt : `关于「${card.title}」，${prompt}`;
    askQuestion(question, () => {
      markAsked(state, id);
      persist();
      if (dialog.open) dialog.close();
      if (library.open) library.close();
    });
  }

  el('horizonAsk').onclick = () => ask(state.current);
  el('horizonDetailAsk').onclick = () => ask(reading);
  el('horizonExpand').onclick = () => expand(state.current);
  el('horizonClose').onclick = () => dialog.close();

  const tabs = {
    history: el('horizonHistoryTab'),
    saved: el('horizonSavedTab'),
    asked: el('horizonAskedTab'),
    verified: el('horizonVerifiedTab'),
    wiki: el('horizonWikiTab'),
    wikidata: el('horizonDataTab'),
    openalex: el('horizonResearchTab'),
  };
  let filter: keyof typeof tabs = 'history';
  function recordIds() {
    if (filter === 'history' || filter === 'saved' || filter === 'asked') return state[filter];
    return [...sources.data[filter].keys()].reverse();
  }

  function listRecords() {
    for (const [key, button] of Object.entries(tabs)) {
      button.setAttribute('aria-pressed', String(key === filter));
    }
    el('horizonList').replaceChildren(...recordIds().map(id => {
      const card = sources.data.cards.get(id)!;
      const row = document.createElement('button');
      row.type = 'button';
      const title = document.createElement('span');
      title.textContent = card.title;
      row.title = card.title;
      const field = document.createElement('small');
      const linked = filter === 'wiki' && card !== sources.data.wiki.get(id);
      field.textContent = card.field + (linked ? ' · 已补充来源' : '') + ' ↗';
      row.append(title, field);
      row.onclick = () => expand(id);
      return row;
    }));
  }

  const sync = el<HTMLButtonElement>('horizonSync');
  const enabled = el<HTMLInputElement>('horizonSourceEnabled');
  const status = el('horizonSyncStatus');
  let selected: Source = 'wiki';
  let syncing: Source | undefined;
  const messages: Partial<Record<Source, string>> = {};
  const syncLabels = { wiki: '同步百科', wikidata: '同步关联', openalex: '同步主题' };
  const hints = {
    wiki: '手动获取百科简介，未读卡片从下一次选卡起参与推荐。',
    wikidata: '每批用最多 5 个公开百科标题匹配别名和关联概念，不发送个人记录。',
    openalex: '每页最多 10 个英文研究主题，保留原文，不调用 AI。',
  };
  function sourceControls() {
    const count = sources.data[selected].size;
    el('horizonSourceName').textContent = sourceNames[selected] + ' · ' + count + ' 条';
    enabled.checked = sources.enabled[selected];
    el('horizonPreference').textContent = selected === 'wikidata' ? '显示关联' : '参与每日推荐';
    sync.disabled = !!syncing;
    sync.textContent = syncing ? sourceNames[syncing] + ' 同步中…' : syncLabels[selected];
    status.textContent = (native ? '' : '浏览器模拟数据 · ') + (messages[selected] ?? hints[selected]);
  }
  for (const key of Object.keys(tabs) as (keyof typeof tabs)[]) {
    tabs[key].onclick = () => {
      filter = key;
      if (key === 'wiki' || key === 'wikidata' || key === 'openalex') selected = key;
      sourceControls();
      listRecords();
      el('horizonList').scrollTop = 0;
    };
  }

  function refreshField() {
    const current = sources.data.cards.get(state.current);
    if (current) el('horizonField').textContent = current.field;
  }
  enabled.onchange = () => {
    try {
      sources.toggle(selected, enabled.checked);
      messages[selected] = selected === 'wikidata' ? '关联显示设置已保存。'
        : '从下次选卡起生效，今日顺序、收藏和历史记录不变。';
      refreshField();
      listRecords();
    } catch {
      messages[selected] = '偏好保存失败，已保留原设置。';
    }
    sourceControls();
  };
  sync.onclick = async () => {
    if (syncing) return;
    const source = selected;
    const originalTab = filter;
    syncing = source;
    messages[source] = '正在同步 ' + sourceNames[source] + '…';
    sourceControls();
    try {
      messages[source] = await sources.sync(source);
      refreshField();
      if (library.open && !dialog.open && filter === originalTab && source === selected) {
        filter = source;
        listRecords();
        el('horizonList').scrollTop = 0;
      }
    } catch (error) {
      const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '请稍后重试';
      messages[source] = '同步失败，已保留原有卡片。' + message;
    } finally {
      syncing = undefined;
      sourceControls();
    }
  };
  sourceControls();

  el('horizonRecords').onclick = () => {
    filter = 'history';
    selected = 'wiki';
    sourceControls();
    listRecords();
    library.showModal();
  };
  el('horizonLibraryClose').onclick = () => library.close();
  dialog.onclose = () => {
    if (library.open) {
      const ids = recordIds();
      if (ids.length !== detailIds.length || ids.some((id, i) => id !== detailIds[i])) listRecords();
      const row = el('horizonList').children[ids.indexOf(reading)] as HTMLElement;
      (row ?? tabs[filter]).focus();
    }
    detailIds = [];
    reading = '';
    checkDate();
  };
  library.onclose = () => checkDate();

  function checkDate() {
    if (!active) return;
    const today = localDay(new Date());
    const changed = today !== state.day;
    if (!changed && initialized) return;
    if (dialog.open || library.open) {
      const notice = '新的一天，关闭后更新';
      el('horizonNotice').textContent = notice;
      el('horizonLibraryNotice').textContent = notice;
      return;
    }
    startDay(state, sources.candidates(), today, advisor.prefs, advisor.profile, advisor.next);
    renderDaily();
    persist();
    initialized = true;
    el('horizonNotice').textContent = '';
    el('horizonLibraryNotice').textContent = '';
    void background();
  }

  async function background() {
    await advisor.run();
    refill();
  }

  function refill() {
    if (active && !state.daily.length && !dialog.open && !library.open && advisor.prefs.ai &&
      sources.candidates().some(card => !state.history.includes(card.id))) {
      const next = { ...state, day: '' };
      startDay(next, sources.candidates(), localDay(new Date()), advisor.prefs, advisor.profile);
      if (next.daily.length) {
        Object.assign(state, next);
        renderDaily();
        persist();
      }
    }
  }

  // Manage background AI refresh and warmup under visibility sync so paused mode has zero timers.
  let warmupTimer: number | undefined;
  let warmedUp = false;
  let bgTicks = 0;

  return (visible: boolean) => {
    active = visible;
    window.clearInterval(timer);
    if (warmupTimer !== undefined) {
      window.clearTimeout(warmupTimer);
      warmupTimer = undefined;
    }
    if (visible) {
      if (native && advisor.prefs.ai && !warmedUp) {
        warmupTimer = window.setTimeout(() => {
          warmedUp = true;
          if (active && advisor.prefs.ai) void background();
        }, 2500);
      }
      checkDate();
      timer = window.setInterval(() => {
        checkDate();
        if (advisor.prefs.ai && ++bgTicks % 2 === 0) void background();
      }, 30_000);
    }
  };
}
