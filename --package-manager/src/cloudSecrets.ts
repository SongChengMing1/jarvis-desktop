import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  PreviewVaultStore,
  VAULT_KIND_META,
  classifySecretGroups,
  estimateEntropyBits,
  formatServerConnectCommand,
  generatePassphrase,
  generateRandomPassword,
  parseSmartPaste,
  type PasswordGenOptions,
  type VaultCustomField,
  type VaultEntry,
  type VaultEntryInput,
  type VaultEntryKind,
  type VaultEntrySummary,
  type VaultPublicStatus,
} from './cloudSecretsState';

export interface CloudSecretsOptions {
  container: HTMLElement;
  nativeWindows: boolean;
  isConnected: () => boolean;
  onNavigateConnect: () => void;
  onLockStateChange?: (unlocked: boolean) => void;
  onToast?: (message: string, title?: string) => void;
}

export interface CloudSecretsController {
  refresh(): void;
  lockNow(): void;
  isUnlocked(): boolean;
  dispose(): void;
}

type CategoryFilter = 'all' | 'favorite' | VaultEntryKind;

const SPINNER_SVG = `<svg class="cvSpinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.2-6.9"/></svg>`;
const ADD_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`;
const LOCK_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="1.5"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;

function setButtonLoading(btn: HTMLButtonElement, loading: boolean, idleLabel: string) {
  btn.disabled = loading;
  btn.setAttribute('aria-busy', String(loading));
  if (loading) {
    btn.innerHTML = `${SPINNER_SVG}<span>${idleLabel}</span>`;
  } else {
    btn.textContent = idleLabel;
  }
}

function renderColorizedSecret(target: HTMLElement, secret: string) {
  target.innerHTML = '';
  const tokens = classifySecretGroups(secret);
  if (!tokens.length) {
    target.textContent = '（空）';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const tok of tokens) {
    if (tok.groupBreak) {
      const gap = document.createElement('span');
      gap.className = 'cvGap';
      gap.setAttribute('aria-hidden', 'true');
      frag.append(gap);
    }
    const span = document.createElement('span');
    span.className = `cvCh ${tok.kind}`;
    span.textContent = tok.char;
    frag.append(span);
  }
  target.append(frag);
}

async function copyPlainText(text: string, btn: HTMLButtonElement, baseLabel = '复制') {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = '已复制 ✓';
    btn.classList.add('copied');
    window.setTimeout(() => {
      btn.textContent = baseLabel;
      btn.classList.remove('copied');
    }, 1200);
  } catch {
    btn.textContent = '复制失败';
    window.setTimeout(() => {
      btn.textContent = baseLabel;
    }, 1200);
  }
}

export function initCloudSecrets(options: CloudSecretsOptions): CloudSecretsController {
  const { container, nativeWindows, isConnected, onNavigateConnect, onLockStateChange, onToast } = options;
  const previewStore = new PreviewVaultStore();

  let status: VaultPublicStatus = {
    initialized: false,
    unlocked: false,
    entryCount: null,
    idleLockMinutes: 0,
    offlineOnly: false,
    hasConflict: false,
    remoteModifiedTime: null,
    localSnapshotCount: 0,
  };
  let summaries: VaultEntrySummary[] = [];
  let activeEntry: VaultEntry | null = null;
  let editingMode = false;
  let editingDraftKind: VaultEntryKind = 'website';
  let filter: CategoryFilter = 'all';
  let searchQuery = '';
  let busy = false;
  let genMode: 'random' | 'phrase' = 'random';
  let genOptions: PasswordGenOptions = {
    length: 18,
    uppercase: true,
    lowercase: true,
    digits: true,
    symbols: true,
    avoidAmbiguous: true,
  };

  container.innerHTML = '';

  const airlockView = document.createElement('div');
  airlockView.className = 'cvAirlock';

  const unlockedView = document.createElement('div');
  unlockedView.className = 'cvShell';
  unlockedView.hidden = true;

  container.append(airlockView, unlockedView);

  const wipeSensitiveDom = () => {
    activeEntry = null;
    summaries = [];
    editingMode = false;
    unlockedView.innerHTML = '';
  };

  const notifyLockState = () => {
    onLockStateChange?.(status.unlocked);
  };

  const renderAirlock = () => {
    airlockView.hidden = status.unlocked;
    unlockedView.hidden = !status.unlocked;
    airlockView.innerHTML = '';
    if (status.unlocked) return;

    if (nativeWindows && !isConnected() && !status.initialized) {
      const gateCard = document.createElement('div');
      gateCard.className = 'cloudGateCard';
      const title = document.createElement('h3');
      title.textContent = '尚未连接 Google Drive';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'h-btn primary';
      btn.textContent = '前往云端连接 →';
      btn.addEventListener('click', onNavigateConnect);
      gateCard.append(title, btn);
      airlockView.append(gateCard);
      return;
    }

    const box = document.createElement('div');
    box.className = 'cvLockBox';

    const ring = document.createElement('div');
    ring.className = 'cvLockRing';
    ring.textContent = '◈';

    const title = document.createElement('h3');
    title.textContent = status.initialized ? '解锁密码本' : '创建密码本';

    const form = document.createElement('form');
    form.className = 'cvLockForm';
    form.autocomplete = 'off';

    const pw1 = document.createElement('input');
    pw1.className = 'hud-input';
    pw1.type = 'password';
    pw1.placeholder = status.initialized ? '输入主密码…' : '设置主密码（至少 6 位）';
    pw1.autocomplete = 'new-password';

    const pw2 = document.createElement('input');
    pw2.className = 'hud-input';
    pw2.type = 'password';
    pw2.placeholder = '再次确认主密码';
    pw2.autocomplete = 'new-password';
    pw2.hidden = status.initialized;

    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'h-btn primary';
    submitBtn.disabled = busy;
    submitBtn.textContent = status.initialized ? '解锁' : '创建';

    const errLine = document.createElement('p');
    errLine.className = 'cloudInlineStatus';
    errLine.setAttribute('role', 'status');

    if (status.initialized) {
      const row = document.createElement('div');
      row.className = 'cvLockRow';
      row.append(pw1, submitBtn);
      form.append(row, errLine);
    } else {
      form.append(pw1, pw2, submitBtn, errLine);
    }

    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy) return;
      const password = pw1.value;
      if (!password) {
        errLine.textContent = '请输入主密码';
        errLine.dataset.tone = 'warn';
        return;
      }
      if (!status.initialized) {
        if (password.length < 6) {
          errLine.textContent = '主密码至少需要 6 位';
          errLine.dataset.tone = 'warn';
          return;
        }
        if (password !== pw2.value) {
          errLine.textContent = '两次输入的主密码不一致';
          errLine.dataset.tone = 'err';
          return;
        }
      }
      busy = true;
      setButtonLoading(submitBtn, true, status.initialized ? '解锁中' : '创建中');
      errLine.textContent = '';
      try {
        if (nativeWindows) {
          status = status.initialized
            ? await invoke<VaultPublicStatus>('cloud_vault_unlock', { masterPassword: password })
            : await invoke<VaultPublicStatus>('cloud_vault_init', { masterPassword: password });
        } else {
          status = status.initialized
            ? previewStore.unlock(password)
            : previewStore.init(password);
        }
        pw1.value = '';
        pw2.value = '';
        await loadSummaries();
        if (!activeEntry && summaries.length) {
          activeEntry = nativeWindows
            ? await invoke<VaultEntry>('cloud_vault_get_entry', { entryId: summaries[0].id })
            : previewStore.getEntry(summaries[0].id);
        }
        onToast?.('密码本已解锁', '云匣');
      } catch (err) {
        errLine.textContent = err instanceof Error ? err.message : String(err);
        errLine.dataset.tone = 'err';
      } finally {
        busy = false;
        notifyLockState();
        render();
      }
    });

    box.append(ring, title, form);

    if (nativeWindows) {
      const links = document.createElement('div');
      links.className = 'cvLockLinks';
      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.textContent = '导入 .jcv 备份';
      importBtn.disabled = busy;
      importBtn.addEventListener('click', async () => {
        const pw = pw1.value;
        if (!pw) {
          errLine.textContent = '请先输入该备份对应的主密码';
          errLine.dataset.tone = 'warn';
          pw1.focus();
          return;
        }
        busy = true;
        setButtonLoading(importBtn, true, '导入中…');
        submitBtn.disabled = true;
        try {
          status = await invoke<VaultPublicStatus>('cloud_vault_import_encrypted', { masterPassword: pw });
          pw1.value = '';
          if (status.unlocked) {
            await loadSummaries();
            onToast?.('已导入并解锁加密备份', '云匣');
          }
        } catch (err) {
          errLine.textContent = String(err);
          errLine.dataset.tone = 'err';
          setButtonLoading(importBtn, false, '导入 .jcv 备份');
          submitBtn.disabled = false;
        } finally {
          busy = false;
          notifyLockState();
          render();
        }
      });
      links.append(importBtn);
      box.append(links);
    }

    airlockView.append(box);
    pw1.focus();
  };

  const renderUnlocked = () => {
    unlockedView.innerHTML = '';
    if (!status.unlocked) return;

    const listCol = document.createElement('aside');
    listCol.className = 'cvListCol';

    const listTop = document.createElement('div');
    listTop.className = 'cvListTop';

    const searchRow = document.createElement('div');
    searchRow.className = 'cvSearchRow';

    const search = document.createElement('input');
    search.className = 'hud-input';
    search.type = 'search';
    search.value = searchQuery;
    search.placeholder = '搜索密钥…';
    search.addEventListener('input', () => {
      searchQuery = search.value;
      renderCardsOnly(cardsHost);
    });

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'cvIconBtn primary';
    addBtn.title = '存入新密钥';
    addBtn.setAttribute('aria-label', '存入新密钥');
    addBtn.innerHTML = ADD_ICON_SVG;
    addBtn.addEventListener('click', () => {
      editingMode = true;
      editingDraftKind = 'website';
      activeEntry = null;
      renderDetailOnly(detailCol);
    });

    const lockBtn = document.createElement('button');
    lockBtn.type = 'button';
    lockBtn.className = 'cvIconBtn';
    lockBtn.title = '手动锁定密码本';
    lockBtn.setAttribute('aria-label', '手动锁定密码本');
    lockBtn.innerHTML = LOCK_ICON_SVG;
    lockBtn.addEventListener('click', () => void handleLock('密码本已锁定'));

    searchRow.append(search, addBtn, lockBtn);

    const pills = document.createElement('div');
    pills.className = 'cvFilterPills';
    const cats: [CategoryFilter, string][] = [
      ['all', `全部 ${summaries.length}`],
      ['favorite', '★'],
      ['website', '网站'],
      ['api_key', 'API'],
      ['server', '服务器'],
      ['note', '备忘'],
    ];
    for (const [val, label] of cats) {
      const b = document.createElement('button');
      b.type = 'button';
      if (val === filter) b.classList.add('active');
      b.textContent = label;
      b.addEventListener('click', () => {
        filter = val;
        for (const el of pills.querySelectorAll('button')) el.classList.remove('active');
        b.classList.add('active');
        renderCardsOnly(cardsHost);
      });
      pills.append(b);
    }

    listTop.append(searchRow, pills);

    const cardsHost = document.createElement('div');
    cardsHost.className = 'cvCards';
    listCol.append(listTop, cardsHost);

    const detailCol = document.createElement('div');
    detailCol.className = 'cvDetailCol';

    unlockedView.append(listCol, detailCol);

    renderCardsOnly(cardsHost);
    renderDetailOnly(detailCol);
  };

  const filteredSummaries = () => {
    const q = searchQuery.trim().toLowerCase();
    return summaries.filter(s => {
      if (filter === 'favorite' && !s.favorite) return false;
      if (filter !== 'all' && filter !== 'favorite' && s.kind !== filter) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q)
        || s.subtitleMasked.toLowerCase().includes(q)
        || s.tags.some(t => t.toLowerCase().includes(q))
      );
    });
  };

  const renderCardsOnly = (cardsHost: HTMLElement) => {
    cardsHost.innerHTML = '';
    const list = filteredSummaries();
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'cvEmpty';
      empty.textContent = summaries.length ? '无匹配条目' : '暂无密钥';
      cardsHost.append(empty);
      return;
    }
    for (const item of list) {
      const meta = VAULT_KIND_META[item.kind];
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `cvCard kind-${item.kind}`;
      if (!editingMode && activeEntry?.id === item.id) card.classList.add('active');

      const glyph = document.createElement('span');
      glyph.className = 'cvCardIcon';
      glyph.textContent = meta.icon;

      const textWrap = document.createElement('span');
      textWrap.className = 'cvCardText';
      const t = document.createElement('strong');
      t.textContent = `${item.favorite ? '★ ' : ''}${item.title}`;
      const sub = document.createElement('small');
      sub.textContent = item.subtitleMasked;
      textWrap.append(t, sub);

      card.append(glyph, textWrap);
      card.addEventListener('click', async () => {
        editingMode = false;
        try {
          activeEntry = nativeWindows
            ? await invoke<VaultEntry>('cloud_vault_get_entry', { entryId: item.id })
            : previewStore.getEntry(item.id);
          renderCardsOnly(cardsHost);
          const detail = unlockedView.querySelector('.cvDetailCol') as HTMLElement | null;
          if (detail) renderDetailOnly(detail);
        } catch (err) {
          onToast?.(String(err), '密码本');
        }
      });
      cardsHost.append(card);
    }
  };

  const addDetailRow = (
    host: HTMLElement,
    label: string,
    value: string,
    opts?: { secret?: boolean; copyText?: string; copyLabel?: string; openUrl?: boolean },
  ) => {
    if (!value) return;
    const row = document.createElement('div');
    row.className = 'cvFieldRow';

    const lbl = document.createElement('div');
    lbl.className = 'cvFieldLabel';
    lbl.textContent = label;

    const valBox = document.createElement('div');
    valBox.className = 'cvFieldValue';

    let pinnedReveal = false;
    const renderMasked = () => {
      valBox.classList.add('masked');
      valBox.textContent = '●●●● ●●●● ●●●●';
    };
    const renderClear = () => {
      valBox.classList.remove('masked');
      if (opts?.secret) renderColorizedSecret(valBox, value);
      else valBox.textContent = value;
    };

    if (opts?.secret) renderMasked();
    else valBox.textContent = value;

    const btns = document.createElement('div');
    btns.className = 'cvFieldActions';

    if (opts?.secret) {
      const holdBtn = document.createElement('button');
      holdBtn.type = 'button';
      holdBtn.className = 'cfGhostBtn';
      holdBtn.textContent = '按住窥视';
      const show = () => renderClear();
      const hide = () => {
        if (!pinnedReveal) renderMasked();
      };
      holdBtn.addEventListener('pointerdown', show);
      holdBtn.addEventListener('pointerup', hide);
      holdBtn.addEventListener('pointerleave', hide);
      holdBtn.addEventListener('pointercancel', hide);
      holdBtn.addEventListener('blur', hide);

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'cfGhostBtn';
      pinBtn.textContent = '显示';
      pinBtn.setAttribute('aria-pressed', 'false');
      pinBtn.addEventListener('click', () => {
        pinnedReveal = !pinnedReveal;
        pinBtn.setAttribute('aria-pressed', String(pinnedReveal));
        pinBtn.textContent = pinnedReveal ? '遮罩' : '显示';
        if (pinnedReveal) renderClear();
        else renderMasked();
      });
      btns.append(holdBtn, pinBtn);
    }

    if (opts?.openUrl && /^https?:\/\//i.test(value)) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'cfGhostBtn';
      openBtn.textContent = '打开 ↗';
      openBtn.addEventListener('click', () => {
        if (nativeWindows) void openUrl(value).catch(() => onToast?.('无法打开网址', '密码本'));
        else window.open(value, '_blank', 'noopener,noreferrer');
      });
      btns.append(openBtn);
    }

    const cpBtn = document.createElement('button');
    cpBtn.type = 'button';
    cpBtn.className = 'cfGhostBtn';
    const copyLabel = opts?.copyLabel ?? '复制';
    cpBtn.textContent = copyLabel;
    cpBtn.addEventListener('click', () => void copyPlainText(opts?.copyText ?? value, cpBtn, copyLabel));
    btns.append(cpBtn);

    row.append(lbl, valBox, btns);
    host.append(row);
  };

  const renderDetailOnly = (detailCol: HTMLElement) => {
    detailCol.innerHTML = '';

    if (status.hasConflict) {
      const conflictBar = document.createElement('div');
      conflictBar.className = 'cnConflictBar';
      const tip = document.createElement('span');
      tip.textContent = '云端密码库已在其他设备更新：';
      const pwInput = document.createElement('input');
      pwInput.className = 'hud-input';
      pwInput.type = 'password';
      pwInput.placeholder = '输入主密码';
      pwInput.style.width = '140px';
      const mergeBtn = document.createElement('button');
      mergeBtn.type = 'button';
      mergeBtn.className = 'micro-btn accent';
      mergeBtn.textContent = '智能合并';
      mergeBtn.addEventListener('click', () => void handleConflict('merge_entries', pwInput.value, mergeBtn, '智能合并'));
      const overBtn = document.createElement('button');
      overBtn.type = 'button';
      overBtn.className = 'micro-btn danger';
      overBtn.textContent = '覆盖云端';
      overBtn.addEventListener('click', () => void handleConflict('overwrite_remote', undefined, overBtn, '覆盖云端'));
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'micro-btn';
      reloadBtn.textContent = '重载云端';
      reloadBtn.addEventListener('click', () => void handleConflict('reload_remote', pwInput.value, reloadBtn, '重载云端'));
      conflictBar.append(tip, pwInput, mergeBtn, overBtn, reloadBtn);
      detailCol.append(conflictBar);
    }

    if (editingMode) {
      renderEditorForm(detailCol, activeEntry);
      return;
    }
    if (!activeEntry) {
      const empty = document.createElement('div');
      empty.className = 'cvEmpty';
      empty.textContent = summaries.length ? '选择左侧卡片查看' : '暂无密钥，点击左侧 ＋ 存入';
      detailCol.append(empty);
      return;
    }

    const entry = activeEntry;
    const meta = VAULT_KIND_META[entry.kind];

    const header = document.createElement('div');
    header.className = 'cvDetailHead';

    const titleWrap = document.createElement('div');
    const kindBadge = document.createElement('span');
    kindBadge.className = `badge cvKindBadge kind-${entry.kind}`;
    kindBadge.textContent = `${meta.icon} ${meta.label}`;
    const h = document.createElement('h4');
    h.textContent = `${entry.favorite ? '★ ' : ''}${entry.title}`;
    titleWrap.append(kindBadge, h);

    const headActs = document.createElement('div');
    headActs.className = 'cvDetailActs';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'h-btn';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => {
      editingMode = true;
      editingDraftKind = entry.kind;
      renderDetailOnly(detailCol);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'h-btn danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => void handleDelete(entry.id, delBtn));

    const moreMenu = document.createElement('details');
    moreMenu.className = 'cvMore';
    const moreSum = document.createElement('summary');
    moreSum.className = 'cfGhostBtn';
    moreSum.textContent = '•••';
    const morePop = document.createElement('div');
    morePop.className = 'cvMorePop';

    const changePwBtn = document.createElement('button');
    changePwBtn.type = 'button';
    changePwBtn.textContent = '修改主密码';
    changePwBtn.addEventListener('click', () => {
      moreMenu.open = false;
      renderChangePasswordForm(detailCol);
    });
    morePop.append(changePwBtn);

    if (nativeWindows) {
      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.textContent = '导出加密备份 (.jcv)';
      exportBtn.addEventListener('click', async () => {
        moreMenu.open = false;
        try {
          const path = await invoke<string | null>('cloud_vault_export_encrypted');
          if (path) onToast?.('已导出加密备份', '密码本');
        } catch (err) {
          onToast?.(String(err), '密码本');
        }
      });
      morePop.append(exportBtn);
    }
    moreMenu.append(moreSum, morePop);

    headActs.append(editBtn, delBtn, moreMenu);
    header.append(titleWrap, headActs);
    detailCol.append(header);

    if (entry.kind === 'server') {
      const sshCmd = formatServerConnectCommand(entry);
      if (sshCmd) {
        const sshBar = document.createElement('div');
        sshBar.className = 'cvSshBar';
        const code = document.createElement('span');
        code.textContent = sshCmd;
        const cp = document.createElement('button');
        cp.type = 'button';
        cp.className = 'h-btn';
        cp.textContent = '复制 SSH';
        cp.addEventListener('click', () => void copyPlainText(sshCmd, cp, '复制 SSH'));
        sshBar.append(code, cp);
        detailCol.append(sshBar);
      }
    }

    const fields = document.createElement('div');
    fields.className = 'cvFields';
    if (entry.kind === 'website') {
      addDetailRow(fields, '网址', entry.url, { openUrl: true });
      addDetailRow(fields, '账号', entry.username);
      addDetailRow(fields, '密码', entry.password, { secret: true });
      addDetailRow(fields, '绑定联系', entry.contact);
    } else if (entry.kind === 'api_key') {
      addDetailRow(fields, '接口地址', entry.baseUrl, { openUrl: true });
      addDetailRow(fields, 'API Key', entry.password, { secret: true });
      addDetailRow(fields, '账号 / 组织', entry.username);
    } else if (entry.kind === 'server') {
      addDetailRow(fields, 'Host / IP', entry.host);
      addDetailRow(fields, '端口', entry.port);
      addDetailRow(fields, '用户名', entry.username);
      addDetailRow(fields, '密码 / 口令', entry.password, { secret: true });
    }
    for (const cf of entry.customFields) {
      addDetailRow(fields, cf.label || '自定义项', cf.value, { secret: cf.secret });
    }
    if (entry.notes) {
      addDetailRow(fields, '备注', entry.notes, { secret: entry.kind === 'note' });
    }
    detailCol.append(fields);
  };

  const renderChangePasswordForm = (detailCol: HTMLElement) => {
    detailCol.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'cvDetailHead';
    head.innerHTML = `<div><h4>修改主密码</h4></div>`;
    const form = document.createElement('form');
    form.className = 'cvEditorForm';
    const cur = document.createElement('input');
    cur.className = 'hud-input';
    cur.type = 'password';
    cur.placeholder = '当前主密码';
    const next1 = document.createElement('input');
    next1.className = 'hud-input';
    next1.type = 'password';
    next1.placeholder = '新主密码（至少 6 位）';
    const next2 = document.createElement('input');
    next2.className = 'hud-input';
    next2.type = 'password';
    next2.placeholder = '确认新主密码';
    const acts = document.createElement('div');
    acts.className = 'cvEditorActs';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'h-btn';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => renderDetailOnly(detailCol));
    const save = document.createElement('button');
    save.type = 'submit';
    save.className = 'h-btn primary';
    save.textContent = '确认修改';
    acts.append(cancel, save);
    form.append(cur, next1, next2, acts);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (next1.value.length < 6) {
        onToast?.('新主密码至少需要 6 位', '密码本');
        return;
      }
      if (next1.value !== next2.value) {
        onToast?.('两次输入的新主密码不一致', '密码本');
        return;
      }
      if (busy) return;
      busy = true;
      setButtonLoading(save, true, '保存中');
      try {
        status = nativeWindows
          ? await invoke<VaultPublicStatus>('cloud_vault_change_master_password', {
              currentPassword: cur.value,
              newPassword: next1.value,
            })
          : previewStore.changeMasterPassword(cur.value, next1.value);
        onToast?.('主密码已更新', '密码本');
        renderDetailOnly(detailCol);
      } catch (err) {
        onToast?.(String(err), '密码本');
        setButtonLoading(save, false, '确认修改');
      } finally {
        busy = false;
      }
    });
    detailCol.append(head, form);
  };

  const renderEditorForm = (detailCol: HTMLElement, existing: VaultEntry | null) => {
    const head = document.createElement('div');
    head.className = 'cvDetailHead';
    const h = document.createElement('h4');
    h.textContent = existing ? '编辑密钥' : '存入新密钥';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'h-btn';
    backBtn.textContent = '返回';
    backBtn.addEventListener('click', () => {
      editingMode = false;
      renderDetailOnly(detailCol);
    });
    head.append(h, backBtn);
    detailCol.append(head);

    const form = document.createElement('form');
    form.className = 'cvEditorForm';
    form.autocomplete = 'off';

    const kind: VaultEntryKind = existing?.kind ?? editingDraftKind;
    const kindPicker = document.createElement('div');
    kindPicker.className = 'cvKindPicker';
    if (!existing) {
      for (const k of ['website', 'api_key', 'server', 'note'] as VaultEntryKind[]) {
        const meta = VAULT_KIND_META[k];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `cvKindTile ${k === kind ? 'active' : ''}`;
        btn.innerHTML = `<span>${meta.icon}</span><small>${meta.short}</small>`;
        btn.addEventListener('click', () => {
          editingDraftKind = k;
          renderDetailOnly(detailCol);
        });
        kindPicker.append(btn);
      }
    }

    const mkInput = (label: string, val: string, placeholder: string, type = 'text') => {
      const wrap = document.createElement('label');
      wrap.className = 'field';
      const fl = document.createElement('span');
      fl.className = 'fl';
      fl.textContent = label;
      const input = document.createElement('input');
      input.className = 'hud-input';
      input.type = type;
      input.value = val;
      input.placeholder = placeholder;
      input.spellcheck = false;
      wrap.append(fl, input);
      return { wrap, input };
    };

    const titleF = mkInput('名称', existing?.title ?? '', '如 GitHub / DeepSeek / 家庭 NAS');
    const urlF = mkInput('网址', existing?.url ?? '', 'https://...');
    const baseUrlF = mkInput('接口地址', existing?.baseUrl ?? '', 'https://api.example.com');
    const hostF = mkInput('Host / IP', existing?.host ?? '', '192.168.1.10');
    const portF = mkInput('端口', existing?.port ?? '', '22');
    const userF = mkInput(kind === 'api_key' ? '账号 / 组织' : '账号', existing?.username ?? '', '');
    const contactF = mkInput('绑定联系', existing?.contact ?? '', '选填');
    const tagsF = mkInput('标签（逗号分隔）', existing?.tags.join(', ') ?? '', 'work, ai');

    const pwWrap = document.createElement('div');
    pwWrap.className = 'field';
    const pwFl = document.createElement('span');
    pwFl.className = 'fl';
    pwFl.textContent = kind === 'api_key' ? 'API Key' : '密码';
    const pwRow = document.createElement('div');
    pwRow.className = 'cvPwRow';
    const pwInput = document.createElement('input');
    pwInput.className = 'hud-input';
    pwInput.type = 'text';
    pwInput.value = existing?.password ?? '';
    pwInput.spellcheck = false;
    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    genBtn.className = 'h-btn';
    genBtn.textContent = '⚡ 生成';
    pwRow.append(pwInput, genBtn);
    pwWrap.append(pwFl, pwRow);

    const smartApply = (raw: string) => {
      const parsed = parseSmartPaste(raw, kind);
      if (parsed.title && !titleF.input.value.trim()) titleF.input.value = parsed.title;
      if (parsed.url && !urlF.input.value.trim()) urlF.input.value = parsed.url;
      if (parsed.baseUrl && !baseUrlF.input.value.trim()) baseUrlF.input.value = parsed.baseUrl;
      if (parsed.password) pwInput.value = parsed.password;
    };
    urlF.input.addEventListener('paste', e => {
      const text = e.clipboardData?.getData('text') ?? '';
      if (text) smartApply(text);
    });
    pwInput.addEventListener('paste', e => {
      const text = e.clipboardData?.getData('text') ?? '';
      if (kind === 'api_key' && text.includes('=')) {
        e.preventDefault();
        smartApply(text);
      }
    });

    // Inline generator (no technical bit-count clutter)
    const genBox = document.createElement('div');
    genBox.className = 'cvGenBox';
    genBox.hidden = true;
    const genPreview = document.createElement('div');
    genPreview.className = 'cvGenPreview';
    const entropyFill = document.createElement('i');
    let generatedCandidate = '';

    const refreshGen = () => {
      generatedCandidate = genMode === 'random' ? generateRandomPassword(genOptions) : generatePassphrase(4);
      renderColorizedSecret(genPreview, generatedCandidate);
      const bits = estimateEntropyBits(generatedCandidate);
      entropyFill.style.transform = `scaleX(${Math.min(1, bits / 128)})`;
    };
    genBtn.addEventListener('click', () => {
      genBox.hidden = !genBox.hidden;
      if (!genBox.hidden) refreshGen();
    });

    const genTrack = document.createElement('div');
    genTrack.className = 'cvEntropyTrack';
    genTrack.append(entropyFill);

    const genControls = document.createElement('div');
    genControls.className = 'cvGenControls';
    const modeRand = document.createElement('button');
    modeRand.type = 'button';
    modeRand.className = 'micro-btn accent';
    modeRand.textContent = '随机';
    const modePhrase = document.createElement('button');
    modePhrase.type = 'button';
    modePhrase.className = 'micro-btn';
    modePhrase.textContent = '词组';
    modeRand.addEventListener('click', () => {
      genMode = 'random';
      modeRand.classList.add('accent');
      modePhrase.classList.remove('accent');
      refreshGen();
    });
    modePhrase.addEventListener('click', () => {
      genMode = 'phrase';
      modePhrase.classList.add('accent');
      modeRand.classList.remove('accent');
      refreshGen();
    });

    const lenSlider = document.createElement('input');
    lenSlider.type = 'range';
    lenSlider.min = '12';
    lenSlider.max = '32';
    lenSlider.value = String(genOptions.length);
    const lenLabel = document.createElement('span');
    lenLabel.className = 'num';
    lenLabel.textContent = `${genOptions.length} 位`;
    lenSlider.addEventListener('input', () => {
      genOptions.length = Number(lenSlider.value);
      lenLabel.textContent = `${genOptions.length} 位`;
      if (genMode === 'random') refreshGen();
    });

    const avoidLabel = document.createElement('label');
    avoidLabel.className = 'cvGenCheck';
    const avoidBox = document.createElement('input');
    avoidBox.type = 'checkbox';
    avoidBox.checked = genOptions.avoidAmbiguous;
    avoidBox.addEventListener('change', () => {
      genOptions.avoidAmbiguous = avoidBox.checked;
      refreshGen();
    });
    avoidLabel.append(avoidBox, '避开 0O1lI');

    const regenBtn = document.createElement('button');
    regenBtn.type = 'button';
    regenBtn.className = 'micro-btn';
    regenBtn.textContent = '换一个';
    regenBtn.addEventListener('click', refreshGen);

    const applyGenBtn = document.createElement('button');
    applyGenBtn.type = 'button';
    applyGenBtn.className = 'micro-btn accent';
    applyGenBtn.textContent = '填入';
    applyGenBtn.addEventListener('click', () => {
      pwInput.value = generatedCandidate;
      genBox.hidden = true;
    });

    genControls.append(modeRand, modePhrase, lenSlider, lenLabel, avoidLabel, regenBtn, applyGenBtn);
    genBox.append(genPreview, genTrack, genControls);

    const notesArea = document.createElement('textarea');
    notesArea.className = 'hud-input cloudTextarea';
    notesArea.rows = kind === 'note' ? 5 : 2;
    notesArea.placeholder = kind === 'note' ? '输入私密内容…' : '备注';
    notesArea.value = existing?.notes ?? '';

    const favLabel = document.createElement('label');
    favLabel.className = 'cvGenCheck';
    const favBox = document.createElement('input');
    favBox.type = 'checkbox';
    favBox.checked = existing?.favorite ?? false;
    favLabel.append(favBox, '置顶收藏');

    const customFields: VaultCustomField[] = existing ? existing.customFields.map(f => ({ ...f })) : [];
    const moreDetails = document.createElement('details');
    moreDetails.className = 'cvMoreDetails';
    moreDetails.innerHTML = `<summary>更多字段</summary>`;
    const customList = document.createElement('div');
    customList.className = 'cvCustomList';
    const renderCustomList = () => {
      customList.innerHTML = '';
      customFields.forEach((cf, idx) => {
        const r = document.createElement('div');
        r.className = 'cvCustomRow';
        const l = document.createElement('input');
        l.className = 'hud-input';
        l.placeholder = '字段名';
        l.value = cf.label;
        l.addEventListener('input', () => { cf.label = l.value; });
        const v = document.createElement('input');
        v.className = 'hud-input';
        v.placeholder = '字段值';
        v.value = cf.value;
        v.addEventListener('input', () => { cf.value = v.value; });
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'micro-btn danger';
        rm.textContent = '×';
        rm.addEventListener('click', () => {
          customFields.splice(idx, 1);
          renderCustomList();
        });
        r.append(l, v, rm);
        customList.append(r);
      });
    };
    renderCustomList();
    const addCfBtn = document.createElement('button');
    addCfBtn.type = 'button';
    addCfBtn.className = 'micro-btn';
    addCfBtn.textContent = '＋ 自定义字段';
    addCfBtn.addEventListener('click', () => {
      customFields.push({ label: '', value: '', secret: true });
      renderCustomList();
    });
    moreDetails.append(tagsF.wrap);
    if (kind === 'website') moreDetails.append(contactF.wrap);
    if (kind !== 'note') moreDetails.append(notesArea);
    moreDetails.append(customList, addCfBtn);

    const acts = document.createElement('div');
    acts.className = 'cvEditorActs';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'h-btn';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => {
      editingMode = false;
      renderDetailOnly(detailCol);
    });
    const save = document.createElement('button');
    save.type = 'submit';
    save.className = 'h-btn primary';
    save.textContent = '保存';
    acts.append(favLabel, cancel, save);

    if (!existing) form.append(kindPicker);
    form.append(titleF.wrap);
    if (kind === 'website') form.append(urlF.wrap, userF.wrap, pwWrap, genBox);
    else if (kind === 'api_key') form.append(baseUrlF.wrap, pwWrap, genBox, userF.wrap);
    else if (kind === 'server') form.append(hostF.wrap, portF.wrap, userF.wrap, pwWrap, genBox);
    else form.append(notesArea);
    form.append(moreDetails, acts);

    form.addEventListener('submit', async e => {
      e.preventDefault();
      const input: VaultEntryInput = {
        id: existing?.id,
        kind,
        title: titleF.input.value.trim(),
        url: urlF.input.value.trim(),
        username: userF.input.value.trim(),
        password: pwInput.value,
        contact: contactF.input.value.trim(),
        baseUrl: baseUrlF.input.value.trim(),
        host: hostF.input.value.trim(),
        port: portF.input.value.trim(),
        notes: notesArea.value,
        tags: tagsF.input.value.split(',').map(t => t.trim()).filter(Boolean),
        favorite: favBox.checked,
        customFields,
      };
      if (!input.title) {
        onToast?.('请填写名称', '密码本');
        titleF.input.focus();
        return;
      }
      if (busy) return;
      busy = true;
      setButtonLoading(save, true, '保存中');
      try {
        if (nativeWindows) {
          const [sum, nextStatus] = await invoke<[VaultEntrySummary, VaultPublicStatus]>(
            'cloud_vault_upsert_entry',
            { entry: input },
          );
          status = nextStatus;
          activeEntry = await invoke<VaultEntry>('cloud_vault_get_entry', { entryId: sum.id });
        } else {
          const res = previewStore.upsert(input);
          status = res.status;
          activeEntry = previewStore.getEntry(res.summary.id);
        }
        editingMode = false;
        await loadSummaries();
        onToast?.(`已保存「${input.title}」`, '密码本');
        render();
      } catch (err) {
        onToast?.(String(err), '密码本');
        setButtonLoading(save, false, '保存');
      } finally {
        busy = false;
      }
    });

    detailCol.append(form);
    titleF.input.focus();
  };

  const handleDelete = async (id: string, btn?: HTMLButtonElement) => {
    if (busy) return;
    busy = true;
    if (btn) setButtonLoading(btn, true, '删除中');
    try {
      status = nativeWindows
        ? await invoke<VaultPublicStatus>('cloud_vault_delete_entry', { entryId: id })
        : previewStore.delete(id);
      activeEntry = null;
      await loadSummaries();
      onToast?.('已删除', '密码本');
      render();
    } catch (err) {
      onToast?.(String(err), '密码本');
      if (btn) setButtonLoading(btn, false, '删除');
    } finally {
      busy = false;
    }
  };

  const handleConflict = async (
    strategy: string,
    password?: string,
    btn?: HTMLButtonElement,
    idleLabel = '',
  ) => {
    if (busy) return;
    busy = true;
    if (btn) setButtonLoading(btn, true, '处理中…');
    try {
      status = await invoke<VaultPublicStatus>('cloud_vault_resolve_conflict', {
        strategy,
        masterPassword: password || null,
      });
      await loadSummaries();
      activeEntry = null;
      onToast?.('冲突已处理', '密码本');
      render();
    } catch (err) {
      onToast?.(String(err), '密码本');
      if (btn) setButtonLoading(btn, false, idleLabel);
    } finally {
      busy = false;
    }
  };

  const loadSummaries = async () => {
    summaries = nativeWindows
      ? await invoke<VaultEntrySummary[]>('cloud_vault_list_summaries')
      : previewStore.listSummaries();
  };

  const handleLock = async (notice?: string) => {
    if (nativeWindows) {
      try {
        status = await invoke<VaultPublicStatus>('cloud_vault_lock');
      } catch {
        status.unlocked = false;
      }
    } else {
      status = previewStore.lock();
    }
    wipeSensitiveDom();
    notifyLockState();
    render();
    if (notice) onToast?.(notice, '密码本');
  };

  const render = () => {
    if (status.unlocked) {
      airlockView.hidden = true;
      unlockedView.hidden = false;
      renderUnlocked();
    } else {
      unlockedView.hidden = true;
      airlockView.hidden = false;
      renderAirlock();
    }
  };

  const refreshStatus = async () => {
    try {
      status = nativeWindows
        ? await invoke<VaultPublicStatus>('cloud_vault_status')
        : previewStore.status();
      if (status.unlocked) {
        await loadSummaries();
        if (!activeEntry && summaries.length) {
          activeEntry = nativeWindows
            ? await invoke<VaultEntry>('cloud_vault_get_entry', { entryId: summaries[0].id })
            : previewStore.getEntry(summaries[0].id);
        }
      }
      notifyLockState();
      render();
    } catch {
      render();
    }
  };

  render();

  return {
    refresh() {
      void refreshStatus();
    },
    lockNow() {
      if (status.unlocked) void handleLock();
    },
    isUnlocked() {
      return status.unlocked;
    },
    dispose() {
      wipeSensitiveDom();
    },
  };
}
