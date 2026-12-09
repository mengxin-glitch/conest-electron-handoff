import {dailyPrivateScope} from '../daily-convergence.js';

export function createChatView(appCtx) {
  const {
    $,
    addConversationSelector,
    button,
    call,
    chatDrafts,
    choose,
    coreEdition,
    dailyChatComposing,
    dailyChatGuard,
    dailyDraftAccess,
    dailyDrafts,
    dailyHistory,
    dailyPortraits,
    draw,
    editMemory,
    el,
    friendExternalNotice,
    friendLocalNotice,
    imageDrafts,
    isCoreEdition,
    isDailyConvergence,
    isFriend,
    isFriendDemo,
    isReview,
    isStandalone,
    markReview,
    matchesHomeDraft,
    memoryChoices,
    notify,
    openEditor,
    originalTrial,
    refresh,
    reviewArchive,
    reviewModelButton,
    reviewWritable,
    role,
    roleImages,
    safe,
    sceneControls,
    sectionHead,
    selectRole,
    sendingRoles,
    showMemorySource,
    state: appState,
    storyChoice,
    storyExpanded,
  } = appCtx;

  async function showStoryDraft(roleId, work, taskId, context) {
    const draft = await call('story.draft', {roleId, storyId: work.id, taskId});
    if (!context.current()) return;
    const dialog = el('dialog', 'story-draft-dialog'),
      heading = el('div', 'dialog-head'),
      close = button('关闭稿件', () => dialog.close(), 'quiet');
    heading.append(el('h2', '', draft.title + ' · 第' + draft.number + '稿'), close);
    dialog.append(
      heading,
      el(
        'p',
        'muted',
        draft.usable
          ? '实际保存的虚构作品 · ' + new Date(draft.created).toLocaleString('zh-CN')
          : '原稿保留供你核对；依据已变化，当前不用于自动接续。'
      ),
      el('p', 'story-draft-body', draft.body)
    );
    markReview(dialog, 'work-draft');
    dialog.setAttribute('aria-label', '已保存的故事稿件');
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }

  async function drawWorks(content, context) {
    const r = role();
    if (!r) {
      content.append(el('p', 'empty', '还没有伙伴和作品。'));
      return;
    }
    selectRole(content);
    sectionHead(content, r.name + '的共创作品');
    content.append(
      el(
        'p',
        'muted',
        reviewArchive()
          ? '查阅恢复副本中实际保存的故事稿件。'
          : '在原私聊中一起写故事，保存的稿件在这里可以重开和查阅。'
      )
    );
    const panel = markReview(el('section', 'review-works'), 'works');
    content.append(panel);
    await drawStoryCard(panel, r, context, JSON.stringify([r.id, 'desktop']), {works: true});
    if (context.current() && !panel.hasChildNodes()) panel.append(el('p', 'empty', '这位伙伴还没有保存共创记录。'));
  }

  function storyPreferences(r, w) {
    openEditor(
      '和' + r.name + '的共创设置',
      box => {
        const label = el('label', 'check'),
          memory = el('input');
        memory.type = 'checkbox';
        memory.checked = w.allowMemory;
        label.append(memory, document.createTextNode('允许她选择记住真实共创进展'));
        box.append(
          label,
          el(
            'p',
            'muted',
            '只记下实际表达的选择和已经保存的稿件进展。故事情节仍是虚构。关闭后不再新增这类记忆，已有记忆可在书架更正或撤回。'
          )
        );
        return {memory};
      },
      f =>
        call('story.control', {roleId: r.id, storyId: w.id, expectedVersion: w.version, allowMemory: f.memory.checked})
    );
  }

  function appendStoryDraftPicker(actions, r, w, data, context) {
    if (!data.drafts.length) return;
    const versions = el('select');
    versions.setAttribute('aria-label', '已保存的稿件版本');
    for (const draft of data.drafts) {
      const option = el('option', '', '第' + draft.number + '稿 · ' + draft.title);
      option.value = draft.taskId;
      versions.append(option);
    }
    markReview(versions, 'work-version');
    actions.append(
      versions,
      markReview(
        button('查看稿件', () => safe(() => showStoryDraft(r.id, w, versions.value, context), context.current)),
        'work-read'
      )
    );
    let cursor = data.draftCursor;
    if (!cursor) return;
    const earlier = button(
      '更早稿件',
      () =>
        safe(async () => {
          earlier.disabled = true;
          try {
            const page = await call('story.view', {roleId: r.id, beforeDraft: cursor});
            if (!context.current()) return;
            if (page.work?.id !== w.id) throw Error('当前故事已变化，请重新打开稿件。');
            for (const draft of page.drafts) {
              const option = el('option', '', '第' + draft.number + '稿 · ' + draft.title);
              option.value = draft.taskId;
              versions.append(option);
            }
            cursor = page.draftCursor;
            if (!cursor) earlier.remove();
          } finally {
            earlier.disabled = false;
          }
        }, context.current),
      'quiet'
    );
    actions.append(earlier);
  }

  function appendStoryWorkDetails(body, actions, {r, w, data, browseOnly, works, context, openChat, start}) {
    if (!browseOnly) {
      body.append(
        el('p', 'story-choice', '她的选择：' + (w.lastTurnId ? storyChoice[w.lastChoice] : '还在等你们商量'))
      );
      if (w.lastReason) body.append(el('p', 'story-reason', '她表达的理由：' + w.lastReason));
      body.append(
        el(
          'p',
          'story-owner-state',
          appState.snapshot.integration?.archive
            ? '原稿保留供查阅。'
            : w.systemHold
              ? '程序已保留旧记录，暂不继续这段创作。'
              : w.userPaused
                ? '你的控制：已暂停创作，仍可正常聊天。'
                : '你的控制：收到你的来信时，可以继续共创。'
        )
      );
      const execution = {
        queued: '正在等待回复',
        running: '正在生成，尚未保存新稿',
        completed: '本轮处理完成',
        cancelled: '本轮已停止，已有稿件保留',
        failed: '本轮未完成，未增加稿件',
        expired: '本轮已超时，未增加稿件',
        unknown: '本轮结果待核对，未增加稿件',
      };
      body.append(
        el(
          'p',
          'story-save-state',
          '实际保存：' +
            w.draftCount +
            ' 稿' +
            (data.execution ? ' · ' + (execution[data.execution.state] || '请核对本轮状态') : '')
        )
      );
      if (data.execution?.failure) {
        const failure = el('div', 'story-failure');
        failure.setAttribute('role', 'status');
        failure.append(
          el('p', 'error', '本次未保存的原因：' + data.execution.failure.message),
          el('p', 'muted', '原稿与角色已有选择保持不变。程序不会自动重试；再次手动发送会发起新的模型请求。')
        );
        body.append(failure);
      }
      if (w.plan) {
        const list = el('ol', 'story-plan');
        for (const step of w.plan.steps) list.append(el('li', '', step));
        body.append(list);
      }
      if (data.reason && !w.userPaused && !appState.snapshot.integration?.archive)
        body.append(el('p', 'error', data.reason));
      if (!w.systemHold && !reviewArchive() && (!originalTrial() || originalTrial().storyId === w.id))
        actions.append(
          button(
            w.userPaused ? '恢复共创回应' : '先暂停创作',
            () =>
              safe(async () => {
                await call('story.control', {
                  roleId: r.id,
                  storyId: w.id,
                  expectedVersion: w.version,
                  userPaused: !w.userPaused,
                });
                await refresh(context.current());
              }, context.current),
            'quiet'
          )
        );
      if (!appState.snapshot.integration?.archive && !originalTrial())
        actions.append(button('共创设置', () => storyPreferences(r, w), 'quiet'));
    }
    if (works)
      actions.append(markReview(button(reviewArchive() ? '查看这段对话' : '回原私聊', openChat, 'quiet'), 'work-chat'));
    appendStoryDraftPicker(actions, r, w, data, context);
    if (!browseOnly && !appState.snapshot.integration?.archive && !originalTrial())
      actions.append(
        button(
          '另起一段故事',
          () =>
            openEditor(
              '另起一段故事',
              node => {
                node.append(
                  el('p', '', '当前计划与旧稿继续保留。新故事从这位伙伴原来的私人对话开始；真实进展记忆默认关闭。')
                );
                return {};
              },
              start,
              '开始新故事'
            ),
          'quiet'
        )
      );
    body.append(actions);
    if (!browseOnly && !originalTrial())
      body.append(
        el(
          'p',
          'muted',
          '进展记忆：' + (w.allowMemory ? '允许她自行选择保留真实进展' : '本段未开启；可在共创设置中允许')
        )
      );
  }

  async function drawStoryCard(box, r, context, draftKey, {works = false, draftState = null} = {}) {
    if (!works && context.room !== 'desktop') return;
    const intent =
      !works && appState.homeStoryIntent?.roleId === r.id && appState.homeStoryIntent.selection === context.selection
        ? appState.homeStoryIntent
        : null;
    let data;
    try {
      data = await call('story.view', {roleId: r.id, ...(intent?.token ? {resumeToken: intent.token} : {})});
    } catch (e) {
      if (context.current()) {
        if (intent) appState.homeStoryIntent = null;
        box.append(el('p', 'wide-note', '共创记录暂不可用：' + e.message));
      }
      return;
    }
    if (!context.current()) return;
    const w = data.work,
      card = el('details', 'story-card'),
      summary = el('summary');
    const browseOnly = works && isFriend();
    if (intent) {
      appState.homeStoryIntent = null;
      const valid = intent.token ? data.resumeValid : matchesHomeDraft(w, intent.draft);
      if (valid) {
        storyExpanded.set(draftKey, true);
        card.dataset.homeResumed = 'true';
      } else notify('上次的共创停点已变化，请在这里核对当前记录。');
    }
    card.open = works || storyExpanded.get(draftKey) || false;
    markReview(card, 'work-card');
    card.dataset.storyActive = String(!!w && !w.userPaused && !w.systemHold);
    if (w?.draftCount > 0) card.dataset.hasSavedDraft = 'true';
    summary.append(
      el('strong', '', w?.plan?.title || '一起写一个短故事'),
      el('span', 'muted', w ? (w.draftCount ? '已保存 ' + w.draftCount + ' 稿' : '还没有保存稿件') : '从这段对话开始')
    );
    card.append(summary);
    if (!works)
      card.ontoggle = () => {
        if (card.isConnected && context.current()) storyExpanded.set(draftKey, card.open);
      };
    if (data.execution?.failure) summary.append(el('span', 'error story-summary-failure', '本次回复未保存'));
    const body = el('div', 'story-card-body'),
      actions = el('div', 'story-actions');
    const openChat = () => {
      choose(r.id);
      appState.view = 'chat';
      storyExpanded.set(draftKey, true);
      draw();
    };
    const start = async () => {
      await call('story.start', {
        roleId: r.id,
        expectedStoryId: w?.id || null,
        expectedVersion: w?.version || 0,
        allowMemory: false,
      });
      const prefill = '我们一起构思一段短故事吧。你想怎么写？也可以暂缓或换个想法。';
      if (isDailyConvergence()) {
        let draft = draftState;
        if (!draft && works) {
          const history = await call('history', {roleId: r.id, room: 'desktop'});
          const scope = dailyPrivateScope(history.conversation, r.id, 'desktop');
          if (scope) draft = await dailyDrafts.load(scope, dailyDraftAccess(history));
        }
        if (draft && !draft.text && context.current()) dailyDrafts.queue(draft, prefill);
      } else if (!chatDrafts.get(draftKey)) chatDrafts.set(draftKey, prefill);
      storyExpanded.set(draftKey, true);
      if (works && context.current()) openChat();
      await refresh(context.current());
    };
    if (!w && appState.snapshot.integration?.archive) return;
    if (!w && browseOnly) {
      box.append(
        el('p', 'empty', '还没有保存的稿件。写作从和' + r.name + '的原私聊开始。'),
        markReview(button('去原私聊', openChat, 'quiet'), 'work-chat')
      );
      return;
    }
    if (!w && originalTrial()) return;
    if (!w) {
      body.append(
        el('p', '', '和她商量一个小计划。真正写出的稿件会保存在这里，重开后还能接着聊。'),
        el('p', 'muted', '点击开始只准备创作空间和一段可编辑的开场白；发出消息后才使用她的模型。'),
        markReview(
          button('开始共创', () => safe(start, context.current), 'primary'),
          'work-start'
        )
      );
    } else {
      appendStoryWorkDetails(body, actions, {r, w, data, browseOnly, works, context, openChat, start});
    }
    if (!browseOnly && !data.modelReady && !appState.snapshot.integration?.archive)
      body.append(el('p', 'muted', '她的模型尚未配置。可以先准备空间；配置后才能真实讨论和写稿。'));
    card.append(body);
    box.append(card);
  }

  function decisionDate(at) {
    return Number.isFinite(at) ? new Date(at).toLocaleString('zh-CN', {hour12: false}) : null;
  }

  async function showCandidateOriginal(r, id, context) {
    const source = await call('memory.candidate.source', {roleId: r.id, room: context.room, id});
    if (context.current())
      await showMemorySource(r, {room: context.room}, source.id, context, source, {readOnly: true});
  }

  function candidateOriginalButton(r, id, context, label = '核对原话') {
    return button(label, () => safe(() => showCandidateOriginal(r, id, context), context.current), 'quiet');
  }

  function memoryCandidateCard(p, r, context, memories) {
    const card = el('section', 'memory-candidate');
    card.dataset.candidateId = p.id;
    card.dataset.candidateStatus = p.status;
    const roleChoice = p.quoteKind === 'role-choice';
    if (p.status === 'accepted' || p.status === 'rejected') {
      const accepted = p.status === 'accepted',
        date = decisionDate(p.decidedAt);
      card.append(
        el('strong', '', accepted ? '你已采纳' : '你已拒绝'),
        el('small', 'muted', date ? '决定时间 ' + date : '决定时间目前无法核对')
      );
      if (accepted) {
        const memory = memories.get(p.memoryId);
        const state =
          memory?.status === 'retracted'
            ? '已撤回'
            : !memory
              ? '无法核对'
              : [memory.version > 1 ? '已更正' : null, memory.usable ? '可引用' : '暂不可引用']
                  .filter(Boolean)
                  .join(' · ');
        card.append(el('small', 'muted', '当前记忆 · ' + state));
      } else card.append(el('small', 'muted', '没有据此保存记忆'));
      if (roleChoice) card.append(el('small', 'muted', r.name + '公开说出并提议保留的选择'));
      if (p.originalAvailable)
        card.append(candidateOriginalButton(r, p.id, context, roleChoice ? '核对完整回复' : '核对原话'));
      else card.append(el('small', 'muted', '原话目前无法核对'));
      return card;
    }
    if (p.status !== 'pending') {
      const label = p.status === 'processing' ? '她正在回应，本轮可选择是否提议记忆。' : '本轮记忆提议没有形成。';
      card.append(el('small', 'muted', p.notice || label));
      return card;
    }
    card.append(
      el('strong', '', r.name + (roleChoice ? '想记住自己这次的选择' : '想记住这句话')),
      el('small', 'muted', '仅这位伙伴的私人范围 · 你确认后才保存'),
      el('p', '', (roleChoice ? r.name + '的完整公开回复：' : '你的原话：') + p.content),
      el('p', 'muted', '她想记住的理由：' + p.reason)
    );
    if (p.notice) card.append(el('p', 'wide-note', p.notice));
    if (reviewArchive()) return card;
    const actions = el('div', 'actions');
    for (const [decision, label] of [
      ['accepted', '采纳这条记忆'],
      ['rejected', '不保存这条'],
    ]) {
      const b = button(
        label,
        () =>
          safe(async () => {
            for (const c of actions.querySelectorAll('button')) c.disabled = true;
            try {
              await call('memory.candidate.review', {
                roleId: r.id,
                room: context.room,
                id: p.id,
                expectedVersion: p.version,
                reviewHash: p.reviewHash,
                decision,
              });
              await refresh(context.current());
            } catch (e) {
              if (context.current()) await refresh();
              throw e;
            }
          }, context.current),
        decision === 'accepted' ? 'primary' : 'quiet'
      );
      b.disabled = decision === 'accepted' && !p.usable;
      actions.append(b);
    }
    actions.append(
      button(
        roleChoice ? '核对完整回复' : '核对原话',
        () => safe(() => showMemorySource(r, {room: context.room}, p.sourceId, context), context.current),
        'quiet'
      )
    );
    card.append(actions);
    return card;
  }

  function decisionTurnCard(summary, r, context) {
    if (summary.status !== 'provided') return el('small', 'muted', '本轮记忆决定回执目前无法核对');
    const card = el('details', 'memory-decision-turn');
    card.append(el('summary', '', '随本轮请求提供的决定 · ' + summary.items.length + ' 条'));
    for (const item of summary.items) {
      const line = el('div', 'memory-decision-line'),
        date = decisionDate(item.at);
      line.append(
        el('span', '', (item.decision === 'accepted' ? '你已采纳' : '你已拒绝') + (date ? ' · ' + date : ''))
      );
      if (item.originalAvailable) line.append(candidateOriginalButton(r, item.proposalId, context));
      else line.append(el('small', 'muted', '原话目前无法核对'));
      card.append(line);
    }
    return card;
  }

  const recallModes = {classic: '原版召回', hybrid: '混合召回'};

  const recallEngines = {concept: '概念匹配', embedding: '向量嵌入'};

  const recallDecisions = {matched: '已匹配', clarify: '需要澄清', background: '仅供背景'};

  const recallReasons = {
    matched: '找到相关材料。',
    'no-match': '没有找到与来信相关的记忆。',
    'unknown-detail': '现有材料里没有找到所问细节。',
    ambiguous: '有多个可能的指代，需要你确认。',
    recent: '带入近期记录作为背景。',
    'scoped-history': '带入当前会话范围内的历史。',
  };

  const recallMethods = {
    text: '文字匹配',
    concept: '概念匹配',
    embedding: '向量匹配',
    background: '背景材料',
    time: '时间线索',
  };

  const recallStates = {current: '当前可核对', superseded: '已更正', withdrawn: '已撤回', unavailable: '暂不可核对'};

  let recallModeWrite = null;

  function recallChatEnabled(context) {
    return (
      appState.snapshot.integration?.recallLab === true &&
      !appState.snapshot.integration.archive &&
      context.view === 'chat' &&
      context.room === 'desktop'
    );
  }

  function recallModeControl(context) {
    const control = el('div', 'recall-control'),
      label = el('label', '', '记忆召回'),
      select = el('select'),
      placeholder = el('option', '', '正在读取…');
    const hint = el('small', 'recall-hint');
    hint.id = 'recall-mode-hint';
    hint.setAttribute('role', 'status');
    select.dataset.recallMode = '';
    select.setAttribute('aria-describedby', hint.id);
    select.disabled = true;
    placeholder.value = '';
    placeholder.disabled = true;
    placeholder.hidden = true;
    select.append(placeholder);
    for (const [value, name] of Object.entries(recallModes)) {
      const option = el('option', '', name);
      option.value = value;
      select.append(option);
    }
    select.value = '';
    label.append(select);
    control.append(label, hint);
    const current = () => context.current() && recallChatEnabled(context);
    let confirmed = null;
    const paint = (notice = '') => {
      select.value = confirmed?.mode || '';
      select.disabled = !confirmed;
      if (confirmed) select.dataset.recallEngine = confirmed.engine;
      const engine = confirmed?.mode === 'hybrid' && recallEngines[confirmed.engine];
      hint.textContent =
        (notice ? notice + ' ' : '') + '只影响切换成功后开始的回合。' + (engine ? ' 混合引擎：' + engine + '。' : '');
    };
    const read = async () => {
      try {
        // If a previous view was still saving this profile setting, read the settled mode.
        await recallModeWrite?.catch(() => {});
        if (!current()) return;
        const result = await call('recall.mode', {});
        if (!current()) return;
        if (!Object.hasOwn(recallModes, result?.mode)) throw Error('召回模式未就绪');
        confirmed = result;
        paint();
      } catch {
        if (current()) {
          placeholder.textContent = '暂不可用';
          hint.textContent = '召回模式暂不可用，重新打开私聊可重试。';
        }
      }
    };
    select.onchange = async () => {
      const mode = select.value;
      if (!current() || !confirmed || !Object.hasOwn(recallModes, mode) || mode === confirmed.mode) return;
      select.disabled = true;
      hint.textContent = '正在切换召回模式…';
      const write = call('recall.mode', {mode});
      recallModeWrite = write;
      try {
        const result = await write;
        if (!current()) return;
        if (!Object.hasOwn(recallModes, result?.mode)) throw Error('召回模式未就绪');
        confirmed = result;
        paint();
      } catch {
        if (current()) paint('切换未完成，请重试。');
      } finally {
        if (recallModeWrite === write) recallModeWrite = null;
      }
    };
    void read();
    return control;
  }

  function recallDisclosure(label, panel, available, load) {
    let sequence = 0;
    const trigger = button(
      label,
      async () => {
        if (!panel.isConnected || !available()) return;
        const request = ++sequence,
          open = panel.hidden;
        if (!open && panel.contains(document.activeElement)) trigger.focus({preventScroll: true});
        panel.hidden = !open;
        panel.replaceChildren();
        trigger.setAttribute('aria-expanded', String(open));
        if (open) await load(() => request === sequence && !panel.hidden && panel.isConnected && available());
      },
      'quiet recall-toggle'
    );
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', panel.id);
    return trigger;
  }

  const recallVersion = version => '版本 ' + (version ?? '—');

  const recallState = state => (Object.hasOwn(recallStates, state) ? state : 'unavailable');

  function recallStatus(panel, text) {
    const status = el('div', 'recall-meta', text);
    status.setAttribute('role', 'status');
    panel.append(status);
    return status;
  }

  function retireRecallItem(row, version, state) {
    const hadFocus = row.contains(document.activeElement);
    row.dataset.recallState = state;
    row.replaceChildren(el('div', 'recall-meta', recallVersion(version) + ' · ' + recallStates[state]));
    if (hadFocus) {
      row.tabIndex = -1;
      row.focus({preventScroll: true});
    }
  }

  function recallItemRow(item, turn, current, key) {
    const row = el('li', 'recall-item'),
      state = recallState(item.state);
    row.dataset.recallItem = '';
    if (state !== 'current') {
      retireRecallItem(row, item.version, state);
      return row;
    }
    row.dataset.recallState = state;
    row.append(
      el('strong', '', item.label || '带入材料'),
      el(
        'div',
        'recall-meta',
        [recallVersion(item.version), recallMethods[item.method], recallStates[state]].filter(Boolean).join(' · ')
      )
    );
    if (typeof item.content === 'string' && item.content.trim()) row.append(el('div', 'recall-material', item.content));
    const sources = (Array.isArray(item.sources) ? item.sources : []).filter(
      source => source && typeof source.id === 'string' && source.id
    );
    if (!sources.length) row.append(el('div', 'recall-meta', '没有可核对的来源原文。'));
    sources.forEach((reference, index) => {
      const source = el('div', 'recall-source'),
        output = el('div', 'recall-source-output');
      output.id = key + '-source-' + index;
      const trigger = recallDisclosure(
        '核对来源' + (sources.length > 1 ? ' ' + (index + 1) : '') + ' · ' + recallVersion(reference.version),
        output,
        current,
        async live => {
          const status = recallStatus(output, '正在核对来源…');
          let result;
          try {
            result = await call('recall.source', {...turn, sourceId: reference.id});
          } catch {
            if (live()) status.textContent = '来源暂不可核对，收起后可重试。';
            return;
          }
          if (!live()) return;
          let latest = recallState(result?.state);
          if (latest === 'current' && result.version !== reference.version)
            latest = result.version == null ? 'unavailable' : 'superseded';
          if (latest !== 'current') {
            retireRecallItem(row, item.version, latest);
            return;
          }
          if (typeof result.body !== 'string' || !result.body.trim()) {
            status.textContent = '这份来源没有可显示的原文。';
            return;
          }
          status.textContent = '来源原文 · ' + recallVersion(result.version);
          const body = el('pre', 'recall-source-text', result.body);
          body.dataset.recallSourceBody = '';
          output.append(body);
        }
      );
      trigger.dataset.recallSource = reference.id;
      source.append(trigger, output);
      row.append(source);
    });
    return row;
  }

  function recallBasisCard(r, context, messageId) {
    const card = el('div', 'recall-turn'),
      panel = el('div', 'recall-panel');
    const turn = {roleId: r.id, room: context.room, messageId};
    panel.id = 'recall-basis-' + encodeURIComponent(messageId);
    panel.dataset.recallBasisPanel = messageId;
    const trigger = recallDisclosure(
      '本轮记忆依据',
      panel,
      () => context.current() && recallChatEnabled(context),
      async current => {
        const status = recallStatus(panel, '正在核对本轮记忆依据…');
        let basis;
        try {
          basis = await call('recall.basis', turn);
        } catch {
          if (current()) status.textContent = '本轮记忆依据暂不可核对，收起后可重试。';
          return;
        }
        if (!current()) return;
        if (!Array.isArray(basis?.items)) {
          status.textContent = '本轮没有可核对的依据记录。';
          return;
        }
        const engine = basis.mode === 'hybrid' && recallEngines[basis.engine];
        status.textContent = [recallDecisions[basis.decision] || '状态待核对', recallReasons[basis.reason]]
          .filter(Boolean)
          .join(' · ');
        panel.prepend(
          el('strong', '', '本轮 · ' + (recallModes[basis.mode] || '模式待核对') + (engine ? ' · ' + engine : ''))
        );
        panel.append(
          el('div', 'recall-meta', '这里只列本轮实际带入的材料。语义匹配表示材料可能相关，不代表回答原因。')
        );
        if (!basis.items.length) {
          panel.append(el('div', 'recall-meta', '本轮没有带入记忆材料。'));
          return;
        }
        const list = el('ul', 'recall-items');
        basis.items.forEach((item, index) =>
          list.append(recallItemRow(item, turn, current, panel.id + '-item-' + index))
        );
        panel.append(list);
      }
    );
    trigger.dataset.recallBasis = messageId;
    card.append(trigger, panel);
    return card;
  }

  const coreTurnWaitStates = new Set(['queued', 'running', 'ready', 'sending']);

  const coreTurnLabels = {
    queued: '已受理',
    running: '处理中',
    ready: '等待完成',
    sending: '处理中',
    completed: '已保存',
    failed: '本轮未完成',
    unknown: '结果待核对',
    cancelled: '本轮已停止',
    expired: '本轮已过期',
  };

  const uncertainCoreSubmissions = new Map();

  let coreSharePairing = null,
    coreShareBusy = false;

  function coreSharePanel(context) {
    const panel = el('section', 'core-share-panel'),
      top = el('div', 'core-share-actions');
    const status = el('output', 'muted', '正在核对共享状态…');
    status.setAttribute('aria-live', 'polite');
    const pairing = el('input', 'core-share-pairing');
    pairing.readOnly = true;
    pairing.autocomplete = 'off';
    pairing.spellcheck = false;
    pairing.setAttribute('aria-label', '本机共享临时配对码');
    pairing.dataset.coreSharePairing = '';
    const select = button(
      '选中配对码',
      () => {
        pairing.focus();
        pairing.select();
      },
      'quiet'
    );
    const pairRow = el('div', 'core-share-pair-row');
    pairRow.append(pairing, select);
    pairRow.hidden = true;
    let timer,
      version = 0,
      last = null;
    const paint = state => {
      clearTimeout(timer);
      if (!context.current()) return;
      last = state;
      const active = state?.active === true && state.expiresAt > Date.now();
      if (!active || coreSharePairing?.expiresAt !== state.expiresAt) coreSharePairing = null;
      pairing.value = coreSharePairing?.pairing || '';
      pairRow.hidden = !pairing.value;
      status.textContent = active
        ? '已开启 · ' + new Date(state.expiresAt).toLocaleTimeString('zh-CN', {hour12: false}) + ' 失效'
        : '默认关闭 · 仅本机';
      open.textContent = active ? '更换配对码' : '开启本机共享';
      stop.hidden = !active;
      open.disabled = stop.disabled = coreShareBusy;
      if (active)
        timer = setTimeout(
          () => {
            if (context.current()) void refreshState();
          },
          Math.max(0, state.expiresAt - Date.now()) + 80
        );
    };
    const refreshState = async () => {
      const request = ++version;
      try {
        const state = await call('core.share.state');
        if (request === version) paint(state);
      } catch {
        if (context.current() && request === version) {
          coreSharePairing = null;
          pairing.value = '';
          pairRow.hidden = true;
          status.textContent = '暂未取得共享状态。';
          open.disabled = false;
        }
      }
    };
    const change = action =>
      safe(async () => {
        if (!context.current() || coreShareBusy) return;
        coreShareBusy = true;
        ++version;
        clearTimeout(timer);
        open.disabled = stop.disabled = true;
        pairing.value = '';
        pairRow.hidden = true;
        coreSharePairing = null;
        try {
          const state = await call(action);
          if (typeof state.pairing === 'string' && state.active)
            coreSharePairing = {pairing: state.pairing, expiresAt: state.expiresAt};
          last = state;
        } finally {
          coreShareBusy = false;
          if (context.current()) paint(last);
          else if (appState.view === 'chat' && appState.selected === appState.snapshot.integration?.coreTurn?.roleId)
            await draw();
        }
      }, context.current);
    const open = button('开启本机共享', () => change('core.share.open'), 'quiet');
    open.dataset.coreShareOpen = '';
    open.dataset.coreShareFocus = 'open';
    open.disabled = true;
    const stop = button('停止共享', () => change('core.share.stop'), 'quiet');
    stop.dataset.coreShareStop = '';
    stop.dataset.coreShareFocus = 'stop';
    stop.hidden = true;
    select.dataset.coreShareFocus = 'select';
    pairing.dataset.coreShareFocus = 'pairing';
    top.append(el('strong', '', '本机共享'), status, open, stop);
    panel.append(top, pairRow);
    void refreshState();
    return panel;
  }

  function coreTurnCard(context, turnCall, onState) {
    const card = markReview(el('section', 'core-turn-card'), 'turn');
    card.dataset.coreTurnCard = '';
    const heading = el('div', 'core-turn-heading'),
      status = markReview(el('output', 'muted', '正在核对最近回合…'), 'turn-status');
    const code = el('code', 'core-turn-id'),
      result = markReview(el('div', 'core-turn-result'), 'turn-result');
    let paintVersion = 0;
    const read = markReview(
      button(
        '查看该回合保存结果',
        () =>
          safe(async () => {
            const id = card.dataset.turnId;
            const saved = await turnCall('read', {turnId: id});
            if (!context.current() || card.dataset.turnId !== id) return;
            result.replaceChildren();
            result.hidden = false;
            if (!saved) {
              result.append(el('p', 'muted', '没有找到该回合的记录。'));
              return;
            }
            function add(item, label) {
              if (item?.status === 'available') result.append(el('strong', '', label), el('pre', '', item.text));
              if (item?.status === 'withheld') result.append(el('p', 'muted', label + '的来源或可用范围已变化。'));
            }
            add(saved.reply, '本轮回复');
            add(saved.draft, '已保存的第 ' + (saved.draft?.version ?? '') + ' 稿');
            if (!result.childElementCount) result.append(el('p', 'muted', '这一轮暂无已保存的正文。'));
          }, context.current),
        'quiet'
      ),
      'turn-read'
    );
    read.dataset.coreTurnRead = '';
    result.dataset.coreTurnResult = '';
    result.hidden = true;
    const paint = receipt => {
      if (!context.current()) return;
      paintVersion++;
      if (card.dataset.turnId !== (receipt?.turnId || '')) {
        result.hidden = true;
        result.replaceChildren();
      }
      card.dataset.turnId = receipt?.turnId || '';
      card.dataset.state = receipt?.state || '';
      status.textContent = receipt ? coreTurnLabels[receipt.state] || receipt.state : '还没有通过接口提交的回合。';
      onState?.(receipt?.state || null);
      code.textContent = receipt?.turnId || '';
      read.hidden = !receipt;
      code.hidden = !receipt;
    };
    const labelExternal = () => {
      if (!context.current()) return;
      card.dataset.state = 'external';
      onState?.('external');
      status.textContent = '刚发送的一轮走普通对话，保存结果见下方聊天记录。';
    };
    heading.append(el('strong', '', '最近一次编号回合'), status, read);
    status.dataset.coreTurnStatus = '';
    card.append(heading, code, result);
    paint(null);
    const version = paintVersion;
    turnCall('status', {}).then(
      receipt => {
        if (version === paintVersion) paint(receipt);
      },
      () => {
        if (context.current() && version === paintVersion) status.textContent = '暂未取得回合记录。';
      }
    );
    return {card, paint, external: labelExternal};
  }

  async function submitCoreTurn(scopeKey, text, paint, turnCall, {draftRevision, onDispatch, onAccepted} = {}) {
    let draft = uncertainCoreSubmissions.get(scopeKey);
    if (!draft || draft.text !== text || draft.draftRevision !== draftRevision) {
      draft = {submissionId: crypto.randomUUID(), text, ...(draftRevision ? {draftRevision} : {})};
      uncertainCoreSubmissions.set(scopeKey, draft);
    }
    onDispatch?.(draft.submissionId);
    let receipt;
    try {
      receipt = await turnCall('submit', draft);
    } catch (error) {
      // A transport can lose the acceptance response. Resolve the original number before offering a retry.
      receipt = await turnCall('status', {submissionId: draft.submissionId}).catch(() => null);
      if (!receipt) throw error;
    }
    if (!receipt?.turnId) throw Error('本轮未收到可核对的编号。');
    uncertainCoreSubmissions.delete(scopeKey);
    onAccepted?.(receipt);
    paint(receipt);
    const deadline = Date.now() + 310000;
    while (coreTurnWaitStates.has(receipt.state) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 240));
      const next = await turnCall('status', {turnId: receipt.turnId}).catch(() => null);
      if (!next) break;
      receipt = next;
      paint(receipt);
    }
    return receipt;
  }

  async function checkDailySubmission(state, attempt) {
    if (attempt.submissionId) {
      const receipt = await attempt.turnCall('status', {submissionId: attempt.submissionId});
      if (receipt?.turnId) return 'accepted';
      return attempt.hostRejected ? 'unaccepted' : 'uncertain';
    }
    const [draft, page] = await Promise.all([
      call('private.draft.get', state.scope),
      call('private.history.page', state.scope),
    ]);
    const rows = page.messages || [];
    const priorTail = attempt.priorTail;
    const boundary = priorTail ? rows.findIndex(item => item.id === priorTail) : -1;
    if (priorTail && boundary < 0) return 'uncertain';
    const hasInput = rows
      .slice(boundary + 1)
      .some(item => item.speaker === 'user' && item.source === 'desktop' && item.content === attempt.historyText);
    if (hasInput && (!attempt.revision || draft.revision !== attempt.revision)) return 'accepted';
    if (attempt.hostRejected && !hasInput && draft.revision === attempt.revision && draft.text === attempt.text)
      return 'unaccepted';
    return 'uncertain';
  }

  function settleDailySubmission(state, attempt, outcome) {
    if (state.attempt !== attempt) return;
    if (outcome === 'accepted') {
      attempt.accepted = true;
      dailyDrafts.accepted(state, attempt.revision);
      const sent = new Set(attempt.attachments);
      imageDrafts.set(
        attempt.draftKey,
        roleImages(attempt.draftKey).filter(item => !sent.has(item.id))
      );
      memoryChoices.delete(attempt.draftKey);
      chatDrafts.delete(attempt.draftKey);
    }
    if (outcome === 'uncertain') attempt.phase = 'uncertain';
    else {
      if (attempt.submissionId && uncertainCoreSubmissions.get(attempt.turnKey)?.submissionId === attempt.submissionId)
        uncertainCoreSubmissions.delete(attempt.turnKey);
      state.attempt = null;
    }
    state.paint?.();
  }

  function currentDailyComposer(state) {
    const page = $('#content .page-content');
    return appState.view === 'chat' && page?.dailyDraft === state ? page : null;
  }

  async function refreshDailyChat(state) {
    const page = currentDailyComposer(state);
    if (!page) {
      await refresh(false);
      return;
    }
    if (dailyChatComposing(page) || dailyPortraits.dialogOpen()) {
      appState.deferredDailyChat = true;
      await refresh(false);
      return;
    }
    if (!(await refresh()) && currentDailyComposer(state)) await draw();
  }

  async function recheckDailySubmission(state) {
    const attempt = state.attempt;
    if (attempt?.phase !== 'uncertain' || attempt.checking) return;
    attempt.checking = true;
    state.paint?.();
    try {
      const outcome = await checkDailySubmission(state, attempt).catch(() => 'uncertain');
      settleDailySubmission(state, attempt, outcome);
      if (currentDailyComposer(state))
        notify(
          outcome === 'accepted'
            ? '原话已经入库，草稿已由本轮受理。'
            : outcome === 'unaccepted'
              ? '本轮未受理，草稿已保留。'
              : '结果仍待核对，保留草稿且未重发。'
        );
      if (outcome !== 'uncertain') await refreshDailyChat(state);
    } finally {
      attempt.checking = false;
      state.paint?.();
    }
  }

  async function sendDailyPrivate({
    state,
    draftKey,
    input,
    content,
    context,
    images,
    memoryCandidate,
    coreTurn,
    turnCall,
  }) {
    const navigation = appState.navigationGeneration;
    const matchesScope = () => {
      const {roleId, room: scopeRoom, conversationId} = state.scope;
      const live = $('#content .page-content');
      return (
        isDailyConvergence() &&
        appState.view === 'chat' &&
        appState.selected === roleId &&
        appState.room === scopeRoom &&
        context.selection === appState.selectionGeneration &&
        navigation === appState.navigationGeneration &&
        (!live?.dataset.dailyConversation || live.dataset.dailyConversation === conversationId)
      );
    };
    const writable = () =>
      state.loaded &&
      state.editable &&
      !appState.snapshot.safe?.active &&
      !appState.snapshot.recovery?.isolated &&
      !appState.snapshot.withdrawals?.blocked &&
      !appState.snapshot.integrity?.externalBlocked &&
      !appState.snapshot.runtime?.paused &&
      !(appState.snapshot.offline?.profile && !appState.snapshot.offline.active) &&
      role()?.modelConfig?.status === 'configured';
    // A refresh can replace the DOM during a flush. Only real navigation or
    // a change of the authorized draft cancels the user's pending click.
    if (!writable() || state.attempt || input.dailyComposing || !input.isConnected || !matchesScope()) return;
    const text = input.value,
      attachments = images.map(item => item.id);
    if (!text.trim() && !attachments.length) return;
    dailyDrafts.queue(state, text);
    const attempt = {
      text,
      attachments,
      draftKey,
      phase: 'sending',
      revision: null,
      priorTail: null,
      historyText: (text.trim() + (attachments.length ? '\n[本轮附图 ' + attachments.length + ' 张]' : '')).trim(),
    };
    const numbered = !!coreTurn && !memoryCandidate && !attachments.length;
    state.attempt = attempt;
    sendingRoles.add(draftKey);
    state.paint?.();
    let dispatched = false;
    try {
      attempt.revision = await dailyDrafts.flush(state, text);
      if (text && !attempt.revision) throw Error('草稿未保存，请检查输入框。');
      if (!numbered) {
        const prior = await call('private.history.page', state.scope);
        attempt.priorTail = prior.messages.at(-1)?.id || null;
      }
      if (!matchesScope()) return;
      const activePage = currentDailyComposer(state) || content;
      const currentInput = activePage.querySelector('[data-daily-chat-input]');
      if (
        !writable() ||
        state.attempt !== attempt ||
        state.text !== text ||
        state.dirty ||
        state.revision !== attempt.revision ||
        (currentInput && currentInput.value !== text) ||
        (memoryChoices.get(draftKey) || false) !== memoryCandidate ||
        roleImages(draftKey)
          .slice(0, 3)
          .map(item => item.id)
          .join() !== attachments.join()
      ) {
        notify('输入或当前权限已变化，草稿仍在，请核对后发送。', true);
        return;
      }
      const saved = activePage.querySelector('.story-card[data-story-active="true"] .story-save-state');
      if (saved) saved.textContent = saved.textContent.split(' · ')[0] + ' · 正在处理本轮，尚未保存新稿';
      dispatched = true;
      if (numbered) {
        attempt.turnKey = JSON.stringify(['review', state.scope.roleId, state.scope.room, state.scope.conversationId]);
        attempt.turnCall = turnCall;
        await submitCoreTurn(attempt.turnKey, text, coreTurn.paint, turnCall, {
          draftRevision: attempt.revision || undefined,
          onDispatch: id => {
            attempt.submissionId = id;
          },
          onAccepted: () => settleDailySubmission(state, attempt, 'accepted'),
        });
      } else {
        const {roleId, room, conversationId} = state.scope;
        await call('chat.send', {
          roleId,
          room,
          content: text,
          attachments,
          memoryCandidate,
          ...(attempt.revision ? {draftRevision: attempt.revision, draftConversationId: conversationId} : {}),
        });
        settleDailySubmission(state, attempt, 'accepted');
        coreTurn?.external();
      }
    } catch (error) {
      if (dispatched && !attempt.accepted) {
        attempt.hostRejected = error?.hostRejected === true;
        const outcome = await checkDailySubmission(state, attempt).catch(() => 'uncertain');
        settleDailySubmission(state, attempt, outcome);
        if (currentDailyComposer(state))
          notify(
            outcome === 'accepted'
              ? '本轮原话已保存，回复未完成。'
              : outcome === 'unaccepted'
                ? error.message
                : '发送结果待核对，未重发。',
            true
          );
      } else if (currentDailyComposer(state) && !attempt.accepted) notify(error.message, true);
    } finally {
      if (state.attempt === attempt && attempt.phase !== 'uncertain') state.attempt = null;
      sendingRoles.delete(draftKey);
      state.paint?.();
      if (dispatched) await refreshDailyChat(state);
    }
  }

  let friendVoiceTask = null;

  function sameVoiceChat(task) {
    return (
      appState.view === 'chat' &&
      appState.room === 'desktop' &&
      appState.selected === task.scope.roleId &&
      appState.selectionGeneration === task.selection
    );
  }

  function stopVoiceOutsideChat() {
    if (!friendVoiceTask || sameVoiceChat(friendVoiceTask)) return;
    friendVoiceTask = null;
    void call('friend.voice.stop').catch(() => {});
  }

  async function friendVoiceAction(kind, scope, messageId) {
    if (friendVoiceTask) return;
    const task = {scope, selection: appState.selectionGeneration};
    friendVoiceTask = task;
    try {
      const result = await call('friend.voice.' + kind, {...scope, ...(messageId ? {messageId} : {})});
      if (kind !== 'listen' || friendVoiceTask !== task || !sameVoiceChat(task)) return;
      const key = JSON.stringify([scope.roleId, 'desktop']),
        page = $('#content .page-content');
      const draft = isDailyConvergence() ? page?.dailyDraft : null;
      if (
        isDailyConvergence() &&
        (!draft?.loaded || !draft.editable || draft.attempt || draft.scope.conversationId !== scope.conversationId)
      ) {
        notify('当前输入框暂不可编辑，转写未放入草稿。', true);
        return;
      }
      const before = draft?.text ?? (chatDrafts.get(key) || '');
      const text = before ? before + '\n' + result.text : result.text;
      if (draft) {
        if (text.length > 10000) {
          notify('转写超过草稿剩余空间，原草稿已保留。', true);
          return;
        }
        dailyDrafts.queue(draft, text);
      } else chatDrafts.set(key, text);
      const entry = page?.querySelector('.composer textarea');
      if (entry && page.dataset.chatScope === key) {
        entry.value = text;
        entry.focus();
        entry.setSelectionRange(text.length, text.length);
      }
      notify('转写已放入输入框，检查后再发送。');
    } catch (error) {
      if (friendVoiceTask === task && sameVoiceChat(task)) notify(error.message, true);
    } finally {
      if (friendVoiceTask === task) friendVoiceTask = null;
    }
  }

  const friendChatPanels = new Set();

  function friendDisclosure(title, key, cls) {
    const detail = el('details', 'friend-disclosure ' + cls);
    detail.open = !!key && friendChatPanels.has(key);
    const summary = el('summary', '', title);
    detail.append(summary);
    if (key) {
      summary.dataset.chatFocus = key;
      detail.ontoggle = () => {
        if (!detail.isConnected) return;
        if (detail.open) friendChatPanels.add(key);
        else friendChatPanels.delete(key);
      };
    }
    return detail;
  }

  function canComposeChat(data, activeRoom, {daily, privateScope}) {
    return (
      (!daily || (privateScope && !appState.snapshot.safe?.active)) &&
      (!originalTrial() || privateScope?.conversationId === originalTrial().conversationId) &&
      !reviewArchive() &&
      (data.conversation?.channel === 'desktop' || activeRoom === 'desktop') &&
      data.conversation?.state !== 'closed' &&
      !appState.snapshot.integrity?.externalBlocked &&
      !appState.snapshot.recovery?.isolated &&
      !appState.snapshot.withdrawals?.blocked &&
      !(appState.snapshot.offline?.profile && !appState.snapshot.offline.active)
    );
  }

  function setupChatCoreTurn({r, activeRoom, data, context, compactChat, turnHint, optionBody, box}) {
    const bound = appState.snapshot.integration?.coreTurn;
    const reviewTurnScope =
      reviewWritable() && data.conversation?.channel === 'desktop' && data.conversation.id && !data.conversation.worldId
        ? {roleId: r.id, room: activeRoom, conversationId: data.conversation.id}
        : null;
    const turnCall = reviewTurnScope
      ? (method, args) => call('review.turn.' + method, {...args, ...reviewTurnScope})
      : bound?.roleId === r.id && bound.conversationId === data.conversation?.id && activeRoom === 'desktop'
        ? (method, args) => call('core.turn.' + method, args)
        : null;
    const turnState = compactChat
      ? state => {
          turnHint.hidden = !['unknown', 'expired', 'failed'].includes(state);
          turnHint.textContent = turnHint.hidden
            ? ''
            : state === 'unknown'
              ? '这次回复的结果待核对。请展开「对话选项」查看回合，再决定是否重发。'
              : '这次回复未完成，可展开「对话选项」查看回合。';
        }
      : undefined;
    const coreTurn = turnCall ? coreTurnCard(context, turnCall, turnState) : null;
    if (coreTurn) {
      if (!isReview() && appState.snapshot.integration?.coreShare) coreTurn.card.append(coreSharePanel(context));
      (optionBody || box).append(coreTurn.card);
    }
    return {reviewTurnScope, turnCall, coreTurn};
  }

  function createChatMessageRenderer({
    r,
    activeRoom,
    data,
    context,
    daily,
    privateScope,
    compactChat,
    voice,
    voiceScope,
    recallIds,
    proposalByAnswer,
    summaries,
    memories,
  }) {
    return m => {
      const node = markReview(
        el('article', 'message ' + (m.speaker === 'assistant' ? 'assistant' : 'user')),
        'message',
        m.id
      );
      if (privateScope) node.dataset.continuityMessage = m.id;
      const author = el(
        'small',
        '',
        m.speaker === 'assistant'
          ? r.name +
              (m.source === 'story-draft' ? ' · 虚构作品' : m.source === 'story-reply' ? ' · 回复与共创记录' : '')
          : data.conversation?.channel === 'desktop' || activeRoom === 'desktop'
            ? '你'
            : 'QQ来信'
      );
      if (daily && m.speaker === 'assistant') {
        author.classList.add('daily-avatar-author');
        author.prepend(dailyPortraits.face(r.id, r.name));
      }
      node.append(author, el('p', '', m.content));
      if (m.recallState && m.recallState !== 'available')
        node.append(
          el(
            'small',
            '',
            m.recallReason === 'persona_changed'
              ? '旧设定下的回复，保留供查看，不会自动用于新回复'
              : m.recallState === 'needs_review'
                ? '旧资料待整理，尚未用于自动回忆'
                : '依据或范围已变化，当前不用于自动回忆'
          )
        );
      const basis = m.speaker === 'assistant' && recallIds.has(m.id);
      const canRemember = !appState.snapshot.integration?.archive && m.recallState !== 'unavailable';
      const canSpeak =
        voiceScope &&
        voice.synthesis === 'available' &&
        m.speaker === 'assistant' &&
        m.recallState === 'available' &&
        m.source !== 'story-draft';
      const actions =
        compactChat && (canRemember || basis || canSpeak)
          ? friendDisclosure('消息选项', null, 'friend-message-actions')
          : node;
      if (canSpeak) {
        const speak = button('朗读此回信', () => void friendVoiceAction('speak', voiceScope, m.id), 'quiet');
        speak.dataset.friendVoiceSpeak = '';
        speak.disabled = voice.state !== 'idle';
        actions.append(speak);
      }
      if (actions !== node) node.append(actions);
      if (!appState.snapshot.integration?.archive) {
        if (m.recallState === 'unavailable') {
          if (m.recallReason !== 'persona_changed') node.append(el('small', '', '这条原话当前不能作为新记忆的来源'));
        } else
          actions.append(
            markReview(
              button('记住这件事', () =>
                editMemory({
                  roleId: r.id,
                  room: activeRoom,
                  sourceId: m.id,
                  content: m.content,
                  worldId: data.conversation?.worldId,
                })
              ),
              'message-remember',
              m.id
            )
          );
      }
      const p = proposalByAnswer.get(m.id),
        summary = summaries.get(m.id);
      if (p) node.append(memoryCandidateCard(p, r, context, memories));
      if (summary) node.append(decisionTurnCard(summary, r, context));
      if (basis) actions.append(recallBasisCard(r, context, m.id));
      return node;
    };
  }

  async function sendStandardChatMessage({
    r,
    activeRoom,
    draftKey,
    value,
    images,
    memoryCandidate,
    input,
    box,
    coreTurn,
    turnCall,
    reviewTurnScope,
    friend,
    send,
    stop,
    sendBlocked,
    paintImages,
    paintMemoryChoice,
  }) {
    memoryChoices.delete(draftKey);
    paintMemoryChoice();
    sendingRoles.add(draftKey);
    send.disabled = true;
    if (friend) stop.hidden = false;
    const savedState = box.querySelector('.story-save-state');
    if (savedState && box.querySelector('.story-card')?.dataset.storyActive === 'true')
      savedState.textContent = savedState.textContent.split(' · ')[0] + ' · 正在处理本轮，尚未保存新稿';
    const submitted = new Set(images.map(x => x.id));
    imageDrafts.set(
      draftKey,
      roleImages(draftKey).filter(x => !submitted.has(x.id))
    );
    paintImages();
    chatDrafts.delete(draftKey);
    input.value = '';
    const stillInChat = () => appState.selected === r.id && appState.view === 'chat' && appState.room === activeRoom;
    try {
      if (coreTurn && !memoryCandidate && !images.length) {
        const key = reviewTurnScope
          ? JSON.stringify(['review', r.id, activeRoom, reviewTurnScope.conversationId])
          : draftKey;
        await submitCoreTurn(key, value, coreTurn.paint, turnCall);
      } else {
        await call('chat.send', {
          roleId: r.id,
          room: activeRoom,
          content: value,
          attachments: images.map(x => x.id),
          memoryCandidate,
        });
        coreTurn?.external();
      }
      imageDrafts.set(
        draftKey,
        roleImages(draftKey).filter(x => !submitted.has(x.id))
      );
      if (!(await refresh(stillInChat())) && stillInChat()) await draw();
    } catch (e) {
      const combined = new Map([...images, ...roleImages(draftKey)].map(x => [x.id, x]));
      imageDrafts.set(draftKey, [...combined.values()]);
      if (appState.activeImagePainter?.scopeKey === draftKey) appState.activeImagePainter.paint();
      if (!chatDrafts.has(draftKey)) {
        chatDrafts.set(draftKey, value);
        if (stillInChat()) {
          const currentInput = $('#content .composer textarea');
          if (currentInput) currentInput.value = value;
        }
      }
      if (stillInChat()) {
        notify(e.message, true);
        await refresh();
      }
      throw e;
    } finally {
      sendingRoles.delete(draftKey);
      send.disabled = sendBlocked();
      if (friend && !appState.snapshot.busy?.includes(r.id + '|' + activeRoom)) {
        stop.hidden = true;
        const currentStop = stillInChat() ? $('#content [data-review-chat-stop]') : null;
        if (currentStop) currentStop.hidden = true;
      }
      if (stillInChat()) {
        const currentSend = $('#content .composer button.primary');
        if (currentSend) currentSend.disabled = sendBlocked();
      }
    }
  }

  function createMemoryChoiceControls({activeRoom, draftKey, input, box, proposals, draftState}) {
    const memoryOption = el('div', 'memory-choice'),
      memoryCheck = el('input'),
      roleChoiceCheck = el('input'),
      memoryHint = el('small', 'muted');
    memoryCheck.type = roleChoiceCheck.type = 'checkbox';
    const memoryLabel = el('label', 'check'),
      roleChoiceLabel = el('label', 'check');
    memoryLabel.append(memoryCheck, document.createTextNode('让她考虑记住这句话'));
    roleChoiceLabel.append(roleChoiceCheck, document.createTextNode('让她考虑记住自己这次公开说出的选择'));
    memoryOption.append(memoryLabel, roleChoiceLabel, memoryHint);
    const choiceBlock = () =>
      activeRoom !== 'desktop' || appState.snapshot.offline?.profile
        ? '这一版只在个人桌面对话中使用。'
        : proposals === null
          ? '记忆提议暂不可用，请刷新后再试。'
          : box.querySelector('.story-card')?.dataset.storyActive === 'true'
            ? '请先暂停故事共创；也可以取消勾选，继续当前故事。'
            : roleImages(draftKey).length
              ? '这一版只支持纯文字，请先移除附图或取消勾选。'
              : null;
    const paintMemoryChoice = () => {
      const mode = memoryChoices.get(draftKey),
        blocked = choiceBlock();
      memoryCheck.checked = mode === true;
      roleChoiceCheck.checked = mode === 'role-choice';
      memoryCheck.disabled = !!draftState?.attempt || (!!blocked && !memoryCheck.checked);
      roleChoiceCheck.disabled = !!draftState?.attempt || (!!blocked && !roleChoiceCheck.checked);
      memoryHint.textContent =
        blocked ||
        (roleChoiceCheck.checked
          ? '只对本次发送生效。她可以提议保留不超过600字的完整公开回复，你采纳后才保存。'
          : [...input.value.trim()].length > 600
            ? '这句话超过600个字符：仍可正常聊天，本版不会截断后提议记忆。'
            : '只对本次发送生效。她可以不提议；你确认后才保存。完整原话最多600个字符。');
    };
    memoryCheck.onchange = () => {
      memoryChoices.set(draftKey, memoryCheck.checked);
      paintMemoryChoice();
    };
    roleChoiceCheck.onchange = () => {
      memoryChoices.set(draftKey, roleChoiceCheck.checked ? 'role-choice' : false);
      paintMemoryChoice();
    };
    markReview(memoryCheck, 'chat-memory-candidate');
    markReview(roleChoiceCheck, 'chat-role-candidate');
    return {memoryOption, choiceBlock, paintMemoryChoice};
  }

  function buildChatComposer({
    r,
    activeRoom,
    draftKey,
    content,
    box,
    context,
    friend,
    compactChat,
    voice,
    voiceScope,
    draftState,
    proposals,
    coreTurn,
    turnCall,
    reviewTurnScope,
  }) {
    const composer = el('div', 'composer'),
      input = el('textarea');
    input.placeholder =
      box.querySelector('.story-card')?.dataset.storyActive === 'true' ? '说点什么，让故事继续……' : '说点什么……';
    input.setAttribute('aria-label', '聊天内容');
    input.value = draftState?.text ?? (chatDrafts.get(draftKey) || '');
    const imageLabel = el('div', 'attachments'),
      bottom = el('div', 'composer-footer'),
      left = el('div');
    const {memoryOption, choiceBlock, paintMemoryChoice} = createMemoryChoiceControls({
      activeRoom,
      draftKey,
      input,
      box,
      proposals,
      draftState,
    });
    input.oninput = () => {
      if (draftState) dailyDrafts.queue(draftState, input.value);
      else chatDrafts.set(draftKey, input.value);
      paintMemoryChoice();
    };
    content.refreshMemoryChoice = paintMemoryChoice;
    paintMemoryChoice();
    if (draftState) {
      input.dataset.dailyChatInput = '';
      input.maxLength = 10000;
      input.addEventListener('compositionstart', () => {
        input.dailyComposing = true;
      });
      input.addEventListener('compositionend', () => {
        input.dailyComposing = false;
        dailyDrafts.queue(draftState, input.value);
      });
    }
    const paintImages = () => {
      imageLabel.replaceChildren();
      const list = roleImages(draftKey);
      for (const item of list) {
        const chip = el('span'),
          remove = button(
            '移除',
            () => {
              if (draftState?.attempt) return;
              imageDrafts.set(
                draftKey,
                roleImages(draftKey).filter(x => x.id !== item.id)
              );
              paintImages();
            },
            'quiet'
          );
        remove.setAttribute('aria-label', '移除 ' + item.name);
        chip.append(el('span', '', item.name), remove);
        imageLabel.append(chip);
      }
      if (list.length > 3) imageLabel.append(el('span', '', '本条发送前3张，其余保留到下一条。'));
      paintMemoryChoice();
    };
    appState.activeImagePainter = {
      scopeKey: draftKey,
      paint: () => {
        if (context.current()) paintImages();
      },
    };
    paintImages();
    if (!originalTrial() && (!appState.snapshot.integration || reviewWritable()))
      left.append(
        markReview(
          button(
            '＋ 图片 / 动图',
            () =>
              safe(async () => {
                if (draftState?.attempt || (draftState && !draftState.editable)) return;
                if (roleImages(draftKey).length >= 3) {
                  notify('待发送附图已有3张，请先发送或移除。');
                  return;
                }
                const list = await call('image.choose', {roleId: r.id, room: activeRoom});
                if (!context.current() || draftState?.attempt) return;
                const available = 3 - roleImages(draftKey).length;
                imageDrafts.set(draftKey, [...roleImages(draftKey), ...list.slice(0, available)]);
                paintImages();
                if (list.length > available) notify('本次保留前' + available + '张，其余图片请下一条再选择。');
              }, context.current),
            'quiet'
          ),
          'chat-attachment'
        )
      );
    markReview(input, 'chat-input');
    const modelNotReady = () =>
      reviewWritable() && appState.snapshot.roles.find(item => item.id === r.id)?.modelConfig?.status !== 'configured';
    const sendBlocked = () =>
      modelNotReady() ||
      !!(
        draftState &&
        (!draftState.loaded ||
          !draftState.editable ||
          draftState.attempt ||
          appState.snapshot.safe?.active ||
          appState.snapshot.runtime?.paused ||
          appState.snapshot.withdrawals?.blocked ||
          appState.snapshot.integrity?.externalBlocked)
      );
    const right = el('div', 'composer-right');
    const stop = markReview(
      button(
        '停止',
        () =>
          safe(async () => {
            await call('chat.stop', {roleId: r.id, room: activeRoom});
            await refresh(context.current());
          }, context.current),
        'quiet'
      ),
      'chat-stop'
    );
    const send = markReview(
      button(
        '发送',
        () =>
          safe(async () => {
            if (sendingRoles.has(draftKey) || sendBlocked()) return;
            const value = input.value,
              images = roleImages(draftKey).slice(0, 3);
            if (reviewWritable() && !value.trim() && !images.length) return;
            const memoryCandidate = memoryChoices.get(draftKey) || false;
            if (memoryCandidate && choiceBlock()) throw Error(choiceBlock());
            if (draftState) {
              await sendDailyPrivate({
                state: draftState,
                draftKey,
                input,
                content,
                context,
                images,
                memoryCandidate,
                coreTurn,
                turnCall,
              });
              return;
            }
            await sendStandardChatMessage({
              r,
              activeRoom,
              draftKey,
              value,
              images,
              memoryCandidate,
              input,
              box,
              coreTurn,
              turnCall,
              reviewTurnScope,
              friend,
              send,
              stop,
              sendBlocked,
              paintImages,
              paintMemoryChoice,
            });
          }, context.current),
        'primary'
      ),
      'chat-send'
    );
    send.disabled = sendingRoles.has(draftKey) || sendBlocked();
    if (reviewWritable() && modelNotReady()) {
      const setup = markReview(el('div', 'wide-note review-chat-setup'), 'chat-model-setup');
      setup.append(
        el('p', '', '为' + r.name + '保存自己的模型配置后，就能在这段私聊中发送。'),
        reviewModelButton(r.id, '模型设置', activeRoom, 'primary')
      );
      composer.append(setup);
    }
    if (reviewWritable() || isStandalone())
      input.onkeydown = e => {
        if (
          e.key === 'Enter' &&
          !e.shiftKey &&
          !e.isComposing &&
          (!draftState || (!e.repeat && e.keyCode !== 229 && !input.dailyComposing))
        ) {
          e.preventDefault();
          send.click();
        }
      };
    if (isFriend() && !modelNotReady()) {
      const local = isFriendDemo(r.modelConfig);
      composer.append(
        markReview(
          el('p', 'muted friend-chat-mode', local ? friendLocalNotice : friendExternalNotice),
          'chat-model-mode',
          local ? 'local-demo' : 'external'
        )
      );
    }
    if (friend) stop.hidden = !sendingRoles.has(draftKey) && !appState.snapshot.busy?.includes(r.id + '|' + activeRoom);
    right.append(stop, send);
    bottom.append(left, right);
    if (compactChat) {
      const more = friendDisclosure('本条选项', draftKey + ':message', 'friend-composer-options');
      if (memoryChoices.get(draftKey)) more.open = true;
      more.append(...left.childNodes);
      if (!originalTrial()) more.append(memoryOption);
      if (voiceScope && voice.recognition === 'available') {
        const listen = button('语音转文字', () => void friendVoiceAction('listen', voiceScope), 'quiet');
        listen.dataset.friendVoiceListen = '';
        listen.disabled = voice.state !== 'idle';
        more.append(listen);
      }
      if (voiceScope && ['listening', 'speaking'].includes(voice.state)) {
        const halt = button(
          '停止语音',
          () =>
            safe(async () => {
              friendVoiceTask = null;
              await call('friend.voice.stop');
            }),
          'quiet'
        );
        halt.dataset.friendVoiceStop = '';
        right.prepend(halt);
      }
      left.append(more);
      composer.append(input, imageLabel, bottom);
    } else composer.append(input, imageLabel, memoryOption, bottom);
    if (draftState)
      content.dailyDraftMounted = dailyDrafts.installStatus(composer, draftState, {
        input,
        reread: () => safe(() => draw(), context.current),
        check: () =>
          safe(
            () => recheckDailySubmission(draftState),
            () => !!currentDailyComposer(draftState)
          ),
        update: () => {
          if (!input.dailyComposing && input.value !== draftState.text) input.value = draftState.text;
          send.disabled = sendingRoles.has(draftKey) || sendBlocked();
          if (friend)
            stop.hidden = !sendingRoles.has(draftKey) && !appState.snapshot.busy?.includes(r.id + '|' + activeRoom);
          paintMemoryChoice();
        },
      });
    box.append(composer);
    box.querySelector('.story-card[data-has-saved-draft] .story-card-body')?.prepend(
      button(
        '去聊天输入框',
        () => {
          if (!context.current() || !input.isConnected || input.disabled || input.readOnly) return;
          composer.scrollIntoView({block: 'nearest'});
          input.focus({preventScroll: true});
        },
        'quiet story-input-jump'
      )
    );
  }

  function appendChatSidebar({
    layout,
    box,
    content,
    r,
    privateScope,
    compactChat,
    friend,
    optionBody,
    recap,
    messages,
  }) {
    if (isStandalone() && !friend) {
      const usage = r.usage;
      optionBody.append(
        el(
          'p',
          'muted',
          '今日用量 ' +
            usage.charged.toLocaleString() +
            ' / ' +
            r.daily_limit.toLocaleString() +
            ' token' +
            (usage.unknown ? '，含未确认用量的预留额度。' : '。') +
            ' 用量不是扣费金额。'
        )
      );
    }
    if (compactChat) {
      layout.classList.add('friend-chat-layout');
      layout.append(box);
      if (privateScope) {
        const side = el('aside', 'daily-chat-side'),
          shelf = el('article', 'card');
        shelf.append(
          el('h3', '', '记忆书架'),
          el('p', 'muted', '核对这段私聊里允许使用的记忆和出处。'),
          button(
            '查看这段对话的记忆',
            () => {
              appState.view = 'memory';
              draw();
            },
            'quiet'
          )
        );
        side.append(shelf);
        layout.append(side);
      }
      content.append(layout);
      if (recap) {
        recap.panel.classList.add('daily-chat-recap');
        content.append(recap.panel);
      }
      messages.scrollTop = messages.scrollHeight;
      return;
    }
    const side = el('aside', 'notes-side'),
      usage = el('article', 'card');
    usage.append(
      el('h3', '', '今天的用量'),
      el('strong', '', r.usage.charged.toLocaleString()),
      el('p', '', `每日上限 ${r.daily_limit.toLocaleString()} token`),
      el('p', '', r.usage.unknown ? '含未确认用量的预留额度。' : '按模型返回的用量记录。'),
      el('p', '', '用量不是扣费金额，实际费用以模型服务商账单为准。')
    );
    const memory = el('article', 'card');
    memory.append(
      el('h3', '', '她的记忆'),
      el(
        'p',
        'muted',
        appState.snapshot.integration?.archive ? '书架保留她原来的记忆与出处。' : '在书架核对记忆的原话和出处。'
      ),
      button(
        '看她的记忆',
        () => {
          appState.view = 'memory';
          draw();
        },
        'quiet'
      )
    );
    side.append(usage, memory);
    layout.append(box, side);
    content.append(layout);
    if (recap) {
      recap.panel.classList.add('daily-chat-recap');
      content.append(recap.panel);
    }
    messages.scrollTop = messages.scrollHeight;
  }

  async function drawChat(content, context) {
    const r = role(),
      activeRoom = context.room,
      draftKey = JSON.stringify([r.id, activeRoom]),
      bar = selectRole(content);
    const data = await call('history', {roleId: r.id, room: activeRoom, decisionSummaries: activeRoom === 'desktop'});
    if (!context.current()) return;
    const daily = isDailyConvergence(),
      privateScope = daily ? dailyPrivateScope(data.conversation, r.id, activeRoom) : null;
    let draftState = null,
      historyState = null;
    if (privateScope) {
      historyState = dailyHistory.select(privateScope, context);
      [draftState] = await Promise.all([
        dailyDrafts.load(privateScope, dailyDraftAccess(data)),
        dailyHistory.load(privateScope, historyState, context, data.messages),
      ]);
      if (!context.current()) return;
      content.dailyDraft = draftState;
      content.dailyHistoryState = historyState;
      content.dailyChatGuard = dailyChatGuard(r);
      content.dataset.dailyConversation = privateScope.conversationId;
    }
    const friend = isFriend();
    const voice = friend ? appState.snapshot.integration?.extensions?.voice : null;
    const voiceScope =
      voice?.enabled &&
      activeRoom === 'desktop' &&
      data.conversation?.channel === 'desktop' &&
      data.conversation?.state === 'active' &&
      !appState.snapshot.safe?.active &&
      !appState.snapshot.runtime?.paused
        ? {roleId: r.id, conversationId: data.conversation.id}
        : null;
    if ((!friend && !isStandalone()) || activeRoom !== 'desktop' || data.rooms?.some(item => item.room !== 'desktop'))
      addConversationSelector(bar, data, activeRoom);
    let optionBody, turnHint;
    const compactChat = friend || isStandalone();
    if (compactChat) {
      const options = friendDisclosure('对话选项', draftKey + ':conversation', 'friend-chat-options');
      optionBody = el('div', 'friend-disclosure__body');
      const optionActions = el('div', 'actions');
      optionBody.append(optionActions);
      options.append(optionBody);
      content.append(options);
      turnHint = el('p', 'friend-turn-hint');
      turnHint.setAttribute('role', 'status');
      turnHint.hidden = true;
      content.append(turnHint);
      sceneControls(optionBody, optionActions, r, data, context);
    } else sceneControls(content, bar, r, data, context);
    if (originalTrial())
      content.append(
        el(
          'p',
          'wide-note',
          privateScope?.conversationId === originalTrial().conversationId
            ? '原档试接使用本机示例。新回复和稿件只存入这份副本。'
            : '试接续写使用原来的桌面私聊。这里可查看保存的历史。'
        )
      );
    if (
      isCoreEdition() &&
      activeRoom === 'desktop' &&
      data.conversation?.channel === 'desktop' &&
      data.conversation.audience_verified === 1 &&
      !data.conversation.worldId &&
      !appState.snapshot.integration?.archive
    ) {
      content.coreEditionRefresh = coreEdition.mountMemory(content, {roleId: r.id, surface: 'chat', context});
    }
    const layout = el('div', 'chat-layout' + (privateScope ? ' daily-chat-layout' : '')),
      box = el('div', 'chat-box' + (privateScope ? ' daily-chat-box' : '')),
      messages = el('div', 'messages');
    if (privateScope || isStandalone()) {
      if (privateScope) messages.dataset.dailyChatHistory = '';
      messages.tabIndex = 0;
      messages.setAttribute('role', 'region');
      messages.setAttribute('aria-label', '聊天记录');
    }
    if (isStandalone()) {
      if (!data.messages.some(message => message.source !== 'memory-proposal'))
        messages.append(el('div', 'empty', '还没有聊天记录。'));
    } else if (!data.messages.length)
      messages.append(
        el('div', 'empty', '这里是你和' + r.name + '的聊天空间。\n发一句问候，也可以给它看看图片或动图。')
      );
    const recallEnabled = recallChatEnabled(context),
      recallIds = new Set(recallEnabled && Array.isArray(data.recallMessageIds) ? data.recallMessageIds : []);
    if (recallEnabled) (optionBody || box).append(recallModeControl(context));
    const {reviewTurnScope, turnCall, coreTurn} = setupChatCoreTurn({
      r,
      activeRoom,
      data,
      context,
      compactChat,
      turnHint,
      optionBody,
      box,
    });
    await drawStoryCard(box, r, context, draftKey, {draftState});
    if (!context.current()) return;
    const proposals =
      activeRoom === 'desktop' && !appState.snapshot.offline?.profile
        ? await call('memory.candidates', {roleId: r.id}).catch(() => null)
        : [];
    if (!context.current()) return;
    const renderMessage = createChatMessageRenderer({
      r,
      activeRoom,
      data,
      context,
      daily,
      privateScope,
      compactChat,
      voice,
      voiceScope,
      recallIds,
      proposalByAnswer: new Map((proposals || []).map(p => [p.answerMessageId, p])),
      summaries: new Map((data.decisionSummaries || []).map(item => [item.messageId, item])),
      memories: new Map(data.memories.map(m => [m.id, m])),
    });
    if (privateScope) {
      content.dailyHistoryControls = dailyHistory.controls({
        scope: privateScope,
        state: historyState,
        context,
        content,
        box,
        messages,
        renderMessage,
        roleName: r.name,
      });
    } else for (const m of data.messages) if (m.source !== 'memory-proposal') messages.append(renderMessage(m));
    box.append(messages);
    if (canComposeChat(data, activeRoom, {daily, privateScope})) {
      buildChatComposer({
        r,
        activeRoom,
        draftKey,
        content,
        box,
        context,
        friend,
        compactChat,
        voice,
        voiceScope,
        draftState,
        proposals,
        coreTurn,
        turnCall,
        reviewTurnScope,
      });
    } else
      box.append(
        el(
          'p',
          'wide-note',
          data.conversation?.channel === 'desktop' || activeRoom === 'desktop'
            ? '当前会话不能生成回复，仍可查看已有聊天。'
            : isReview()
              ? '这里只显示保存的外部会话记录。'
              : '这里展示QQ会话记录。自动回复的开启与停止请到“Snow 接入”管理。'
        )
      );
    if (draftState && !box.querySelector('.composer') && draftState.text) {
      const preview = el('div', 'wide-note');
      const draft = el('p', '', draftState.text);
      draft.dataset.continuityDraftPreview = '';
      const status = el('small', 'muted', '本机草稿 · 只读');
      status.dataset.continuityDraftState = 'readonly';
      preview.append(status, draft);
      box.append(preview);
    }
    const recap =
      privateScope && !data.conversation?.worldId
        ? dailyHistory.recap({
            scope: privateScope,
            context,
            roleName: r.name,
            locate: content.dailyHistoryControls.locate,
          })
        : null;
    if (recap) content.dailyRecapRefresh = recap.refresh;
    appendChatSidebar({layout, box, content, r, privateScope, compactChat, friend, optionBody, recap, messages});
  }

  return {
    candidateOriginalButton,
    coreSharePanel,
    drawChat,
    drawWorks,
    friendDisclosure,
    memoryCandidateCard,
    stopVoiceOutsideChat,
    isCoreShareBusy: () => coreShareBusy,
  };
}
