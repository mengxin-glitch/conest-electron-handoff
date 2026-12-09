const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const goals = {
  active: '惦记着',
  deferred: '暂缓',
  completed: '已完成',
  expired: '已过期',
  dropped: '已放下',
};
const memoryModes = {
  off: '关闭提议',
  review: '只提议，由你确认',
  limited: '允许有限自用短记',
};
const memoryModeHelp = {
  off: '停止新增自主提议，保留已有记录。',
  review: '他可以提出想留下的事，等你确认后才保留。',
  limited: '允许他保留有出处的阅读短记，交流和约定仍等你确认。',
};
const memoryStatuses = {
  pending: '待确认',
  accepted: '你已确认',
  skipped: '已跳过',
  kept: '自行留存',
  withdrawn: '已停用',
};
const memoryKinds = {'story-choice': '共创选择', 'role-choice': '他的选择', reading: '阅读短记'};
const dayKinds = {chat: '私聊原话', memory: '记忆', home: '家事', story: '虚构作品', simulation: '模拟日常'};

function words(value) {
  return typeof value === 'string' ? value : '';
}

function known(labels, value) {
  return typeof value === 'string' && Object.hasOwn(labels, value);
}

function asId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function timeNode(el, value) {
  const date = new Date(Number.isFinite(value) || (typeof value === 'string' && value) ? value : NaN);
  if (!Number.isFinite(date.getTime())) return null;
  const node = el('time', 'muted', timeFormat.format(date));
  node.dateTime = date.toISOString();
  return node;
}

