import {taskLabels} from './runtime.js';

export function createStudyBiliView(appCtx) {
  const {
    button,
    call,
    draw,
    el,
    field,
    notify,
    openEditor,
    refresh,
    role,
    safe,
    selectRole,
    selector,
    state: appState,
  } = appCtx;

  const studySessions = new Map();

  const biliLocations = new Map();

  const biliSessions = new Map();

  function clipTime(ms) {
    return (ms / 1000).toFixed(3) + ' 秒';
  }

  function clipScope(meta) {
    return meta.bvid + ' · 第 ' + meta.part + ' 集 · ' + clipTime(meta.fromMs) + ' 至 ' + clipTime(meta.toMs);
  }

  function biliClipPanel(content, r, state, ctx, session, locked) {
    const panel = el('section', 'card');
    content.append(panel);
    panel.append(el('h2', '', '片段画面与角色反馈'));
    const meta = state.clip,
      config = r.modelConfig,
      scope = {roleId: r.id, windowId: state.windowId, epoch: state.epoch, evidenceId: meta?.id};
    if (!meta) {
      panel.append(
        el('p', 'muted', '在仅观看模式下播放视频，再点「本地取六帧」。取样使用视频本身的画面，单独确认后才会调用模型。')
      );
      return;
    }
    panel.append(
      el('p', '', clipScope(meta)),
      el('p', 'muted', '六格画面均有原始时间。这个临时预览最多保留两分钟，切页、换号或接管后失效。')
    );
    panel.append(
      button(
        '查看六格预览',
        () =>
          safe(async () => {
            const data = await call('bili.preview', scope);
            if (ctx.current()) {
              session.preview = {id: meta.id, url: data.url};
              await draw();
            }
          }, ctx.current),
        'quiet'
      )
    );
    if (session.preview?.id === meta.id) {
      const img = el('img');
      img.className = 'bili-board';
      img.alt = '按 F1 到 F6 排列的本地采样';
      img.src = session.preview.url;
      panel.append(img);
    }
    const review = button(
      '请伙伴看这段',
      () =>
        openEditor(
          '核对一次片段反馈',
          box => {
            box.append(
              el('p', '', r.name + ' · ' + clipScope(meta)),
              el(
                'p',
                '',
                String(config?.settings?.visionModel || config?.settings?.model || '尚未配置模型') +
                  ' · ' +
                  (config?.settings?.baseUrl || '')
              ),
              el(
                'p',
                'muted',
                '将发送一张六格采样图和分集、时间编号。只分析画面，按模型服务商计费。本地私人对话会保存本次取样和处理记录。'
              )
            );
            return {};
          },
          async () => {
            const result = await call('bili.feedback', {...scope, expectedConfigId: config?.id, approved: true});
            session.selected = result.id;
          },
          '确认调用一次模型'
        ),
      'primary'
    );
    review.disabled = locked || state.busy || config?.status !== 'configured';
    panel.append(review);
  }

  async function biliFeedbackHistory(content, r, ctx, session) {
    const h = await call('bili.feedback.list', {roleId: r.id, before: session.feedbackCursors.at(-1) ?? null});
    if (!ctx.current()) return;
    const panel = el('section', 'card');
    content.append(panel);
    panel.append(el('h2', '', '已请求的片段反馈'));
    if (!h.items.length) panel.append(el('p', 'muted', '这里会保留已请求的反馈及其用量状态。'));
    for (const item of h.items)
      panel.append(
        button(
          item.bvid + ' · 第 ' + item.part + ' 集 · ' + (taskLabels[item.state] || item.state),
          () => {
            session.selected = item.id;
            session.frame = null;
            draw();
          },
          'quiet'
        )
      );
    if (session.feedbackCursors.length)
      panel.append(
        button(
          '上一页反馈',
          () => {
            session.feedbackCursors.pop();
            session.selected = null;
            draw();
          },
          'quiet'
        )
      );
    if (h.nextBefore)
      panel.append(
        button(
          '下一页反馈',
          () => {
            session.feedbackCursors.push(h.nextBefore);
            session.selected = null;
            draw();
          },
          'quiet'
        )
      );
    if (!session.selected) return;
    let selected;
    try {
      selected = await call('bili.feedback.view', {roleId: r.id, taskId: session.selected});
    } catch {
      if (ctx.current()) panel.append(el('p', 'muted', '这份来源暂不可用。'));
      return;
    }
    if (!ctx.current()) return;
    panel.append(
      el('p', '', clipScope(selected.clip)),
      el('p', '', selected.answer || (selected.unknown ? '前次模型结果或用量待核对。' : '尚无已采用的反馈。'))
    );
    for (const f of selected.clip.frames)
      panel.append(
        button(
          f.id + ' · ' + clipTime(f.atMs),
          () =>
            safe(async () => {
              const frame = await call('bili.feedback.frame', {roleId: r.id, taskId: selected.id, frameId: f.id});
              if (ctx.current()) {
                session.frame = {...frame, taskId: selected.id};
                await draw();
              }
            }, ctx.current),
          'quiet'
        )
      );
    if (session.frame?.taskId === selected.id) {
      const img = el('img', 'bili-board');
      img.src = session.frame.url;
      img.alt = session.frame.id + ' · ' + clipTime(session.frame.atMs);
      panel.append(img);
    }
    if (selected.answer && selected.clip.id === session.currentClip)
      panel.append(
        button(
          '用这段反馈起草公开文字',
          () => {
            session.text = selected.answer.replace(/^\[F\d+ · [^\]]+\]\s*/gm, '');
            session.editVersion++;
            session.prepared = null;
            draw();
          },
          'quiet'
        )
      );
  }

  async function biliPublishPanel(content, r, state, ctx, session, locked) {
    const panel = el('section', 'card');
    content.append(panel);
    panel.append(el('h2', '', '评论与弹幕'));
    const meta = state.clip;
    session.currentClip = meta?.id || null;
    panel.append(
      el(
        'p',
        'muted',
        '先准备具体文字并核对账号和目标，最后才可单次确认公开发送。评论发到该 BV 的顶层评论区；弹幕绑定分集和毫秒。'
      )
    );
    const kind = selector(
      panel,
      '互动种类',
      [
        {value: 'comment', label: '顶层评论'},
        {value: 'danmaku', label: '弹幕'},
      ],
      session.kind
    );
    kind.onchange = () => {
      session.kind = kind.value;
      session.editVersion++;
      session.prepared = null;
      draw();
    };
    const words = field(panel, '准备公开的精确文字', session.text, 'textarea');
    words.oninput = () => {
      session.text = words.value;
      session.editVersion++;
      session.prepared = null;
      if (confirmButton) confirmButton.disabled = true;
    };
    let moment = null,
      confirmButton = null;
    if (meta && session.kind === 'danmaku') {
      if (!meta.frames.some(f => f.atMs === session.atMs)) session.atMs = meta.frames[0].atMs;
      moment = selector(
        panel,
        '弹幕发送位置',
        meta.frames.map(f => ({value: String(f.atMs), label: f.id + ' · ' + clipTime(f.atMs)})),
        String(session.atMs ?? meta.frames[0].atMs)
      );
      moment.onchange = () => {
        session.atMs = Number(moment.value);
        session.editVersion++;
        session.prepared = null;
        if (confirmButton) confirmButton.disabled = true;
      };
    }
    const scope = {roleId: r.id, windowId: state.windowId, epoch: state.epoch};
    const matches = d =>
      !!d &&
      appState.view === 'bili' &&
      appState.selected === r.id &&
      ctx.selection === appState.selectionGeneration &&
      session.binding === JSON.stringify([r.id, d.windowId, d.epoch, d.evidenceId]) &&
      d.roleId === r.id &&
      d.kind === session.kind &&
      d.text === session.text &&
      d.atMs === (session.kind === 'danmaku' ? session.atMs : null);
    const prepare = button(
      '准备本次' + (session.kind === 'comment' ? '评论' : '弹幕'),
      () =>
        safe(
          async () => {
            const revision = ++session.editVersion;
            session.prepared = null;
            if (confirmButton) confirmButton.disabled = true;
            const submitted = {
              ...scope,
              evidenceId: meta.id,
              kind: session.kind,
              text: words.value,
              atMs: moment ? Number(moment.value) : null,
            };
            const preview = await call('bili.publish.prepare', submitted);
            if (session.editVersion === revision && matches(preview)) {
              session.prepared = {...preview, revision};
              await draw();
            }
          },
          () => appState.view === 'bili' && appState.selected === r.id
        ),
      'quiet'
    );
    prepare.disabled = locked || !meta || state.mode !== 'watch';
    panel.append(prepare);
    const d = session.prepared;
    if (matches(d) && d.revision === session.editVersion) {
      panel.append(
        el('h3', '', '请核对这一次公开动作'),
        el('p', '', '角色 ' + r.name + ' · B 站 UID ' + d.accountId + ' · ' + clipScope(d)),
        el(
          'p',
          '',
          d.kind === 'comment'
            ? 'BV 顶层评论区，视频目标 ' + d.aid
            : '弹幕位置 ' + clipTime(d.atMs) + ' · 分集目标 ' + d.cid
        ),
        el('p', '', d.text),
        el(
          'p',
          'muted',
          '预览有效至 ' + new Date(d.expiresAt).toLocaleTimeString('zh-CN') + '。确认后可能立即公开发表。'
        )
      );
      confirmButton = button(
        '确认公开发送这条' + (d.kind === 'comment' ? '评论' : '弹幕'),
        () =>
          safe(
            async () => {
              confirmButton.disabled = true;
              if (
                session.prepared !== d ||
                !matches(d) ||
                d.revision !== session.editVersion ||
                words.value !== d.text ||
                kind.value !== d.kind ||
                (moment ? Number(moment.value) : null) !== d.atMs
              ) {
                session.prepared = null;
                notify('文字、时刻或窗口已变化，请重新准备。', true);
                await draw();
                return;
              }
              const sent = await call('bili.publish.confirm', {
                ...scope,
                id: d.id,
                previewHash: d.previewHash,
                ownerConfirmed: true,
              });
              session.prepared = null;
              if (appState.view === 'bili' && appState.selected === r.id) {
                notify(sent.detail);
                await draw();
              }
            },
            () => appState.view === 'bili' && appState.selected === r.id
          ),
        'primary'
      );
      confirmButton.disabled = locked || state.mode !== 'watch' || Date.now() >= d.expiresAt;
      panel.append(confirmButton);
    }
    const history = await call('bili.publish.status', {roleId: r.id, before: session.publishCursors.at(-1) ?? null});
    if (!ctx.current()) return;
    const details = el('details', 'runtime-details');
    details.append(el('summary', '', '公开动作核对记录（本页 ' + history.items.length + '）'));
    panel.append(details);
    for (const a of history.items)
      details.append(
        el(
          'p',
          '',
          (a.kind === 'comment' ? '评论' : '弹幕') +
            ' · UID ' +
            a.accountId +
            ' · ' +
            a.bvid +
            ' P' +
            a.part +
            ' · ' +
            a.text +
            ' · ' +
            a.detail +
            (a.receiptId ? ' · 平台回执 ' + a.receiptId : '')
        )
      );
    if (session.publishCursors.length)
      panel.append(
        button(
          '上一页公开动作',
          () => {
            session.publishCursors.pop();
            draw();
          },
          'quiet'
        )
      );
    if (history.nextBefore)
      panel.append(
        button(
          '下一页公开动作',
          () => {
            session.publishCursors.push(history.nextBefore);
            draw();
          },
          'quiet'
        )
      );
  }

  async function drawBili(content, context) {
    const r = role();
    if (!r) {
      content.append(el('p', 'empty', '先创建一位伙伴，再打开它自己的 B 站窗口。'));
      return;
    }
    selectRole(content);
    const state = await call('bili.status', {roleId: r.id});
    if (!context.current()) return;
    if (!biliSessions.has(r.id))
      biliSessions.set(r.id, {kind: 'comment', text: '', editVersion: 0, feedbackCursors: [], publishCursors: []});
    const session = biliSessions.get(r.id);
    session.currentClip = state.clip?.id || null;
    if (session.preview?.id !== session.currentClip) session.preview = null;
    const binding = JSON.stringify([r.id, state.windowId, state.epoch, session.currentClip]);
    if (binding !== session.binding) {
      session.binding = binding;
      session.editVersion++;
      session.prepared = null;
      session.atMs = null;
    }
    const locked = !!(
      appState.snapshot.offline?.profile ||
      appState.snapshot.recovery?.isolated ||
      appState.snapshot.withdrawals?.blocked ||
      appState.snapshot.integrity?.externalBlocked ||
      appState.snapshot.runtime?.paused
    );
    const top = el('section', 'intro');
    top.append(
      el('h2', '', r.name + '的 B 站窗口'),
      el('p', '', '这个伙伴单独保存登录状态。开窗后由你操作，可在官网页面完成登录。')
    );
    content.append(top);
    const card = el('section', 'card'),
      actions = el('div', 'actions');
    const address = field(
      card,
      'B 站页面地址',
      biliLocations.get(r.id) || '',
      'url',
      'https://www.bilibili.com/video/…'
    );
    address.oninput = () => biliLocations.set(r.id, address.value);
    const invoke = async (name, extra = {}) => {
      try {
        await call('bili.' + name, {roleId: r.id, windowId: state.windowId, epoch: state.epoch, ...extra});
      } catch (e) {
        if (appState.view === 'bili' && appState.selected === r.id) notify(e.message, true);
      }
      if (appState.view === 'bili' && appState.selected === r.id) await draw();
    };
    const control = (label, fn, disabled = false, style = 'quiet') => {
      const b = button(label, fn, style);
      b.disabled = disabled;
      actions.append(b);
    };
    control(
      state.open ? '显示角色窗口' : '打开角色窗口',
      () => invoke('open', {url: state.open ? '' : address.value.trim()}),
      locked,
      'primary'
    );
    if (state.open) {
      control('前往填写的地址', () => invoke('navigate', {url: address.value.trim()}), locked);
      control(
        state.mode === 'owner' ? '切到仅观看' : '由我操作',
        () => invoke('mode', {mode: state.mode === 'owner' ? 'watch' : 'owner'}),
        locked || (state.mode === 'owner' && !state.video)
      );
      control(
        state.busy ? '正在核对播放' : '记录播放片段',
        () => invoke('observe'),
        locked || state.busy || state.mode !== 'watch' || !state.video
      );
      control('本地取六帧', () => invoke('capture'), locked || state.busy || state.mode !== 'watch' || !state.video);
      control('关闭角色窗口', () => invoke('close'));
    }
    card.append(
      actions,
      el(
        'p',
        'muted',
        locked
          ? '当前资料或运行状态禁止打开外部窗口。'
          : state.open
            ? state.mode === 'watch'
              ? '仅观看 · 阻止站点写入请求'
              : '主人操作 · 请在角色窗口中操作'
            : '窗口未打开'
      )
    );
    if (state.notice) card.append(el('p', 'muted', state.notice));
    content.append(card);
    const feedback = el('section', 'card');
    feedback.append(
      el('h2', '', '播放反馈'),
      el(
        'p',
        'muted',
        '在仅观看模式下播放视频，再点「记录播放片段」。只记录视频编号、分集和实际播放进度，模型费用为零。'
      )
    );
    if (!state.history.length) feedback.append(el('p', 'muted', '这个伙伴还没有播放记录。'));
    for (const item of state.history)
      feedback.append(
        el(
          'p',
          '',
          item.bvid +
            ' · 第 ' +
            item.part +
            ' 集 · ' +
            item.from.toFixed(1) +
            ' 秒至 ' +
            item.to.toFixed(1) +
            ' 秒 · ' +
            new Date(item.at).toLocaleString('zh-CN')
        )
      );
    content.append(feedback);
    biliClipPanel(content, r, state, context, session, locked);
    await biliFeedbackHistory(content, r, context, session);
    if (context.current()) await biliPublishPanel(content, r, state, context, session, locked);
  }

  function editReadingPlan(scope, state, initialUrl = '', seed = null) {
    const plan = state.plan;
    openEditor(
      plan ? '编辑阅读计划' : '建立阅读计划',
      box => {
        const urls = [...new Set([...(plan?.sources || []).map(s => s.url), ...(initialUrl ? [initialUrl] : [])])];
        const sources = field(box, '公开来源（每行一个 HTTPS 地址）', urls.join('\n'), 'textarea');
        const times = field(box, '北京时间（用逗号分开）', (plan?.times || ['09:00', '18:00']).join(', '));
        const limit = field(box, '本角色每天最多计划阅读几次', plan?.dailyLimit || 2, 'number');
        limit.min = 1;
        limit.max = 6;
        const label = el('label', 'check'),
          enable = el('input');
        enable.type = 'checkbox';
        enable.checked = !!plan?.enabled;
        label.append(enable, document.createTextNode('启用定时读页'));
        box.append(label);
        box.append(
          el(
            'p',
            'muted',
            '每个时段轮流检查一个来源。程序打开时才运行，错过的时段会跳过。默认只取得原文。需要自动整理时，请另行设置整理授权。'
          )
        );
        return {sources, times, limit, enable};
      },
      async f => {
        const urls = f.sources.value
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean);
        await call('plan.save', {
          ...scope,
          expectedVersion: plan?.version || 0,
          enabled: f.enable.checked,
          dailyLimit: Number(f.limit.value),
          times: f.times.value.split(/[,，、\s]+/).filter(Boolean),
          orderedSources: urls.map(url => (url === seed?.requestedUrl ? {readId: seed.readId} : {url})),
        });
        notify('阅读计划已保存，从后续时段生效。');
      },
      '保存阅读计划'
    );
  }

  function studyDraftPanel(content, scope, p, state, session, context, editable) {
    const card = el('section', 'card');
    content.append(card);
    card.append(
      el('h2', '', '待审学习草稿'),
      el(
        'p',
        'muted',
        (state.enabled ? '自动整理已启用' : '自动整理已关闭') +
          ' · 今日模型整理名额 ' +
          state.used +
          ' / ' +
          state.dailyLimit
      )
    );
    if (editable && p)
      card.append(
        button(
          '设置自动整理',
          () =>
            openEditor(
              '设置自动整理',
              box => {
                const config = role()?.modelConfig;
                box.append(
                  el(
                    'p',
                    '',
                    config?.settings?.model
                      ? '模型 ' + config.settings.model + ' · 配置 v' + config.version + ' · ' + config.settings.baseUrl
                      : '请先为当前角色配置模型。'
                  )
                );
                const limit = field(box, '每天最多自动整理几次', state.dailyLimit, 'number');
                limit.min = 1;
                limit.max = 6;
                const label = el('label', 'check'),
                  enable = el('input');
                enable.type = 'checkbox';
                enable.checked = state.enabled;
                label.append(enable, document.createTextNode('允许这个角色自动调用当前模型生成草稿'));
                box.append(label);
                box.append(
                  el(
                    'p',
                    'muted',
                    '后续时段读到新正文才整理，可能产生模型费用。普通聊天和角色用量上限仍然生效。编辑阅读计划或更换模型后需要重新授权。'
                  )
                );
                return {limit, enable, configId: config?.id};
              },
              async f => {
                await call('draft.grant', {
                  ...scope,
                  expectedPlanVersion: p.version,
                  expectedVersion: state.version,
                  expectedConfigId: f.configId,
                  enabled: f.enable.checked,
                  dailyLimit: Number(f.limit.value),
                });
              },
              '保存整理授权'
            ),
          'quiet'
        )
      );
    const tabs = el('div', 'actions');
    card.append(tabs);
    for (const [filter, label] of [
      ['pending', '待审草稿（' + state.pendingCount + '）'],
      ['all', '全部整理记录'],
    ]) {
      const tab = button(
        label,
        () => {
          session.draftFilter = filter;
          session.draftCursors = [];
          draw();
        },
        'quiet'
      );
      tab.disabled = state.filter === filter;
      tabs.append(tab);
    }
    if (!state.drafts.length)
      card.append(
        el(
          'p',
          'muted',
          state.filter === 'pending'
            ? '本页没有待处理的草稿。已采纳、放弃和未完成的尝试可在全部整理记录中查看。'
            : '本页没有整理记录。'
        )
      );
    for (const d of state.drafts) {
      const item = el('details', 'runtime-details');
      const status =
        d.decision === 'discarded'
          ? '已放弃'
          : d.unknown
            ? '用量待核对'
            : d.state === 'completed'
              ? d.usable
                ? d.decision === 'approved'
                  ? '已采纳'
                  : '待审阅'
                : '原文或笔记已停用'
              : ['queued', 'running'].includes(d.state)
                ? '整理中'
                : '未生成草稿';
      item.append(el('summary', '', d.day + ' · ' + status + ' · ' + d.url));
      if (d.body) item.append(el('p', '', d.body));
      for (const c of d.citations) item.append(el('p', 'muted', '[' + c.id + '] ' + c.text));
      item.append(
        button(
          '打开这版原文',
          () => {
            session.id = d.readId;
            draw();
          },
          'quiet'
        )
      );
      if (d.state === 'completed' && d.decision === 'pending' && editable)
        for (const [decision, label] of [
          ['approved', '采纳到聊天和记忆书架'],
          ['discarded', '放弃草稿'],
        ]) {
          if (decision === 'approved' && !d.usable) continue;
          item.append(
            button(
              label,
              () =>
                safe(async () => {
                  await call('draft.review', {...scope, taskId: d.id, expectedHash: d.hash, decision});
                  if (context.current()) await refresh();
                }, context.current),
              'quiet'
            )
          );
        }
      card.append(item);
    }
    if (session.draftCursors?.length)
      card.append(
        button(
          '上一页草稿',
          () => {
            session.draftCursors.pop();
            draw();
          },
          'quiet'
        )
      );
    if (state.nextBefore)
      card.append(
        button(
          '下一页草稿',
          () => {
            (session.draftCursors ??= []).push(state.nextBefore);
            draw();
          },
          'quiet'
        )
      );
  }

  function readingPlanPanel(content, scope, state, session, context) {
    const card = el('section', 'card reading-plan-panel');
    card.append(el('h2', '', '这个角色的阅读计划'));
    content.append(card);
    if (state.elsewhere) {
      card.append(el('p', 'muted', '这个角色的计划在另一个私人主题中管理。'));
      return;
    }
    const p = state.plan;
    card.append(
      el(
        'p',
        '',
        p
          ? (p.enabled ? '已启用' : '已暂停') +
              ' · 北京时间 ' +
              p.times.join('、') +
              ' · 今日名额 ' +
              state.used +
              ' / ' +
              p.dailyLimit
          : '尚未建立计划。可以为这个角色选几个公开网页和每天的阅读时间。'
      )
    );
    for (const s of p?.sources || []) card.append(el('p', 'muted', s.url));
    const editable =
      !appState.snapshot.recovery?.isolated &&
      !appState.snapshot.offline?.profile &&
      !appState.snapshot.withdrawals?.blocked;
    if (editable)
      card.append(
        button(p ? '编辑阅读计划' : '建立阅读计划', () => editReadingPlan(scope, state, p ? '' : session.url), 'quiet')
      );
    if (p?.enabled && !appState.snapshot.recovery?.isolated && !appState.snapshot.offline?.profile)
      card.append(
        button(
          '暂停阅读计划',
          () =>
            safe(async () => {
              await call('plan.pause', {...scope, expectedVersion: p.version});
              if (context.current()) await refresh();
            }, context.current),
          'quiet'
        )
      );
    if (state.slots.length) {
      const labels = {
        claimed: '正在检查',
        new: '首次读到',
        changed: '有新版待整理',
        unchanged: '正文未变',
        skipped: '已跳过',
        failed: '未取得正文',
        unknown: '请求结果未知',
      };
      const history = el('details', 'runtime-details');
      history.append(el('summary', '', '最近的计划检查（' + state.slots.length + '）'));
      for (const slot of state.slots) {
        const row = el(
          'p',
          '',
          slot.day +
            ' ' +
            slot.time +
            ' · ' +
            labels[slot.state] +
            ' · ' +
            slot.source_url +
            ' · ' +
            (slot.detail || '')
        );
        if (slot.read_id)
          row.append(
            button(
              '打开对应原文',
              () => {
                session.id = slot.read_id;
                draw();
              },
              'quiet'
            )
          );
        history.append(row);
      }
      card.append(history);
    }
  }

  async function drawStudy(content, context) {
    const r = role();
    if (!r) {
      content.append(el('p', 'empty', '先创建一位伙伴，再一起阅读。'));
      return;
    }
    const bar = selectRole(content);
    const topics = await call('web.topics', {roleId: r.id});
    if (!context.current()) return;
    if (!topics.length) {
      content.append(el('p', 'wide-note', '请先创建本机私人主题。'));
      return;
    }
    if (!topics.some(t => t.room === context.room)) {
      appState.room = topics[0].room;
      appState.selectionGeneration++;
      return draw();
    }
    const topic = selector(
      bar,
      '阅读主题',
      topics.map(t => ({value: t.room, label: t.name})),
      context.room
    );
    topic.onchange = () => {
      appState.room = topic.value;
      appState.selectionGeneration++;
      draw();
    };
    const scope = {roleId: r.id, room: context.room},
      key = JSON.stringify(scope);
    if (!studySessions.has(key)) studySessions.set(key, {url: '', id: null, busy: false, error: ''});
    const session = studySessions.get(key),
      inScope = () => appState.view === 'study' && appState.selected === r.id && appState.room === scope.room;
    const stopped =
      appState.snapshot.offline?.profile ||
      appState.snapshot.withdrawals?.blocked ||
      appState.snapshot.integrity?.externalBlocked ||
      appState.snapshot.recovery?.isolated ||
      appState.snapshot.runtime?.paused ||
      topics.find(t => t.room === scope.room)?.state !== 'active';
    const run = async (action, args = {}) => {
      if (session.busy) return;
      session.busy = true;
      session.error = '';
      if (inScope()) void draw();
      try {
        const result = await call(action, {...scope, ...args});
        if (result.readId) session.id = result.readId;
      } catch (error) {
        session.error = error.message;
      } finally {
        session.busy = false;
        if (inScope()) await draw();
      }
    };
    const [list, planState, drafts] = await Promise.all([
      call('web.list', scope),
      call('plan.status', scope),
      call('draft.status', {
        ...scope,
        filter: session.draftFilter || 'pending',
        before: session.draftCursors?.at(-1) ?? null,
      }),
    ]);
    if (!context.current()) return;
    const top = el('section', 'intro'),
      copy = el('div');
    copy.append(
      el('h2', '', '和' + r.name + '一起读一页'),
      el('p', '', '先看网页原文，再让伙伴写下理解。原文和笔记归当前角色及主题所有。')
    );
    top.append(copy);
    content.append(top);
    const inputCard = el('section', 'card'),
      input = field(inputCard, '公开网页地址', session.url, 'url', 'https://…');
    input.oninput = () => {
      session.url = input.value;
    };
    const read = button('读取网页', () => run('web.read', {url: input.value}), 'primary');
    read.disabled = !!stopped || session.busy;
    inputCard.append(
      el(
        'p',
        'muted',
        stopped
          ? '当前资料或主题已停止外部读取。'
          : '读取公开 HTTPS 静态正文，每次请求计一次工具额度。手动生成摘要或单独启用自动整理会调用模型。'
      ),
      read
    );
    if (session.busy) inputCard.append(el('p', 'wide-note', '正在处理本次操作…'));
    if (session.error) {
      const e = el('p', 'wide-note', session.error);
      e.setAttribute('role', 'alert');
      inputCard.append(e);
    }
    content.append(inputCard);
    readingPlanPanel(content, scope, planState, session, context);
    if (!planState.elsewhere) studyDraftPanel(content, scope, planState.plan, drafts, session, context, !stopped);
    if (!list.length) {
      content.append(el('p', 'empty', '还没有阅读记录。'));
      return;
    }
    const shelf = el('section', 'card');
    shelf.append(el('h3', '', '本主题的阅读记录'));
    for (const t of list) {
      const entry = el('p');
      const desc =
        t.state === 'completed'
          ? '已取得原文'
          : t.status
            ? 'HTTP ' + t.status + ' · 未完成读取'
            : t.reason === 'BUDGET_EXCEEDED'
              ? '网页工具额度已达限额'
              : ['queued', 'running'].includes(t.state)
                ? '正在读取'
                : '未完成读取';
      entry.append(el('span', '', desc + ' · ' + new Date(t.created).toLocaleString() + ' · ' + t.url + ' '));
      if (t.state === 'completed')
        entry.append(
          button(
            '查看原文',
            () => {
              session.id = t.id;
              draw();
            },
            'quiet'
          )
        );
      shelf.append(entry);
    }
    content.append(shelf);
    const id = session.id || list.find(x => x.state === 'completed')?.id;
    if (!id) return;
    const page = await call('web.view', {...scope, readId: id});
    if (!context.current()) return;
    const args = {readId: id, expectedHash: page.textHash};
    const article = el('section', 'card');
    article.append(
      el('h2', '', page.title),
      el(
        'p',
        'muted',
        '来源 ' + page.finalUrl + (page.finalUrl !== page.requestedUrl ? ' · 原地址 ' + page.requestedUrl : '')
      ),
      el(
        'p',
        'muted',
        (page.author ? '作者 ' + page.author : '网页未提供作者信息') + ' · ' + new Date(page.readAt).toLocaleString()
      ),
      el('h3', '', '实际读到的原文')
    );
    for (const para of page.paragraphs) article.append(el('p', '', '[' + para.id + '] ' + para.text));
    if (page.truncated) article.append(el('p', 'wide-note', '只保留了读取范围内的段落或节选。'));
    if (!page.usable) article.append(el('p', 'wide-note', '原资料保留供核对，已停止自动引用。'));
    const active = !stopped && page.usable && !session.busy;
    const actions = el('div', 'card-footer');
    if (active && !planState.elsewhere)
      actions.append(
        button('用这份原文设置计划', () => editReadingPlan(scope, planState, page.requestedUrl, page), 'quiet')
      );
    const replace = button(
      '重新读取并替代这版',
      () => run('web.read', {replaces: id, expectedHash: page.textHash}),
      'quiet'
    );
    const withdraw = button('撤回这份原文', () => run('web.withdraw', args), 'quiet');
    replace.disabled = !active;
    withdraw.disabled =
      session.busy ||
      !!appState.snapshot.recovery?.isolated ||
      !!appState.snapshot.withdrawals?.blocked ||
      !page.usable;
    actions.append(replace, withdraw);
    article.append(actions);
    content.append(article);
    const panel = el('section', 'card');
    panel.append(el('h2', '', r.name + '的学习笔记'));
    const unknown = !!page.summary?.retry?.requiresAcknowledgement;
    const retryArgs = {
      ...args,
      retryOf: page.summary?.retry?.taskId || page.summary?.taskId || null,
      acknowledgeUnknown: unknown,
    };
    if (page.summary?.state === 'completed' && page.summary.content) {
      panel.append(
        el('p', '', page.summary.content),
        el(
          'p',
          'muted',
          page.note
            ? page.note.usable
              ? '已保存到记忆书架。'
              : '记忆书架中已有历史记录，现已停止自动引用。'
            : '摘要已生成，尚未保存到记忆书架。'
        )
      );
      const save = button(
        '保存到记忆书架',
        () => run('web.save', {...args, summaryTaskId: page.summary.taskId}),
        'primary'
      );
      save.disabled = !active || !!page.note || !page.summary.usable;
      panel.append(save);
      if (active && !page.summary.usable)
        panel.append(
          button(
            unknown ? '接受可能的重复费用，另起一次摘要' : '重新整理当前原文',
            () => run('web.summarize', retryArgs),
            'quiet'
          )
        );
    } else {
      const summarize = button(
        unknown ? '接受可能的重复费用，另起一次摘要' : page.summary ? '另起一次摘要' : '生成带引用的摘要',
        () => run('web.summarize', retryArgs),
        'primary'
      );
      summarize.disabled =
        !active || page.summary?.retry?.pending || ['queued', 'running'].includes(page.summary?.state);
      panel.append(
        el(
          'p',
          'muted',
          unknown
            ? '上次模型提交结果未知，用量预留仍在。再次生成会使用一份新的调用预算。'
            : page.summary
              ? '上一次摘要仍在处理或未完成。原文已单独保存。'
              : '请伙伴根据这份原文整理自己的理解，并标明段落编号。'
        ),
        summarize
      );
    }
    content.append(panel);
  }

  return {drawBili, drawStudy, studySessions};
}
