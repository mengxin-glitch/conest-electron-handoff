const $ = (selector, root = document) => root.querySelector(selector);
const node = (tag, className = '', text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  return element;
};

const ui = {
  connection: $('#connection-state'),
  roleName: $('#role-name'),
  chatRoleName: $('#chat-role-name'),
  summary: $('#home-summary'),
  memoryCount: $('#memory-count'),
  memoryList: $('#memory-list'),
  draftCount: $('#draft-count'),
  draftList: $('#draft-list'),
  turnState: $('#turn-state'),
  messages: $('#message-list'),
  status: $('#operation-status'),
  form: $('#chat-form'),
  input: $('[data-chat-input]'),
  send: $('[data-chat-send]'),
  recall: $('[data-sample-recall]'),
  write: $('[data-sample-write]'),
  writeTitle: $('#sample-write-title'),
  writeCopy: $('#sample-write-copy'),
  writeAction: $('#sample-write-action'),
  sampleMemory: $('[data-sample-memory]'),
  reload: $('[data-home-reload]'),
  overlay: $('#detail-overlay'),
  overlayTitle: $('#overlay-title'),
  overlayKicker: $('#overlay-kicker'),
  overlayContent: $('[data-overlay-content]'),
};

const state = {
  home: null,
  busy: false,
  pendingTurn: null,
  retryRecord: null,
  failedRecord: null,
  savingMessages: new Set(),
  draftRevision: 0,
  draftAction: null,
  health: null,
  homeReady: false,
  homeError: false,
  messageListRendered: false,
  loadRevision: 0,
};

const QUICK_RECALL = '散步时记得带哪个保温杯？';
const QUICK_WRITE = '接着上次写一稿。';
const FIRST_DRAFT_PROMPT = '从窗边的纸鲸鱼写一段故事。';
const SAMPLE_MEMORY_TEXT = '试玩示例 · 虚构资料：散步约定是带蓝色保温杯。';
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'expired']);
const TURN_LABELS = {
  queued: '排队中',
  pending: '等待处理',
  running: '正在回复',
  processing: '正在回复',
  in_progress: '正在回复',
  completed: '本轮已完成',
  failed: '本轮处理失败',
  cancelled: '本轮已停止',
  expired: '本轮已超时',
  unknown: '结果待核对',
};

function errorMessage(error) {
  if (typeof error === 'string' && error) return error;
  if (error && typeof error.message === 'string' && error.message) return error.message;
  return '本机试玩操作暂时未完成。';
}

async function invoke(action, args) {
  if (!window.conest || typeof window.conest.invoke !== 'function') {
    throw new Error('本机试玩接口尚未接通。');
  }
  let result;
  try {
    result = args === undefined ? await window.conest.invoke(action) : await window.conest.invoke(action, args);
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(errorMessage(cause));
    error.outcomeUnknown = true;
    throw error;
  }
  if (!result || result.ok !== true) {
    const error = new Error(errorMessage(result && result.error));
    if (result && result.code !== undefined) error.code = result.code;
    throw error;
  }
  return result.value;
}

function setConnection(status, text, title = '') {
  ui.connection.dataset.state = status;
  ui.connection.textContent = text;
  ui.connection.title = title;
}

function updateConnection() {
  if (state.homeError) {
    setConnection('error', '记录待刷新');
    return;
  }
  if (!state.homeReady) {
    const version = state.health && state.health.version ? ' · v' + state.health.version : '';
    setConnection('loading', '正在读取本机记录' + version);
    return;
  }
  if (state.health && state.health.status === 'ready' && state.health.offline === true) {
    setConnection(
      'ready',
      '离线试玩 · v' + state.health.version,
      '健康状态：' +
        state.health.status +
        ' · schema ' +
        state.health.schemaVersion +
        ' · withdrawals ' +
        state.health.withdrawals
    );
    return;
  }
  if (state.health) {
    setConnection('error', '试玩状态待核对', '健康检查已返回；离线状态或版本信息需要核对。');
    return;
  }
  setConnection('ready', '离线试玩 · 本机', '健康信息暂不可读；本机首页仍可使用。');
}

