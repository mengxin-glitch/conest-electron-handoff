export const taskLabels = {
  queued: '排队中',
  running: '处理中',
  ready: '等待发送',
  sending: '已提交，等待回执',
  completed: '已完成',
  failed: '未完成',
  unknown: '结果待核对',
  cancelled: '已停止',
  expired: '已过期',
};

export function createRuntimeView(appCtx) {
  const {
    button,
    call,
    choose,
    draw,
    el,
    field,
    isReview,
    markReview,
    notify,
    openEditor,
    refresh,
    role,
    safe,
    sectionHead,
    selector,
    state: appState,
  } = appCtx;

  function editBudget(budget) {
    openEditor(
      '安排运行限额',
      box => {
        box.append(
          el(
            'p',
            'muted',
            isReview()
              ? '手动对话受限额约束，未知用量继续占用额度。'
              : '先选择限额，再决定是否自动回复。手动对话也受限额约束；未知用量继续占用额度。'
          )
        );
        const mode = selector(
            box,
            '计量方式',
            [
              {value: 'limited', label: '只限制用量与次数 · 不承诺金额封顶'},
              {value: 'amount', label: '金额预留 · 按已核对的单次费用上界'},
            ],
            budget.policy.mode
          ),
          automatic = el('input');
        automatic.type = 'checkbox';
        automatic.checked = !isReview() && budget.configured && budget.policy.automatic;
        const label = el('label', 'check');
        label.append(automatic, document.createTextNode('允许已启用的QQ主人私聊自动回复'));
        if (!isReview()) box.append(label);
        const currency = field(box, '币种（例如 CNY 或 USD）', budget.policy.currency || 'CNY'),
          details = el('details', 'budget-details');
        details.append(el('summary', '', '详细限额 · 五个范围共同生效'));
        const caps = {};
        for (const [level, title] of [
          ['request', '单次调用'],
          ['root', '同一轮触发（含后续尝试）'],
          ['role', '每个角色每天'],
          ['scene', '每个会话每天'],
          ['global', '全部角色每天'],
        ]) {
          const section = el('section', 'budget-section');
          section.append(el('h3', '', title));
          caps[level] = {};
          for (const [key, name] of [
            ['requests', '模型调用次数'],
            ['tokens', '模型用量 token'],
            ['images', '模型附图数量'],
            ['tools', '工具操作次数'],
            ['costMicros', '金额预留上限'],
          ]) {
            const value = budget.policy.limits[level][key];
            caps[level][key] = field(
              section,
              title + ' · ' + name,
              key === 'costMicros' ? value / 1e6 : value,
              'number'
            );
          }
          details.append(section);
        }
        box.append(details);
        const pricing = el('div', 'budget-pricing');
        pricing.append(
          el(
            'p',
            'muted',
            '填写当前配置（含图片模型）每次调用的保守最高费用。程序按此值占用额度，不把token回报当作真实账单；未核对计价时请使用用量模式。不同币种分别记录。'
          )
        );
        const quotes = {};
        for (const r of appState.snapshot.roles.filter(r => r.modelConfig?.status === 'configured')) {
          const q = budget.policy.quotes?.[r.modelConfig.id];
          pricing.append(el('h3', '', r.name + ' · 配置 v' + r.modelConfig.version));
          quotes[r.modelConfig.id] = {
            upper: field(pricing, r.name + ' · 单次最高费用', q ? q.maxCostMicros / 1e6 : '', 'number'),
            source: field(pricing, r.name + ' · 计价依据', q?.source || ''),
            date: field(pricing, r.name + ' · 核对日期', q?.checkedAt || '', 'date'),
          };
        }
        box.append(pricing);
        const update = () => {
          pricing.hidden = mode.value !== 'amount';
          currency.closest('.form-row').style.display = mode.value === 'amount' ? 'flex' : 'none';
          for (const fields of Object.values(caps))
            fields.costMicros.closest('.form-row').style.display = mode.value === 'amount' ? 'flex' : 'none';
        };
        mode.onchange = update;
        update();
        return {mode, automatic, currency, caps, quotes};
      },
      async (f, session) => {
        const limits = {};
        for (const [level, fields] of Object.entries(f.caps)) {
          limits[level] = {};
          for (const [key, input] of Object.entries(fields))
            limits[level][key] = key === 'costMicros' ? Math.floor(Number(input.value) * 1e6) : Number(input.value);
        }
        const quotes = {};
        if (f.mode.value === 'amount')
          for (const [id, q] of Object.entries(f.quotes))
            if (q.upper.value)
              quotes[id] = {
                maxCostMicros: Math.ceil(Number(q.upper.value) * 1e6),
                source: q.source.value,
                checkedAt: q.date.value,
              };
        await call('runtime.budget', {
          policy: {
            mode: f.mode.value,
            automatic: f.automatic.checked,
            currency: f.currency.value.toUpperCase(),
            limits,
            quotes,
            maxDurationMs: budget.policy.maxDurationMs,
          },
        });
        if (session.current()) notify('运行限额已保存；各角色原有的每日上限也继续生效。');
      }
    );
  }

  function inspectTask(task) {
    openEditor(
      '核对这次操作',
      box => {
        box.append(
          el(
            'p',
            'wide-note',
            '目标：' +
              (task.route.userId ? 'QQ ' + task.route.selfId + ' → ' + task.route.userId : '当前本机对话') +
              '。这里只记录你的核对意见，不会自动发送。'
          )
        );
        for (const p of task.parts) {
          const label =
            taskLabels[p.state] || {confirmed: '收到平台回执', not_submitted: '明确未提交'}[p.state] || p.state;
          box.append(el('p', 'muted', '部分 ' + (p.ordinal + 1) + ' · ' + label));
          const preview = field(
            box,
            '冻结内容 ' + (p.ordinal + 1),
            p.kind === 'text'
              ? JSON.parse(p.payload_json).text
              : '[图片附件，内容指纹 ' + p.payload_hash.slice(0, 12) + ']',
            'textarea'
          );
          preview.readOnly = true;
        }
        const part = selector(
            box,
            '这次核对的范围',
            [{value: '', label: '整次操作'}, ...task.parts.map(p => ({value: p.id, label: '部分 ' + (p.ordinal + 1)}))],
            ''
          ),
          outcome = selector(
            box,
            '核对结果',
            [
              {value: 'still_unknown', label: '仍然未知'},
              {value: 'verified_sent', label: '我已核实发送'},
              {value: 'verified_not_sent', label: '我已核实未发送'},
              {value: 'abandoned', label: '放弃后续尝试'},
            ],
            'still_unknown'
          ),
          note = field(box, '核对依据与说明', '', 'textarea');
        box.append(el('p', 'muted', '人工核对会单独保留，不会改写原始平台回执或未知状态。'));
        return {part, outcome, note};
      },
      async (f, session) => {
        await call('runtime.review', {
          taskId: task.id,
          partId: f.part.value || null,
          outcome: f.outcome.value,
          note: f.note.value,
        });
        if (session.current()) notify('核对意见已保存，没有发出新消息。');
      }
    );
  }

  function retryTask(task) {
    openEditor(
      '建立新的发送尝试',
      box => {
        box.append(
          el(
            'p',
            'wide-note',
            '将向原QQ目标 ' +
              task.route.userId +
              ' 重新发送下面选中的原内容。已经确认的部分不会重复发送；未知部分再次发送可能重复。原触发的限额和有效期继续生效。'
          )
        );
        const selected = [];
        for (const part of task.parts.filter(p => p.state !== 'confirmed')) {
          const line = el('label', 'check'),
            check = el('input');
          check.type = 'checkbox';
          line.append(
            check,
            document.createTextNode(
              '部分 ' +
                (part.ordinal + 1) +
                ' · ' +
                (part.kind === 'text' ? JSON.parse(part.payload_json).text : '[图片]').slice(0, 180)
            )
          );
          box.append(line);
          selected.push({id: part.id, check});
        }
        return {selected};
      },
      async (f, session) => {
        await call('runtime.retry', {
          taskId: task.id,
          partIds: f.selected.filter(x => x.check.checked).map(x => x.id),
          acknowledgeUnknown: true,
        });
        if (session.current()) notify('已建立关联原操作的新尝试，可以在队列中跟踪。');
      },
      '确认建立新尝试'
    );
  }

  function reviewTaskKind(task) {
    const action = task.input.action;
    if (action === 'family_reply') return '家庭客厅';
    if (action === 'story_turn') return '故事共创';
    if (action === 'chat_memory_candidate') return '记忆提议';
    if (task.route.kind === 'desktop-group') return '共同空间';
    return task.route.kind === 'desktop' ? '本机私聊' : null;
  }

  const actionKindLabels = {
    web_read: '网页读取',
    web_summary: '网页摘要',
    web_auto_draft: '自动整理草稿',
    bili_feedback: '视频片段反馈',
    bili_public_write: 'B 站公开互动',
  };
  const sourceKindLabels = {
    observe: '仅观察',
    desktop: '本机对话',
    retry_send: '人工新尝试',
  };
  const modelStateLabels = {
    pending: '尚未开始',
    preparing: '准备中',
    submitted: '已提交',
    completed: '得到可用回复',
    failed: '本地未完成',
    unknown: '结果未知',
    cancelled: '已停止',
    not_requested: '未调用',
  };
  const sendStateLabels = {
    not_requested: '未请求',
    pending: '未开始',
    ready: '待提交',
    submitted: '等待回执',
    confirmed: '已收到回执',
    unknown: '结果未知',
    cancelled: '已停止',
  };
  const attemptKindLabels = {model: '模型', send: '发送', media: '图片读取', qq_read: 'QQ读取'};
  const attemptStateLabels = {
    prepared: '准备中',
    submitted: '已提交',
    succeeded: '已收到响应',
    rejected: '明确拒绝',
    unknown: '外部结果未知',
    not_submitted: '明确未提交',
    cancelled: '已取消',
  };

  function describeTaskKind(task) {
    if (isReview()) {
      const kind = reviewTaskKind(task);
      if (kind) return kind;
    }
    if (actionKindLabels[task.input.action]) return actionKindLabels[task.input.action];
    if (task.route.kind === 'onebot-simulation') return '离线群模拟';
    return sourceKindLabels[task.source] || 'QQ消息';
  }

  function describeTaskTarget(task) {
    if (task.route.kind === 'onebot-simulation') return '模拟群 ' + task.route.groupId;
    if (task.route.userId) return '目标QQ ' + task.route.userId;
    return task.route.kind === 'desktop-group' && isReview() ? '本机共同空间' : '本机私人会话';
  }

  function appendRuntimeOverview(content, bar, data, context) {
    const budget = data.budget,
      hero = el('section', 'intro'),
      copy = el('div');
    copy.append(
      el('h2', '', appState.snapshot.runtime?.paused ? '运行已暂停' : '让每一次行动都有着落。'),
      el(
        'p',
        '',
        isReview()
          ? '查看真实模型调用、用量和暂停状态，手动对话也受运行限额约束。'
          : budget.policy.automatic && budget.configured
            ? '已设置自动运行限额。消息依次处理，未知发送保留待核对。'
            : '自动回复尚未开启。手动对话可用，QQ先接收观察。'
      )
    );
    hero.append(
      copy,
      markReview(
        button('设置运行限额', () => editBudget(budget), 'primary'),
        'runtime-budget'
      )
    );
    content.append(hero);
    const summary = el('div', 'runtime-summary');
    for (const [label, value] of [
      ['今日模型请求（含预留）', budget.global.requests],
      ['今日用量（含预留）', budget.global.tokens],
      ['今日工具操作', budget.global.tools],
      ['待核对调用', budget.unknownReservations],
    ]) {
      const card = el('article', 'card');
      card.append(el('small', '', label), el('strong', '', Number(value).toLocaleString()));
      summary.append(card);
    }
    content.append(
      summary,
      el('p', 'muted', '日期按北京时间计算。用量模式不保证金额封顶；金额数据是按配置上界计算的预留，不是供应商账单。')
    );
    for (const money of budget.money || [])
      content.append(
        el(
          'p',
          'muted',
          money.currency +
            ' 已占用金额预留：' +
            (money.global / 1e6).toLocaleString('zh-CN', {maximumFractionDigits: 6})
        )
      );
    if (role()) {
      const paused = data.controls.some(c => c.scope_type === 'role' && c.scope_id === role().id && c.paused);
      bar.append(
        markReview(
          button(paused ? '恢复这个角色' : '暂停这个角色', () =>
            safe(async () => {
              await call(paused ? 'runtime.resume' : 'runtime.stop', {scope: {type: 'role', id: context.roleId}});
              await refresh(context.current());
            }, context.current)
          ),
          'runtime-role-stop'
        )
      );
    }
    for (const c of data.circuits.filter(c => c.paused)) {
      const card = el('div', 'wide-note');
      card.append(
        el('p', '', '有连续未完成的调用，相关模型或接入已暂停。解除后只允许新尝试，未知操作不会自动重发。'),
        button('已检查，解除这项暂停', () =>
          safe(async () => {
            await call('runtime.circuit.reset', {key: c.circuit_key});
            await refresh(context.current());
          }, context.current)
        )
      );
      content.append(card);
    }
    if (!isReview())
      for (const b of data.bindings.filter(
        b => !context.roleId || b.role_id === context.roleId || b.state === 'conflict'
      )) {
        const card = el('div', 'wide-note');
        card.append(
          el('strong', '', 'QQ ' + b.self_id + ' · ' + (b.state === 'conflict' ? '角色归属冲突' : '主接入已指定'))
        );
        for (const a of appState.snapshot.accounts.filter(a => a.login?.id === b.self_id)) {
          const current = a.id === b.active_account_id && b.state === 'active';
          card.append(
            button(current ? a.name + '（当前主接入）' : '使用 ' + a.name + ' 作为主接入', () =>
              safe(async () => {
                await call('runtime.primary', {bindingId: b.id, accountId: a.id});
                await refresh(context.current());
              }, context.current)
            )
          );
        }
        content.append(card);
      }
  }

  function buildRuntimeTaskCard(task, data, context) {
    const card = markReview(el('article', 'card runtime-task'), 'runtime-task', task.id);
    card.append(
      el('h3', '', describeTaskKind(task) + ' · ' + (taskLabels[task.state] || task.state)),
      el('p', 'muted', new Date(task.created).toLocaleString('zh-CN') + ' · ' + describeTaskTarget(task))
    );
    if (task.input.text) card.append(el('p', 'task-preview', task.input.text.slice(0, 240)));
    card.append(
      el(
        'p',
        'muted',
        '模型：' +
          (modelStateLabels[task.model_state] || task.model_state) +
          ' · 发送：' +
          (sendStateLabels[task.send_state] || task.send_state)
      )
    );
    const actions = el('div', 'card-footer');
    if (['queued', 'running', 'ready', 'sending'].includes(task.state))
      actions.append(
        button('暂停这个会话', () =>
          safe(async () => {
            await call('runtime.stop', {scope: {type: 'scene', id: task.scene_id}});
            await refresh(context.current());
          }, context.current)
        )
      );
    const paused = data.controls.some(c => c.scope_type === 'scene' && c.scope_id === task.scene_id && c.paused);
    if (paused)
      actions.append(
        button('恢复这个会话', () =>
          safe(async () => {
            await call('runtime.resume', {scope: {type: 'scene', id: task.scene_id}});
            await refresh(context.current());
          }, context.current)
        )
      );
    if (task.parts.length && ['unknown', 'failed', 'cancelled', 'completed'].includes(task.state))
      actions.append(button('查看内容与核对', () => inspectTask(task, context)));
    if (
      !isReview() &&
      task.parts.length &&
      ['unknown', 'failed', 'cancelled'].includes(task.state) &&
      task.deadline > data.now
    )
      actions.append(button('建立新的发送尝试', () => retryTask(task)));
    if (task.deadline <= data.now && ['unknown', 'failed', 'cancelled', 'expired'].includes(task.state))
      card.append(el('p', 'muted', '原触发已结束，不再从这里重新发送；可以重新提问。'));
    if (task.reviews.length)
      card.append(el('p', 'muted', '已有 ' + task.reviews.length + ' 条人工核对记录（不替代平台回执）'));
    card.append(actions);
    const details = el('details', 'runtime-details');
    details.append(
      el('summary', '', '查看关联与依据'),
      el(
        'p',
        'muted',
        '触发 ' +
          task.root_id +
          ' · 模型配置 ' +
          task.config_id +
          (task.parent_id ? ' · 关联前次 ' + task.parent_id : '')
      )
    );
    for (const a of task.attempts) {
      const kindLabel =
        JSON.parse(a.transport_json || '{}').action === 'web_read' ? '网页读取' : attemptKindLabels[a.kind] || a.kind;
      details.append(el('p', 'muted', kindLabel + ' · ' + (attemptStateLabels[a.state] || a.state)));
    }
    if (task.reason) details.append(el('p', 'muted', '记录原因：' + task.reason));
    card.append(details);
    return card;
  }

  async function drawRuntime(content, context) {
    const bar = el('div', 'toolbar');
    if (appState.snapshot.roles.length) {
      const select = el('select');
      select.setAttribute('aria-label', '运行管理角色');
      markReview(select, 'role-select');
      for (const r of appState.snapshot.roles) {
        const o = el('option', '', r.name);
        o.value = r.id;
        select.append(o);
      }
      select.value = appState.selected || appState.snapshot.roles[0].id;
      select.onchange = () => {
        choose(select.value);
        draw();
      };
      bar.append(select);
    }
    content.append(bar);
    const data = await call('runtime.status', {roleId: context.roleId || null});
    if (!context.current()) return;
    appendRuntimeOverview(content, bar, data, context);
    sectionHead(
      content,
      '最近的处理记录',
      markReview(
        button('刷新记录', () => safe(() => refresh(), context.current)),
        'runtime-refresh'
      )
    );
    const visibleActions = isReview()
      ? ['family_reply', 'story_turn', 'chat_memory_candidate']
      : ['web_read', 'web_summary', 'web_auto_draft', 'bili_feedback', 'bili_public_write'];
    const tasks = data.tasks.filter(
      t =>
        !t.input.maintenance ||
        (visibleActions.includes(t.input.action) && (!isReview() || t.input.family?.mode !== 'preview'))
    );
    if (!tasks.length)
      content.append(el('div', 'empty', '还没有处理记录。发起对话后，可以在这里查看排队、用量和发送结果。'));
    for (const task of tasks) content.append(buildRuntimeTaskCard(task, data, context));
  }

  return {drawRuntime};
}
