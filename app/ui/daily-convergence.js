// Renderer-side controls for the explicitly enabled daily profile. The host
// checks every operation against the selected role, room and conversation.
const formatDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'short',
  timeStyle: 'short',
});
const displayDate = value => (Number.isFinite(value) ? formatDate.format(value) : '');
const scopeKey = ({roleId, room, conversationId}) => JSON.stringify([roleId, room, conversationId]);
const visibleMessages = page => (page?.messages || []).filter(row => row.source !== 'memory-proposal');

export function dailyPrivateScope(conversation, roleId, room) {
  return conversation?.channel === 'desktop' &&
    conversation.audience_verified === 1 &&
    conversation.role_id === roleId &&
    conversation.room === room &&
    (room === 'desktop' || room.startsWith('local:')) &&
    typeof conversation.id === 'string' &&
    conversation.id
    ? {roleId, room, conversationId: conversation.id}
    : null;
}

export function createDailyDrafts({api, call, el, button, enabled, notify}) {
  const drafts = new Map();

  async function load(scope, access) {
    const key = scopeKey(scope);
    let state = drafts.get(key);
    if (!state) {
      state = {
        scope,
        text: '',
        revision: null,
        editable: false,
        loaded: false,
        dirty: false,
        error: '',
        access: null,
        serial: 0,
        tail: Promise.resolve(),
        reading: null,
        timer: null,
        attempt: null,
        paint: null,
      };
      drafts.set(key, state);
    }
    if ((!state.loaded || state.access !== access) && !state.reading) {
      const serial = state.serial;
      state.reading = call('private.draft.get', scope)
        .then(result => {
          state.access = access;
          state.loaded = true;
          state.editable = result.editable === true;
          if (serial === state.serial && !state.dirty && !state.attempt) {
            state.text = result.text;
            state.revision = result.revision;
          }
          state.error = '';
        })
        .catch(() => {
          state.error = '草稿读取失败，请重试。';
        })
        .finally(() => {
          state.reading = null;
          state.paint?.();
        });
    }
    await state.reading;
    return state;
  }

  function queue(state, text) {
    if (!state?.loaded || !state.editable || state.attempt || state.text === text) return;
    state.text = text;
    state.serial++;
    state.dirty = true;
    state.error = '';
    state.paint?.();
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      void flush(state).catch(() => {});
    }, 200);
  }

  function flush(state, expected) {
    clearTimeout(state.timer);
    state.timer = null;
    const saved = state.tail.then(async () => {
      if (expected !== undefined && state.text !== expected) throw Error('输入已变化，请核对后再发送。');
      if (!state.dirty) return state.revision;
      if (!state.loaded || !state.editable) throw Error('当前草稿只供查看。');
      const {text, serial} = state;
      try {
        if (text.length > 10000) throw Error('草稿最多 10000 个字符。');
        const result = await call('private.draft.put', {...state.scope, text});
        if (result.editable !== true || result.text !== text || (text && !result.revision)) throw Error('草稿未保存。');
        state.revision = result.revision;
        if (serial === state.serial) state.dirty = false;
        state.error = '';
        if (expected !== undefined && (state.dirty || state.text !== expected))
          throw Error('输入已变化，请核对后再发送。');
        return state.revision;
      } catch (error) {
        state.error = '草稿未保存，请重试。';
        throw error;
      } finally {
        state.paint?.();
      }
    });
    state.tail = saved.catch(() => {});
    return saved;
  }

  function accepted(state, revision) {
    // Admission consumed the matching revision in the host transaction. Do not
    // issue private.draft.put with empty text as part of the send operation.
    if (!state.dirty && state.revision === revision) {
      state.text = '';
      state.revision = null;
      state.serial++;
    }
    state.error = '';
    state.paint?.();
  }

  function installStatus(host, state, {input, reread, check, update} = {}) {
    const bar = el('div', 'daily-draft-bar');
    const label = el('small', 'daily-draft-state');
    label.setAttribute('role', 'status');
    label.dataset.continuityDraftState = '';
    const retry = button('重读草稿', () => void reread?.(), 'quiet');
    const retryPut = button('重存草稿', () => void flush(state).catch(() => {}), 'quiet');
    const inspect = button('核对发送结果', () => void check?.(), 'quiet');
    inspect.dataset.dailyCheckSend = '';
    bar.append(label, retry, retryPut, inspect);
    host.append(bar);
    function paint() {
      const phase = state.attempt?.phase;
      const mode =
        phase === 'uncertain'
          ? 'uncertain'
          : phase === 'sending'
            ? 'sending'
            : state.error || state.dirty
              ? 'unsaved'
              : !state.editable
                ? 'readonly'
                : state.revision
                  ? 'saved'
                  : '';
      label.dataset.continuityDraftState = mode;
      label.textContent =
        state.error ||
        (mode === 'uncertain'
          ? '发送结果待核对，未重发。'
          : mode === 'sending'
            ? '正在处理本轮…'
            : mode === 'saved'
              ? '草稿已保存在本机'
              : mode === 'unsaved'
                ? '正在保存草稿…'
                : mode === 'readonly' && state.text
                  ? '本机草稿 · 只读'
                  : '');
      retry.hidden = !reread || !state.error || state.dirty;
      retryPut.hidden = !state.error || !state.dirty || !state.editable || !!state.attempt;
      inspect.hidden = !check || phase !== 'uncertain';
      inspect.disabled = !!state.attempt?.checking;
      bar.hidden = !label.textContent && retry.hidden && retryPut.hidden && inspect.hidden;
      if (input) input.readOnly = !state.loaded || !state.editable || !!state.attempt;
      update?.();
    }
    paint();
    return () => {
      state.paint = paint;
      paint();
    };
  }

  api.onDraftClose?.(async request => {
    if (!enabled()) return;
    const nonce = typeof request === 'string' ? request : request?.nonce;
    if (typeof nonce !== 'string' || !nonce) return;
    let ok = true;
    // Drain all scopes, including one that is no longer visible.
    for (;;) {
      const dirty = [...drafts.values()].filter(state => state.dirty);
      if (!dirty.length) break;
      const result = await Promise.allSettled(dirty.map(state => flush(state)));
      if (result.some(entry => entry.status === 'rejected')) {
        ok = false;
        break;
      }
    }
    if (!ok) notify('草稿还没保存，请重试。', true);
    try {
      await call('private.draft.closeReady', {nonce, ok});
    } catch {
      notify('关闭前未能确认草稿状态。', true);
    }
  });
  return {load, queue, flush, accepted, installStatus};
}

