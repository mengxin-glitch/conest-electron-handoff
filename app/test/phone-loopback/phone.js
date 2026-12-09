const desk = location.pathname === '/desk';
const storageKey = desk ? 'conest-demo-desk' : 'conest-demo-phone';
const draftKey = storageKey + '-pending';
const $ = id => document.getElementById(id);
const buttons = [...document.querySelectorAll('[data-action]')];
const gate = $('gate'), control = $('control'), chat = $('chat'), text = $('text');
let key = sessionStorage.getItem(storageKey) || '';
let draft = null;
try {
  draft = JSON.parse(sessionStorage.getItem(draftKey));
} catch {
  sessionStorage.removeItem(draftKey);
}
let device = null, messageIds = '', busy = false, reading = false;
const area = desk ? 'owner' : 'phone';
const endpoint = '/api/' + area;
const notice = message => { $('notice').textContent = message; };

function messageKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

if (desk) {
  document.title = '共栖 · 电脑控制页';
  $('title').textContent = '电脑控制页';
  $('intro').textContent = '开启并确认模拟手机配对。下方是两边共用的独立合成会话。';
} else if (location.hostname !== '127.0.0.1') {
  $('intro').textContent = '在家庭局域网配对电脑上的合成角色。填入电脑页面显示的临时配对码。';
}
$('phone-link').href = '/';

function rememberKey(value) {
  key = value;
  if (key) sessionStorage.setItem(storageKey, key);
  else sessionStorage.removeItem(storageKey);
}

function rememberDraft(value) {
  draft = value;
  text.readOnly = !!draft;
  $('send-button').textContent = draft ? '重试这条消息' : '发送';
  if (draft) {
    sessionStorage.setItem(draftKey, JSON.stringify(draft));
    text.value = draft.text;
  } else sessionStorage.removeItem(draftKey);
}

async function request(url, body) {
  const headers = key ? { Authorization: 'Bearer ' + key } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function showGate(waiting = false) {
  gate.hidden = false;
  control.hidden = chat.hidden = true;
  $('login').hidden = !desk;
  $('pair').hidden = desk || waiting;
  $('waiting').hidden = !waiting;
}

function paintMessages(messages, roleName) {
  const ids = messages.map(message => message.id).join(',');
  if (messageIds === ids && $('messages').childElementCount) return;
  messageIds = ids;
  const log = $('messages');
  const nearEnd = log.scrollHeight - log.clientHeight - log.scrollTop < 45;
  const items = messages.map(message => {
    const row = document.createElement('li');
    row.className = message.speaker;
    row.dataset.messageId = message.id;
    const name = document.createElement('small');
    name.textContent = message.speaker === 'user' ? '你' : roleName;
    row.append(name, document.createTextNode(message.text));
    return row;
  });
  if (!items.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = '这条会话还没有聊天。';
    items.push(empty);
  }
  log.replaceChildren(...items);
  if (nearEnd) log.scrollTop = log.scrollHeight;
}

function render(state) {
  device = state.device;
  if (!desk && device.state === 'pending') {
    showGate(true);
    $('waiting').textContent = '等电脑确认「' + device.label + ' · ' + device.id.slice(0, 6) + '」。';
    return;
  }
  gate.hidden = true;
  chat.hidden = false;
  $('role-name').textContent = state.role.name;
  chat.dataset.roleId = state.role.id;
  chat.dataset.conversationId = state.conversationId;
  paintMessages(state.messages, state.role.name);
  const latest = state.receipts[0];
  const stateText = {
    queued: '已提交，等候处理。', running: '伙伴正在回复。', ready: '正在保存回复。',
    completed: '回复已保存。', failed: '本轮没有完成。', cancelled: '本轮已取消。',
    expired: '本轮已到期。', unknown: '暂时无法确认本轮结果。',
  };
  $('receipt').dataset.taskId = latest?.taskId || '';
  $('receipt').textContent = stateText[latest?.state] || '';
  if (!desk) return;
  control.hidden = false;
  $('device-status').textContent = device
    ? device.label + ' · ' + device.id.slice(0, 6) + (device.state === 'pending' ? ' 等待确认' : ' 已配对')
    : state.enabled ? '手机试用已开启，当前没有配对设备。' : '手机试用已停用。';
  $('phone-address').hidden = !state.phoneUrl;
  $('phone-hint').textContent = state.mode === 'lan' ? '手机浏览器输入' : '在另一标签页打开';
  $('phone-link').href = state.phoneUrl || '/';
  $('phone-link').textContent = state.mode === 'lan' && state.phoneUrl ? state.phoneUrl : '手机试用页';
  $('pairing-info').hidden = !state.pairing;
  $('pair-code').textContent = state.pairing?.code || '';
  const available = {
    enable: !state.enabled, issue: state.enabled && !device, disable: state.enabled,
    approve: device?.state === 'pending', reject: device?.state === 'pending', revoke: device?.state === 'approved',
  };
  for (const button of buttons) button.hidden = !available[button.dataset.action];
}

function handleError(error) {
  if (error.status === 401) {
    rememberKey('');
    rememberDraft(null);
    text.value = '';
    $('messages').replaceChildren();
    delete chat.dataset.roleId;
    delete chat.dataset.conversationId;
    $('receipt').textContent = '';
    delete $('receipt').dataset.taskId;
    showGate();
  }
  notice(error.message);
}

async function refresh() {
  if (!key || reading || busy) return;
  const expectedKey = key;
  reading = true;
  try {
    const state = await request(endpoint);
    if (key === expectedKey && !busy) render(state);
  } catch (error) {
    if (key === expectedKey && !busy) handleError(error);
  } finally {
    reading = false;
  }
}

function onForm(id, action) {
  $(id).addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    notice('');
    const submit = event.submitter;
    if (submit) submit.disabled = true;
    try {
      await action();
    } catch (error) {
      handleError(error);
    } finally {
      if (submit) submit.disabled = false;
      busy = false;
      void refresh();
    }
  });
}

onForm('login', async () => {
  rememberKey($('owner-key').value.trim());
  $('owner-key').value = '';
  render(await request(endpoint));
});

onForm('pair', async () => {
  const state = await request('/api/pair', { code: $('code').value, label: $('label').value });
  $('code').value = '';
  rememberKey(state.key);
  render(state);
});

onForm('send', async () => {
  if (!draft && !text.value.trim()) return;
  if (!draft) rememberDraft({ requestId: messageKey(), text: text.value.trim() });
  const result = await request(endpoint + '/send', draft);
  rememberDraft(null);
  text.value = '';
  $('receipt').dataset.taskId = result.taskId;
  notice('来信已提交。');
});

for (const button of buttons) {
  button.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    notice('');
    const action = button.dataset.action;
    const body = ['approve', 'reject', 'revoke'].includes(action) ? { action, deviceId: device?.id } : { action };
    try {
      render(await request(endpoint + '/control', body));
    } catch (error) {
      handleError(error);
    } finally {
      button.disabled = false;
      busy = false;
      void refresh();
    }
  });
}

rememberDraft(draft);
if (!key) showGate();
void refresh();
setInterval(refresh, 700);
