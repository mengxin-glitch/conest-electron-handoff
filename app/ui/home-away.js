const houseDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'medium',
  timeStyle: 'short',
  hourCycle: 'h23',
});
const sessions = new WeakMap();
const prefix = 'home-away';
const sources = {live: '运行时记下', catchup: '回家补记'};
const simulationNote = '这是小屋模拟日常，仅在本机记下，不发送消息。';

function element(tag, part, text) {
  const node = document.createElement(tag);
  if (part) node.className = `${prefix}__${part}`;
  if (text !== undefined) node.textContent = text;
  return node;
}

function mark(node, name, value = '') {
  node.setAttribute(name ? `data-${prefix}-${name}` : `data-${prefix}`, value);
  return node;
}

function button(name, text, focus) {
  const node = mark(element('button', 'button', text), name);
  node.type = 'button';
  if (focus) node.dataset.familyFocus = `${prefix}-${focus}`;
  return node;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function timestamp(value) {
  const ms = typeof value === 'number' ? value : text(value) ? Date.parse(value) : NaN;
  return Math.abs(ms) <= 8.64e15 ? ms : NaN;
}

function dateText(value) {
  const ms = timestamp(value);
  return Number.isFinite(ms) ? houseDate.format(ms) : '时间未记录';
}

function timeElement(value) {
  const ms = timestamp(value);
  if (!Number.isFinite(ms)) return element('span', '', '时间未记录');
  const node = element('time', '', dateText(ms));
  node.dateTime = new Date(ms).toISOString();
  return node;
}

function hasElapsedMinutes(visit) {
  return Number.isSafeInteger(visit.elapsedMinutes) && visit.elapsedMinutes >= 0;
}

function elapsedLabel(visit, clockIssue) {
  if (clockIssue) return '经过时间待核对';
  if (!hasElapsedMinutes(visit) && visit.days > 0) return `已离家 ${visit.days} 天`;
  const minutes = hasElapsedMinutes(visit)
    ? visit.elapsedMinutes
    : Math.floor((Date.now() - timestamp(visit.startedAt)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 0) return '经过时间待核对';
  const days = Math.floor(minutes / (24 * 60));
  if (days) return `已离家 ${days} 天`;
  const hours = Math.floor(minutes / 60);
  if (hours) return `已离家 ${hours} 小时`;
  return minutes ? `已离家 ${minutes} 分钟` : '已离家不到 1 分钟';
}

function visitCount(visit) {
  return `运行时记下 ${visit.liveCount ?? 0} 条 · 回家补记 ${visit.catchupCount ?? 0} 条`;
}

function recentVisits(status) {
  return (status?.recent ?? []).filter(visit => text(visit?.id));
}

function isStatus(value) {
  return Number.isSafeInteger(value?.revision) && value.revision >= 0 && Array.isArray(value.recent);
}

function acceptStatus(session, status) {
  if (!isStatus(status)) return;
  // 父页面可能已取到比本次绘制参数更新的离家版本。坏档返回版本 0，优先展示停用告警。
  const unavailable = status.revision === 0 && status.paused && status.canLeave === false && text(status.warning);
  if (!session.status || status.revision >= session.status.revision || unavailable) session.status = status;
}

async function invoke(call, action, args) {
  const result = await call(action, args);
  if (typeof result?.ok !== 'boolean') return result; // app.js 的 call 已解包
  if (!result.ok) throw Error(result.error);
  return result.value;
}

function visitWarnings(visit) {
  const warnings = [];
  if (visit.hadClockIssue) warnings.push('这段遇到本机时钟回拨，记录可能不完整。');
  if (visit.truncated) warnings.push('离家超过记录上限，只整理最初 14 天的模拟日常。');
  return warnings.join(' ');
}

function visitDetails(visit, roleName) {
  const details = document.createDocumentFragment();
  const summary = element('div', 'review-summary');
  const dates = element('p');
  dates.append(timeElement(visit.startedAt), ' 至 ', timeElement(visit.endedAt));
  summary.append(element('strong', '', roleName(visit)), dates);
  details.append(summary);
  const warnings = visitWarnings(visit);
  if (warnings) details.append(mark(element('p', 'warning', warnings), 'review-warning'));

  const events = Array.isArray(visit.events) ? visit.events.filter(Boolean) : [];
  if (!events.length) {
    details.append(mark(element('p', 'review-empty', '这一段没有小屋日常记录。'), 'review-empty'));
    return details;
  }
  details.append(element('p', 'review-count', visitCount(visit)));
  const list = mark(element('ul', 'events'), 'events');
  for (const event of events) {
    const source = event.source === 'live' || event.source === 'catchup' ? event.source : '';
    const row = mark(mark(element('li', 'event'), 'event'), 'source', source);
    const meta = element('div', 'event-meta');
    meta.append(element('span', 'event-source', sources[source] || '来源未标明'), timeElement(event.at));
    if (text(event.room)) meta.append(element('span', 'event-room', event.room));
    row.append(meta);
    if (text(event.title)) row.append(element('strong', 'event-title', event.title));
    row.append(element('p', 'event-text', text(event.text)));
    if (source === 'catchup' && Number.isFinite(timestamp(event.filledAt))) {
      const recorded = element('small', 'event-recorded');
      recorded.append('补记于 ', timeElement(event.filledAt));
      row.append(recorded);
    }
    list.append(row);
  }
  details.append(list);
  if (text(visit.bookmark?.title)) {
    const bookmark = element('p', 'bookmark');
    const page = Number.isSafeInteger(visit.bookmark.page) ? ` · 第 ${visit.bookmark.page} 页` : '';
    bookmark.append(element('strong', '', '模拟书签：'), visit.bookmark.title + page);
    if (text(visit.bookmark.text)) bookmark.append(element('span', '', visit.bookmark.text));
    details.append(bookmark);
  }
  return details;
}

function openReview(session, anchor, call) {
  if (!anchor.usable() || session.panel !== anchor || session.review || !recentVisits(session.status).length) return;
  const dialog = mark(element('dialog', 'review'), 'review-dialog');
  const header = element('div', 'review-header');
  const title = element('h3', '', '你不在的这几天');
  title.id = 'home-away-review-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const close = button('review-close', '关闭回顾');
  close.autofocus = true;
  header.append(title, close);

  const picker = element('label', 'review-picker', '选择近次记录');
  const select = mark(element('select', 'review-select'), 'review-select');
  picker.append(select);
  const hint = element(
    'p',
    'review-hint',
    '小屋模拟日常 · 小屋按北京时间记录。补记日期标的是模拟时段，不是当时的运行记录。'
  );
  const message = mark(element('p', 'review-state'), 'review-status');
  message.setAttribute('role', 'status');
  const error = mark(element('p', 'error'), 'review-error');
  error.setAttribute('role', 'alert');
  const retry = button('review-retry', '重新读取');
  retry.hidden = true;
  const details = element('div', 'review-details');
  dialog.append(header, hint, picker, message, error, retry, details);

  let choices = [],
    selectedId = null,
    readVersion = 0;
  // 家庭页正常重绘会同步换掉旧组件；独立的模态层不随之移除。
  const connection = new MutationObserver(() => {
    if (session.panel?.root.isConnected) anchor = session.panel;
    else if (!anchor.root.isConnected) closeReview(false);
  });
  const review = {sync};

  function closeReview(restoreFocus = true) {
    if (session.review !== review) return;
    session.review = null;
    readVersion++;
    connection.disconnect();
    if (dialog.open) dialog.close();
    dialog.remove();
    anchor.setExpanded(false);
    const panel = session.panel;
    panel.setExpanded(false);
    if (!restoreFocus) return;
    if (panel.root.isConnected) panel.focusReview();
    else if (anchor.root.isConnected) anchor.focusReview();
  }

  async function read(id) {
    const version = ++readVersion;
    const valid = () => session.review === review && dialog.open && version === readVersion;
    if (document.activeElement === retry) (picker.hidden ? close : select).focus({preventScroll: true});
    retry.hidden = true;
    error.textContent = '';
    message.textContent = '正在读取这段小记…';
    details.replaceChildren();
    details.setAttribute('aria-busy', 'true');
    try {
      const visit = await invoke(call, 'home.away.read', {visitId: id});
      if (!valid()) return;
      message.textContent = '';
      if (!visit || visit.id !== id) {
        details.append(mark(element('p', 'review-empty', '这段记录已不在近次回顾中。'), 'review-empty'));
      } else {
        details.append(visitDetails(visit, anchor.roleName));
      }
    } catch {
      if (!valid()) return;
      message.textContent = '';
      error.textContent = '这段小记没有读到，请重试。';
      retry.hidden = false;
    } finally {
      if (valid()) details.removeAttribute('aria-busy');
    }
  }

  function sync(status) {
    const next = recentVisits(status);
    if (!next.length) return closeReview();
    const hadSelection = next.some(visit => visit.id === selectedId);
    if (choices.length !== next.length || next.some((visit, index) => visit.id !== choices[index].id)) {
      select.replaceChildren();
      for (const [index, visit] of next.entries()) {
        const label = `${index === 0 ? '最近一段' : `第 ${index + 1} 段`} · ${dateText(visit.startedAt)} · ${anchor.roleName(visit)}`;
        const option = element('option', '', label);
        option.value = String(index); // visitId 只用于 IPC，不写到 DOM。
        select.append(option);
      }
    }
    choices = next;
    if (choices.length < 2 && document.activeElement === select) close.focus({preventScroll: true});
    picker.hidden = choices.length < 2;
    if (!hadSelection) selectedId = choices[0].id;
    select.value = String(choices.findIndex(visit => visit.id === selectedId));
    if (!hadSelection) void read(selectedId);
  }

  select.addEventListener('change', () => {
    const id = choices[Number(select.value)]?.id;
    if (!id || id === selectedId) return;
    selectedId = id;
    void read(id);
  });
  retry.addEventListener('click', () => {
    if (!retry.hidden && selectedId) void read(selectedId);
  });
  close.addEventListener('click', () => closeReview());
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    closeReview();
  });
  dialog.addEventListener('close', () => closeReview());
  document.body.append(dialog);
  try {
    dialog.showModal();
  } catch {
    dialog.remove();
    session.error = '回顾暂时未打开，请重试。';
    anchor.paint();
    return;
  }
  session.review = review;
  anchor.setExpanded(true);
  connection.observe(document.body, {childList: true, subtree: true});
  close.focus({preventScroll: true});
  sync(session.status);
}