async function loadHealth() {
  try {
    state.health = await invoke('health');
  } catch {
    state.health = null;
  }
  updateConnection();
}

function setTurnStatus(status, text) {
  ui.turnState.dataset.state = status;
  ui.turnState.textContent = text;
}

function makeButton(label, className, action, dataName) {
  const button = node('button', className, label);
  button.type = 'button';
  if (dataName) button.dataset[dataName] = '';
  button.addEventListener('click', action);
  return button;
}

function setOperation(message, kind = 'info', actions = []) {
  ui.status.replaceChildren();
  ui.status.hidden = !message;
  ui.status.dataset.kind = kind;
  ui.status.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
  if (!message) return;

  ui.status.append(node('span', 'operation-copy', message));
  if (actions.length) {
    const actionGroup = node('span', 'operation-actions');
    for (const item of actions) {
      const button = makeButton(item.label, 'operation-button', item.onClick, item.data);
      actionGroup.append(button);
    }
    ui.status.append(actionGroup);
  }
}

function updateControls() {
  const locked = !state.homeReady || state.busy || Boolean(state.pendingTurn) || Boolean(state.retryRecord);
  ui.send.disabled = locked || !ui.input.value.trim();
  ui.recall.disabled = locked;
  ui.write.disabled = locked;
  ui.sampleMemory.disabled = locked;
  ui.input.setAttribute('aria-busy', String(state.busy || Boolean(state.pendingTurn)));
  for (const button of ui.messages.querySelectorAll('[data-remember-message]')) {
    button.disabled = locked || Boolean(state.failedRecord) || state.savingMessages.has(button.dataset.rememberMessage);
  }
}

function createId() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  return 'trial-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}

function renderMemory(memory) {
  const details = node('details', 'memory-item');
  const summary = node('summary');
  summary.append(
    node('span', 'memory-text', memory.text || ''),
    node('span', 'memory-version', 'v' + String(memory.version ?? 1))
  );
  const body = node('div', 'memory-details');
  body.append(node('p', '', '已存为本机记忆，可核对保存时的原话。'));
  const sourceButton = makeButton('核对来源原话', 'link-button', () => showMemorySource(memory.id));
  sourceButton.dataset.memorySource = String(memory.id ?? '');
  body.append(sourceButton);
  details.append(summary, body);
  return details;
}

function renderDraft(draft) {
  const row = node('div', 'draft-row');
  const copy = node('div', 'draft-copy');
  copy.append(
    node('strong', '', draft.title || '未命名稿件'),
    node('small', '', '第 ' + String(draft.number ?? '?') + ' 稿')
  );
  const openButton = makeButton('打开', 'draft-open', () => showDraft(draft.taskId));
  openButton.dataset.draftOpen = String(draft.taskId ?? '');
  openButton.setAttribute(
    'aria-label',
    '打开第 ' + String(draft.number ?? '?') + ' 稿：' + String(draft.title || '未命名稿件')
  );
  row.append(copy, openButton);
  return row;
}

function renderMessage(message, roleName) {
  const isUser = message.speaker === 'user';
  const article = node('article', 'message ' + (isUser ? 'message--user' : 'message--assistant'));
  article.dataset.messageId = String(message.id ?? '');
  const meta = node('div', 'message-meta');
  meta.append(node('span', '', isUser ? '你' : roleName));
  if (message.saved) meta.append(node('span', 'saved-mark', '已记住'));

  const bubble = node('div', 'message-bubble');
  bubble.append(node('p', 'message-text', message.text || ''));
  article.append(meta, bubble);

  if (isUser && !message.saved) {
    const tools = node('div', 'message-tools');
    const remember = makeButton('记入记忆', 'link-button', () => saveMessage(message.id));
    remember.dataset.rememberMessage = String(message.id ?? '');
    remember.setAttribute('aria-label', '将这条来信记入记忆');
    tools.append(remember);
    article.append(tools);
  }
  return article;
}

