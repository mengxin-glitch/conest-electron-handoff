const roomArt = new Map([
  ['客厅', new URL('./integration-art/living.webp', import.meta.url).href],
  ['厨房', new URL('./integration-art/kitchen.webp', import.meta.url).href],
  ['走廊', new URL('./integration-art/hall.webp', import.meta.url).href],
  ['女儿房', new URL('./integration-art/daughter.webp', import.meta.url).href],
  ['主卧', new URL('./integration-art/bedroom.webp', import.meta.url).href],
  ['门廊', new URL('./integration-art/porch.webp', import.meta.url).href],
  ['浴室', new URL('./integration-art/bathroom.webp', import.meta.url).href],
]);
const whaleArt = new URL('./integration-art/whale.png', import.meta.url).href;
const seatStyles = new Set(['mom', 'dragon', 'fish', 'whale']);
const viewPreferences = new Map();
const prefix = 'integration-room';

function element(tag, part = '', text = '') {
  const node = document.createElement(tag);
  if (part) node.className = `${prefix}__${part}`;
  node.textContent = text;
  return node;
}

function button(part, text) {
  const node = element('button', part, text);
  node.type = 'button';
  return node;
}

function nonBlank(value) {
  return typeof value === 'string' && value.trim() ? value : '';
}

function whale(part) {
  const portrait = element('img', part);
  portrait.alt = '';
  portrait.width = 75;
  portrait.height = 112;
  portrait.decoding = 'async';
  portrait.draggable = false;
  portrait.addEventListener('error', () => {
    portrait.hidden = true;
  });
  portrait.src = whaleArt;
  return portrait;
}

function readRoster(family, scene) {
  const members = Array.isArray(family?.members) ? family.members : [];
  const hasRoster = Array.isArray(scene?.residents);
  const locations = new Map();
  if (hasRoster) {
    for (const resident of scene.residents) {
      const id = nonBlank(resident?.roleId);
      if (id) locations.set(id, nonBlank(resident.location));
    }
  }

  const roster = [];
  const matched = new Set();
  for (const member of members) {
    if (!member) continue;
    const id = nonBlank(member.id);
    if (id && matched.has(id)) continue;
    if (id) matched.add(id);
    roster.push({
      id,
      name: nonBlank(member.name) || '未命名伙伴',
      seat: seatStyles.has(member.key) ? member.key : '',
      location: locations.get(id) || '',
      bound: Boolean(id),
    });
  }
  for (const [id, location] of locations) {
    if (location && !matched.has(id)) {
      roster.push({id, name: '未识别的伙伴', seat: '', location, bound: false});
    }
  }
  return {hasRoster, roster};
}

function roomPicture(location, present) {
  const art = element('div', 'art');
  art.setAttribute('aria-hidden', 'true');
  const fallback = element('span', 'art-fallback', '房间插画暂不可用');
  const source = roomArt.get(location);
  if (source) {
    fallback.hidden = true;
    const image = element('img', 'picture');
    image.alt = '';
    image.width = 472;
    image.height = 402;
    image.decoding = 'async';
    image.loading = 'lazy';
    image.draggable = false;
    image.addEventListener('error', () => {
      image.hidden = true;
      fallback.hidden = false;
    });
    image.src = source;
    art.append(image);
  }
  art.append(fallback);
  if (present.length) {
    const pins = element('div', 'pins');
    for (const member of present.slice(0, 4)) {
      const initial = Array.from(member.name.trim())[0] || '·';
      const pin = element('span', 'pin', member.seat === 'whale' ? '' : initial);
      if (member.seat) pin.dataset.seat = member.seat;
      if (member.seat === 'whale') pin.append(whale('pin-whale'));
      pins.append(pin);
    }
    if (present.length > 4) pins.append(element('span', 'pin', `+${present.length - 4}`));
    art.append(pins);
  }
  return art;
}

function moveControls(members, revision, currentRoom, onMove) {
  const container = element('div', 'move');
  const label = element('label', 'move-label', '移动伙伴');
  const select = element('select', 'move-select');
  select.dataset.familyFocus = 'integration-room-move-role';
  const prompt = element('option', '', '选择伙伴');
  prompt.value = '';
  select.append(prompt);
  // 选项值只是序号，真实 id 不进入 DOM。
  members.forEach((member, index) => {
    const option = element('option', '', member.name);
    option.value = String(index);
    select.append(option);
  });
  const confirm = button('move-confirm', '移到当前房间');
  confirm.dataset.familyFocus = 'integration-room-move-confirm';
  const feedback = element('p', 'move-feedback');
  feedback.setAttribute('role', 'status');

  let saving = false;
  let submitted = false;
  const selectedMember = () => (select.value === '' ? undefined : members[Number(select.value)]);
  const refresh = () => {
    const member = selectedMember();
    const location = currentRoom();
    select.disabled = saving || submitted;
    confirm.disabled = saving || submitted || !member || !location || member.location === location;
    confirm.textContent = location ? `移到${location}` : '移到当前房间';
    return !confirm.disabled;
  };
  select.addEventListener('change', () => {
    feedback.textContent = '';
    refresh();
  });
  confirm.addEventListener('click', async () => {
    if (!refresh()) return;
    const target = {roleId: selectedMember().id, location: currentRoom(), revision};
    saving = true;
    refresh();
    feedback.textContent = '正在保存位置…';
    try {
      await onMove(target);
      submitted = true;
      feedback.textContent = '已保存，等待最新名册。';
    } catch {
      feedback.textContent = '位置未更新，请确认最新名册后再试。';
    } finally {
      saving = false;
      refresh();
    }
  });
  label.append(select);
  container.append(label, confirm, feedback);
  return {container, refresh};
}