export function createCoreEdition({call, el, button, canManage, notify, openChat, locateChat}) {
  const openMemory = new Set();
  const periods = new Map();
  let evidenceDialog = null;
  let evidenceRequest = 0;

  function clearEvidence() {
    evidenceRequest++;
    const dialog = evidenceDialog;
    evidenceDialog = null;
    if (dialog?.open) dialog.close();
    dialog?.remove();
  }

  function makeStatus(text = '') {
    const node = el('p', 'muted core-status', text);
    node.setAttribute('role', 'status');
    return node;
  }

  function tag(text) {
    return el('span', 'core-badge', text);
  }

  function metadata(host, label, at) {
    host.append(tag(label));
    const time = timeNode(el, at);
    if (time) host.append(time);
  }

  // The read callbacks own their title and fields. Evidence is never assembled from
  // a stale timeline or candidate preview, or retained across a host change.
  async function showEvidence(context, ariaLabel, load) {
    if (!context.current() || document.querySelector('dialog[open]')) return;
    const ticket = ++evidenceRequest;
    const result = await load();
    if (!context.current() || ticket !== evidenceRequest || document.querySelector('dialog[open]')) return;
    const dialog = el('dialog', 'core-evidence-dialog');
    dialog.dataset.coreEvidence = ariaLabel;
    dialog.setAttribute('aria-label', ariaLabel);
    const head = el('div', 'core-panel-head');
    const close = button('关闭', () => dialog.close(), 'quiet');
    close.autofocus = true;
    head.append(el('h2', '', result.title), close);
    const body = el('div', 'core-evidence-body');
    body.append(...result.parts);
    dialog.append(head, body);
    dialog.addEventListener(
      'close',
      () => {
        if (evidenceDialog === dialog) evidenceDialog = null;
        dialog.remove();
      },
      {once: true}
    );
    document.body.append(dialog);
    try {
      dialog.showModal();
      evidenceDialog = dialog;
    } catch (error) {
      dialog.remove();
      throw error;
    }
  }

  function source(roleId, sourceId, context, label = '来源原文') {
    return showEvidence(context, 'source', async () => {
      const value = await call('memory.source', {roleId, room: 'desktop', id: sourceId});
      if (value?.id !== sourceId || value.status !== 'active' || typeof value.body !== 'string' || !value.body.trim()) {
        throw Error('这个来源已停用或已变化，请重新核对。');
      }
      return {title: label, parts: [el('pre', 'core-evidence-text', value.body)]};
    });
  }

  function draft(roleId, storyId, taskId, context) {
    return showEvidence(context, 'story', async () => {
      const value = await call('story.draft', {roleId, room: 'desktop', storyId, taskId});
      if (value?.usable !== true || typeof value.body !== 'string')
        throw Error('这份稿件的出处已变化，请在作品页核对。');
      return {
        title:
          (words(value.title) || '保存的稿件') +
          (Number.isSafeInteger(value.number) ? ' · 第 ' + value.number + ' 稿' : ''),
        parts: [el('p', 'muted', '已保存的虚构作品'), el('pre', 'core-evidence-text', value.body)],
      };
    });
  }

  function visit(roleId, visitId, context) {
    return showEvidence(context, 'visit', async () => {
      const value = await call('home.away.read', {visitId});
      if (value?.id !== visitId || value.roleId !== roleId) throw Error('这段小屋回顾已不可用。');
      const parts = [el('p', 'muted', '小屋模拟日常。补记时间与模拟活动发生的时段分别记录。')];
      const nights = el('ul', 'core-evidence-visits');
      for (const event of Array.isArray(value.events) ? value.events : []) {
        if (event?.source !== 'live' && event?.source !== 'catchup') continue;
        const row = el('li', 'core-row');
        const meta = el('div', 'core-meta');
        metadata(meta, event.source === 'live' ? '运行时记下 · 模拟' : '重开补记 · 模拟', event.at);
        if (words(event.room)) meta.append(el('small', 'muted', event.room));
        row.append(meta, el('strong', '', words(event.title) || '小屋活动'));
        if (words(event.text)) row.append(el('p', 'core-record-text', event.text));
        if (event.source === 'catchup') {
          const filled = timeNode(el, event.filledAt);
          if (filled) {
            const note = el('small', 'muted', '补记于 ');
            note.append(filled);
            row.append(note);
          }
        }
        nights.append(row);
      }
      if (nights.childElementCount) parts.push(nights);
      else parts.push(el('p', 'muted', '这段回顾里暂无活动记录。'));
      return {title: '小屋离家回顾', parts};
    });
  }

  function renderProjection({root, body, context, load, paint, emptyMessage}) {
    let request = 0;
    let busy = false;
    let state = null;
    let error = '';
    const current = () => context.current() && root.isConnected;
    const paintState = () => {
      if (!context.current()) return;
      const focused = body.contains(document.activeElement) ? document.activeElement?.dataset.coreFocus : '';
      if (state) paint(state, {busy, change, refresh});
      else body.replaceChildren(makeStatus(error || '正在读取…'));
      if (focused)
        [...body.querySelectorAll('[data-core-focus]')]
          .find(node => node.dataset.coreFocus === focused && !node.disabled)
          ?.focus({preventScroll: true});
      if (error && state) body.append(makeStatus(error));
    };
    async function refresh() {
      const ticket = ++request;
      if (!context.current()) return;
      const wasEmpty = !state;
      root.setAttribute('aria-busy', 'true');
      if (wasEmpty) paintState();
      try {
        const next = await load();
        if (!context.current() || ticket !== request) return;
        state = next || null;
        error = next ? '' : emptyMessage;
        paintState();
      } catch {
        if (!context.current() || ticket !== request) return;
        // The view can be stale after a failed permission or withdrawal check.
        // Remove its data instead of retaining an older successful projection.
        state = null;
        error = emptyMessage;
        paintState();
      } finally {
        if (ticket === request) root.removeAttribute('aria-busy');
      }
    }
    async function change(action, args) {
      if (!current() || busy || !canManage()) return;
      busy = true;
      paintState();
      try {
        await call(action, args);
      } catch (cause) {
        if (current()) notify(cause?.message || '这次改动没有保存。', true);
      } finally {
        busy = false;
        await refresh();
      }
    }
    const start = () => void refresh();
    return {refresh, start};
  }

  function bindRead(node, context, operation) {
    node.onclick = async () => {
      if (!node.isConnected || !context.current() || node.disabled) return;
      node.disabled = true;
      try {
        await operation();
      } catch (cause) {
        if (context.current()) notify(cause?.message || '这条记录暂时读不到。', true);
      } finally {
        node.disabled = false;
      }
    };
    return node;
  }

  function mountNow(host, {roleId, roleName, context, onChat}) {
    const panel = el('section', 'card core-panel core-now');
    panel.dataset.coreNow = '';
    panel.dataset.coreRole = roleId;
    panel.setAttribute('aria-label', '他现在');
    const header = el('div', 'core-panel-head');
    const title = el('div', 'core-title');
    title.append(el('h2', '', '他现在'), el('p', 'muted', roleName));
    const chat = button('回原私聊', () => {}, 'quiet');
    chat.dataset.coreNowChat = '';
    chat.dataset.familyFocus = 'core-now-chat';
    bindRead(chat, context, onChat || (() => openChat(roleId, context)));
    const body = el('div', 'core-panel-body');
    header.append(title, chat);
    panel.append(header, body);
    host.append(panel);
    const projection = renderProjection({
      root: panel,
      body,
      context,
      load: () => call('life.state.view', {roleId}),
      emptyMessage: '这位伙伴的生活状态暂时读不到。',
      paint(data, {busy, change}) {
        const items = [];
        const goal = data.goal;
        if (words(data.summary)) items.push(el('p', 'core-now-summary', data.summary));
        if (goal && asId(goal.id) && known(goals, goal.status)) {
          const row = el('article', 'core-row core-goal');
          row.dataset.coreGoal = goal.id;
          row.dataset.coreGoalStatus = goal.status;
          const meta = el('div', 'core-meta');
          metadata(meta, goals[goal.status], goal.startedAt);
          row.append(meta, el('strong', 'core-record-title', words(goal.title) || '一件惦记的事'));
          if (Number.isSafeInteger(goal.draftNumber) && goal.draftNumber > 0) {
            row.append(el('p', 'muted', `已保存到第 ${goal.draftNumber} 稿`));
          } else if (typeof goal.progress === 'number' && Number.isFinite(goal.progress)) {
            row.append(el('p', 'muted', goal.progress > 0 ? '进度已有记录' : '等下一次有进展时再记'));
          } else if (words(goal.progress)) row.append(el('p', 'muted', goal.progress));
          if (goal.status === 'active' || goal.status === 'deferred') {
            const actions = el('div', 'core-actions');
            const expiry = timeNode(el, goal.expiresAt);
            if (expiry) {
              const note = el('small', 'muted', '保留至 ');
              note.append(expiry);
              row.append(note);
            }
            const controls =
              goal.status === 'active'
                ? [
                    ['defer', '暂缓'],
                    ['drop', '放下'],
                  ]
                : [
                    ['resume', '继续惦记'],
                    ['drop', '放下'],
                  ];
            for (const [action, label] of controls) {
              const control = button(
                label,
                () => void change('life.state.change', {roleId, goalId: goal.id, action}),
                'quiet'
              );
              control.dataset.coreGoalAction = action;
              control.dataset.coreFocus = 'goal-' + action;
              control.dataset.familyFocus = 'core-goal-' + action;
              control.disabled = busy || !canManage() || data.canControl !== true;
              actions.append(control);
            }
            row.append(actions);
          }
          items.push(row);
        } else if (!words(data.summary)) items.push(el('p', 'muted', '今天还没有挂在心上的事。'));
        const mood = data.mood;
        if (words(mood?.label)) {
          const row = el('div', 'core-row core-mood');
          row.dataset.coreMood = mood.label;
          const intensity =
            typeof mood.intensity === 'number' && Number.isFinite(mood.intensity)
              ? mood.intensity >= 2 / 3
                ? '明显'
                : mood.intensity >= 1 / 3
                  ? '渐淡'
                  : '很轻'
              : '';
          const meta = el('div', 'core-meta');
          metadata(meta, '此刻 · ' + mood.label + (intensity ? ' · ' + intensity : ''), mood.at);
          row.append(meta);
          if (words(mood.reason)) row.append(el('p', 'muted', mood.reason));
          items.push(row);
        }
        if (words(data.habit?.label) && Number.isSafeInteger(data.habit.count) && data.habit.count > 0) {
          const habit = el('p', 'muted core-habit', `渐渐有了的习惯 · ${data.habit.label}（${data.habit.count} 次）`);
          habit.dataset.coreHabit = '';
          items.push(habit);
        }
        body.replaceChildren(...items);
      },
    });
    projection.start();
    return projection.refresh;
  }

  function mountMemory(host, {roleId, surface, context}) {
    const compact = surface === 'chat';
    const panel = el(compact ? 'details' : 'section', 'card core-panel core-memory');
    panel.dataset.coreMemory = '';
    panel.dataset.coreMemorySurface = surface;
    panel.dataset.coreRole = roleId;
    panel.setAttribute('aria-label', '他想留下');
    const body = el('div', 'core-panel-body');
    panel.append(el(compact ? 'summary' : 'h2', 'core-memory-heading', '他想留下'), body);
    if (compact) {
      panel.open = openMemory.has(roleId);
      panel.ontoggle = () => {
        if (!panel.isConnected || !context.current()) return;
        if (panel.open) openMemory.add(roleId);
        else openMemory.delete(roleId);
      };
    }
    host.append(panel);
    const projection = renderProjection({
      root: panel,
      body,
      context,
      load: () => call('life.memory.view', {roleId}),
      emptyMessage: '自主记忆暂时读不到。',
      paint(data, {busy, change}) {
        const list = el('div', 'core-list');
        const settings = el('label', 'core-memory-policy', '留存方式');
        const select = el('select');
        select.dataset.coreMemoryMode = '';
        select.dataset.coreFocus = 'memory-mode';
        select.setAttribute('aria-label', '留存方式');
        const mode = known(memoryModes, data.mode) ? data.mode : '';
        for (const [id, label] of Object.entries(memoryModes)) {
          const option = el('option', '', label);
          option.value = id;
          select.append(option);
        }
        select.value = mode;
        select.disabled = busy || !mode || !canManage() || data.canConfigure === false;
        select.onchange = () => {
          const next = select.value;
          if (known(memoryModes, next) && next !== mode) void change('life.memory.configure', {roleId, mode: next});
        };
        settings.append(select);
        for (const item of Array.isArray(data.items) ? data.items : []) {
          if (!asId(item?.id) || !known(memoryStatuses, item.status) || (item.roleId && item.roleId !== roleId))
            continue;
          const row = el('article', 'core-row');
          row.dataset.coreMemoryRow = item.id;
          row.dataset.coreMemoryStatus = item.status;
          const meta = el('div', 'core-meta');
          metadata(meta, memoryStatuses[item.status], item.at);
          if (known(memoryKinds, item.kind)) meta.append(el('small', 'muted', memoryKinds[item.kind]));
          row.append(meta);
          const withdrawn = item.status === 'withdrawn';
          if (!withdrawn && words(item.text)) row.append(el('p', 'core-record-text', item.text));
          if (words(item.reason)) row.append(el('p', 'muted', item.reason));
          const actions = el('div', 'core-actions');
          const focusKey = action => JSON.stringify([item.id, action]);
          const recordContext = {current: () => row.isConnected && context.current()};
          function addRead(label, open) {
            const control = button(label, () => {}, 'quiet');
            control.dataset.coreMemoryAction = 'source';
            control.dataset.coreFocus = focusKey('source');
            actions.append(bindRead(control, recordContext, open));
          }
          if (!withdrawn && asId(item.sourceId))
            addRead('核对原话', () => source(roleId, item.sourceId, recordContext));
          else if (!withdrawn && asId(item.visitId))
            addRead('查看离家回顾', () => visit(roleId, item.visitId, recordContext));
          if (asId(item.reviewHash)) {
            const binding = {roleId, id: item.id, reviewHash: item.reviewHash};
            const choices =
              item.status === 'pending' && data.canReview !== false
                ? [
                    ['accept', '确认保留'],
                    ['skip', '跳过'],
                  ]
                : item.status === 'kept' && data.canForget !== false
                  ? [['forget', '停用这条短记']]
                  : [];
            for (const [action, label] of choices) {
              const control = button(
                label,
                () =>
                  void (action === 'forget'
                    ? change('life.memory.forget', binding)
                    : change('life.memory.review', {...binding, decision: action})),
                action === 'accept' ? 'primary' : 'quiet'
              );
              control.dataset.coreMemoryAction = action;
              control.dataset.coreFocus = focusKey(action);
              control.disabled = busy || !canManage();
              actions.append(control);
            }
          }
          if (actions.childElementCount) row.append(actions);
          list.append(row);
        }
        if (!list.childElementCount) list.append(el('p', 'muted', '还没有自主提议或短记。'));
        body.replaceChildren(settings, el('p', 'muted', memoryModeHelp[mode] || '当前留存方式待核对。'), list);
      },
    });
    projection.start();
    return projection.refresh;
  }

  function mountDays(host, {roleId, context}) {
    let choice = periods.get(roleId) || {period: 'week', offset: 0};
    const panel = el('section', 'card core-panel core-days');
    panel.dataset.coreDays = '';
    panel.dataset.coreRole = roleId;
    panel.setAttribute('aria-label', '一起的日子');
    const header = el('div', 'core-panel-head');
    const title = el('h2', '', '');
    title.dataset.coreDaysLabel = '';
    const periodsBar = el('div', 'core-actions core-period-tabs');
    periodsBar.setAttribute('role', 'group');
    periodsBar.setAttribute('aria-label', '回顾时段');
    const body = el('div', 'core-panel-body');
    const footer = el('div', 'core-panel-footer core-actions');
    const buttons = {};
    let projection;
    function choose(period, offset) {
      if (!context.current() || !panel.isConnected) return;
      clearEvidence();
      choice = {period, offset};
      periods.set(roleId, choice);
      paintPosition();
      title.textContent = '正在读取这一期…';
      body.replaceChildren(makeStatus('正在核对这一期的记录…'));
      older.disabled = true;
      newer.disabled = true;
      void projection.refresh();
    }
    for (const [id, label] of [
      ['week', '按周'],
      ['month', '按月'],
    ]) {
      const control = button(
        label,
        () => {
          if (choice.period !== id) choose(id, 0);
        },
        'quiet'
      );
      control.dataset.coreDaysPeriod = id;
      buttons[id] = control;
      periodsBar.append(control);
    }
    const newer = button(
      '后一段',
      () => {
        if (choice.offset > 0) choose(choice.period, choice.offset - 1);
      },
      'quiet'
    );
    const older = button('更早一段', () => choose(choice.period, choice.offset + 1), 'quiet');
    newer.dataset.coreDaysPage = 'newer';
    older.dataset.coreDaysPage = 'older';
    newer.disabled = true;
    older.disabled = true;
    function paintPosition() {
      panel.dataset.corePeriod = choice.period;
      panel.dataset.coreOffset = String(choice.offset);
      for (const [id, control] of Object.entries(buttons))
        control.setAttribute('aria-pressed', String(id === choice.period));
    }
    header.append(title, periodsBar);
    footer.append(older, newer);
    panel.append(
      header,
      el('p', 'muted core-days-hint', '按北京时间整理可回看的记录。稿件里的情节和小屋模拟各有标记。'),
      body,
      footer
    );
    paintPosition();
    host.append(panel);
    projection = renderProjection({
      root: panel,
      body,
      context,
      load: async () => {
        const snapshot = choice;
        const next = await call('life.days.view', {roleId, ...snapshot});
        if (next?.period !== snapshot.period || next?.offset !== snapshot.offset) throw Error('回顾时段不符。');
        return next;
      },
      emptyMessage: '这一期的记录暂时读不到。',
      paint(data) {
        title.textContent = words(data.label) || '这一期';
        const items = [];
        const chronicle = Array.isArray(data.chronicle)
          ? data.chronicle.filter(text => typeof text === 'string' && text.trim())
          : [];
        if (chronicle.length) {
          const list = el('ul', 'core-chronicle');
          list.dataset.coreChronicle = '';
          for (const text of chronicle) list.append(el('li', '', text));
          items.push(list);
        }
        const list = el('div', 'core-list');
        for (const item of Array.isArray(data.items) ? data.items : []) {
          if (!asId(item?.id) || !known(dayKinds, item.kind) || (item.roleId && item.roleId !== roleId)) continue;
          const row = el('article', 'core-row core-day');
          row.dataset.coreDayRow = item.id;
          row.dataset.coreDayKind = item.kind;
          const meta = el('div', 'core-meta');
          metadata(meta, dayKinds[item.kind], item.at);
          row.append(meta, el('h3', 'core-record-title', words(item.title) || dayKinds[item.kind]));
          if (words(item.text)) row.append(el('p', 'core-record-text', item.text));
          const actions = el('div', 'core-actions');
          const recordContext = {current: () => row.isConnected && context.current()};
          function add(action, label, operation) {
            const control = button(label, () => {}, 'quiet');
            control.dataset.coreDayAction = action;
            control.dataset.coreFocus = JSON.stringify([item.id, action]);
            actions.append(bindRead(control, recordContext, operation));
          }
          if (item.kind === 'story' && asId(item.storyId) && asId(item.taskId))
            add('story', '打开原稿', () => draft(roleId, item.storyId, item.taskId, recordContext));
          else if (item.kind === 'simulation' && asId(item.visitId))
            add('visit', '查看离家回顾', () => visit(roleId, item.visitId, recordContext));
          if (['chat', 'memory', 'home'].includes(item.kind) && asId(item.sourceId)) {
            add('source', item.kind === 'home' ? '核对家事出处' : '查看出处', () =>
              source(roleId, item.sourceId, recordContext)
            );
            if (item.room === 'desktop' && asId(item.conversationId) && asId(item.messageId)) {
              add('chat', '定位原话', () => locateChat(roleId, item, recordContext));
            }
          }
          if (actions.childElementCount) row.append(actions);
          list.append(row);
        }
        if (!list.childElementCount) list.append(el('p', 'muted', '这一期暂无可回看的记录。'));
        items.push(list);
        newer.disabled = choice.offset === 0;
        older.disabled = data.hasOlder !== true;
        body.replaceChildren(...items);
      },
    });
    projection.start();
    return projection.refresh;
  }

  return {mountNow, mountMemory, mountDays, clearEvidence};
}