function savedDraftCount(home = state.home) {
  const drafts = Array.isArray(home && home.story && home.story.drafts) ? home.story.drafts.length : 0;
  const declared = Number(home && home.story && home.story.draftCount);
  return Math.max(drafts, Number.isFinite(declared) ? declared : 0);
}

function fillComposer(text, draftAction, notice) {
  if (!state.homeReady || state.busy || state.pendingTurn || state.retryRecord) return false;
  if (ui.input.value.trim()) {
    setOperation('输入框已有草稿，原文已保留。先发送或手动清空，再填入快捷内容。');
    ui.input.focus({preventScroll: true});
    return false;
  }
  ui.input.value = text;
  state.draftRevision += 1;
  state.draftAction = draftAction;
  updateControls();
  ui.input.focus({preventScroll: true});
  setOperation(notice);
  return true;
}

function updateWriteShortcut() {
  const hasDraft = savedDraftCount() > 0;
  ui.writeTitle.textContent = hasDraft ? '接着写一稿' : '开始第一稿';
  ui.writeCopy.textContent = hasDraft ? QUICK_WRITE : FIRST_DRAFT_PROMPT;
  ui.writeAction.textContent = hasDraft ? '发送' : '填入';
  ui.write.dataset.mode = hasDraft ? 'continue' : 'first';
}

function renderHome(home) {
  const previousScrollTop = ui.messages.scrollTop;
  const wasNearBottom = ui.messages.scrollHeight - ui.messages.scrollTop - ui.messages.clientHeight < 48;
  state.home = home;
  updateWriteShortcut();
  const roleName = typeof home.roleName === 'string' && home.roleName.trim() ? home.roleName : '小鲸鱼';
  ui.roleName.textContent = roleName;
  ui.chatRoleName.textContent = roleName;

  const messages = Array.isArray(home.messages) ? home.messages : [];
  const memories = Array.isArray(home.memories) ? home.memories : [];
  const drafts = Array.isArray(home.story && home.story.drafts) ? home.story.drafts : [];
  const totalDrafts = savedDraftCount(home);
  const hasSavedContent = messages.length + memories.length + totalDrafts > 0;
  ui.summary.textContent = hasSavedContent
    ? messages.length + ' 条聊天记录 · ' + memories.length + ' 条记忆 · ' + totalDrafts + ' 篇已存稿'
    : '这里还没有私聊记录。记忆与稿件会在实际保存后出现在这里。';

  ui.memoryCount.textContent = String(memories.length);
  ui.memoryList.replaceChildren();
  if (memories.length) {
    for (const memory of memories) ui.memoryList.append(renderMemory(memory));
  } else {
    ui.memoryList.append(node('p', 'shelf-empty', '还没有已存记忆。'));
  }

  ui.draftCount.textContent = String(totalDrafts);
  ui.draftList.replaceChildren();
  if (drafts.length) {
    for (const draft of drafts) ui.draftList.append(renderDraft(draft));
  } else if (totalDrafts) {
    ui.draftList.append(node('p', 'shelf-empty', '已有稿件记录，但当前没有可打开的稿次。'));
  } else {
    ui.draftList.append(
      node(
        'p',
        'shelf-empty',
        home.story && home.story.title ? '《' + home.story.title + '》还没有保存稿件。' : '还没有保存稿件。'
      )
    );
  }

  ui.messages.replaceChildren();
  if (messages.length) {
    for (const message of messages) ui.messages.append(renderMessage(message, roleName));
  } else {
    ui.messages.append(node('p', 'empty-chat', '这里还没有对话记录。可以直接写一句话，或从上方选择一条快捷输入。'));
  }
  if (messages.length && (!state.messageListRendered || wasNearBottom)) {
    ui.messages.scrollTop = ui.messages.scrollHeight;
  } else {
    ui.messages.scrollTop = previousScrollTop;
  }
  state.messageListRendered = true;
  updateControls();
}

