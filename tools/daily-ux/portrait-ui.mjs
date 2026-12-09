import assert from 'node:assert/strict';

function replaceUnique(source, anchor, replacement) {
  const index = source.indexOf(anchor);
  assert(index >= 0 && source.indexOf(anchor, index + 1) < 0,
    `头像变换需要唯一锚点：${anchor.slice(0, 160)}`);
  return source.slice(0, index) + replacement + source.slice(index + anchor.length);
}

export function applyPortraitUI(source) {
  assert(!source.includes('const portraitUI = '), '头像界面已注入。');
  const patches = [
    ["snapshot=next;if(!role()", "snapshot=next;portraitUI.sync();if(!role()"],
    ["  for (const entry of $('#nav').querySelectorAll('[data-view]')) {", "  portraitUI.header(context.view==='chat'?role():null);\n  for (const entry of $('#nav').querySelectorAll('[data-view]')) {"],
    ["avatar=el('div','avatar',r.name[0]);card.append(avatar", "avatar=portraitUI.face(r.id,r.name,'avatar'),avatarRow=el('div','portrait-card-head');avatarRow.append(avatar,portraitUI.trigger(r.id,r.name));card.append(avatarRow"],
    ["if(render&&whenRequested===renderGeneration){await draw();", "if(render&&whenRequested===renderGeneration&&!portraitUI.holdFocusedControl()){await draw();"],
    ["!$('#editor').open&&view!=='settings'&&view!=='chat'&&!editingGroup", "!$('#editor').open&&!$('dialog[data-portrait-editor]').open&&view!=='settings'&&view!=='chat'&&!editingGroup"],
    ["    node.append(el('small','',m.speaker==='assistant'?r.name+(m.source==='story-draft'?' · 虚构作品':m.source==='story-reply'?' · 回复与共创记录':''):data.conversation?.channel==='desktop'||activeRoom==='desktop'?'你':'QQ来信'),el('p','',m.content));", "    const author=el('small','',m.speaker==='assistant'?r.name+(m.source==='story-draft'?' · 虚构作品':m.source==='story-reply'?' · 回复与共创记录':''):data.conversation?.channel==='desktop'||activeRoom==='desktop'?'你':'QQ来信');\n    if(m.speaker==='assistant'){author.classList.add('portrait-message-author');author.prepend(portraitUI.face(r.id,r.name,'portrait-message-face'));}\n    node.append(author,el('p','',m.content));"],
    ["function lamplightFace(name,seat,tone){", "function lamplightFace(name,seat,tone,roleId){\n  if(roleId)return portraitUI.face(roleId,name,'lamplight-avatar',tone);"],
    ["lamplightFace(actor,seats.get(post.actor),tone)", "lamplightFace(actor,seats.get(post.actor),tone,kind==='role'?portraitUI.actorRole(post.actor):null)"],
    ["lamplightFace(member.name,seat,tone)", "lamplightFace(member.name,seat,tone,member.roleId)"],
    ["    row.append(lamplightFace(member.name,seat,tone,member.roleId)", "    options.items.append(portraitUI.trigger(member.roleId,member.name));\n    row.append(lamplightFace(member.name,seat,tone,member.roleId)"],
    ["    actor.append(householdPortrait(member.key),label);seat.append(actor);", "    const figure=householdPortrait(member.key);\n    if(member.id)portraitUI.mount(figure,{kind:'role',roleId:member.id});\n    actor.append(figure,label);seat.append(actor);"],
    ["await safe(()=>refresh());\n", `const portraitUI = (${installPortraitUI.toString()})();\nawait safe(()=>refresh());\n`],
  ];
  for (const [anchor, replacement] of patches) source = replaceUnique(source, anchor, replacement);
  return source;
}

export function applyPortraitIndex(html) {
  html = replaceUnique(html, '<span class="brand-mark" aria-hidden="true">⌂</span>',
    '<button type="button" class="brand-mark" data-portrait-trigger="brand" aria-label="换门牌" aria-haspopup="dialog" title="换门牌（仅应用内）"><span class="portrait-brand-glyph" aria-hidden="true">⌂</span><span class="portrait-brand-label" aria-hidden="true">换门牌</span></button>');
  const script = '<script src="app.js" type="module"></script>';
  return replaceUnique(html, script, `<dialog data-portrait-editor aria-labelledby="portrait-editor-title" aria-describedby="portrait-editor-hint">
  <div class="dialog-head"><h2 id="portrait-editor-title"></h2></div>
  <p id="portrait-editor-hint"></p>
  <div class="portrait-editor-previews">
    <div><p>当前图片</p><div class="portrait-preview-square" data-portrait-preview="current"></div></div>
    <div><p>待选图片</p><div class="portrait-preview-square" data-portrait-preview="pending"></div></div>
  </div>
  <p class="portrait-editor-status" data-portrait-status role="status"></p>
  <p class="error" data-portrait-error role="alert" hidden></p>
  <div class="dialog-actions portrait-editor-actions">
    <button type="button" class="quiet" data-portrait-restore>恢复默认</button>
    <button type="button" data-portrait-pick autofocus>选择图片</button>
    <button type="button" data-portrait-cancel>取消</button>
    <button type="button" class="primary" data-portrait-save disabled>保存</button>
  </div>
</dialog>
${script}`);
}