export function createDailyHistory({call, el, button}) {
  let selected;
  const openRecaps = new Set();

  function select(scope, context) {
    const key = scopeKey(scope) + ':' + context.selection;
    if (selected?.key !== key) {
      selected = {
        key,
        rows: [],
        older: null,
        located: null,
        expanded: false,
        around: false,
        open: false,
        query: '',
        results: [],
        searchOlder: null,
        searching: false,
        searchError: '',
        finished: '',
        searchSerial: 0,
      };
    }
    return selected;
  }

  function setTail(state, page) {
    const rows = visibleMessages(page);
    const first = rows.length ? state.rows.findIndex(row => row.id === rows[0].id) : -1;
    if (state.expanded && first >= 0) state.rows = [...state.rows.slice(0, first), ...rows];
    else {
      state.rows = rows;
      state.older = page.older;
      state.expanded = false;
    }
  }

  async function load(scope, state, context, fallback) {
    if (state.around) return;
    try {
      const page = await call('private.history.page', scope);
      if (context.current() && !state.around) {
        setTail(state, page);
        state.error = '';
      }
    } catch {
      if (context.current()) {
        state.rows = visibleMessages({messages: fallback});
        state.older = null;
        state.error = '暂未取得完整历史。';
      }
    }
  }

  function controls({scope, state, context, content, box, messages, renderMessage, roleName}) {
    const bar = el('div', 'daily-history-toolbar');
    const panel = el('div', 'daily-history-search');
    panel.id = 'daily-history-search';
    const query = el('input');
    query.type = 'search';
    query.maxLength = 100;
    query.placeholder = '输入原话关键词';
    query.setAttribute('aria-label', '搜索这段私聊的原话');
    query.dataset.continuityQuery = '';
    query.value = state.query;
    const status = el('small', 'daily-history-status', state.error || '');
    const hint = el('small', 'daily-history-status');
    status.setAttribute('role', 'status');
    hint.setAttribute('role', 'status');
    const results = el('div', 'daily-history-results');
    results.setAttribute('aria-label', '原话搜索结果');
    const search = button('搜索原话', () => toggleSearch(!state.open), 'quiet');
    search.dataset.continuitySearch = '';
    search.setAttribute('aria-controls', panel.id);
    search.setAttribute('aria-keyshortcuts', 'Control+F');
    const older = button('更早消息', loadOlder, 'quiet');
    older.dataset.continuityOlder = '';
    const latest = button('回到最新', returnLatest, 'quiet');
    latest.dataset.continuityLatest = '';
    const more = button('更多结果', () => void runSearch(state.searchOlder), 'quiet');
    more.dataset.continuitySearchMore = '';
    const field = el('div', 'daily-history-field');
    field.append(
      query,
      button('关闭', () => toggleSearch(false), 'quiet')
    );
    panel.append(field, hint, results, more);
    bar.append(search, older, latest, status);
    box.append(bar, panel);
    const active = () => context.current() && content.isConnected && selected === state;
    let busy = false;
    let composing = false;

    function highlight(move = false) {
      messages.querySelector('.continuity-located')?.classList.remove('continuity-located');
      const target =
        state.located && [...messages.children].find(node => node.dataset.continuityMessage === state.located);
      if (!target) return;
      target.classList.add('continuity-located');
      if (move) {
        messages.scrollTop +=
          target.getBoundingClientRect().top -
          messages.getBoundingClientRect().top -
          Math.max(10, (messages.clientHeight - target.offsetHeight) / 2);
        target.tabIndex = -1;
        target.focus({preventScroll: true});
      }
    }
    function paintRows() {
      messages.replaceChildren(
        ...(state.rows.length ? state.rows.map(renderMessage) : [el('p', 'empty', '还没有聊天记录。')])
      );
      highlight();
    }
    function paintActions() {
      older.hidden = !state.older;
      latest.hidden = !(state.around || state.expanded || state.located);
      older.disabled = latest.disabled = busy;
    }
    function paintSearch() {
      panel.hidden = !state.open;
      search.setAttribute('aria-expanded', String(state.open));
      more.hidden = !state.searchOlder;
      more.disabled = state.searching;
      hint.textContent =
        state.searchError ||
        (state.searching ? '正在搜索…' : state.finished && !state.results.length ? '没有找到原话。' : '');
      const previous = document.activeElement?.dataset.continuityResult;
      const scroll = results.scrollTop;
      results.replaceChildren(
        ...state.results.map(item => {
          const control = button('', () => locate(item.id), 'quiet daily-history-result');
          control.dataset.continuityResult = item.id;
          const by = item.speaker === 'assistant' ? roleName : '你';
          control.append(
            el('small', 'muted', [by, displayDate(item.created)].filter(Boolean).join(' · ')),
            el('span', '', item.snippet)
          );
          return control;
        })
      );
      results.scrollTop = scroll;
      if (previous)
        [...results.children]
          .find(control => control.dataset.continuityResult === previous)
          ?.focus({preventScroll: true});
    }
    function toggleSearch(open) {
      if (!active()) return;
      state.open = open;
      paintSearch();
      if (open) query.focus({preventScroll: true});
      else search.focus({preventScroll: true});
    }
    async function runSearch(before = null) {
      clearTimeout(state.searchTimer);
      const text = state.query.trim();
      if (!active() || composing || !text || (before && state.searching)) return;
      const serial = ++state.searchSerial;
      state.searching = true;
      state.searchError = '';
      paintSearch();
      const stillSearching = () => selected === state && state.searchSerial === serial;
      try {
        const page = await call('private.history.search', {...scope, query: text, ...(before ? {before} : {})});
        if (!stillSearching()) return;
        const prior = before ? state.results : [];
        const ids = new Set(prior.map(item => item.id));
        state.results = [...prior, ...page.results.filter(item => !ids.has(item.id))];
        state.searchOlder = page.older;
        state.finished = text;
      } catch {
        if (stillSearching()) state.searchError = '这次搜索未完成，请重试。';
      } finally {
        if (stillSearching()) {
          state.searching = false;
          state.repaintSearch?.();
        }
      }
    }
    function updateQuery() {
      state.query = query.value;
      clearTimeout(state.searchTimer);
      state.searchSerial++;
      state.finished = state.searchError = '';
      state.searching = false;
      state.searchOlder = null;
      state.results = [];
      paintSearch();
      if (!composing && state.query.trim()) state.searchTimer = setTimeout(() => void runSearch(), 180);
    }
    query.oninput = updateQuery;
    query.oncompositionstart = () => {
      composing = true;
      clearTimeout(state.searchTimer);
    };
    query.oncompositionend = () => {
      composing = false;
      updateQuery();
    };
    query.onkeydown = event => {
      if (composing || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        void runSearch();
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        toggleSearch(false);
      }
    };
    async function request(action, args, apply, failure) {
      if (!active() || busy) return;
      busy = true;
      status.textContent = '';
      paintActions();
      try {
        const result = await call(action, {...scope, ...args});
        if (active()) apply(result);
      } catch {
        if (active()) status.textContent = failure;
      } finally {
        busy = false;
        paintActions();
      }
    }
    function loadOlder() {
      if (!state.older) return;
      return request(
        'private.history.page',
        {before: state.older},
        page => {
          const first = messages.firstElementChild;
          const top = first?.getBoundingClientRect().top;
          const oldIds = new Set(state.rows.map(row => row.id));
          const rows = visibleMessages(page).filter(row => !oldIds.has(row.id));
          const fragment = document.createDocumentFragment();
          fragment.append(...rows.map(renderMessage));
          messages.prepend(fragment);
          if (first?.isConnected) messages.scrollTop += first.getBoundingClientRect().top - top;
          state.rows = [...rows, ...state.rows];
          state.older = page.older;
          state.expanded = true;
          if (!state.older && document.activeElement === older) {
            latest.hidden = false;
            latest.disabled = false;
            latest.focus({preventScroll: true});
          }
        },
        '更早消息读取失败。'
      );
    }
    function locate(messageId) {
      return request(
        'private.history.around',
        {messageId},
        page => {
          const rows = visibleMessages(page);
          if (!rows.some(row => row.id === messageId)) {
            status.textContent = '这条原话当前不可定位。';
            return;
          }
          state.rows = rows;
          state.older = page.older;
          state.around = true;
          state.expanded = false;
          state.located = messageId;
          paintRows();
          highlight(true);
        },
        '原话定位失败，请核对是否还在当前会话。'
      );
    }
    function returnLatest() {
      return request(
        'private.history.page',
        {},
        page => {
          state.around = state.expanded = false;
          state.located = null;
          setTail(state, page);
          paintRows();
          messages.scrollTop = messages.scrollHeight;
          messages.focus({preventScroll: true});
        },
        '最新消息读取失败。'
      );
    }
    function mount(oldFocus, previous) {
      state.repaintSearch = paintSearch;
      if (previous === state && oldFocus?.matches('[data-continuity-query]') && state.open)
        query.focus({preventScroll: true});
      else if (previous === state && oldFocus?.matches('.continuity-located')) {
        const node = messages.querySelector('.continuity-located');
        if (node) {
          node.tabIndex = -1;
          node.focus({preventScroll: true});
        }
      }
      clearTimeout(state.searchTimer);
      if (state.open && state.query.trim() && !state.finished && !state.searching && !state.searchError) {
        state.searchTimer = setTimeout(() => void runSearch(), 180);
      }
    }
    paintRows();
    paintActions();
    paintSearch();
    return {locate, mount, openSearch: () => toggleSearch(true), composing: () => composing};
  }

  function recap({scope, context, roleName, locate}) {
    const panel = el('details', 'card daily-recap');
    panel.dataset.dailyRecap = '';
    const key = context.view + ':' + scopeKey(scope);
    panel.open = openRecaps.has(key);
    const heading = el('summary', '', '本会话原话回顾');
    const body = el('div', 'daily-recap-body');
    body.dataset.dailyRecapBody = '';
    panel.append(heading, el('p', 'muted', '按北京时间整理本段私聊中可核对的原话。点「定位原话」查看前后消息。'), body);
    let request = 0;
    const live = () => context.current() && panel.isConnected && panel.open;
    async function refresh() {
      if (!live()) return;
      const version = ++request;
      try {
        const result = await call('private.history.recap', scope);
        if (!live() || version !== request) return;
        const days = Array.isArray(result.days) ? result.days : [];
        body.replaceChildren(
          ...days.map(day => {
            const group = el('section', 'daily-recap-day');
            group.dataset.dailyRecapDate = day.date;
            group.append(el('h3', '', day.date));
            for (const item of day.items) {
              const quote = el('article', 'daily-recap-quote');
              quote.dataset.dailyRecapMessage = item.messageId;
              const label = el('small', 'muted', item.speaker === 'assistant' ? roleName + '的原话' : '你的原话');
              const jump = button(
                '定位原话',
                () => {
                  if (live()) void locate(item.messageId);
                },
                'quiet'
              );
              jump.dataset.dailyRecapLocate = item.messageId;
              quote.append(label, el('p', '', item.text), jump);
              group.append(quote);
            }
            if (day.omitted > 0)
              group.append(el('small', 'muted', '当天另有 ' + day.omitted + ' 条原话，可在聊天记录中查看。'));
            return group;
          })
        );
        if (!days.length) body.append(el('p', 'muted', '最近没有可用于回顾的本会话原话。'));
      } catch {
        if (live() && version === request) body.replaceChildren(el('p', 'muted', '这次回顾未能读取。合上后可再打开。'));
      }
    }
    panel.ontoggle = () => {
      if (!context.current() || !panel.isConnected) return;
      if (panel.open) {
        openRecaps.add(key);
        void refresh();
      } else {
        openRecaps.delete(key);
        request++;
        body.replaceChildren();
      }
    };
    return {panel, refresh};
  }
  return {select, load, controls, recap};
}