function startFreshFromUncertain(record) {
  if (state.busy || !record || !record.text) return;
  const fresh = {
    submissionId: createId(),
    text: record.text,
    turnId: null,
    state: 'queued',
    continueWrite: Boolean(record.continueWrite),
  };
  state.pendingTurn = null;
  state.retryRecord = null;
  state.busy = false;
  setOperation('按新请求编号发送原文；上一回合仍待核对，两个回合可能分别完成。');
  void submitText(fresh.text, 'new-attempt', fresh);
}

function renderUncertainActions(record) {
  return [
    {
      label: '同号重试并核对回执',
      data: 'retrySubmit',
      onClick: () => submitText(record.text, 'retry', record),
    },
    {
      label: '新编号重发原文',
      data: 'turnNew',
      onClick: () => startFreshFromUncertain(record),
    },
  ];
}

function restoreFailedText(record) {
  if (state.busy || state.pendingTurn || !record || !record.text) return;
  ui.input.value = record.text;
  state.draftRevision += 1;
  state.draftAction = record.continueWrite ? {continueWrite: true, text: record.text} : null;
  state.failedRecord = null;
  ui.input.focus({preventScroll: true});
  setOperation('失败原文已恢复。按发送会用新的请求编号重新开始。');
  updateControls();
}

function showKnownFailure(record, message) {
  state.busy = false;
  state.pendingTurn = null;
  state.retryRecord = null;
  setTurnStatus('failed', '本轮失败');
  const hasOtherDraft = Boolean(ui.input.value.trim() && ui.input.value !== record.text);
  state.failedRecord = hasOtherDraft ? record : null;
  const actions = hasOtherDraft
    ? [
        {
          label: '替换当前草稿为失败原文',
          data: 'restoreFailedText',
          onClick: () => restoreFailedText(record),
        },
      ]
    : [];
  if (!ui.input.value.trim()) {
    ui.input.value = record.text;
    state.draftRevision += 1;
    state.draftAction = record.continueWrite ? {continueWrite: true, text: record.text} : null;
  } else if (ui.input.value === record.text) {
    state.draftAction = record.continueWrite ? {continueWrite: true, text: record.text} : null;
  }
  const note = hasOtherDraft
    ? '当前草稿已保留；可明确选择恢复失败原文。'
    : '失败原文已恢复到输入框；再次发送会创建新的请求编号。';
  setOperation(message + ' ' + note, 'error', actions);
  updateControls();
}

function showUnknownSubmit(record, message) {
  state.busy = false;
  state.pendingTurn = null;
  state.retryRecord = record;
  setTurnStatus('pending', '提交回执待核对');
  setOperation(
    message + ' 状态未明；用同一请求编号重试可核对原回合，发送按钮暂时锁定以免重复创建。',
    'error',
    renderUncertainActions(record)
  );
  updateControls();
}

function showStatusCheck(record, message) {
  state.busy = false;
  state.pendingTurn = record;
  state.retryRecord = null;
  setTurnStatus('unknown', '结果待核对');
  setOperation(message, 'error', [
    {
      label: '重新检查状态',
      data: 'turnCheck',
      onClick: () => checkTurn(record),
    },
    {
      label: '新编号重发原文',
      data: 'turnNew',
      onClick: () => startFreshFromUncertain(record),
    },
  ]);
  updateControls();
}

function turnLabel(status) {
  return TURN_LABELS[status] || '正在等待回执';
}

async function readTurnSummary(record) {
  try {
    const detail = await invoke('turn.read', {turnId: record.turnId});
    if (!detail) return '本轮已完成';
    const parts = [];
    if (detail.reply && detail.reply.status === 'available') parts.push('回复可查看');
    else if (detail.reply && detail.reply.status === 'withheld') parts.push('回复正文暂不可查看');
    else if (detail.reply && detail.reply.status === 'none') parts.push('本轮没有新增回复');
    if (detail.draft && detail.draft.status === 'available') parts.push('稿件可查看');
    else if (detail.draft && detail.draft.status === 'withheld') parts.push('稿件正文暂不可查看');
    else if (detail.draft && detail.draft.status === 'none') parts.push('本轮没有新增稿件');
    return parts.length ? '本轮已完成：' + parts.join('；') : '本轮已完成';
  } catch {
    return '本轮已完成，回合详情暂不可读';
  }
}