/**
 * 附加到原客厅的房间面板。family 是 family.view 的结果，按 members[].id 关联名册。
 * scene: { rooms: string[], residents: { roleId: string, location: string }[], revision }
 * 可选 onMove({ roleId, location, revision }) 由宿主写库。成功后传回最新 scene 重绘。
 * 无回调即只读。切房、展开和收起都只改变浏览状态。
 */
export function roomPanel(family, scene, onMove) {
  const roomNames = Array.isArray(scene?.rooms) ? [...new Set(scene.rooms.filter(nonBlank))] : [];
  const {hasRoster, roster} = readRoster(family, scene);
  const byRoom = new Map(roomNames.map(name => [name, []]));
  for (const member of roster) byRoom.get(member.location)?.push(member);
  const hereTotal = roomNames.reduce((sum, name) => sum + byRoom.get(name).length, 0);

  const sceneKey = nonBlank(family?.sceneId);
  const preference = viewPreferences.get(sceneKey) ?? {room: '', open: false};
  if (sceneKey) viewPreferences.set(sceneKey, preference);
  let active = byRoom.has(preference.room) ? preference.room : byRoom.has('客厅') ? '客厅' : (roomNames[0] ?? '');

  const panel = element('details');
  panel.className = prefix;
  panel.open = preference.open;
  panel.addEventListener('toggle', () => {
    if (panel.isConnected) preference.open = panel.open;
  });

  const summary = element('summary', 'summary');
  summary.dataset.familyFocus = 'integration-room-toggle';
  const icon = element('span', 'mark');
  icon.setAttribute('aria-hidden', 'true');
  icon.append(whale('whale'));
  const summaryText = element('span', 'summary-text');
  const summaryNote = !roomNames.length
    ? '房间信息待载入'
    : !hasRoster
      ? '位置名册待载入'
      : hereTotal
        ? `${hereTotal} 位伙伴在屋里`
        : '小屋里暂时没人';
  summaryText.append(element('strong', 'name', '小鲸鱼小屋'), element('small', 'overview', summaryNote));
  const summaryAction = element('span', 'action');
  summaryAction.setAttribute('aria-hidden', 'true');
  summaryAction.append(element('span', 'open-label', '查看房间'), element('span', 'close-label', '收起房间'));
  summary.append(icon, summaryText, summaryAction);
  panel.append(summary);

  const body = element('div', 'body');
  panel.append(body);
  if (!roomNames.length) {
    body.append(element('p', 'no-rooms', '暂时没有可查看的房间。'));
    return panel;
  }

  const choices = element('div', 'choices');
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', '查看房间');
  const roomButtons = new Map();
  roomNames.forEach((name, index) => {
    const roomButton = button('choice', '');
    roomButton.dataset.familyFocus = `integration-room-choice-${index}`;
    roomButton.append(element('span', 'choice-name', name));
    if (hasRoster) roomButton.append(element('span', 'count', String(byRoom.get(name).length)));
    roomButton.addEventListener('click', () => {
      if (active !== name) {
        active = name;
        preference.room = name;
        showRoom();
      }
    });
    roomButtons.set(name, roomButton);
    choices.append(roomButton);
  });
  const layout = element('div', 'layout');
  const stage = element('div', 'stage');
  const rosterPanel = element('section', 'roster');
  rosterPanel.setAttribute('aria-label', '伙伴位置');
  const heading = element('h3', 'room-name');
  const occupancy = element('p', 'occupancy');
  occupancy.setAttribute('role', 'status');
  const list = element('ul', 'people');
  list.setAttribute('aria-label', '伙伴位置');
  rosterPanel.append(heading, occupancy, list);
  layout.append(stage, rosterPanel);
  body.append(choices, layout);

  const availableMembers = roster.filter(member => member.bound && byRoom.has(member.location));
  const revision = scene?.revision;
  const hasRevision = (Number.isSafeInteger(revision) && revision >= 0) || Boolean(nonBlank(revision));
  const canMove = typeof onMove === 'function' && hasRevision && roomNames.length > 1 && availableMembers.length > 0;
  const controls = canMove ? moveControls(availableMembers, revision, () => active, onMove) : null;
  if (controls) body.append(controls.container);
  body.append(element('p', 'hint', '切换房间只查看，伙伴的位置保持原样。'));

  function showRoom() {
    for (const [name, roomButton] of roomButtons) {
      roomButton.setAttribute('aria-pressed', String(name === active));
    }
    const present = byRoom.get(active);
    stage.replaceChildren(roomPicture(active, present));
    heading.textContent = active;
    occupancy.textContent = !hasRoster
      ? '位置名册待载入'
      : present.length
        ? `${present.length} 位伙伴在这里`
        : '这间房暂时没人';
    const here = new Set(present);
    const ordered = [...present, ...roster.filter(member => !here.has(member))];
    list.replaceChildren();
    list.hidden = ordered.length === 0;
    for (const member of ordered) {
      const row = element('li', 'person');
      if (here.has(member)) row.dataset.here = 'true';
      const dot = element('span', 'dot');
      if (member.seat) dot.dataset.seat = member.seat;
      dot.setAttribute('aria-hidden', 'true');
      const position = member.location || (member.bound ? '位置未记录' : '身份待绑定');
      row.append(dot, element('span', 'person-name', member.name), element('span', 'position', position));
      list.append(row);
    }
    controls?.refresh();
  }

  showRoom();
  return panel;
}
