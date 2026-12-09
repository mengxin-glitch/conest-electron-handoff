import {dailyPrivateScope} from '../daily-convergence.js';

export function createMemorySocialView(appCtx) {
  const {
    addConversationSelector,
    button,
    call,
    candidateOriginalButton,
    choose,
    coreEdition,
    dailyHistory,
    draw,
    el,
    field,
    isCoreEdition,
    isDailyConvergence,
    isFriend,
    isReview,
    markReview,
    memoryCandidateCard,
    memoryDisplayContent,
    notify,
    openEditor,
    prepareShare,
    refresh,
    reviewArchive,
    reviewWritable,
    role,
    safe,
    sceneControls,
    sectionHead,
    selectRole,
    selector,
    state: appState,
    studySessions,
  } = appCtx;

  async function drawContacts(content, context) {
    const r = role();
    selectRole(content);
    const data = await call('contact.status', {roleId: r.id});
    if (!context.current()) return;
    const p = data.policy,
      card = el('section', 'card');
    card.append(
      el('h2', '', r.name + '的主动联系'),
      el(
        'p',
        '',
        p.enabled
          ? (data.authorizationCurrent ? '已启用 · ' : '等待重新核对 · ') + (data.reason || '条件已就绪')
          : '已关闭'
      ),
      el('p', 'muted', '允许她在指定时段考虑是否联系你；她也可以选择本次不联系。你主动发来消息时，自动联系会让位。')
    );
    if (data.warning) card.append(el('p', 'wide-note', data.warning));
    card.append(
      el(
        'p',
        '',
        p.start +
          '—' +
          p.end +
          ' · ' +
          p.timeZone +
          ' · 至少间隔' +
          p.minIntervalMinutes +
          '分钟 · 每周期最多' +
          p.dailyLimit +
          '次'
      ),
      el(
        'p',
        'muted',
        '本周期已用' +
          data.used +
          '次联系机会。生成、跳过或未完成都保留本次机会；不因重启或改时区清零。模型用量另按“运行与预算”的北京时间计量。'
      )
    );
    if (p.enabled && data.clock.eligibleAfter > data.now)
      card.append(
        el(
          'p',
          'muted',
          '最早于 ' +
            new Date(data.clock.eligibleAfter).toLocaleString('zh-CN', {timeZone: p.timeZone}) +
            '（' +
            p.timeZone +
            '）重新考虑，届时仍须满足允许时段与额度。'
        )
      );
    if (p.dndUntil > data.now)
      card.append(
        el(
          'p',
          'wide-note',
          '勿扰至 ' + new Date(p.dndUntil).toLocaleString('zh-CN', {timeZone: p.timeZone}) + '（' + p.timeZone + '）'
        )
      );
    const actions = el('div', 'card-footer');
    actions.append(
      button('编辑联系设置', () => safe(() => editContact(r.id))),
      button(
        '模型设置',
        () => {
          choose(r.id);
          appState.view = 'settings';
          draw();
        },
        'quiet'
      ),
      button(
        '运行限额',
        () => {
          appState.view = 'runtime';
          draw();
        },
        'quiet'
      )
    );
    if (p.version) {
      if (p.enabled)
        actions.append(
          button('关闭主动联系', () =>
            safe(async () => {
              await call('contact.save', {
                roleId: r.id,
                expectedVersion: p.version,
                enabled: false,
                rules: contactRules(p),
              });
              await refresh();
            })
          )
        );
      actions.append(
        button('今天先不提醒', () =>
          safe(async () => {
            await call('contact.dnd', {roleId: r.id, expectedVersion: p.version, today: true});
            await refresh();
          })
        )
      );
      if (p.dndUntil > data.now)
        actions.append(
          button('结束勿扰', () =>
            safe(async () => {
              await call('contact.dnd', {roleId: r.id, expectedVersion: p.version, until: 0});
              await refresh();
            })
          )
        );
    }
    card.append(actions);
    content.append(card);
    const list = el('section', 'card');
    list.append(
      el('h2', '', '这位伙伴的联系记录'),
      el(
        'p',
        'muted',
        '来源是共栖联系规则，不是你的来信。提议保存在原个人对话，不会自动写入长期记忆或共同纪事。桌面提示只含名字和入口，系统可能不显示提示。'
      )
    );
    if (!data.events.length) list.append(el('p', 'empty', '还没有主动联系事件。'));
    const labels = {
      queued: '已排队',
      preparing: '正在准备本次联系',
      ready: '有一条联系提议',
      declined: '本次没有提出联系',
      cancelled: '本次联系已取消',
      failed: '本次联系未完成',
      expired: '本次机会已过期',
      unknown: '结果待核对，暂不重复请求',
    };
    const reasons = {
      BUDGET_EXCEEDED: '本次实际所需额度超出了运行限额。',
      ROLE_BUDGET_EXCEEDED: '这位伙伴今天的用量额度不足。',
      BUDGET_QUOTE: '当前模型的费用上界尚未核对。',
      CONTACT_CHANGED: '本次联系的授权或条件发生了变化。',
      CONTEXT_INVALIDATED: '本次依据或私人范围已变化，结果没有采用。',
      CONTACT_USER_ACTIVITY: '你的新来信优先，本次自动联系已让位。',
      CONTACT_DND: '你设置了勿扰，本次联系已停止。',
      CONTACT_STOPPED: '本机联系调度已停止。',
      CONTACT_RESTARTED: '上次未开始的联系已取消，不在重开后补发。',
      CONTACT_RECORD_MISMATCH: '联系与任务记录需要核对，暂不继续执行。',
      MODEL_RESULT_DISCARDED: '本次模型结果未能按联系规则采用。',
    };
    for (const event of data.events) {
      const row = el('article', 'wide-note');
      row.dataset.contactEventId = event.id;
      row.append(
        el('strong', '', labels[event.state] || '记录待核对'),
        el(
          'p',
          'muted',
          new Date(event.created).toLocaleString('zh-CN', {timeZone: p.timeZone}) +
            ' · 规则触发' +
            (event.decision === 'seen'
              ? ' · 已查看'
              : event.decision === 'ignored'
                ? ' · 已忽略'
                : event.decision === 'abandoned'
                  ? ' · 已放弃本次'
                  : '')
        )
      );
      if (reasons[event.reason]) row.append(el('p', 'muted', reasons[event.reason]));
      if (event.state === 'ready' && !event.usable)
        row.append(el('p', 'muted', '这条提议的依据或私人范围已变化，当前不显示正文；你仍可忽略这一次。'));
      if (event.usable) {
        const body = el('p', '', event.body);
        body.dataset.contactBody = 'true';
        row.append(body);
        row.append(
          button('到个人对话回应', () =>
            safe(async () => {
              await call('contact.review', {roleId: r.id, id: event.id, decision: 'seen'});
              choose(r.id);
              appState.view = 'chat';
              await refresh();
            })
          )
        );
      }
      if (event.state === 'ready' && event.decision === 'pending')
        row.append(
          button(
            '忽略这一次',
            () =>
              safe(async () => {
                await call('contact.review', {roleId: r.id, id: event.id, decision: 'ignored'});
                await refresh();
              }),
            'quiet'
          )
        );
      if (event.state === 'unknown' && event.decision === 'pending')
        row.append(
          button('核对并放弃本次', () =>
            openEditor(
              '放弃本次未确认联系',
              box => {
                box.append(
                  el(
                    'p',
                    'wide-note',
                    '放弃不会重试，也不会撤销已经发生的模型请求或释放未知用量。请留下你核对到的情况。'
                  )
                );
                return {note: field(box, '核对说明', '', 'textarea')};
              },
              async f => {
                await call('contact.review', {roleId: r.id, id: event.id, decision: 'abandoned', note: f.note.value});
              }
            )
          )
        );
      list.append(row);
    }
    content.append(list);
  }

  function contactRules(p) {
    return Object.fromEntries(['timeZone', 'start', 'end', 'minIntervalMinutes', 'dailyLimit'].map(k => [k, p[k]]));
  }

  async function editContact(roleId) {
    const data = await call('contact.status', {roleId}),
      p = data.policy,
      r = appState.snapshot.roles.find(r => r.id === roleId);
    if (!r) return;
    openEditor(
      r.name + '的联系设置',
      box => {
        box.append(
          el('p', 'muted', '保存偏好不等于授权。只有你明确勾选启用，且模型、限额与当前资料就绪，才安排下一次机会。')
        );
        const f = {
          timeZone: field(box, '时区', p.timeZone),
          start: field(box, '允许开始', p.start, 'time'),
          end: field(box, '允许结束', p.end, 'time'),
          minIntervalMinutes: field(box, '最短间隔（分钟）', p.minIntervalMinutes, 'number'),
          dailyLimit: field(box, '每周期最多机会数', p.dailyLimit, 'number'),
        };
        f.minIntervalMinutes.min = 30;
        f.minIntervalMinutes.max = 10080;
        f.dailyLimit.min = 1;
        f.dailyLimit.max = 6;
        const enable = el('input');
        enable.type = 'checkbox';
        enable.checked = !!data.authorizationCurrent && !data.enableReason;
        enable.disabled = !!data.enableReason;
        const label = el('label', 'check');
        label.append(enable, document.createTextNode('启用这位伙伴的主动联系'));
        box.append(label);
        f.enabled = enable;
        box.append(el('p', 'wide-note', data.enableReason || '模型与运行限额已配置，实际连接与生活体验仍需使用验证。'));
        if (data.model?.settings)
          box.append(
            el(
              'p',
              'muted',
              '本次核对模型：' +
                (data.model.settings.model || '未配置') +
                '；服务：' +
                (data.model.settings.baseUrl || '未配置')
            )
          );
        box.append(
          el(
            'p',
            'muted',
            '保存后至少等待一个所设间隔再考虑联系，不补发离线期间的提醒。更换时区保留当前次数周期。你随时可以关闭、勿扰或暂停全部。'
          )
        );
        return f;
      },
      async f => {
        await call('contact.save', {
          roleId,
          expectedVersion: p.version,
          expectedConfigId: data.modelId,
          expectedBudgetId: data.budgetId,
          enabled: f.enabled.checked,
          rules: {
            timeZone: f.timeZone.value,
            start: f.start.value,
            end: f.end.value,
            minIntervalMinutes: Number(f.minIntervalMinutes.value),
            dailyLimit: Number(f.dailyLimit.value),
          },
        });
        notify(f.enabled.checked ? '联系设置已启用；不会立即补发提醒。' : '联系偏好已保存，主动联系保持关闭。');
      }
    );
  }

  function editMemory(data) {
    openEditor(
      data.id ? '修正记忆' : '记下一件事',
      box => {
        const f = {
          kind: selector(
            box,
            '这条记录的性质',
            [
              {value: 'inference', label: '待确认判断 / 未核实说法'},
              {value: 'observation', label: '交流观察：只确认说过或记过'},
              {value: 'external', label: '外部资料 / 转述'},
              {value: 'fiction', label: '虚构剧情'},
            ],
            data.claim?.kind || 'inference'
          ),
          content: field(box, '记忆内容', data.content || '', 'textarea'),
          time: field(
            box,
            '事件时间（不确定可留空）',
            data.claim?.eventTimeText === '不详' ? '' : data.claim?.eventTimeText || ''
          ),
          origin: field(box, '外部出处（没有可留空）', data.claim?.origin || ''),
        };
        f.world = field(
          box,
          '所属剧情',
          data.worldId || data.claim?.worldId ? '当前或原记录的剧情实例' : '尚未选择剧情会话'
        );
        f.world.readOnly = true;
        f.content.maxLength = 1600;
        box.append(
          el(
            'p',
            'muted',
            '保存不等于证明事实。修正会保留版本和原来源关系；来源未核对的旧资料继续待整理。单条最多 1600 字。'
          )
        );
        return f;
      },
      async (f, session) => {
        if (f.kind.value === 'fiction' && !data.worldId && !data.claim?.worldId)
          throw new Error('请先创建或选择剧情会话，再记录虚构内容');
        await call(data.id ? 'memory.revise' : 'memory.save', {
          id: data.id,
          roleId: data.roleId,
          room: data.room,
          sourceId: data.sourceId,
          expectedVersionId: data.versionId,
          content: f.content.value,
          kind: f.kind.value,
          eventTimeText: f.time.value,
          origin: f.origin.value,
          worldId: f.kind.value === 'fiction' ? data.worldId || data.claim?.worldId : null,
        });
        if (session.current()) notify('记忆已保存');
      }
    );
  }

  async function showMemorySource(r, m, id, context, providedSource = null, {readOnly = false} = {}) {
    const source = providedSource || (await call('memory.source', {roleId: r.id, room: m.room, id}));
    if (!context.current()) return;
    const dialog = markReview(el('dialog'), 'memory-source-dialog'),
      body = markReview(el('pre', 'wide-note', source.body), 'memory-source-body');
    if (isReview()) dialog.setAttribute('aria-label', '来源原文');
    body.style.whiteSpace = 'pre-wrap';
    dialog.append(
      el('h2', '', '来源原文'),
      el(
        'p',
        'muted',
        (source.noteVersion ? '第' + source.noteVersion + '版记事的来源 · ' : '') +
          '版本 ' +
          source.version +
          ' · ' +
          ({active: '可核对', retracted: '已撤回', needs_review: '待整理'}[source.status] || '状态待核对')
      ),
      body,
      button('关闭', () => dialog.close())
    );
    if (!readOnly && !appState.snapshot.integration?.archive && source.status !== 'retracted')
      dialog.append(
        markReview(
          button('停用这个来源', () =>
            safe(async () => {
              await call('memory.source.retract', {roleId: r.id, room: m.room, id});
              dialog.close();
              await refresh(context.current());
            }, context.current)
          ),
          'memory-source-retract'
        )
      );
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }

  async function drawMemory(content, context) {
    const r = role(),
      bar = selectRole(content),
      activeRoom = context.room,
      data = await call('history', {roleId: r.id, room: activeRoom});
    if (!context.current()) return;
    if (!isFriend() || activeRoom !== 'desktop' || data.rooms?.some(item => item.room !== 'desktop'))
      addConversationSelector(bar, data, activeRoom);
    if (!isFriend()) sceneControls(content, bar, r, data, context);
    const exportButton = button(
      '导出可用记忆',
      () =>
        safe(async () => {
          const result = await call('memory.export', {roleId: r.id, room: activeRoom});
          if (context.current() && !result.cancelled)
            notify('已导出' + result.count + '条；另有' + result.excluded + '条待整理、已撤回或当前不可用记录未导出。');
        }, context.current),
      'quiet'
    );
    exportButton.disabled = !!appState.snapshot.withdrawals?.blocked;
    if (!appState.snapshot.integration || reviewWritable()) bar.append(exportButton);
    const add = appState.snapshot.integration?.archive
      ? null
      : markReview(
          button('＋ 记下一件事', () =>
            editMemory({roleId: r.id, room: activeRoom, worldId: data.conversation?.worldId})
          ),
          'memory-add'
        );
    sectionHead(content, appState.snapshot.integration?.archive ? '原有记忆' : '可查看、可修正的记忆', add);
    content.append(
      el(
        'p',
        'muted',
        reviewArchive()
          ? '在这里查阅副本保留的记忆和来源。'
          : isReview()
            ? '性质、来源与可见范围分别记录。撤回会停止后续使用，并让依赖这条记忆的在途内容失效。'
            : '性质、来源与可见范围分别记录。撤回会停止后续使用并使相关在途内容失效；已发到QQ的内容不会因此自动收回。本轮不做物理删除或旧备份清理。'
      )
    );
    if (!appState.snapshot.integration?.archive)
      content.append(
        el(
          'p',
          'muted',
          '撤回某条记忆不会连带停用同一条原聊天。若希望原话也不再带入新请求，请在「查看来源」里选择停用来源。'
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
      content.coreEditionRefresh = coreEdition.mountMemory(content, {roleId: r.id, surface: 'shelf', context});
    }
    const recapScope =
      isDailyConvergence() && !data.conversation?.worldId
        ? dailyPrivateScope(data.conversation, r.id, activeRoom)
        : null;
    if (recapScope) {
      const recap = dailyHistory.recap({
        scope: recapScope,
        context,
        roleName: r.name,
        locate: messageId => {
          if (!context.current()) return;
          appState.navigationGeneration++;
          appState.dailyHistoryJump = {...recapScope, messageId};
          appState.view = 'chat';
          return draw();
        },
      });
      content.dailyRecapRefresh = recap.refresh;
      content.append(recap.panel);
    }
    const list = el('div', 'memory-list');
    if (!data.memories.length) list.append(el('div', 'empty', '记忆书架还是空的。可以从一件重要的小事开始。'));
    for (const m of data.memories) {
      const item = markReview(
          el('article', 'memory-item ' + (m.status === 'retracted' ? 'retracted' : '')),
          'memory',
          m.id
        ),
        label =
          m.claim?.kind === 'fiction'
            ? '虚构剧情 · ' + (data.conversation?.worldId === m.claim.worldId ? data.conversation.name : '其他剧情实例')
            : m.label || '性质待整理';
      item.append(
        el('small', '', label + ' · 版本 ' + (m.version || '—') + (m.status === 'retracted' ? ' · 已撤回' : '')),
        el('p', '', memoryDisplayContent(m))
      );
      const roleChoice = m.claim?.proposal?.format === 2;
      if (m.claim?.creationMethod === 'role_proposal_owner_accepted')
        item.append(
          el(
            'p',
            'muted',
            roleChoice
              ? '原话陈述者：' + r.name + ' · 由' + r.name + '提议 · 你已采纳并保存'
              : '由' + r.name + '提议 · 你已采纳并保存 · 原话陈述者：你；只确认说过，不证明内容属实'
          )
        );
      if (m.claim?.creationMethod === 'story_progress_choice')
        item.append(el('p', 'muted', '由' + r.name + '选择保留 · 真实共创进展，附对应交流与保存记录'));
      if (m.claim?.sourceKind === 'home_event') {
        const when =
          m.claim?.eventTimeText && m.claim.eventTimeText !== '不详'
            ? m.claim.eventTimeText
            : m.claim?.occurredAt
              ? new Date(m.claim.occurredAt).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai'})
              : '';
        item.append(
          el(
            'p',
            'muted',
            '家里发生的事' +
              (when ? ' · ' + when : '') +
              ' · 世界端记录，可查看来源；撤回后停止用于回忆，原事件保留并标为已停用。'
          )
        );
      }
      if (m.withdrawalRecorded) item.append(el('p', 'muted', '这个旧版本已停止自动引用，原记录保留供核对。'));
      else if (m.usable === false && m.status !== 'retracted')
        item.append(el('p', 'muted', '来源或范围尚未满足，本条当前不用于自动回忆。'));
      if (m.claim?.reviewState === 'needs_review') item.append(el('p', 'muted', '旧资料尚未核对，不会自动带入模型。'));
      const actions = el('div', 'actions');
      if (m.claim?.proposal?.id && m.usable)
        actions.append(
          candidateOriginalButton(r, m.claim.proposal.id, context, roleChoice ? '查看她的完整回复' : '查看你的原话')
        );
      if (m.sourceIds?.length)
        actions.append(
          markReview(
            button('查看来源', () => safe(() => showMemorySource(r, m, m.sourceIds[0], context), context.current)),
            'memory-source',
            m.sourceIds[0]
          )
        );
      if (!isReview() && m.claim?.reading?.readId) {
        const reading = m.claim.reading;
        item.append(el('p', 'muted', '网页笔记 · ' + reading.paragraphIds.join('、') + ' · ' + (m.claim.origin || '')));
        actions.append(
          button(
            '查看阅读原文',
            () => {
              const key = JSON.stringify({roleId: r.id, room: m.room}),
                session = studySessions.get(key) || {url: '', busy: false, error: ''};
              session.id = reading.readId;
              studySessions.set(key, session);
              appState.view = 'study';
              draw();
            },
            'quiet'
          )
        );
      }
      if (!appState.snapshot.integration?.archive && m.status === 'active')
        actions.append(
          markReview(
            button('修正', () =>
              editMemory({
                id: m.id,
                roleId: r.id,
                room: m.room,
                content: m.content,
                claim: m.claim,
                versionId: m.version_id,
                worldId: data.conversation?.worldId,
              })
            ),
            'memory-edit',
            m.id
          ),
          markReview(
            button('撤回', () =>
              safe(async () => {
                await call('memory.revise', {
                  id: m.id,
                  roleId: r.id,
                  expectedVersionId: m.version_id,
                  status: 'retracted',
                });
                await refresh(context.current());
              }, context.current)
            ),
            'memory-retract',
            m.id
          )
        );
      if ((!appState.snapshot.integration || reviewWritable()) && m.status === 'active' && m.usable !== false)
        actions.append(button('分享摘要', () => prepareShare(r, m)));
      item.append(actions);
      list.append(item);
    }
    content.append(list);
    if (activeRoom === 'desktop' && !appState.snapshot.offline?.profile) {
      const memories = new Map(data.memories.map(m => [m.id, m]));
      const history = el('details', 'card memory-candidate-history'),
        rows = el('div'),
        summary = el('summary', '', '她提议过的记忆'),
        more = button('更早的提议', () => safe(() => loadMore(), context.current), 'quiet');
      let before;
      const loadMore = async () => {
        more.disabled = true;
        try {
          const page = await call('memory.candidates', {roleId: r.id, ...(before ? {before} : {})});
          if (!context.current()) return;
          for (const p of page) rows.append(memoryCandidateCard(p, r, context, memories));
          if (!before && !page.length)
            rows.append(el('p', 'muted', '还没有记忆提议。可在普通对话发送前让她考虑一次。'));
          before = page.at(-1)?.sequence;
          more.hidden = page.length < 60;
        } finally {
          more.disabled = false;
        }
      };
      history.append(summary, el('p', 'muted', '提议和采纳分别记录；只有采纳的有效记录才进入长期记忆。'), rows, more);
      content.append(history);
      await loadMore();
    }
  }

  function editAccount(a) {
    if (!appState.snapshot.roles.length) {
      notify('先创建一个角色，再为它接入QQ');
      return;
    }
    openEditor(
      a ? '编辑 Snow 接入' : '连接一个QQ账号',
      box => {
        const f = {
          name: field(box, '接入名称', a?.name || 'Snow 接入'),
          role: selector(
            box,
            '交给哪个角色',
            appState.snapshot.roles.map(r => ({value: r.id, label: r.name})),
            a?.role_id || appState.selected
          ),
          url: field(box, 'Snow 的 WebSocket 地址', a?.ws_url || 'ws://127.0.0.1:3001'),
          token: field(box, '连接令牌（留空保留原值）', '', 'password'),
          self: field(box, 'QQ账号（用于核对，建议填写）', a?.self_id || ''),
          owners: field(box, '允许自动回复的主人QQ号', a?.owners?.join(' ') || '', 'text', '多个号码用空格分开'),
        };
        const label = el('label', 'check'),
          check = el('input');
        check.type = 'checkbox';
        check.checked = a?.reply_enabled || false;
        label.append(check, document.createTextNode('启用主人私聊自动回复（初始关闭）'));
        box.append(label, el('p', 'muted', '先用仅接收模式核对消息。准备切换时，停用旧程序对同一账号的自动回复。'));
        f.reply = check;
        return f;
      },
      async (f, session) => {
        await call('account.save', {
          id: a?.id,
          name: f.name.value,
          roleId: f.role.value,
          wsUrl: f.url.value,
          token: f.token.value,
          selfId: f.self.value,
          owners: f.owners.value,
          replyEnabled: f.reply.checked,
        });
        if (session.current()) notify('接入配置已保存，点击连接即可开始');
      }
    );
  }

  function drawAccounts(content) {
    if (appState.snapshot.offline?.profile) {
      sectionHead(content, '离线模拟账号');
      content.append(el('p', 'wide-note', '这些号码只用于本机群聊演练。真实 Snow 接入在这份演练资料中关闭。'));
      for (const a of appState.snapshot.accounts) {
        const card = el('article', 'card');
        card.append(
          el('h3', '', a.self_id || a.name),
          el(
            'p',
            'muted',
            (appState.snapshot.roles.find(r => r.id === a.role_id)?.name || '角色') +
              ' · ' +
              (appState.snapshot.offline.active ? '模拟账号' : '演练记录')
          )
        );
        content.append(card);
      }
      return;
    }
    const intro = el('div', 'intro'),
      copy = el('div');
    copy.append(
      el('h2', '', 'QQ是入口，角色有自己的家。'),
      el(
        'p',
        '',
        '连接你已经登录的SnowLuma。每个账号绑定一个角色，消息和记忆分别保存。初始只接收，确认后再开启主人私聊回复。'
      )
    );
    intro.append(copy);
    content.append(intro);
    sectionHead(
      content,
      '账号与连接',
      button('＋ 添加 Snow 接入', () => editAccount(), 'primary')
    );
    for (const a of appState.snapshot.accounts) {
      const card = el('article', 'card account-card'),
        desc = el('div', 'description'),
        title = el('h3', '', a.name),
        dot = el('span', 'status-dot ' + (a.status === 'connected' ? 'online' : ''));
      title.prepend(dot);
      desc.append(
        title,
        el(
          'p',
          '',
          (appState.snapshot.roles.find(r => r.id === a.role_id)?.name || '角色') +
            ' · ' +
            (a.status === 'connected' ? 'Snow已连接' : a.status === 'connecting' ? '正在连接' : '尚未连接') +
            ' · ' +
            (a.login ? 'QQ登录已核对' : 'QQ登录未确认')
        ),
        el(
          'p',
          '',
          a.reply_enabled
            ? appState.snapshot.runtime?.automatic
              ? '主人私聊自动回复已启用'
              : '已允许主人回复 · 尚需在运行与预算中开启自动模式'
            : '仅接收观察 · 不会自动发消息'
        )
      );
      const actions = el('div', 'account-actions');
      const toggle = button(!['connected', 'connecting'].includes(a.status) ? '连接' : '断开', () =>
        safe(async () => {
          await call(!['connected', 'connecting'].includes(a.status) ? 'account.connect' : 'account.disconnect', {
            id: a.id,
          });
          await refresh();
        })
      );
      toggle.disabled = !!appState.snapshot.withdrawals?.blocked && !['connected', 'connecting'].includes(a.status);
      actions.append(
        button('编辑', () => editAccount(a)),
        toggle
      );
      card.append(desc, actions);
      content.append(card);
    }
    if (!appState.snapshot.accounts.length)
      content.append(el('div', 'empty', '还没有接入账号。本地桌面对话可以独立使用。'));
  }

  return {drawAccounts, drawContacts, drawMemory, editMemory, showMemorySource};
}