// 此函数作为经典助手函数注入 ASAR 中的 app.js，与原有渲染共享 snapshot 和 call。
function installPortraitUI() {
  const dialog = $('dialog[data-portrait-editor]');
  const brand = $('[data-portrait-trigger="brand"]');
  const title = $('#portrait-editor-title');
  const hint = $('#portrait-editor-hint');
  const currentPreview = $('[data-portrait-preview="current"]');
  const pendingPreview = $('[data-portrait-preview="pending"]');
  const alert = $('[data-portrait-error]');
  const status = $('[data-portrait-status]');
  const pick = $('[data-portrait-pick]');
  const save = $('[data-portrait-save]');
  const restore = $('[data-portrait-restore]');
  const cancel = $('[data-portrait-cancel]');
  const mounts = new WeakMap();
  const cache = new Map();
  const webpPrefix = 'data:image/webp;base64,';
  const scopeKey = scope => scope.kind === 'brand' ? 'brand' : 'role:' + scope.roleId;
  function validImage(image) {
    if (typeof image !== 'string' || !image.startsWith(webpPrefix)) return false;
    const payload = image.slice(webpPrefix.length);
    return payload.length > 0 && payload.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}(?![\s\S])/.test(payload);
  }
  const revisionOf = scope => (scope.kind === 'brand' ? snapshot.portraits?.brand
    : snapshot.portraits?.roles?.find(item => item.roleId === scope.roleId)?.revision) || null;
  const defaultArt = roleId => {
    const key = snapshot.portraits?.seats?.find(seat => seat.id === roleId)?.key;
    return Object.hasOwn(householdPortraits, key) ? householdPortraits[key] : null;
  };
  const firstLetter = name => [...String(name ?? '').trim()][0] || '·';
  let session = null;
  let headerId = null;

  function readImage(scope, revision) {
    const key = scopeKey(scope);
    const previous = cache.get(key);
    if (previous?.revision === revision) return previous.pending;
    const pending = call('portraits.read', {...scope, revision}).then(result => {
      if (result === null) return null;
      if (result?.revision !== revision || !validImage(result.image)) throw Error('返回的头像图片无效。');
      return result.image;
    });
    const entry = {revision, pending};
    cache.set(key, entry);
    void pending.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
    return pending;
  }

  function imageNode(src, cls = '') {
    const image = el('img', cls);
    image.alt = '';
    image.decoding = 'async';
    image.src = src;
    return image;
  }

  function paint(host) {
    const state = mounts.get(host);
    if (!state) return;
    const {scope, fallback, name} = state;
    if (fallback) {
      const art = defaultArt(scope.roleId);
      if (art !== state.art) {
        state.art = art;
        fallback.replaceChildren();
        fallback.append(el('span', 'portrait-initial', firstLetter(name)));
        if (art) {
          const defaultImage = imageNode(art, 'portrait-default-img');
          defaultImage.hidden = true;
          defaultImage.onload = () => { defaultImage.hidden = false; fallback.firstChild.hidden = true; };
          defaultImage.onerror = () => defaultImage.remove();
          fallback.append(defaultImage);
        }
      }
    }
    const revision = revisionOf(scope);
    if (revision === state.revision) return;
    state.revision = revision;
    const generation = ++state.generation;
    state.image?.remove();
    state.image = null;
    host.removeAttribute('data-portrait-custom');
    if (!revision) return;
    const stillCurrent = () => generation === state.generation && revisionOf(scope) === revision;
    void readImage(scope, revision).then(async src => {
      if (!src || !stillCurrent()) return;
      const image = imageNode(src, 'portrait-custom-img');
      await image.decode();
      if (!stillCurrent()) return;
      image.dataset.portraitImage = scope.kind;
      if (scope.kind === 'role') image.dataset.roleId = scope.roleId;
      state.image = image;
      host.dataset.portraitCustom = '';
      host.append(image);
    }).catch(() => {});
  }

  function mount(host, scope, fallback = null, name = '') {
    host.dataset.portraitMount = '';
    mounts.set(host, {scope, fallback, name, generation: 0});
    paint(host);
    return host;
  }

  function face(roleId, name, cls, tone) {
    const host = el('span', 'portrait-face ' + cls);
    host.setAttribute('aria-hidden', 'true');
    if (tone) host.dataset.tone = tone;
    const fallback = el('span', 'portrait-face-fallback');
    host.append(fallback);
    return mount(host, {kind:'role', roleId}, fallback, name);
  }

  function trigger(roleId, name) {
    const control = button('换头像', () => open({kind:'role', roleId}, name, control), 'quiet portrait-role-trigger');
    control.dataset.portraitTrigger = 'role';
    control.dataset.roleId = roleId;
    control.setAttribute('aria-label', '为' + name + '换头像');
    control.setAttribute('aria-haspopup', 'dialog');
    return control;
  }

  function header(role) {
    const area = $('.topbar > :first-child');
    if ((role?.id || null) === headerId) return;
    area.querySelector('.portrait-topbar-tools')?.remove();
    headerId = role?.id || null;
    if (!role) return;
    const tools = el('div', 'portrait-topbar-tools');
    tools.append(face(role.id, role.name, 'portrait-topbar-face'), trigger(role.id, role.name));
    area.append(tools);
  }

  function sync() {
    for (const [key, entry] of cache) {
      const scope = key === 'brand' ? {kind:'brand'} : {kind:'role', roleId:key.slice(5)};
      if (entry.revision !== revisionOf(scope)) cache.delete(key);
    }
    document.querySelectorAll('[data-portrait-mount]').forEach(paint);
    if (session) updateControls(session);
  }

  function actorRole(actor) {
    // 群消息 actor 由后端提供，形如 role:<roleId>。标签仅用于首字回退。
    return typeof actor === 'string' && actor.startsWith('role:') && actor.length > 5 ? actor.slice(5) : null;
  }

  function previewDefault(target, scope, name) {
    const art = scope.kind === 'role' && defaultArt(scope.roleId);
    target.replaceChildren(art ? imageNode(art, 'portrait-preview-default') : el('span', '', scope.kind === 'brand' ? '⌂' : firstLetter(name)));
  }

  function showError(message = '') {
    alert.textContent = message;
    alert.hidden = !message;
  }

  function updateControls(state) {
    const readOnly = snapshot.portraits?.readOnly !== false;
    pick.disabled = state.busy || readOnly;
    restore.disabled = state.busy || readOnly || !state.revision;
    save.disabled = state.busy || readOnly || !state.candidate?.ready;
    cancel.disabled = state.busy;
  }

  function isOpen(state) {
    return session === state && dialog.open;
  }

  function open(scope, name, opener) {
    if (dialog.open || session || document.querySelector('dialog[open]')) return;
    const state = {scope, opener, revision:revisionOf(scope), group:selectedGroup, page:view, candidate:null, busy:false};
    session = state;
    title.textContent = scope.kind === 'brand' ? '换门牌' : '换头像 · ' + name;
    hint.textContent = (scope.kind === 'brand'
      ? '仅更改应用左上角的门牌。'
      : '图片将居中裁成方形。') + '支持静态 PNG/JPG/WebP，8 MB 以内。选择图片后，点「保存」才会生效。';
    status.textContent = snapshot.portraits?.readOnly === false ? '' : '当前只可查看头像。';
    showError();
    previewDefault(currentPreview, scope, name);
    pendingPreview.replaceChildren(el('span', 'portrait-preview-placeholder', '尚未选择'));
    updateControls(state);
    dialog.showModal();
    (pick.disabled ? cancel : pick).focus();
    if (!state.revision) return;
    void readImage(scope, state.revision).then(async src => {
      if (!src || !isOpen(state)) return;
      const image = imageNode(src);
      await image.decode();
      if (isOpen(state)) currentPreview.replaceChildren(image);
    }).catch(() => { if (isOpen(state) && !state.busy && !alert.textContent) showError('当前图片暂时读取失败。'); });
  }

  function returnFocus(state) {
    let opener = state.opener;
    if (!opener.isConnected && view === state.page && selectedGroup === state.group) {
      const container = {roles:'.role-grid', chat:'.topbar', groups:'.lamplight-side'}[state.page];
      opener = container && [...document.querySelectorAll(container + ' [data-portrait-trigger="role"]')]
        .find(control => control.dataset.roleId === state.scope.roleId);
    }
    if (opener?.isConnected) {
      const menu = opener.closest('details');
      if (menu) menu.open = true;
      opener.focus({preventScroll:true});
    } else $('#page-title')?.focus({preventScroll:true});
  }

  function close(state) {
    session = null;
    dialog.close();
    returnFocus(state);
  }

  async function discard(state) {
    if (!state.candidate?.ticket) return;
    const {ticket} = state.candidate;
    await call('portraits.discard', {...state.scope, ticket});
    state.candidate = null;
    if (isOpen(state)) pendingPreview.replaceChildren(el('span', 'portrait-preview-placeholder', '尚未选择'));
  }

  async function run(operation, label, focus) {
    const state = session;
    if (!state || state.busy) return;
    state.busy = true;
    showError();
    status.textContent = label;
    updateControls(state);
    try {
      await operation(state);
    } catch (error) {
      if (isOpen(state)) showError(error?.message || '操作失败，请重试。');
    } finally {
      if (isOpen(state)) {
        state.busy = false;
        status.textContent = snapshot.portraits?.readOnly === false ? '' : '当前只可查看头像。';
        updateControls(state);
        (focus.disabled ? cancel : focus).focus();
      }
    }
  }

  function committed(state, result) {
    const {scope} = state;
    const next = result?.revision || null;
    const key = scopeKey(scope);
    const metadata = snapshot.portraits;
    if (metadata) {
      if (scope.kind === 'brand') snapshot.portraits = {...metadata, brand:next};
      else snapshot.portraits = {...metadata, roles:[...metadata.roles.filter(item => item.roleId !== scope.roleId),
        ...(next ? [{roleId:scope.roleId, revision:next}] : [])]};
      if (next && validImage(result.image)) cache.set(key, {revision:next, pending:Promise.resolve(result.image)});
      else cache.delete(key);
      sync();
    }
    // 刷新当前会话的快照和头像挂载点，保留输入框、光标及滚动位置。
    void refresh(false).catch(() => {});
    if (isOpen(state)) close(state);
  }

  pick.onclick = () => void run(async state => {
    await discard(state);
    const result = await call('portraits.pick', state.scope);
    if (result?.cancelled) return;
    if (typeof result?.ticket !== 'string' || !result.ticket) throw Error('选图未返回临时凭证，请重新选择。');
    state.candidate = {ticket:result.ticket, ready:false};
    if (!isOpen(state)) { await discard(state); return; }
    if (!validImage(result.image)) throw Error('选中的预览图片无效，请重新选择。');
    const image = imageNode(result.image);
    await image.decode();
    if (!isOpen(state)) return;
    state.candidate.ready = true;
    pendingPreview.replaceChildren(image);
  }, '正在选择图片…', save);
  save.onclick = () => void run(async state => {
    if (!state.candidate?.ready) return;
    const result = await call('portraits.save', {...state.scope, ticket:state.candidate.ticket});
    state.candidate = null;
    committed(state, result);
  }, '正在保存…', save);
  restore.onclick = () => void run(async state => {
    await discard(state);
    const result = await call('portraits.restore', {...state.scope, revision:state.revision});
    committed(state, result);
  }, '正在恢复默认…', restore);
  cancel.onclick = () => void run(async state => { await discard(state); if (isOpen(state)) close(state); }, '正在关闭…', cancel);
  dialog.addEventListener('cancel', event => { event.preventDefault(); if (!cancel.disabled) cancel.click(); });
  dialog.addEventListener('close', () => {
    if (!session || dialog.open) return;
    const state = session;
    session = null;
    void discard(state).catch(() => {});
    returnFocus(state);
  });
  brand.onclick = () => open({kind:'brand'}, '门牌', brand);
  mount(brand, {kind:'brand'});
  // 老页面保持原位，新页面与异步追加的消息接入时按最新修订重新对照。
  new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) {
      if (node.nodeType !== 1 || !node.isConnected) continue;
      if (node.hasAttribute('data-portrait-mount')) paint(node);
      node.querySelectorAll('[data-portrait-mount]').forEach(paint);
    }
  }).observe($('#content'), {childList:true, subtree:true});
  const holdFocusedControl = () => dialog.open || !!document.activeElement?.matches('.role-grid [data-portrait-trigger="role"]');
  return {actorRole, face, header, mount, sync, trigger, holdFocusedControl};
}
