// Renderer additions for the accepted lamplight.3 baseline. The function bodies below
// are embedded verbatim into ui/app.js, where the existing renderer bindings are lexical.
function continuityScope(data, roleId, room) {
  const conversation = data.conversation;
  return conversation?.channel === 'desktop' && conversation.audience_verified === 1 &&
    conversation.role_id === roleId && conversation.room === room && (room === 'desktop' || room.startsWith('local:')) &&
    typeof conversation.id === 'string' && conversation.id
    ? {roleId, room, conversationId: conversation.id} : null;
}

function continuityDrafts() {
  const drafts = new Map();
  const keyFor = scope => JSON.stringify([scope.roleId, scope.room, scope.conversationId]);
  function init(scope, access) {
    const key = keyFor(scope);
    let state = drafts.get(key);
    if (!state) {
      state = {scope, text: '', revision: null, serial: 0, loaded: false, editable: null, dirty: false,
        failed: false, timer: null, tail: Promise.resolve(), pendingLoad: null, label: null};
      drafts.set(key, state);
    }
    // A redraw keeps newer local edits, while a close/reopen can change permissions.
    if ((!state.loaded || state.access !== access) && !state.pendingLoad) {
      const serial = state.serial;
      state.pendingLoad = call('private.draft.get', scope).then(result => {
        state.loaded = true;
        state.access = access;
        state.editable = result.editable;
        if (serial === state.serial && !state.dirty) {
          state.text = result.text;
          state.revision = result.revision;
        }
        state.failed = false;
        paint(state);
      }).catch(() => {
        state.failed = true;
        paint(state);
      }).finally(() => { state.pendingLoad = null; });
    }
    return state;
  }
  function paint(state, label = state.label) {
    if (!label) return;
    const mode = state.dirty || state.failed ? 'unsaved' : state.editable === false ? 'readonly' : state.revision ? 'saved' : '';
    label.dataset.continuityDraftState = mode;
    label.hidden = !mode || mode === 'readonly' && !state.text;
    label.textContent = mode === 'unsaved' ? '草稿未保存' : mode === 'saved' ? '草稿已保存在本机' : mode === 'readonly' ? '本机草稿 · 只读' : '';
  }
  function labelFor(state) {
    const label = el('small', 'continuity-draft-state');
    label.setAttribute('role', 'status');
    // A detached redraw should not steal status updates from the live composer.
    paint(state, label);
    return label;
  }
  function queue(state, text) {
    if (!state || state.editable === false) return;
    if (state.text === text && !state.failed) return;
    state.text = text;
    state.serial++;
    state.dirty = true;
    paint(state);
    clearTimeout(state.timer);
    state.timer = setTimeout(() => { void flush(state).catch(() => {}); }, 200);
  }
  function flush(state, expected) {
    clearTimeout(state.timer);
    state.timer = null;
    const save = state.tail.then(async () => {
      // A send only captures a revision for the exact text it is about to submit.
      if (expected !== undefined && state.text !== expected) return null;
      if (!state.dirty) return state.revision;
      const {text, serial} = state;
      try {
        if (text.length > 10000) throw Error('草稿最多 10000 个 UTF-16 代码单元。');
        const result = await call('private.draft.put', {...state.scope, text});
        if (!result.editable || result.text !== text || (text && !result.revision)) throw Error('草稿未保存');
        state.loaded = true;
        state.editable = true;
        state.revision = result.revision;
        if (serial === state.serial) state.dirty = false;
        state.failed = false;
        paint(state);
        return state.dirty && expected !== undefined ? null : result.revision;
      } catch (error) {
        state.failed = true;
        paint(state);
        throw error;
      }
    });
    state.tail = save.catch(() => {});
    return save;
  }
  function submitted(state) {
    if (!state) return;
    // The send transaction consumes its matching UUID. Clearing the composer must
    // never issue an independent deletion, even when delivery remains unconfirmed.
    state.text = '';
    state.revision = null;
    paint(state);
  }
  api.onDraftClose?.(async request => {
    const nonce = typeof request === 'object' ? request?.nonce : request;
    let ok = true;
    // Drain all dirty scopes, including edits made while an earlier put was pending.
    for (;;) {
      const dirty = [...drafts.values()].filter(state => state.dirty);
      if (!dirty.length) break;
      const saved = await Promise.allSettled(dirty.map(state => flush(state)));
      if (saved.some(result => result.status === 'rejected')) { ok = false; break; }
    }
    // Views can be switched away from a failed draft. Still give visible feedback.
    if (!ok) notify('草稿未保存', true);
    try { await call('private.draft.closeReady', {nonce, ok}); }
    catch { notify('草稿未保存', true); }
  });
  return {init, queue, flush, submitted, paint, labelFor, keyFor};
}

