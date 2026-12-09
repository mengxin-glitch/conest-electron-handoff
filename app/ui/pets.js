import {homeFigure} from './companion-figure.js';
const api = window.companions,
  $ = s => document.querySelector(s);
let selected = null,
  state = null,
  generation = 0;
let gesture = null;
async function call(fn) {
  try {
    const result = await fn();
    if (!result.ok) throw Error(result.error);
    $('#notice').textContent = '';
    return result.value;
  } catch (error) {
    $('#notice').textContent = error.message;
  }
}
function status(member) {
  if (state.paused) return ['paused', '全家已暂停'];
  if (state.restricted) return ['paused', '当前仅可查看'];
  if (state.roomStopped) return ['paused', '客厅已停止'];
  if (member.paused) return ['paused', '本机已暂停'];
  if (state.mode === 'model' && !member.ready) return ['unconfigured', '等待配置模型'];
  if (state.speakerId === member.id) return ['speaking', state.mode === 'preview' ? '合成试聊中' : '正在接话'];
  if (member.busy) return ['busy', '正在处理对话'];
  return ['idle', state.mode === 'preview' ? '可本地试聊' : '空闲'];
}
function petFigure(member) {
  // members 仅来自原桌宠对已确认家庭绑定的投影，按席位选择外观。
  if (state.integration?.whale !== true || member.key !== 'fish' || !member.id) return homeFigure(member.key);
  const figure = document.createElement('img');
  figure.className = 'home-figure pet-whale';
  figure.alt = '';
  figure.draggable = false;
  figure.addEventListener('error', () => figure.replaceWith(homeFigure(member.key)), {once: true});
  figure.src = './integration-pet-art/blue-whale-pet.png';
  return figure;
}
function render() {
  const focus = document.activeElement?.dataset.focus;
  if (!state.members.some(m => m.id === selected)) selected = null;
  const locations = new Map((state.integration?.residents ?? []).map(({roleId, location}) => [roleId, location]));
  $('#mode').textContent = state.needsSetup
    ? '先回小屋确认三位伙伴的身份'
    : (state.mode === 'preview' ? '本地合成体验' : '角色模型模式') +
      (state.mainVisible ? '' : ' · 小屋已隐藏，程序仍在运行');
  $('#hide').textContent = state.mainVisible ? '隐藏' : '回小屋并隐藏';
  $('#close').title = '关闭桌宠；小屋隐藏时会显示小屋';
  const nodes = state.members.map(m => {
    const [key, label] = status(m),
      button = document.createElement('button');
    button.className = 'pet ' + m.key;
    button.dataset.roleId = m.id;
    button.dataset.state = key;
    button.dataset.focus = m.id;
    const location = locations.get(m.id);
    button.setAttribute('aria-pressed', String(selected === m.id));
    button.setAttribute('aria-label', '选择' + m.name + '，' + label + (location ? '，位置：' + location : ''));
    const name = document.createElement('strong'),
      small = document.createElement('small');
    name.textContent = m.name;
    small.textContent = label;
    button.append(petFigure(m), name, small);
    if (location) {
      const room = document.createElement('small');
      room.className = 'pet-location';
      room.textContent = '位置：' + location;
      button.append(room);
    }
    button.onclick = () => {
      selected = m.id;
      render();
    };
    return button;
  });
  $('#members').replaceChildren(...nodes);
  $('#select').disabled = !selected;
  $('#private').disabled = !selected;
  $('#pause').disabled = state.paused || state.restricted;
  $('#pause').textContent = state.paused ? '已暂停' : '暂停全部';
  $('#hint').textContent = state.paused
    ? '回小屋可恢复运行'
    : selected
      ? '所选 ' + state.members.find(m => m.id === selected).name + ' · 点击操作回到小屋'
      : '选择一位伙伴，再回小屋交流';
  if (focus)
    [...document.querySelectorAll('[data-focus]')].find(n => n.dataset.focus === focus)?.focus({preventScroll: true});
}
async function refresh() {
  const seq = ++generation,
    next = await call(() => api.read());
  if (next && seq === generation) {
    state = next;
    render();
  }
}
for (const id of ['home', 'hide', 'close', 'pause', 'quit']) $('#' + id).onclick = () => call(() => api[id]());
$('#select').onclick = () => {
  if (selected) void call(() => api.select(selected));
};
$('#private').onclick = () => {
  if (selected) void call(() => api.privateChat(selected));
};
async function flushGesture(g) {
  if (g.cancelled || !g.token || g.pending) return;
  if (g.point) {
    const point = g.point;
    g.point = null;
    g.pending = true;
    await call(() => api.drag('move', point.x, point.y, g.token));
    g.pending = false;
    if (g.cancelled) return;
    if (g.point) {
      void flushGesture(g);
      return;
    }
  }
  if (g.ended) {
    void call(() => api.drag('end', null, null, g.token));
    if (gesture === g) gesture = null;
  }
}
function endDrag() {
  const g = gesture;
  if (!g) return;
  gesture = null;
  g.cancelled = true;
  g.point = null;
  if (g.token) void call(() => api.drag('end', null, null, g.token));
}
$('#drag-handle').onpointerdown = async event => {
  if (event.button !== 0) return;
  endDrag();
  event.preventDefault();
  $('#drag-handle').setPointerCapture(event.pointerId);
  const g = {token: null, point: null, pending: false, ended: false, cancelled: false};
  gesture = g;
  const result = await call(() => api.drag('start', event.screenX, event.screenY));
  if (!result?.token) {
    if (gesture === g) endDrag();
    return;
  }
  g.token = result.token;
  if (g.cancelled) {
    void call(() => api.drag('end', null, null, g.token));
    return;
  }
  void flushGesture(g);
};
$('#drag-handle').onpointermove = event => {
  if (gesture && !gesture.ended) {
    gesture.point = {x: event.screenX, y: event.screenY};
    void flushGesture(gesture);
  }
};
$('#drag-handle').onpointerup = event => {
  if (gesture) {
    gesture.point = {x: event.screenX, y: event.screenY};
    gesture.ended = true;
    void flushGesture(gesture);
  }
};
$('#drag-handle').onpointercancel = endDrag;
$('#drag-handle').onlostpointercapture = () => {
  if (gesture && !gesture.ended) endDrag();
};
window.addEventListener('blur', endDrag);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') endDrag();
});
api.onChange(() => {
  if (!document.hidden) void refresh();
});
document.addEventListener('visibilitychange', () => {
  document.body.classList.toggle('invisible', document.hidden);
  if (document.hidden) endDrag();
  else void refresh();
});
await refresh();
