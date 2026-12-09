export function createGroupsView(appCtx) {
  const {
    button,
    call,
    choose,
    dailyPortraits,
    draw,
    drawSimulation,
    el,
    field,
    groupDrafts,
    groupTargets,
    isDailyConvergence,
    isReview,
    markReview,
    notify,
    openEditor,
    refresh,
    reviewArchive,
    reviewModelButton,
    safe,
    selector,
    state: appState,
  } = appCtx;

  function editGroup(existing) {
    if (!appState.snapshot.roles.length) {
      notify('先创建一位伙伴，再邀请他们加入共同空间。');
      return;
    }
    openEditor(
      existing ? '管理共同空间成员' : '创建共同空间',
      box => {
        const name = existing ? null : field(box, '空间名称', '我们的客厅'),
          choices = [];
        box.append(
          el(
            'p',
            'wide-note',
            '只有你和选中的伙伴参与。新成员不会自动看到以前的受限资料；成员变化会停止旧任务，并让原有分享重新等待核对。'
          )
        );
        for (const r of appState.snapshot.roles) {
          const label = el('label', 'check'),
            check = el('input');
          check.type = 'checkbox';
          check.checked = existing ? existing.participants.some(p => p.roleId === r.id) : false;
          label.append(check, document.createTextNode(r.name));
          box.append(label);
          choices.push({id: r.id, check});
        }
        return {name, choices};
      },
      async (f, session) => {
        const ids = f.choices.filter(x => x.check.checked).map(x => x.id);
        if (!ids.length) throw Error('至少选择一位伙伴');
        const result = await call(existing ? 'group.update' : 'group.create', {
          sceneId: existing?.scene_id,
          name: f.name?.value,
          roleIds: ids,
        });
        if (session.current()) {
          appState.selectedGroup = result.scene_id;
          appState.view = 'groups';
          notify(existing ? '成员范围已更新，旧分享需要重新核对。' : '共同空间已创建。每个伙伴仍使用自己的模型。');
        }
      }
    );
  }

  function approvalEditor(proposal) {
    const space = appState.snapshot.groups?.find(g => g.scene_id === proposal.target.id),
      names = proposal.target.audience.map(p =>
        p === 'human:local-owner'
          ? '你'
          : p.startsWith('human:qq:')
            ? '模拟QQ ' + p.slice(9)
            : appState.snapshot.roles.find(r => 'role:' + r.id === p)?.name || '未识别成员'
      );
    openEditor(
      '确认分享这份摘要',
      box => {
        box.append(
          el(
            'p',
            'wide-note',
            '分享给“' +
              (space?.name || '指定共同空间') +
              '”：' +
              names.join('、') +
              '。只批准下方这份文字；原私聊和附件保持原范围。'
          )
        );
        const summary = field(box, '本次批准的摘要', proposal.summary, 'textarea');
        summary.readOnly = true;
        box.append(el('p', 'muted', '允许分享不代表内容已被证实。内容、来源或成员变化后，旧批准会失效。'));
        return {};
      },
      async (_f, session) => {
        await call('group.share.approve', {
          id: proposal.id,
          revision: proposal.revision,
          reviewHash: proposal.reviewHash,
        });
        if (session.current()) notify('摘要已批准。接收角色只能使用这份摘要。');
      },
      '批准这份摘要'
    );
  }

  function prepareShare(r, m) {
    const groups = (appState.snapshot.groups || []).filter(g => g.state === 'active');
    if (!groups.length) {
      notify('先在“共同空间”创建一个空间，再选择要分享的摘要。');
      return;
    }
    openEditor(
      '整理一份可以分享的摘要',
      box => {
        const source = field(box, '原记忆（仅供你核对）', m.content, 'textarea');
        source.readOnly = true;
        const scene = selector(
            box,
            '分享目标',
            groups.map(g => ({value: g.scene_id, label: g.name})),
            groups[0].scene_id
          ),
          summary = field(box, '愿意分享的摘要', '', 'textarea', '只写愿意让这些伙伴知道的部分。');
        summary.maxLength = 4000;
        box.append(el('p', 'muted', '下一步会显示确切接收人和摘要，确认后才生效。本步不会调用模型。'));
        return {scene, summary};
      },
      async (f, session) => {
        const p = await call('group.share.propose', {
          roleId: r.id,
          memoryId: m.id,
          memoryVersionId: m.version_id,
          sceneId: f.scene.value,
          summary: f.summary.value,
        });
        if (session.current()) approvalEditor(p);
      },
      '下一步：核对摘要'
    );
  }

  async function editGroupParticipant(sceneId, p, context) {
    const info = await call('group.participant.ownerInfo', {sceneId, roleId: p.roleId});
    if (!context.current()) return;
    openEditor(
      p.name + '在这里的参与方式',
      box => {
        const label = el('label', 'check'),
          active = el('input');
        active.type = 'checkbox';
        active.checked = info.participating;
        label.append(active, document.createTextNode('参与这个空间的对话'));
        box.append(label);
        const topics = field(box, '关注话题（逗号分隔）', info.topics.join('，')),
          intro = field(box, '现有介绍（仅供查看）', info.publicIntro, 'textarea');
        intro.readOnly = true;
        box.append(
          el(
            'p',
            'muted',
            '保存参与方式和话题不会修改介绍或扩大接收范围。需要修改或重新公开介绍，请使用伙伴旁的“公开介绍”。'
          )
        );
        if (info.needsIntroApproval || (info.publicIntro && !info.introAvailable))
          box.append(el('p', 'wide-note', '这份介绍尚未获准对当前全部成员使用，需要单独核对正文和成员。'));
        return {active, topics};
      },
      async (f, session) => {
        await call('group.participant', {
          sceneId,
          roleId: p.roleId,
          participating: f.active.checked,
          topics: f.topics.value
            .split(/[,，]/)
            .map(s => s.trim())
            .filter(Boolean),
        });
        if (session.current()) notify('参与方式已保存，介绍授权保持原状');
      }
    );
  }

  async function editGroupIntro(sceneId, p, context) {
    const info = await call('group.participant.ownerInfo', {sceneId, roleId: p.roleId});
    if (!context.current()) return;
    openEditor(
      p.name + '的公开介绍',
      box => {
        const intro = field(box, '介绍正文', info.publicIntro, 'textarea');
        intro.maxLength = 3000;
        box.append(
          el(
            'p',
            'wide-note',
            info.introAvailable
              ? '修改或重新公开之前，下一步会展示确切正文和成员。'
              : '这份介绍当前没有对全部成员生效。只有单独核对并批准后，才能用于当前成员。'
          )
        );
        box.append(el('p', 'muted', '私人设定不会自动复制到这里。正文留空表示不再带入原介绍。'));
        return {intro};
      },
      async (f, session) => {
        const preview = await call('group.intro.preview', {
          sceneId,
          roleId: p.roleId,
          body: f.intro.value,
          expected: info.introBinding,
        });
        if (session.current()) approveIntroEditor(preview);
      },
      '下一步：核对成员与正文'
    );
  }

  function approveIntroEditor(preview) {
    openEditor(
      '核对这份公开介绍',
      box => {
        box.append(
          el(
            'p',
            'wide-note',
            '把' +
              preview.roleName +
              '的这份介绍用于“' +
              preview.sceneName +
              '”。确切接收人：' +
              preview.binding.members.map(m => m.label).join('、') +
              '。'
          )
        );
        const body = field(box, '这次公开的介绍', preview.body, 'textarea');
        body.readOnly = true;
        box.append(
          el(
            'p',
            'muted',
            '介绍、来源或成员变化后，旧确认不能继续使用。' + (!preview.body ? '本次确认将停止带入原介绍。' : '')
          )
        );
        return {};
      },
      async (_f, session) => {
        const result = await call('group.intro.publish', {id: preview.id, reviewHash: preview.reviewHash});
        if (session.current()) notify(result.changed ? '介绍已按本次核对的成员公开' : '当前介绍和范围未变，保留原授权');
      },
      '批准这份公开介绍'
    );
  }

  const groupDecisionLabels = {
    DIRECTED: '已交给指定伙伴',
    ORDINARY: '已选择一位伙伴',
    TARGET_UNAVAILABLE: '指定伙伴本轮未参与，请检查暂停、冷却或模型设置',
    NO_ELIGIBLE_ROLE: '目前没有可以回应的伙伴',
    ADDRESSEE_AMBIGUOUS: '点名有歧义，本轮没有代答',
    OTHER_ADDRESSEE: '本轮没有点名空间里的伙伴',
    ADDRESSEE_UNRESOLVED: '未识别到明确的点名对象',
    MULTI_NOT_ENABLED: '多人依次讨论尚未开放',
    UNADDRESSED_DISABLED: '普通消息暂不自动选择回应者',
  };

  async function drawGroups(content, context) {
    const groups = appState.snapshot.groups || [],
      bar = el('div', 'toolbar'),
      readOnly = reviewArchive();
    content.append(
      el(
        'p',
        'muted',
        readOnly
          ? '查阅副本中保存的共同空间记录。'
          : isReview()
            ? '共同空间供你与选中的伙伴交流。私人记忆需先批准具体摘要。'
            : appState.snapshot.offline?.profile
              ? '离线群演练：消息、账号和回执均为模拟，不连接真实QQ或模型服务。'
              : '本机共同空间：你与选中的伙伴在这里交流。QQ家庭群尚未接入；私人记忆需要先批准具体摘要。'
      )
    );
    if (!readOnly)
      bar.append(
        markReview(
          button('＋ 创建共同空间', () => editGroup(null), 'primary'),
          'group-create'
        )
      );
    content.append(bar);
    if (!groups.length) {
      content.append(
        el('div', 'empty', readOnly ? '副本中没有共同空间记录。' : '邀请几位伙伴，给他们一个一起说话的地方。')
      );
      return;
    }
    const spaceSelect = el('select');
    spaceSelect.setAttribute('aria-label', '共同空间');
    markReview(spaceSelect, 'group-select');
    for (const g of groups) {
      const option = el('option', '', g.name + (g.state === 'closed' ? ' · 已关闭' : ''));
      option.value = g.scene_id;
      spaceSelect.append(option);
    }
    spaceSelect.value = context.groupId;
    spaceSelect.onchange = () => {
      appState.selectedGroup = spaceSelect.value;
      appState.selectionGeneration++;
      draw();
    };
    bar.prepend(spaceSelect);
    const data = await call('group.view', {sceneId: context.groupId});
    if (!context.current()) return;
    const g = groups.find(g => g.scene_id === context.groupId);
    if (!readOnly && data.space.channel === 'desktop-group')
      bar.append(
        button('管理成员', () => editGroup(g), 'quiet'),
        button(
          data.space.state === 'closed' ? '重新打开空间' : '关闭空间',
          () =>
            safe(async () => {
              await call('group.update', {
                sceneId: context.groupId,
                state: data.space.state === 'closed' ? 'active' : 'closed',
              });
              await refresh(context.current());
            }, context.current),
          'quiet'
        )
      );
    if (data.space.channel === 'onebot-simulation') await drawSimulation(content, context);
    if (!context.current()) return;
    const layout = el('div', 'group-layout'),
      main = el('section', 'card group-conversation'),
      side = el('aside', 'group-side'),
      members = el('article', 'card');
    members.append(el('h3', '', '在这里的伙伴'));
    for (const p of data.participants) {
      const row = el('div', 'group-member');
      if (isDailyConvergence()) row.append(dailyPortraits.face(p.roleId, p.name));
      row.append(
        el('strong', '', p.name),
        el(
          'small',
          'muted',
          p.participating
            ? appState.snapshot.roles.find(r => r.id === p.roleId)?.modelConfig?.status === 'configured'
              ? '参与中'
              : '待设置模型'
            : '暂不参与'
        )
      );
      if (!readOnly)
        row.append(
          isReview()
            ? reviewModelButton(p.roleId, '模型')
            : button(
                '模型',
                () => {
                  choose(p.roleId);
                  appState.view = 'settings';
                  draw();
                },
                'quiet'
              ),
          button('设置', () => safe(() => editGroupParticipant(context.groupId, p, context), context.current), 'quiet'),
          button('公开介绍', () => safe(() => editGroupIntro(context.groupId, p, context), context.current), 'quiet')
        );
      if (isDailyConvergence() && !readOnly) row.append(dailyPortraits.trigger(p.roleId, p.name));
      members.append(row);
    }
    side.append(members);
    const history = el('div', 'group-history');
    if (!data.posts.length) history.append(el('p', 'empty', '还没有共同的对话，从一句问候开始。'));
    for (const post of data.posts) {
      const item = el('article', 'group-post ' + post.kind);
      const actor = el('strong', '', post.actorLabel);
      if (isDailyConvergence() && post.kind === 'role' && post.actor?.startsWith('role:')) {
        actor.classList.add('daily-avatar-author');
        actor.prepend(dailyPortraits.face(post.actor.slice(5), post.actorLabel));
      }
      item.append(actor, el('small', 'muted', new Date(post.created).toLocaleString('zh-CN')), el('p', '', post.body));
      if (post.status === 'retracted' || post.withdrawalRecorded)
        item.append(el('small', 'muted', '已停止后续使用 · 保留发生过的记录'));
      else if (!readOnly)
        item.append(
          button(
            '停止后续引用',
            () =>
              safe(async () => {
                await call('group.post.withdraw', {sceneId: context.groupId, id: post.id});
                await refresh(context.current());
              }, context.current),
            'quiet'
          )
        );
      if (post.kind === 'human') {
        const state = {
          queued: '等待前面的对话',
          running: '正在思考',
          completed: '本轮已结束',
          failed: '本轮未完成',
          cancelled: '本轮已停止',
          expired: '等待过久，本轮已结束',
          unknown: '生成结果未确认，未自动重试',
        }[post.taskState];
        item.append(el('small', 'group-turn-note', state || groupDecisionLabels[post.decision] || '仅记录'));
      }
      history.append(item);
    }
    main.append(history);
    if (
      !readOnly &&
      data.space.channel === 'desktop-group' &&
      data.space.state === 'active' &&
      !appState.snapshot.integrity?.externalBlocked &&
      !appState.snapshot.recovery?.isolated &&
      !appState.snapshot.withdrawals?.blocked &&
      !(appState.snapshot.offline?.profile && !appState.snapshot.offline.active)
    ) {
      const composer = el('div', 'group-composer'),
        input = el('textarea'),
        target = selector(
          composer,
          '这次请谁回应',
          [
            {value: '', label: '由空间选择一位伙伴'},
            ...data.participants.map(p => ({value: p.roleId, label: p.name})),
            ...(groupTargets.get(context.groupId) &&
            !data.participants.some(p => p.roleId === groupTargets.get(context.groupId))
              ? [{value: groupTargets.get(context.groupId), label: '原点名对象已离开，请重新选择'}]
              : []),
          ],
          groupTargets.get(context.groupId) || ''
        );
      target.onchange = () => groupTargets.set(context.groupId, target.value);
      input.setAttribute('aria-label', '共同空间聊天内容');
      markReview(input, 'group-input');
      input.placeholder = '说点什么，也可以在上方明确点名。';
      input.value = groupDrafts.get(context.groupId) || '';
      input.oninput = () => groupDrafts.set(context.groupId, input.value);
      const send = button(
        '发送到共同空间',
        () =>
          safe(async () => {
            const value = input.value;
            if (!value.trim()) return;
            input.value = '';
            groupDrafts.delete(context.groupId);
            try {
              await call('group.send', {sceneId: context.groupId, content: value, targetRoleId: target.value || null});
              if (context.current()) await refresh();
            } catch (e) {
              if (!groupDrafts.has(context.groupId)) groupDrafts.set(context.groupId, value);
              throw e;
            }
          }, context.current),
        'primary'
      );
      composer.append(input, markReview(send, 'group-send'));
      main.append(composer);
    } else
      main.append(
        el(
          'p',
          'wide-note',
          data.space.channel === 'onebot-simulation'
            ? '模拟消息通过上方演练入口接收；得到回执后，回复会显示在这里。'
            : '当前空间或资料处于停止状态，仍可查看已有记录。'
        )
      );
    layout.append(main, side);
    content.append(layout);
    if (readOnly) return;
    const shares = await call('group.share.ownerList', {sceneId: context.groupId});
    if (!context.current()) return;
    const shelf = el('article', 'card group-shares');
    shelf.append(
      el('h3', '', '由你管理的分享'),
      el('p', 'muted', '去记忆书架选择一条记忆，再整理愿意分享的摘要。只有批准后的有效版本进入角色上下文。')
    );
    for (const sh of shares) {
      const row = el('div', 'group-share');
      row.append(
        el(
          'small',
          'muted',
          sh.withdrawalRecorded
            ? '已撤回'
            : {
                pending: '待你确认',
                approved: sh.currentUsable === true ? '已批准 · 当前可引用' : '已批准 · 当前不可引用',
                revoked: '已撤回',
                rejected: '未批准',
              }[sh.state]
        ),
        el('p', '', sh.proposal.summary)
      );
      if (sh.state === 'pending' && !sh.withdrawalRecorded)
        row.append(button('核对并批准', () => approvalEditor(sh.proposal)));
      if (['pending', 'approved'].includes(sh.state) && !sh.withdrawalRecorded)
        row.append(
          button(
            sh.state === 'pending' ? '不分享' : '撤回分享',
            () =>
              safe(async () => {
                await call('group.share.revoke', {id: sh.id});
                await refresh(context.current());
              }, context.current),
            'quiet'
          )
        );
      shelf.append(row);
    }
    side.append(shelf);
  }

  return {drawGroups, prepareShare};
}