/** 原家庭客厅头部的小屋日常。每次绘制使用相同的 call，引入新的 status 与 current。 */
export function renderHomeAway({call, current = () => true, status, onChange, roleLabel}) {
  let session = sessions.get(call);
  if (!session) {
    session = {panel: null, status: null, operation: 0, busy: '', error: '', review: null};
    sessions.set(call, session);
  }
  acceptStatus(session, status);

  const root = mark(element('section'));
  root.className = prefix;
  root.setAttribute('aria-label', '小屋日常');
  const row = element('div', 'row');
  const copy = element('div', 'copy');
  const state = mark(element('p', 'state'), 'status');
  const hint = element('p', 'hint', simulationNote);
  copy.append(element('strong', 'title', '小屋日常'), state, hint);
  const toggle = button('leave', '我出门了', 'toggle');
  row.append(copy, toggle);

  const recent = element('div', 'recent');
  const recentCopy = element('div', 'copy');
  const recentCount = mark(element('p', 'state'), 'review-summary');
  recentCopy.append(element('strong', 'title', '你不在的这几天'), recentCount);
  const reviewOpen = button('review-open', '查看回顾', 'review-open');
  reviewOpen.setAttribute('aria-haspopup', 'dialog');
  recent.append(recentCopy, reviewOpen);

  const warning = mark(element('p', 'warning'), 'warning');
  warning.setAttribute('role', 'status');
  const error = mark(element('p', 'error'), 'error');
  error.setAttribute('role', 'alert');
  root.append(row, warning, error, recent);

  const usable = () => root.isConnected && current();
  const roleName = visit =>
    text(visit?.roleName) || text(typeof roleLabel === 'function' ? roleLabel(visit?.roleId) : roleLabel) || '小屋伙伴';
  const panel = {
    root,
    paint,
    usable,
    onChange,
    roleName,
    setExpanded: expanded => reviewOpen.setAttribute('aria-expanded', String(expanded)),
    focusReview: () => (recent.hidden ? (toggle.disabled ? null : toggle) : reviewOpen)?.focus({preventScroll: true}),
  };
  session.panel = panel;

  let elapsedTimer;
  function paint() {
    clearTimeout(elapsedTimer);
    const status = session.status;
    const visit = status?.active;
    const returning = Boolean(visit?.id);
    root.dataset.homeAwayState = returning ? 'away' : 'home';
    const latest = recentVisits(status)[0];
    recent.hidden = !latest;
    const limited = latest?.hadClockIssue || latest?.truncated ? ' · 部分记录' : '';
    recentCount.textContent = latest
      ? `${roleName(latest)} · ${dateText(latest.endedAt)} · ${visitCount(latest)}${limited}`
      : '';
    panel.setExpanded(Boolean(session.review));
    toggle.toggleAttribute('data-home-away-leave', !returning);
    toggle.toggleAttribute('data-home-away-return', returning);
    toggle.classList.toggle('primary', returning);
    toggle.textContent = returning ? '我回来了' : '我出门了';
    toggle.disabled =
      !returning &&
      (!status || !(status.canLeave ?? (status.available !== false && !status.paused && !status.clockIssue)));
    // 正在提交时保留按钮焦点；点击处理器也验证共享锁。
    toggle.setAttribute('aria-disabled', String(toggle.disabled || Boolean(session.busy)));
    toggle.setAttribute('aria-busy', String(Boolean(session.busy)));

    const refreshElapsed = () => {
      const copy = returning
        ? `${roleName(visit)} · ${elapsedLabel(visit, status.clockIssue)} · 本机静默`
        : status?.available === false
          ? latest
            ? '当前仅可查阅'
            : '日常暂未启用'
          : text(status?.roleName)
            ? `当前在家 · ${roleName(status)}`
            : '当前在家';
      state.textContent = session.busy
        ? copy + (session.busy === 'return' ? ' · 正在确认回家…' : ' · 正在确认出门…')
        : copy;
    };
    refreshElapsed();
    const refreshTick = () => {
      if (!usable() || session.panel !== panel) return;
      refreshElapsed();
      elapsedTimer = setTimeout(refreshTick, 60_000);
    };
    if (returning && !status.clockIssue && !hasElapsedMinutes(visit)) elapsedTimer = setTimeout(refreshTick, 60_000);

    const warnings = [];
    const note = text(status?.warning);
    if (note) warnings.push(note);
    if (status?.paused && (returning || !note))
      warnings.push(returning ? '小屋日常已暂停，仍可回家。' : '小屋日常已暂停。');
    if (status?.clockIssue) warnings.push('本机时钟异常，时长和记录可能不完整。');
    else if (visit?.hadClockIssue) warnings.push('这段遇到本机时钟回拨，记录可能不完整。');
    if (visit?.truncated) warnings.push('只整理最初 14 天的模拟日常。');
    if (!note && !returning && status?.canLeave === false && !status.paused && !status.clockIssue)
      warnings.push('当前小屋暂未开放离家。');
    warning.textContent = warnings.join(' ');
    error.textContent = session.error;
  }

  async function toggleVisit(event) {
    if (!usable() || session.panel !== panel || session.busy || toggle.disabled || event.detail > 1) return;
    const before = session.status;
    const id = before.active?.id;
    const action = id ? 'return' : 'leave';
    const operation = ++session.operation;
    session.busy = action;
    session.error = '';
    paint();
    let changed = false;
    try {
      const next = await invoke(call, `home.away.${action}`, id ? {visitId: id} : {expectedRevision: before.revision});
      if (!isStatus(next)) throw Error('小屋没有返回离家状态');
      acceptStatus(session, next);
      if (id ? next.active?.id : !next.active) session.error = '离家状态已重新核对，请按当前状态操作。';
      changed = true;
    } catch {
      session.error = id ? '小屋没有确认回家，请重试。' : '小屋没有确认出门，请重试。';
      try {
        const next = await invoke(call, 'home.away.status', {});
        acceptStatus(session, next);
        changed = session.status.revision !== before.revision;
        if (changed) session.error = '离家状态有变化，已重新核对。';
      } catch {
        /* 保留当前状态和本地错误，允许重试。 */
      }
    } finally {
      session.busy = '';
      session.panel.paint();
      session.review?.sync(session.status);
    }
    // 本地状态已经更新；只提示当前页面刷新，不唤回已离开的页面。
    const target = session.panel;
    if (changed && target.usable() && target.onChange) {
      try {
        await target.onChange(session.status);
      } catch {
        if (session.operation === operation && target === session.panel && target.usable()) {
          session.error = '小屋状态已更新，页面刷新未完成。';
          target.paint();
        }
      }
    }
  }

  toggle.addEventListener('click', toggleVisit);
  toggle.addEventListener('keydown', event => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  });
  reviewOpen.addEventListener('click', () => openReview(session, panel, call));
  paint();
  session.review?.sync(session.status);
  return root;
}