export function bindDailyLayout(enabled) {
  let frame = 0;
  const paint = () => {
    frame = 0;
    if (!enabled()) return;
    const maximized =
      Math.abs(outerWidth - screen.availWidth) <= 36 && Math.abs(outerHeight - screen.availHeight) <= 36;
    const wide =
      innerWidth >= 1180 && innerHeight >= 600 && (maximized || document.fullscreenElement || innerWidth >= 1450);
    document.body.dataset.dailyLayout = wide ? 'wide' : 'classic';
  };
  const schedule = () => {
    if (enabled() && !frame) frame = requestAnimationFrame(paint);
  };
  window.addEventListener('resize', schedule, {passive: true});
  document.addEventListener('fullscreenchange', schedule);
  return paint;
}

const imagePrefix = 'data:image/webp;base64,';
function validPortrait(value) {
  if (typeof value !== 'string' || !value.startsWith(imagePrefix) || value.length > 175000) return false;
  const payload = value.slice(imagePrefix.length);
  return payload.length > 0 && payload.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/u.test(payload);
}

export function createDailyPortraits({call, el, button, enabled, metadata, defaultArt, onChange}) {
  const mounts = new WeakMap(),
    cache = new Map();
  let editor, session, brand, headerId;
  const keyOf = scope => (scope.kind === 'brand' ? 'brand' : 'role:' + scope.roleId);
  const revisionOf = scope =>
    (scope.kind === 'brand'
      ? metadata()?.brand
      : metadata()?.roles?.find(item => item.roleId === scope.roleId)?.revision) || null;
  const firstLetter = value => [...String(value || '').trim()][0] || '·';
  const artwork = roleId => defaultArt(metadata()?.seats?.find(seat => seat.id === roleId)?.key);

  function picture(src, cls) {
    const image = el('img', cls);
    image.alt = '';
    image.decoding = 'async';
    image.src = src;
    return image;
  }
  function read(scope, revision) {
    const key = keyOf(scope),
      old = cache.get(key);
    if (old?.revision === revision) return old.promise;
    const promise = call('portraits.read', {...scope, revision}).then(result =>
      result?.revision === revision && validPortrait(result.image) ? result.image : null
    );
    const entry = {revision, promise};
    cache.set(key, entry);
    void promise.catch(() => {
      if (cache.get(key) === entry) cache.delete(key);
    });
    return promise;
  }
  function paint(host) {
    const state = mounts.get(host);
    if (!state) return;
    const {scope} = state;
    const chosen = state.fallback && artwork(scope.roleId);
    if (state.fallback && state.art !== chosen) {
      state.art = chosen;
      const initial = el('span', '', firstLetter(state.name));
      state.fallback.replaceChildren(initial);
      if (chosen) {
        const image = picture(chosen, 'daily-portrait-default');
        image.hidden = true;
        void image.decode().then(
          () => {
            initial.hidden = true;
            image.hidden = false;
          },
          () => image.remove()
        );
        state.fallback.append(image);
      }
    }
    const revision = revisionOf(scope);
    if (state.revision === revision) return;
    state.revision = revision;
    state.image?.remove();
    state.image = null;
    host.removeAttribute('data-portrait-custom');
    if (!revision) return;
    const version = ++state.version;
    void read(scope, revision)
      .then(async source => {
        if (!source) return;
        const image = picture(source, 'daily-portrait-custom');
        await image.decode();
        if (state.version !== version || revisionOf(scope) !== revision) return;
        image.dataset.portraitImage = scope.kind;
        if (scope.kind === 'role') image.dataset.roleId = scope.roleId;
        state.image = image;
        host.dataset.portraitCustom = '';
        host.append(image);
      })
      .catch(() => {});
  }
  function mount(host, scope, fallback = null, name = '') {
    host.dataset.portraitMount = '';
    mounts.set(host, {scope, fallback, name, version: 0});
    paint(host);
    return host;
  }
  function face(roleId, name, cls = '') {
    const host = el('span', 'daily-portrait-face ' + cls),
      fallback = el('span', 'daily-portrait-fallback');
    host.setAttribute('aria-hidden', 'true');
    host.append(fallback);
    return mount(host, {kind: 'role', roleId}, fallback, name);
  }
  function trigger(roleId, name, cls = '') {
    const control = button(
      '换头像',
      () => open({kind: 'role', roleId}, name, control),
      'quiet daily-portrait-role ' + cls
    );
    control.dataset.portraitTrigger = 'role';
    control.dataset.roleId = roleId;
    control.setAttribute('aria-label', '为' + name + '换头像');
    control.setAttribute('aria-haspopup', 'dialog');
    return control;
  }
  function sync() {
    if (!enabled()) return;
    if (!brand) {
      const original = document.querySelector('.brand .brand-mark');
      if (original) {
        brand = button('⌂', () => open({kind: 'brand'}, '门牌', brand), 'brand-mark daily-brand');
        brand.dataset.portraitTrigger = 'brand';
        brand.setAttribute('aria-label', '换门牌');
        brand.setAttribute('aria-haspopup', 'dialog');
        brand.title = '换门牌（仅应用内）';
        mount(brand, {kind: 'brand'});
        original.replaceWith(brand);
      }
    }
    for (const key of cache.keys()) {
      const scope = key === 'brand' ? {kind: 'brand'} : {kind: 'role', roleId: key.slice(5)};
      if (cache.get(key).revision !== revisionOf(scope)) cache.delete(key);
    }
    for (const host of document.querySelectorAll('[data-portrait-mount]')) paint(host);
    if (session) paintControls(session);
  }
  function header(role) {
    if (!enabled()) return;
    const area = document.querySelector('.topbar > :first-child');
    if (!area) return;
    const id = role?.id || null;
    if (headerId === id) return;
    headerId = id;
    area.querySelector('.daily-topbar-portrait')?.remove();
    if (role) {
      const line = el('div', 'daily-topbar-portrait');
      line.append(face(role.id, role.name), trigger(role.id, role.name));
      area.append(line);
    }
  }
  function setupEditor() {
    if (editor) return editor;
    const dialog = el('dialog', 'daily-portrait-editor');
    dialog.dataset.portraitEditor = '';
    dialog.setAttribute('aria-labelledby', 'daily-portrait-title');
    const title = el('h2');
    title.id = 'daily-portrait-title';
    const hint = el('p', 'muted', '支持静态 PNG、JPG 和 WebP，大小不超过 8 MB。选择后可以预览，点保存才会生效。');
    const previews = el('div', 'daily-portrait-previews');
    const preview = (label, key) => {
      const col = el('div');
      const host = el('div', 'daily-portrait-preview');
      host.dataset.portraitPreview = key;
      col.append(el('p', 'muted', label), host);
      previews.append(col);
      return host;
    };
    const current = preview('当前图片', 'current'),
      pending = preview('待选图片', 'pending');
    const status = el('p', 'muted');
    status.dataset.portraitStatus = '';
    status.setAttribute('role', 'status');
    const error = el('p', 'error');
    error.dataset.portraitError = '';
    error.setAttribute('role', 'alert');
    const restore = button(
      '恢复默认',
      () =>
        void execute('正在恢复默认…', async state => {
          await discard(state);
          const result = await call('portraits.restore', {...state.scope, revision: state.revision});
          publish(state, result);
        }),
      'quiet'
    );
    restore.dataset.portraitRestore = '';
    const pick = button(
      '选择图片',
      () =>
        void execute('正在选择图片…', async state => {
          await discard(state);
          const result = await call('portraits.pick', state.scope);
          if (result.cancelled) return;
          if (typeof result.ticket !== 'string') throw Error('本次选图没有返回预览，请重新选择。');
          state.ticket = result.ticket;
          if (!validPortrait(result.image)) throw Error('预览暂不可用，请重新选择。');
          const image = picture(result.image, '');
          await image.decode();
          if (session === state) {
            state.ready = true;
            pending.replaceChildren(image);
          }
        })
    );
    pick.dataset.portraitPick = '';
    const cancel = button(
      '取消',
      () =>
        void execute('正在关闭…', async state => {
          try {
            await discard(state);
          } finally {
            close(state);
          }
        }),
      'quiet'
    );
    cancel.dataset.portraitCancel = '';
    const save = button(
      '保存',
      () =>
        void execute('正在保存…', async state => {
          if (!state.ready) return;
          const result = await call('portraits.save', {...state.scope, ticket: state.ticket});
          state.ticket = null;
          publish(state, result);
        }),
      'primary'
    );
    save.dataset.portraitSave = '';
    const actions = el('div', 'dialog-actions');
    actions.append(restore, pick, cancel, save);
    dialog.append(title, hint, previews, status, error, actions);
    dialog.oncancel = event => {
      event.preventDefault();
      if (!cancel.disabled) cancel.click();
    };
    dialog.onclose = () => {
      if (!session || dialog.open) return;
      const state = session;
      session = null;
      void discard(state).catch(() => {});
      state.opener?.isConnected && state.opener.focus({preventScroll: true});
    };
    document.body.append(dialog);
    editor = {dialog, title, current, pending, status, error, restore, pick, cancel, save};
    return editor;
  }
  function paintControls(state) {
    const readOnly = metadata()?.readOnly !== false;
    editor.pick.disabled = state.busy || readOnly;
    editor.restore.disabled = state.busy || readOnly || !state.revision;
    editor.save.disabled = state.busy || readOnly || !state.ready;
    editor.cancel.disabled = state.busy;
  }
  function open(scope, name, opener) {
    if (!enabled() || document.querySelector('dialog[open]')) return;
    const ui = setupEditor();
    const state = {scope, revision: revisionOf(scope), opener, ready: false, ticket: null, busy: false};
    session = state;
    ui.title.textContent = scope.kind === 'brand' ? '换门牌' : '换头像 · ' + name;
    const art = scope.kind === 'role' && artwork(scope.roleId);
    ui.current.replaceChildren(
      art ? picture(art, '') : el('span', '', scope.kind === 'brand' ? '⌂' : firstLetter(name))
    );
    ui.pending.replaceChildren(el('small', 'muted', '尚未选择'));
    ui.error.hidden = true;
    ui.error.textContent = '';
    ui.status.textContent = metadata()?.readOnly === false ? '' : '当前资料只供查看。';
    paintControls(state);
    ui.dialog.showModal();
    (ui.pick.disabled ? ui.cancel : ui.pick).focus();
    if (state.revision)
      void read(scope, state.revision)
        .then(async src => {
          if (!src || session !== state) return;
          const image = picture(src, '');
          await image.decode();
          if (session === state) ui.current.replaceChildren(image);
        })
        .catch(() => {});
  }
  function close(state) {
    if (session !== state) return;
    session = null;
    editor.dialog.close();
    if (state.opener.isConnected) state.opener.focus({preventScroll: true});
    else document.querySelector('#page-title')?.focus({preventScroll: true});
  }
  async function discard(state) {
    if (!state.ticket) return;
    const ticket = state.ticket;
    state.ticket = null;
    state.ready = false;
    editor.pending.replaceChildren(el('small', 'muted', '尚未选择'));
    await call('portraits.discard', {...state.scope, ticket});
  }
  async function execute(label, operation) {
    const state = session;
    if (!state || state.busy) return;
    state.busy = true;
    editor.status.textContent = label;
    editor.error.hidden = true;
    paintControls(state);
    try {
      await operation(state);
    } catch (error) {
      if (session === state) {
        editor.error.textContent = error.message;
        editor.error.hidden = false;
      }
    } finally {
      if (session === state) {
        state.busy = false;
        editor.status.textContent = metadata()?.readOnly === false ? '' : '当前资料只供查看。';
        paintControls(state);
        if (editor.pick.disabled) editor.cancel.focus();
        else (state.ready ? editor.save : editor.pick).focus();
      }
    }
  }
  function publish(state, result) {
    const revision = result?.revision || null,
      source = result?.image;
    if (revision && validPortrait(source)) cache.set(keyOf(state.scope), {revision, promise: Promise.resolve(source)});
    else cache.delete(keyOf(state.scope));
    onChange(state.scope, revision);
    sync();
    close(state);
  }
  return {face, trigger, mount, sync, header, dialogOpen: () => !!editor?.dialog.open};
}