function continuityHistory() {
  let selectedHistory = null;
  const visible = rows => (rows || []).filter(m => m.source !== 'memory-proposal');
  function current(scope, context) {
    const key = JSON.stringify([scope.roleId, scope.room, scope.conversationId, context.selection]);
    if (selectedHistory?.key !== key) {
      selectedHistory = {key, rows: [], older: null, around: false, expanded: false, located: null,
        open: false, query: '', results: [], searchOlder: null, searchDone: '', searchError: '', searchSerial: 0,
        searchTimer: null, searching: false, repaint: null};
    }
    return selectedHistory;
  }
  function tail(state, page) {
    const rows = visible(page.messages);
    const first = rows.length && state.rows.findIndex(m => m.id === rows[0].id);
    if (state.expanded && first > 0) {
      state.rows = [...state.rows.slice(0, first), ...rows];
    } else {
      state.rows = rows;
      state.older = page.older;
      state.expanded = false;
    }
  }
  async function load(scope, state, data, context) {
    if (state.around) return;
    const fallback = visible(data.messages);
    const page = await call('private.history.page', scope).catch(() => ({messages: fallback,
      older: data.messages.length >= 60 ? fallback[0]?.id || null : null}));
    if (context.current() && !state.around) tail(state, page);
  }
  function controls({scope, state, context, content, box, messages, renderMessage, roleName}) {
    const bar = el('div', 'continuity-toolbar');
    const search = button('搜索原话', toggleSearch, 'quiet');
    const older = button('更早消息', loadOlder, 'quiet');
    const latest = button('回到最新', returnLatest, 'quiet');
    const status = el('small', 'continuity-history-status');
    const panel = el('div', 'continuity-search-panel');
    const searchLine = el('div', 'continuity-search-line');
    const query = el('input');
    const hint = el('small', 'continuity-search-hint');
    const results = el('div', 'continuity-results');
    const more = button('更多结果', () => void runSearch(state.searchOlder), 'quiet');
    search.dataset.continuitySearch = '';
    older.dataset.continuityOlder = '';
    latest.dataset.continuityLatest = '';
    query.dataset.continuityQuery = '';
    more.dataset.continuitySearchMore = '';
    panel.id = 'continuity-search-panel';
    search.setAttribute('aria-controls', panel.id);
    search.setAttribute('aria-keyshortcuts', 'Control+F');
    search.title = '搜索原话（Ctrl+F）';
    query.type = 'search';
    query.maxLength = 100;
    query.placeholder = '输入原话关键词';
    query.setAttribute('aria-label', '搜索原话');
    status.setAttribute('role', 'status');
    hint.setAttribute('role', 'status');
    results.setAttribute('aria-label', '原话搜索结果');
    query.value = state.query;
    searchLine.append(query, button('关闭', toggleSearch, 'quiet'));
    panel.append(searchLine, hint, results, more);
    bar.append(search, older, latest, status);
    box.append(bar, panel);
    const active = () => context.current() && content.isConnected;
    let busy = false;

    function messageWindow(rows) {
      const nodes = rows.map(renderMessage);
      if (!nodes.length) nodes.push(el('div', 'empty', '还没有可查看的聊天消息。'));
      messages.replaceChildren(...nodes);
      paintLocated(false);
    }
    function paintLocated(move) {
      messages.querySelector('.continuity-located')?.classList.remove('continuity-located');
      if (!state.located) return;
      const node = [...messages.children].find(m => m.dataset.continuityMessage === state.located);
      if (!node) return;
      node.classList.add('continuity-located');
      if (move) {
        const delta = node.getBoundingClientRect().top - messages.getBoundingClientRect().top;
        messages.scrollTop += delta - Math.max(12, (messages.clientHeight - node.offsetHeight) / 2);
        node.tabIndex = -1;
        node.focus({preventScroll:true});
      }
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
      hint.textContent = state.searchError || (state.searching ? '正在搜索…' : state.searchDone && !state.results.length ? '没有找到原话。' : '');
      const focused = document.activeElement?.dataset.continuityResult;
      const top = results.scrollTop;
      results.replaceChildren(...state.results.map(item => {
        const row = button('', () => void locate(item.id), 'continuity-result quiet');
        row.dataset.continuityResult = item.id;
        const date = new Date(item.created);
        row.append(el('small', '', (item.speaker === 'assistant' ? roleName : '你') +
          (Number.isNaN(date.getTime()) ? '' : ' · ' + date.toLocaleString('zh-CN'))),
        el('span', '', item.snippet));
        return row;
      }));
      results.scrollTop = top;
      if (focused) [...results.children].find(row => row.dataset.continuityResult === focused)?.focus({preventScroll:true});
    }
    function toggleSearch() {
      if (!active()) return;
      state.open = !state.open;
      paintSearch();
      if (state.open) query.focus({preventScroll:true});
      else search.focus({preventScroll:true});
    }
    async function runSearch(before = null) {
      clearTimeout(state.searchTimer);
      const text = state.query.trim();
      if (!active() || !text || (before && state.searching)) return;
      const serial = ++state.searchSerial;
      state.searching = true;
      state.searchError = '';
      paintSearch();
      try {
        const page = await call('private.history.search', {...scope, query: text, ...(before ? {before} : {})});
        if (selectedHistory !== state || serial !== state.searchSerial) return;
        const seen = new Set(before ? state.results.map(result => result.id) : []);
        state.results = [...(before ? state.results : []), ...page.results.filter(result => !seen.has(result.id))];
        state.searchOlder = page.older;
        state.searchDone = text;
      } catch {
        if (selectedHistory === state && serial === state.searchSerial) state.searchError = '搜索未完成，请重试。';
      } finally {
        if (selectedHistory === state && serial === state.searchSerial) {
          state.searching = false;
          state.repaint?.();
        }
      }
    }
    function readQuery(composing = false) {
      state.query = query.value;
      clearTimeout(state.searchTimer);
      state.searchSerial++;
      state.results = [];
      state.searchOlder = null;
      state.searchDone = '';
      state.searchError = '';
      state.searching = false;
      paintSearch();
      if (!composing && state.query.trim()) state.searchTimer = setTimeout(() => void runSearch(), 200);
    }
    query.oninput = event => readQuery(event.isComposing);
    query.oncompositionstart = () => clearTimeout(state.searchTimer);
    query.oncompositionend = () => readQuery();
    query.onkeydown = event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); void runSearch(); }
      if (event.key === 'Escape') { event.preventDefault(); toggleSearch(); }
    };
    async function request(action, args, apply, error) {
      if (!active() || busy) return;
      busy = true;
      status.textContent = '';
      paintActions();
      try {
        const page = await call(action, {...scope, ...args});
        if (active()) apply(page);
      } catch {
        if (active()) status.textContent = error;
      } finally {
        busy = false;
        paintActions();
      }
    }
    function loadOlder() {
      if (!state.older) return;
      void request('private.history.page', {before: state.older}, page => {
        const first = messages.firstElementChild;
        const top = first?.getBoundingClientRect().top;
        const seen = new Set(state.rows.map(m => m.id));
        const rows = visible(page.messages).filter(m => !seen.has(m.id));
        if (rows.length && first?.classList.contains('empty')) first.remove();
        const fragment = document.createDocumentFragment();
        fragment.append(...rows.map(renderMessage));
        messages.prepend(fragment);
        if (first?.isConnected) messages.scrollTop += first.getBoundingClientRect().top - top;
        state.rows = [...rows, ...state.rows];
        state.older = page.older;
        state.expanded = true;
        if (!state.older && document.activeElement === older) latest.focus({preventScroll:true});
      }, '更早消息读取失败，请重试。');
    }
    function locate(messageId) {
      if (!active() || busy) return;
      if (state.rows.some(m => m.id === messageId)) {
        state.located = messageId;
        paintActions();
        paintLocated(true);
        return;
      }
      void request('private.history.around', {messageId}, page => {
        const rows = visible(page.messages);
        if (!rows.some(m => m.id === messageId)) { status.textContent = '这条原话已不可查看。'; return; }
        state.rows = rows;
        state.older = page.older;
        state.around = true;
        state.expanded = false;
        state.located = messageId;
        messageWindow(rows);
        paintLocated(true);
      }, '原话定位失败，请重试。');
    }
    function returnLatest() {
      void request('private.history.page', {}, page => {
        state.around = state.expanded = false;
        state.located = null;
        tail(state, page);
        messageWindow(state.rows);
        messages.scrollTop = messages.scrollHeight;
        messages.focus({preventScroll:true});
      }, '最新消息读取失败，请重试。');
    }
    content.continuityMounted = (oldFocus, oldPage) => {
      state.repaint = paintSearch;
      if (oldPage?.continuityHistory === state && oldFocus?.matches('[data-continuity-query]') && state.open) {
        query.focus({preventScroll:true});
        // Search inputs preserve their cursor when Chromium exposes a selection.
        try { query.setSelectionRange(oldFocus.selectionStart, oldFocus.selectionEnd); } catch {}
      } else if (oldPage?.continuityHistory === state && oldFocus?.matches('[data-continuity-message].continuity-located')) {
        const node = messages.querySelector('.continuity-located');
        if (node) { node.tabIndex = -1; node.focus({preventScroll:true}); }
      }
      // A redraw can replace the query control before its debounce fires.
      clearTimeout(state.searchTimer);
      if (state.open && state.query.trim() && !state.searchDone && !state.searching && !state.searchError) {
        state.searchTimer = setTimeout(() => void runSearch(), 200);
      }
    };
    content.continuityOpenSearch = () => {
      if (!state.open) toggleSearch();
      else query.focus({preventScroll:true});
    };
    messageWindow(state.rows);
    paintActions();
    paintSearch();
  }
  return {current, load, controls};
}