async function syncHomeAfterTurn(summary) {
  setOperation(summary + '，正在同步聊天、记忆和稿件。');
  const synced = await loadHome(true);
  if (synced) {
    setOperation(summary + '；聊天、记忆和已存稿已同步。');
    return;
  }
  setOperation(summary + '，但本机记录刷新失败。', 'error', [
    {
      label: '重新读取',
      data: 'homeRetry',
      onClick: () => loadHome(false),
    },
  ]);
}

async function finishTurn(record, result) {
  const finalState = result && result.state ? result.state : 'unknown';
  state.pendingTurn = null;
  state.busy = false;
  if (finalState === 'completed') {
    state.retryRecord = null;
    setTurnStatus('completed', '本轮已完成');
    state.busy = true;
    updateControls();
    const summary = await readTurnSummary(record);
    await syncHomeAfterTurn(summary);
    state.busy = false;
    updateControls();
    return;
  }
  if (finalState === 'failed') {
    showKnownFailure(record, errorMessage(result.error || result.failure || '本轮处理失败。'));
    return;
  }
  if (finalState === 'cancelled' || finalState === 'expired') {
    state.retryRecord = null;
    setTurnStatus(finalState, turnLabel(finalState));
    setOperation(turnLabel(finalState) + '；已有聊天记录与稿件保持不变。');
    updateControls();
    return;
  }
  showStatusCheck(record, '回执状态暂时无法确认。为避免重复提交，请重新检查同一回合。');
}

async function monitorTurn(record) {
  state.pendingTurn = record;
  setTurnStatus('processing', turnLabel(record.state));
  while (state.pendingTurn === record) {
    await new Promise(resolve => window.setTimeout(resolve, 900));
    if (state.pendingTurn !== record) return;
    let result;
    try {
      result = await invoke('turn.status', {turnId: record.turnId});
    } catch (error) {
      if (state.pendingTurn === record) showStatusCheck(record, '暂时读不到本轮状态：' + errorMessage(error));
      return;
    }
    if (state.pendingTurn !== record) return;
    record.state = result && result.state ? result.state : 'unknown';
    setTurnStatus(TERMINAL_STATES.has(record.state) ? record.state : 'processing', turnLabel(record.state));
    if (TERMINAL_STATES.has(record.state)) {
      await finishTurn(record, result);
      return;
    }
    if (record.state === 'unknown') {
      showStatusCheck(record, '本轮回执暂时无法确认。重新检查会继续查询同一回合，不会再次提交。');
      return;
    }
  }
}

async function checkTurn(record) {
  if (state.busy || !record || !record.turnId) return;
  state.busy = true;
  setOperation('正在读取同一回合的处理状态…');
  updateControls();
  try {
    const result = await invoke('turn.status', {turnId: record.turnId});
    record.state = result && result.state ? result.state : 'unknown';
    setTurnStatus(TERMINAL_STATES.has(record.state) ? record.state : 'processing', turnLabel(record.state));
    if (TERMINAL_STATES.has(record.state)) {
      await finishTurn(record, result);
      return;
    }
    if (record.state === 'unknown') {
      showStatusCheck(record, '本轮状态仍待核对。可以稍后再次检查。');
      return;
    }
    await monitorTurn(record);
  } catch (error) {
    showStatusCheck(record, '暂时读不到本轮状态：' + errorMessage(error));
  } finally {
    if (state.busy) {
      state.busy = false;
      updateControls();
    }
  }
}

