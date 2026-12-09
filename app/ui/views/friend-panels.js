export function createFriendPanelsView(appCtx) {
  const {
    button,
    call,
    coreSharePanel,
    el,
    field,
    friendPage,
    isFriend,
    isReview,
    isStandalone,
    notify,
    openReviewModel,
    refresh,
    role,
    safe,
    state: appState,
  } = appCtx;

  function drawFriendPreferences(content) {
    const panel = el('section', 'friend-preferences');
    panel.setAttribute('aria-label', '设置分类');
    const rows = [
      [
        '模型设置',
        isFriend() ? '使用本机示例，或给当前角色配置模型。' : '管理当前伙伴的模型配置。',
        () => (isReview() && role()?.id ? openReviewModel(role().id) : friendPage(role() ? 'settings' : 'roles')),
      ],
      ['伙伴管理', '编辑角色、名称和别名。', () => friendPage('roles')],
      ['运行与预算', '查看用量，暂停或恢复运行。', () => friendPage('runtime')],
      ['备份与恢复', '备份本机资料，查看隔离恢复副本。', () => friendPage('backup')],
    ];
    if (isFriend() && appState.snapshot.integration?.extensions)
      rows.push(['接入', '管理桌面伙伴、语音、世界和本机共享。', () => friendPage('connections')]);
    if (isStandalone() && !isReview()) rows.push(['活动记录', '查看本机运行与消息回执。', () => friendPage('events')]);
    for (const [label, desc, go] of rows) {
      const entry = button(label, () => safe(go), 'friend-preferences__link');
      entry.setAttribute('aria-label', label);
      entry.append(el('small', '', desc));
      panel.append(entry);
    }
    content.append(panel);
  }

  function drawFriendConnections(content, context) {
    const extensions = appState.snapshot.integration?.extensions;
    if (!extensions) return;
    const list = el('div', 'friend-preferences friend-connections');
    if (extensions.pets) {
      const card = el('section', 'card');
      card.append(
        el('h2', '', '桌面伙伴'),
        el('p', 'muted', '已统一为单一 Electron / Vue 透明桌面伙伴窗口；回客厅使用「打开桌面伙伴」即可唤起或收起。')
      );
      list.append(card);
    }
    const voice = extensions.voice;
    const sound = el('section', 'card'),
      heading = el('div', 'section-head');
    heading.append(el('h2', '', '本机语音'));
    const settings = el('p', 'muted', '识别文字先放进原私聊输入框，由你检查后发送。朗读也只在手动点击时播放。');
    const describe = value => (value === 'available' ? '可用' : value === 'unavailable' ? '缺少组件' : '未检测');
    const status = el(
      'p',
      'muted',
      '语音转文字 ' + describe(voice.recognition) + ' · 朗读 ' + describe(voice.synthesis)
    );
    status.setAttribute('role', 'status');
    const toggle = button(
      voice.enabled ? '关闭语音' : '启用本次语音',
      () =>
        safe(async () => {
          toggle.disabled = true;
          try {
            await call(voice.enabled ? 'friend.voice.disable' : 'friend.voice.enable');
            await refresh(context.current());
          } finally {
            toggle.disabled = false;
          }
        }, context.current),
      'quiet'
    );
    toggle.dataset.friendVoiceToggle = '';
    toggle.disabled = voice.state === 'probing' || (!voice.enabled && !!appState.snapshot.safe?.active);
    heading.append(toggle);
    sound.append(heading, settings, status);
    if (voice.reason) sound.append(el('p', 'muted', voice.reason));
    const share = el('section', 'card');
    const shareRole = appState.snapshot.roles.find(r => r.id === extensions.shareScope?.roleId);
    if (extensions.share && shareRole) {
      share.append(
        el('p', 'muted', '仅限本机。持有本次配对码的程序可以向' + shareRole.name + '的原私聊提交来信、核对编号回合。')
      );
      share.append(coreSharePanel(context));
    } else share.append(el('h2', '', '本机共享'), el('p', 'muted', '先恢复小鲸鱼的原私聊，再开启共享。'));
    list.append(sound, share);
    if (extensions.world) {
      const world = extensions.world,
        card = el('section', 'card'),
        head = el('div', 'section-head');
      head.append(el('h2', '', '小屋世界'));
      const toggle = button(
        world.active ? '收起小屋世界' : '打开小屋世界',
        () =>
          safe(async () => {
            toggle.disabled = true;
            try {
              await call(world.active ? 'friend.world.stop' : 'friend.world.start');
              await refresh(context.current());
            } finally {
              toggle.disabled = false;
            }
          }, context.current),
        'quiet'
      );
      toggle.dataset.friendWorldToggle = '';
      toggle.disabled =
        !world.available ||
        ['starting', 'stopping', 'closed'].includes(world.phase) ||
        (!world.active && !!appState.snapshot.safe?.active);
      head.append(toggle);
      card.append(
        head,
        el(
          'p',
          'muted',
          world.active
            ? '正在使用这份资料里的家。'
            : world.available
              ? '已就绪 · 打开后与这个客厅共用同一份家事。'
              : '当前候选缺少世界资源。'
        )
      );
      list.append(card);
    }
    if (extensions.qq) drawFriendQqCard(list, context, extensions.qq);
    if (extensions.activities) drawFriendActivitiesCard(list, context, extensions.activities);
    content.append(list);
  }

  function drawFriendQqCard(list, context, qq) {
    const card = el('section', 'card friend-qq'),
      head = el('div', 'section-head');
    const labels = {
      unconfigured: '未配置',
      disconnected: '已断开',
      connecting: '正在连接',
      verifying: '正在核对身份',
      connected: '已连接',
      closed: '已关闭',
    };
    head.append(el('h2', '', 'QQ / OneBot'));
    const state = el('span', 'pill', labels[qq.state] || qq.state);
    head.append(state);
    card.append(head);
    card.append(
      el(
        'p',
        'muted',
        '只连接你自己的本机 OneBot 11 服务。只收指定对象的文字私聊；手动确认后才回一条。QQ 是独立会话，不继承桌面私聊和稿件。'
      )
    );
    if (qq.reason) card.append(el('p', 'wide-note', qq.reason));
    const form = el('div', 'friend-qq-form');
    const url = field(form, '本机 OneBot 地址', qq.wsUrl || '', 'text', 'ws://127.0.0.1:3001/');
    const self = field(form, '机器人 QQ 号', qq.selfId || '');
    const peer = field(form, '本人 QQ 号', qq.peerId || '');
    const token = field(form, '令牌（可留空；地址或账号变化需重填）', '', 'password');
    token.autocomplete = 'off';
    form.querySelectorAll('input').forEach(input => {
      input.spellcheck = false;
    });
    url.dataset.friendQqField = 'wsUrl';
    self.dataset.friendQqField = 'selfId';
    peer.dataset.friendQqField = 'peerId';
    token.dataset.friendQqField = 'token';
    card.append(form);
    const actions = el('div', 'card-footer');
    const save = button('保存配置', () =>
      safe(async () => {
        save.disabled = true;
        try {
          await call('qq.save', {
            wsUrl: url.value.trim(),
            selfId: self.value.trim(),
            peerId: peer.value.trim(),
            ...(token.value ? {token: token.value} : {}),
          });
          token.value = '';
          await refresh(context.current());
          notify('本机 QQ 配置已保存，仍未连接。');
        } finally {
          save.disabled = false;
        }
      }, context.current)
    );
    save.dataset.friendQqSave = '';
    const link = button(
      qq.connected ? '断开连接' : '连接并核对',
      () =>
        safe(async () => {
          link.disabled = true;
          try {
            await call(qq.connected ? 'qq.disconnect' : 'qq.connect');
            await refresh(context.current());
          } finally {
            link.disabled = false;
          }
        }, context.current),
      qq.connected ? 'quiet' : 'primary'
    );
    link.dataset.friendQqToggle = '';
    link.disabled = !qq.configured || !!appState.snapshot.safe?.active;
    actions.append(save, link);
    card.append(actions);
    if (qq.connected) {
      const inbox = el('div', 'friend-qq-inbox');
      inbox.append(el('h3', '', '最近的来信'));
      const listRows = el('div', 'friend-qq-rows');
      inbox.append(listRows);
      const paintRows = rows => {
        listRows.replaceChildren();
        if (!Array.isArray(rows) || !rows.length) {
          listRows.append(el('p', 'muted', '还没有指定对象的新私聊来信。'));
          return;
        }
        for (const row of rows) {
          const line = el('article', 'friend-qq-row');
          line.append(el('small', 'muted', new Date(row.at).toLocaleString('zh-CN')), el('p', '', row.text));
          if (row.canReply) {
            const reply = button(
              '手动回复这一条',
              () =>
                safe(async () => {
                  reply.disabled = true;
                  try {
                    await call('qq.reply', {messageId: row.messageId});
                    await refresh(context.current());
                    notify('已受理一次回复，发送状态见本行。');
                  } finally {
                    if (reply.isConnected) reply.disabled = false;
                  }
                }, context.current),
              'primary'
            );
            reply.dataset.friendQqReply = '';
            line.append(reply);
          } else
            line.append(
              el(
                'small',
                'muted',
                row.state === 'observed'
                  ? '已收到，等待你处理'
                  : row.sendState && row.sendState !== 'not_requested'
                    ? '发送状态：' + row.sendState
                    : '这条不再可手动回复'
              )
            );
          listRows.append(line);
        }
      };
      void call('qq.inbox')
        .then(rows => {
          if (context.current()) paintRows(rows);
        })
        .catch(() => {});
      card.append(inbox);
    }
    list.append(card);
  }

  function drawFriendActivitiesCard(list, context, activities) {
    const card = el('section', 'card friend-activities'),
      head = el('div', 'section-head');
    head.append(el('h2', '', '小屋日记与玩法'));
    card.append(head, el('p', 'muted', '日记只显示有出处的亲历家事。更正用新版，撤回后不再显示。'));
    const body = el('div', 'friend-activities-body');
    const render = days => {
      body.replaceChildren();
      if (!Array.isArray(days) || !days.some(day => day.items?.length)) {
        body.append(el('p', 'muted', '最近还没有可核对的日记。'));
        return;
      }
      for (const day of days) {
        if (!day.items?.length) continue;
        const group = el('section', 'friend-journal-day');
        group.append(el('h3', '', day.label));
        for (const item of day.items) {
          const line = el('article', 'friend-journal-item');
          line.append(
            el('p', '', item.text),
            el('small', 'muted', new Date(item.at).toLocaleString('zh-CN') + (item.corrected ? ' · 已更正' : ''))
          );
          group.append(line);
        }
        body.append(group);
      }
    };
    card.append(body);
    void call('activities.journal', {days: 3})
      .then(days => {
        if (context.current()) render(days.days);
      })
      .catch(() => {});
    const actions = el('div', 'card-footer');
    const nudge = button(
      activities.nudgesEnabled ? '关闭家事提示' : '开启家事提示',
      () =>
        safe(async () => {
          await call('activities.nudges.set', {enabled: !activities.nudgesEnabled});
          await refresh(context.current());
        }, context.current),
      'quiet'
    );
    nudge.dataset.friendNudges = '';
    actions.append(nudge);
    const lamp = activities.plugins?.find(item => item.id === 'lamp-helper');
    if (lamp) {
      const toggle = button(
        lamp.enabled ? '停用台灯帮手' : '启用台灯帮手',
        () =>
          safe(async () => {
            await call('activities.plugin.set', {id: 'lamp-helper', enabled: !lamp.enabled});
            await refresh(context.current());
          }, context.current),
        'quiet'
      );
      toggle.dataset.friendLampToggle = '';
      actions.append(toggle);
      if (lamp.enabled) {
        const run = button(
          '让台灯帮手擦一擦台灯',
          () =>
            safe(async () => {
              await call('activities.plugin.run', {id: 'lamp-helper'});
              await refresh(context.current());
              notify('台灯帮手做完了；这次代劳不算角色亲历。');
            }, context.current),
          'quiet'
        );
        run.dataset.friendLampRun = '';
        actions.append(run);
      }
    }
    card.append(actions);
    list.append(card);
  }

  return {drawFriendPreferences, drawFriendConnections};
}