const renderer = [continuityScope, continuityDrafts, continuityHistory].map(fn => fn.toString()).join('\n\n');

export function applyContinuityUI(source) {
  const replace = (anchor, replacement) => {
    const start = source.indexOf(anchor);
    if (start < 0 || source.indexOf(anchor, start + anchor.length) !== -1) {
      throw new Error(`私聊接续 UI 锚点缺失或重复：${anchor.slice(0, 115)}`);
    }
    source = source.slice(0, start) + replacement + source.slice(start + anchor.length);
  };
  const append = (anchor, extra) => replace(anchor, anchor + extra);
  append('  const dailyChatRecovery=new Map();', '\n' + renderer + `
  const draftContinuity=continuityDrafts(), historyContinuity=continuityHistory();
  document.addEventListener('keydown',event=>{
    if(view!=='chat'||event.defaultPrevented||event.isComposing||event.keyCode===229||
       !event.ctrlKey||event.altKey||event.shiftKey||event.metaKey||event.key.toLowerCase()!=='f'||
       document.querySelector('dialog[open]'))return;
    const page=$('#content').firstElementChild;
    if(page?.dataset.chatScope!==JSON.stringify([selected,room])||!page.continuityOpenSearch||dailyChatInput(page.dataset.chatScope)?.dailyComposing)return;
    event.preventDefault();
    page.continuityOpenSearch();
  });`);
  append('    chatDrafts.set(scope,attempt.value);', '\n    draftContinuity.queue(attempt.continuityDraft,attempt.value);');
  replace('    const old=document.activeElement,oldInput=dailyChatInput(scope);',
    '    const old=document.activeElement,oldInput=dailyChatInput(scope),oldPage=host.firstElementChild;');
  replace('    if(log)log.scrollTop=reading&&!reading.bottom?reading.top:log.scrollHeight;', `    if(log)log.scrollTop=reading&&(!reading.bottom||content.continuityHistory?.around||content.continuityHistory?.located)?reading.top:log.scrollHeight;
    content.continuityMounted?.(old,oldPage);
    if(content.continuityDraft){
      const state=content.continuityDraft;
      state.label=content.querySelector('[data-continuity-draft-state]');
      draftContinuity.paint(state);
    }`);
  // Keep the story action and its original in-memory draft behavior, and persist its prefill.
  append('async function drawStoryCard(box,r,context,draftKey){'.slice(0, -1), '');
  replace('async function drawStoryCard(box,r,context,draftKey){', 'async function drawStoryCard(box,r,context,draftKey,draftState){');
  replace("    if(!chatDrafts.get(draftKey))chatDrafts.set(draftKey,'我们一起构思一段短故事吧。你想怎么写？也可以暂缓或换个想法。');", `    if(!chatDrafts.get(draftKey)){
      const prefill='我们一起构思一段短故事吧。你想怎么写？也可以暂缓或换个想法。';
      chatDrafts.set(draftKey,prefill);
      draftContinuity.queue(draftState,prefill);
    }`);
  append("decisionSummaries:activeRoom==='desktop'});if(!context.current())return;addConversationSelector(bar,data,activeRoom);", `
  const privateScope=continuityScope(data,r.id,activeRoom);
  const draftAccess=JSON.stringify([data.conversation?.state,!!snapshot.recovery?.isolated,!!snapshot.offline?.profile,!!snapshot.offline?.active]);
  const draftState=privateScope?draftContinuity.init(privateScope,draftAccess):null;
  const historyState=privateScope?historyContinuity.current(privateScope,context):null;
  if(privateScope){
    content.continuityDraft=draftState;
    content.continuityHistory=historyState;
    await Promise.all([draftState.pendingLoad,historyContinuity.load(privateScope,historyState,data,context)]);
    if(!context.current())return;
    if(draftState.loaded||draftState.dirty)chatDrafts.set(draftKey,draftState.text);
  }`);
  replace('  await drawStoryCard(box,r,context,draftKey);if(!context.current())return;',
    '  await drawStoryCard(box,r,context,draftKey,draftState);if(!context.current())return;');
  replace("  for(const m of data.messages){\n    if(m.source==='memory-proposal')continue;\n    const node=el('article','message '+(m.speaker==='assistant'?'assistant':'user'));", `  const renderMessage=m=>{
    const node=el('article','message '+(m.speaker==='assistant'?'assistant':'user'));
    if(privateScope)node.dataset.continuityMessage=m.id;`);
  replace('    messages.append(node);\n  }\n  box.append(messages);', `    return node;
  };
  if(privateScope)historyContinuity.controls({scope:privateScope,state:historyState,context,content,box,messages,renderMessage,roleName:r.name});
  else for(const m of data.messages)if(m.source!=='memory-proposal')messages.append(renderMessage(m));
  box.append(messages);`);
  replace("  if((data.conversation?.channel==='desktop'||activeRoom==='desktop')&&data.conversation?.state!=='closed'", "  if(draftState?.editable!==false&&(data.conversation?.channel==='desktop'||activeRoom==='desktop')&&data.conversation?.state!=='closed'");
  append("    input.dataset.dailyChatInput='';", '\n    if(draftState)input.maxLength=10000;');
  replace('input.oninput=()=>{chatDrafts.set(draftKey,input.value);paintMemoryChoice();};',
    'input.oninput=()=>{chatDrafts.set(draftKey,input.value);draftContinuity.queue(draftState,input.value);paintMemoryChoice();};');
  replace('    const live=()=>dailyChatInput(draftKey);', `    const live=()=>{
      const node=dailyChatInput(draftKey);
      return !draftState||node?.closest('.page-content')?.continuityDraft===draftState?node:null;
    };`);
  replace('const attempt={value,images,memoryCandidate,known:null,status:', 'const attempt={value,images,memoryCandidate,continuityDraft:draftState,known:null,status:');
  const deliveryHistory = `            const history=await call('history',scopeArgs);
            if(dailyChatRecovery.get(draftKey)!==attempt)return;`;
  replace(deliveryHistory, `            const history=await call('history',scopeArgs);
            if(dailyChatRecovery.get(draftKey)!==attempt||
              (privateScope&&history.conversation?.id!==privateScope.conversationId))return;`);
  replace(`          const history=await call('history',scopeArgs);
          attempt.status=dailyCheckDelivery(attempt,history.messages);`, `          const history=await call('history',scopeArgs);
          if(!privateScope||history.conversation?.id===privateScope.conversationId)attempt.status=dailyCheckDelivery(attempt,history.messages);`);
  append("        const baseline=await call('history',scopeArgs);", `
        if(privateScope&&baseline.conversation?.id!==privateScope.conversationId)return;`);
  const guard = `        if(live()!==input||input.dailyComposing||input.value!==value||(memoryChoices.get(draftKey)||false)!==memoryCandidate||
          roleImages(draftKey).slice(0,3).map(image=>image.id).join()!==images.map(image=>image.id).join())return;`;
  replace(guard, `        const unchanged=()=>live()===input&&!input.dailyComposing&&input.value===value&&
          (memoryChoices.get(draftKey)||false)===memoryCandidate&&
          roleImages(draftKey).slice(0,3).map(image=>image.id).join()===images.map(image=>image.id).join();
        if(!unchanged())return;
        let draftRevision=null;
        if(draftState){
          try{
            draftContinuity.queue(draftState,value);
            draftRevision=await draftContinuity.flush(draftState,value);
            if(!unchanged()||draftState.text!==value||draftState.dirty)return;
          }catch{
            if(live())notify('草稿未保存',true);
            return;
          }
        }`);
  append('        chatDrafts.delete(draftKey);', '\n        draftContinuity.submitted(draftState);');
  replace("        await call('chat.send',{...scopeArgs,content:value,attachments:images.map(image=>image.id),memoryCandidate});", `        await call('chat.send',{...scopeArgs,content:value,attachments:images.map(image=>image.id),memoryCandidate,
          ...(draftRevision?{draftRevision,draftConversationId:privateScope.conversationId}:{})});`);
  replace('    composer.append(input,imageLabel,bottom,recovery);box.append(composer);', `    composer.append(input,imageLabel,bottom);
    if(draftState)composer.append(draftContinuity.labelFor(draftState));
    composer.append(recovery);box.append(composer);`);
  append("?'当前会话不能生成回复，仍可查看已有聊天。':'这里展示QQ会话记录。自动回复的开启与停止请到“Snow 接入”管理。'));", `
  if(draftState&&!box.querySelector('.composer')){
    const label=draftContinuity.labelFor(draftState);
    box.append(label);
    if(draftState.text){
      const preview=el('p','continuity-draft-preview',draftState.text);
      preview.dataset.continuityDraftPreview='';
      box.append(preview);
    }
  }`);
  return source;
}