async function submitText(text, origin = 'composer', existingRecord = null) {
  if (state.busy || state.pendingTurn) return;
  if (state.retryRecord && origin !== 'retry') return;
  const content = existingRecord ? existingRecord.text : String(text || '').trim();
  if (!content) return;

  const continueWrite =
    origin === 'continue-write' ||
    Boolean(existingRecord && existingRecord.continueWrite) ||
    Boolean(origin === 'composer' && state.draftAction && state.draftAction.continueWrite);
  const record = existingRecord || {
    submissionId: createId(),
    text: content,
    turnId: null,
    state: 'queued',
    continueWrite,
  };
  const draftRevision = state.draftRevision;
  if (origin === 'composer' && state.draftAction) state.draftAction = null;
  if (origin !== 'retry') state.failedRecord = null;
  state.busy = true;
  state.retryRecord = null;
  const submissionNotice =
    origin === 'retry'
      ? '正在用同一请求编号核对回执…'
      : origin === 'new-attempt'
        ? '正在用新请求编号发送原文；上一回合仍待核对，两个回合可能分别完成。'
        : '正在提交，已锁定本轮防止重复发送。';
  setOperation(submissionNotice);
  setTurnStatus('processing', origin === 'retry' ? '正在核对' : '正在提交');
  updateControls();

  let receipt;
  try {
    const args = {submissionId: record.submissionId, text: record.text};
    if (record.continueWrite) args.continueWrite = true;
    receipt = await invoke('turn.submit', args);
  } catch (error) {
    if (error && error.outcomeUnknown) {
      showUnknownSubmit(record, '提交回执未确认：' + errorMessage(error));
    } else {
      showKnownFailure(record, '提交失败：' + errorMessage(error));
    }
    return;
  }

  record.turnId = receipt && receipt.turnId ? receipt.turnId : record.turnId;
  record.state = receipt && receipt.state ? receipt.state : 'unknown';
  if (origin === 'composer' && draftRevision === state.draftRevision && ui.input.value.trim() === record.text) {
    ui.input.value = '';
    state.draftRevision += 1;
    state.draftAction = null;
  }

  if (!record.turnId) {
    showUnknownSubmit(record, '提交回执缺少回合编号。');
    return;
  }
  if (TERMINAL_STATES.has(record.state)) {
    await finishTurn(record, receipt);
    return;
  }
  setOperation(receipt.reused ? '已接续同一请求，正在等待回执…' : '已提交，正在等待回复…');
  await monitorTurn(record);
}

function openOverlay(title, kicker) {
  ui.overlayTitle.textContent = title;
  ui.overlayKicker.textContent = kicker;
  ui.overlayContent.replaceChildren();
  if (!ui.overlay.open) ui.overlay.showModal();
  ui.overlayTitle.focus({preventScroll: true});
}

function appendSourceBlock(label, text, quote = false) {
  const block = node('section', 'source-block');
  block.append(node('span', 'source-label', label));
  block.append(node(quote ? 'blockquote' : 'p', quote ? 'source-quote' : '', text || ''));
  ui.overlayContent.append(block);
}

async function showMemorySource(memoryId) {
  if (!memoryId) return;
  openOverlay('记忆来源', '本机记忆 · 正在核对');
  try {
    const source = await invoke('memory.source', {memoryId});
    ui.overlayKicker.textContent = '记忆版本 ' + String(source.version ?? '?');
    appendSourceBlock('当前记忆', source.text || '');
    appendSourceBlock('保存时的原话', source.sourceText || '', true);
    ui.overlayContent.focus({preventScroll: true});
  } catch (error) {
    ui.overlayContent.replaceChildren(node('p', 'overlay-error', '来源读取失败：' + errorMessage(error)));
  }
}

async function showDraft(taskId) {
  if (!taskId) return;
  openOverlay('已存稿件', '正在读取指定稿次');
  try {
    const draft = await invoke('draft.read', {taskId});
    ui.overlayTitle.textContent = (draft.title || '未命名稿件') + ' · 第 ' + String(draft.number ?? '?') + ' 稿';
    ui.overlayKicker.textContent = draft.created
      ? '保存时间 · ' + new Date(draft.created).toLocaleString('zh-CN')
      : '本机保存稿件';
    const body = node('p', 'draft-body', draft.text || '');
    ui.overlayContent.replaceChildren(body);
    ui.overlayContent.focus({preventScroll: true});
  } catch (error) {
    ui.overlayContent.replaceChildren(node('p', 'overlay-error', '稿件读取失败：' + errorMessage(error)));
  }
}

async function saveMessage(messageId) {
  const id = String(messageId ?? '');
  if (!id || state.savingMessages.has(id)) return;
  state.savingMessages.add(id);
  updateControls();
  setOperation('正在保存这条来信的原话…');
  try {
    await invoke('memory.save', {messageId});
    setOperation('原话已记入记忆，正在更新列表。');
    const refreshed = await loadHome(true);
    if (refreshed) {
      setOperation('记忆已更新；可在左侧展开并核对来源原话。');
    } else {
      setOperation('原话已保存，但列表刷新失败。', 'error', [
        {
          label: '重新读取',
          data: 'homeRetry',
          onClick: () => loadHome(false),
        },
      ]);
    }
  } catch (error) {
    setOperation('保存记忆失败：' + errorMessage(error), 'error');
  } finally {
    state.savingMessages.delete(id);
    updateControls();
  }
}

async function loadHome(quiet = false) {
  const revision = ++state.loadRevision;
  if (!state.homeReady) updateConnection();
  try {
    const home = await invoke('home');
    if (revision !== state.loadRevision) return false;
    renderHome(home || {});
    state.homeReady = true;
    state.homeError = false;
    updateConnection();
    updateControls();
    if (
      !quiet &&
      !state.busy &&
      !state.pendingTurn &&
      !state.retryRecord &&
      !state.failedRecord &&
      state.savingMessages.size === 0
    )
      setOperation('');
    return true;
  } catch (error) {
    if (revision !== state.loadRevision) return false;
    state.homeError = true;
    updateConnection();
    if (
      !state.busy &&
      !state.pendingTurn &&
      !state.retryRecord &&
      !state.failedRecord &&
      state.savingMessages.size === 0
    ) {
      setOperation('本机记录读取失败：' + errorMessage(error), 'error', [
        {
          label: '重新读取',
          data: 'homeRetry',
          onClick: () => loadHome(false),
        },
      ]);
    }
    if (!state.home) {
      ui.summary.textContent = '暂时读不到本机记录。';
      ui.memoryList.replaceChildren(node('p', 'shelf-empty', '读取失败。'));
      ui.draftList.replaceChildren(node('p', 'shelf-empty', '读取失败。'));
      ui.messages.replaceChildren(node('p', 'empty-chat', '本机记录读取失败；修复接口后可重试。'));
    }
    updateControls();
    return false;
  }
}

ui.form.addEventListener('submit', event => {
  event.preventDefault();
  void submitText(ui.input.value, 'composer');
});
ui.input.addEventListener('input', () => {
  state.draftRevision += 1;
  if (state.draftAction && !ui.input.value.trim()) state.draftAction = null;
  updateControls();
});
ui.input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!ui.send.disabled) void submitText(ui.input.value, 'composer');
  }
});
ui.recall.addEventListener('click', () => void submitText(QUICK_RECALL, 'quick'));
ui.write.addEventListener('click', () => {
  if (savedDraftCount() > 0) {
    void submitText(QUICK_WRITE, 'continue-write');
    return;
  }
  fillComposer(FIRST_DRAFT_PROMPT, {continueWrite: true, text: FIRST_DRAFT_PROMPT}, '首稿提示已填入；按发送开始写作。');
});
ui.sampleMemory.addEventListener('click', () => {
  fillComposer(SAMPLE_MEMORY_TEXT, null, '虚构演练原话已填入；按发送后才会成为聊天记录。');
});
ui.reload.addEventListener('click', () => void loadHome(false));
$('[data-overlay-close]').addEventListener('click', () => ui.overlay.close());
ui.overlay.addEventListener('click', event => {
  if (event.target === ui.overlay) ui.overlay.close();
});
ui.overlay.addEventListener('close', () => ui.input.focus({preventScroll: true}));

updateControls();
void loadHealth();
void loadHome(false);
