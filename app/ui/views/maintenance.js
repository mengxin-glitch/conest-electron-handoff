export function createMaintenanceView(appCtx) {
  const {
    $,
    button,
    call,
    draw,
    el,
    field,
    isReview,
    markReview,
    notify,
    onHomeLanding,
    openEditor,
    refresh,
    reviewArchive,
    reviewWritable,
    safe,
    state: appState,
  } = appCtx;

  function paintWithdrawalWarning(content = $('#content .page-content')) {
    if (!content) return;
    content.querySelector('.withdrawal-warning')?.remove();
    const state = appState.snapshot.withdrawals;
    if (!state?.blocked) return;
    if (appState.snapshot.integration?.archive) {
      if (onHomeLanding()) return;
      const brief = el(
        'p',
        'wide-note withdrawal-warning integration-archive-note',
        reviewArchive()
          ? '这是独立的隔离恢复副本，可查阅对话、稿件及记忆来源。'
          : '这是原家庭资料的副本。可以查看原对话、稿件及出处。'
      );
      content.prepend(brief);
      return;
    }
    const note = el('section', 'wide-note withdrawal-warning');
    note.setAttribute('role', 'alert');
    note.append(
      el('h2', '', '更正与撤回记录待核对'),
      el(
        'p',
        '',
        appState.snapshot.recovery?.isolated
          ? '这份恢复副本保留了历史记录，但没有当前原资料库的权威核对能力。'
          : '当前资料与独立记录的进度或位置尚未核对。'
      ),
      el('p', 'muted', '自动回忆、可用记忆导出与外部调用保持关闭；原始记录仍可查看和备份。'),
      button(
        '查看独立记录状态',
        () => {
          appState.view = 'backup';
          draw();
        },
        'quiet'
      )
    );
    content.prepend(note);
    for (const composer of content.querySelectorAll('.composer,.group-composer,.simulation-composer'))
      composer.remove();
  }

  function drawWithdrawalPanel(content, data, context) {
    const panel = el('section', 'card withdrawal-panel');
    panel.append(el('h2', '', '独立保存更正与撤回记录'));
    if (data.state === 'active')
      panel.append(
        el(
          'p',
          '',
          '已启用 · 已核对至第 ' + data.verifiedSequence + ' 次记录，当前保留 ' + data.effectCount + ' 项停用标记。'
        ),
        el(
          'p',
          'muted',
          '更正记忆、撤回来源、群消息或分享后，程序会在资料库外保存停用对象的编号。恢复旧备份时可以从当前原资料库重新核对。'
        )
      );
    else if (data.blocked)
      panel.append(
        el('p', '', '当前无法核对权威记录。' + (data.reason || '')),
        el(
          'p',
          'muted',
          '资料内已有 ' +
            data.effectCount +
            ' 项停用标记' +
            (data.appliedSequence !== null ? '，保存到第 ' + data.appliedSequence + ' 次记录' : '') +
            '；这不是当前最新性的证明。'
        )
      );
    else
      panel.append(
        el('p', '', '这份资料尚未启用独立记录。启用时会同时登记目前可以识别的旧停用对象，以后的更正与撤回另外保存。')
      );
    panel.append(
      el(
        'p',
        'muted',
        '普通备份只包含快照当时的进度和停用标记。当前在原资料位置核对；跨目录迁移权威记录、完整权限核对、物理删除与恢复解锁尚未开放。'
      )
    );
    if (data.canEnroll && !isReview())
      panel.append(
        button(
          data.managed ? '继续完成原登记' : '为此资料启用独立记录',
          () =>
            safe(async () => {
              await call('maintenance.withdrawals.enable');
              if (context.current()) await refresh();
              notify('已完成独立记录登记。');
            }, context.current),
          'primary'
        )
      );
    if (data.state === 'active') {
      panel.append(
        button(
          '重新核对一个隔离副本',
          () =>
            safe(async () => {
              const r = await call('maintenance.withdrawals.recheck');
              if (!r.cancelled && context.current())
                notify('已核对至第 ' + r.withdrawals.sequence + ' 次记录，副本继续保持隔离。');
            }, context.current),
          'quiet'
        ),
        el('p', 'muted', '独立账本：' + data.recordDirectory),
        el('p', 'muted', '进度见证：' + data.witnessFile)
      );
    }
    for (const item of data.recent.slice(0, 3)) {
      const label =
          {
            memory_revision: '记忆版本停用',
            source_withdrawal: '来源撤回',
            group_post_withdrawal: '群消息撤回',
            share_withdrawal: '分享撤回',
          }[item.purpose] || '停用记录',
        outcome =
          {
            new_version_present: ' · 新版本已在本资料中找到',
            new_version_not_found: ' · 旧版本已停用，新版本尚未在本资料中找到',
            new_version_conflict: ' · 新版本内容需要核对',
          }[item.localOutcome] || '';
      panel.append(el('p', 'muted', '第 ' + item.sequence + ' 次 · ' + label + ' · ' + item.effects + ' 项' + outcome));
    }
    content.append(panel);
  }

  function drawTurnRepair(content, data, context) {
    if (!data.status.rawIssueCount && !data.status.invalidCorrectionCount && !data.audits.length) return;
    const card = el('section', 'card turn-repair-card'),
      state = data.status;
    card.append(
      el('h2', '', '旧聊天顺序核对'),
      el(
        'p',
        'muted',
        '原始异常 ' +
          (state.rawIssueCount || 0) +
          ' 条 · 有效修正 ' +
          (state.resolvedIssueCount || 0) +
          ' 条 · 待核对 ' +
          state.issueCount +
          ' 条' +
          (state.invalidCorrectionCount ? ' · 修正审计异常 ' + state.invalidCorrectionCount + ' 项' : '')
      )
    );
    if (data.canPrepare)
      card.append(
        el(
          'p',
          '',
          '可以核对已识别的旧版本输入关联。修正会保留原聊天、原错误关联和发送事实，并停止自动引用受影响的旧生成内容。'
        ),
        button(
          '核对旧输入顺序',
          () =>
            safe(async () => {
              const preview = await call('maintenance.turnRepair.preview');
              if (context.current()) openTurnRepairPreview(preview);
            }, context.current),
          'primary'
        )
      );
    else card.append(el('p', 'muted', data.reason || '当前没有待处理关联。'));
    for (const audit of data.audits) {
      const row = el('div', 'wide-note');
      row.append(
        el(
          'strong',
          '',
          new Date(audit.approvedAt).toLocaleString('zh-CN') +
            ' · ' +
            (audit.valid ? '已记录 ' + audit.inputCount + ' 条有效修正' : '修正审计待核对')
        ),
        el(
          'p',
          '',
          audit.valid
            ? audit.retiredContexts + ' 份旧生成记录停止自动引用，原聊天和发送事实继续保留。'
            : '审计与来源尚未通过核对，外部执行保持关闭。'
        ),
        el('p', 'muted', '修正前备份：' + audit.backupDirectory)
      );
      card.append(row);
    }
    if (data.audits.length)
      card.append(
        el(
          'p',
          'muted',
          data.platformPaused
            ? '平台保持暂停。修正不会自动连接账号或恢复旧任务。'
            : '旧任务保持原有终态；修正记录不会解除恢复副本或其他执行限制。'
        )
      );
    content.append(card);
  }

  function openTurnRepairPreview(preview) {
    openEditor(
      '核对旧聊天顺序修正',
      box => {
        box.append(
          el(
            'p',
            'wide-note',
            '本次修正 ' +
              preview.repairCount +
              ' 条旧输入关联；' +
              preview.retiredContextCount +
              ' 份旧生成记录及其派生内容停止自动引用，' +
              preview.pendingTaskCount +
              ' 个待执行任务将保持停止。'
          )
        );
        for (const m of preview.messages) {
          box.append(el('h3', '', m.roleName + ' · ' + m.conversationName));
          const body = field(box, '待核对的原始消息', m.body, 'textarea');
          body.readOnly = true;
          box.append(el('p', 'muted', '将这条发言放回原有的消息顺序，不按后来重发的时间重新排列。'));
        }
        const consequences = el('ul');
        for (const item of preview.consequences) consequences.append(el('li', '', item));
        box.append(
          consequences,
          el('p', 'muted', '下一步选择备份位置。备份和再次核对通过后才写入修正；资料变化会要求重新核对。')
        );
        return {};
      },
      async (_fields, session) => {
        const result = await call('maintenance.turnRepair.apply', {id: preview.id, reviewHash: preview.reviewHash});
        if (session.current())
          notify(
            result.cancelled
              ? '已取消，未写入修正。'
              : '已记录 ' + result.repairedInputs + ' 条修正，原证据保留，平台保持暂停。'
          );
      },
      '确认方案，先备份再修正'
    );
  }

  let maintenanceResult = '',
    maintenanceBusy = false;

  function showMaintenanceResult(message, label) {
    maintenanceResult = message;
    if (appState.view === 'backup') {
      const result = $('#content .maintenance-result');
      if (result) result.textContent = message;
      notify(label);
    }
  }

  function setMaintenanceBusy(value) {
    maintenanceBusy = value;
    for (const btn of document.querySelectorAll('#content [data-maintenance-action]')) btn.disabled = value;
  }

  async function drawBackup(content, context) {
    const status = await call('maintenance.status');
    if (!context.current()) return;
    const hero = el('section', 'intro'),
      copy = el('div');
    copy.append(
      el('h2', '', '把已经留下的生活，好好保存。'),
      el('p', '', '备份会核对记录和文件。恢复时创建独立副本，当前资料继续保留。')
    );
    hero.append(copy);
    content.append(hero);
    const grid = el('div', 'settings-grid');
    grid.style.marginTop = '22px';
    const save = el('article', 'card'),
      restore = el('article', 'card');
    save.append(
      el('h2', '', '保存一份备份'),
      el(
        'p',
        'muted',
        isReview()
          ? '保存当前角色、对话、记忆、作品及本机记录；未缓存的图片不会自动下载。'
          : '包含当前已有的角色、聊天、记忆、接入配置、用量和发送状态。远程图片保存的是链接，尚未缓存的图片不会自动下载。'
      )
    );
    restore.append(
      el('h2', '', '恢复到新目录'),
      el(
        'p',
        'muted',
        isReview()
          ? '选择备份清单和新位置。恢复副本始终隔离，只供单独查阅。'
          : '恢复副本默认关闭模型与QQ连接，发送开关全部关闭，密钥需要重新提供。未知发送和未确认用量会保留，历史消息不会自动重发。'
      )
    );
    const result = markReview(
      el(
        'div',
        'wide-note maintenance-result',
        maintenanceResult ||
          '程序版本 ' +
            status.appVersion +
            ' · 资料库版本 ' +
            status.schemaVersion +
            (status.recovery?.isolated ? ' · 当前为隔离恢复副本' : '')
      ),
      'backup-result'
    );
    if (isReview()) result.setAttribute('role', 'status');
    const backupButton = markReview(
      button(
        '选择位置并备份',
        () =>
          safe(
            async () => {
              if (maintenanceBusy) return;
              setMaintenanceBusy(true);
              try {
                const r = await call('maintenance.backup');
                if (!r.cancelled)
                  showMaintenanceResult(
                    '备份已校验并保存到：' +
                      r.directory +
                      '。保留了 ' +
                      r.externalAttachments +
                      ' 条外部或未包含内容的附件索引。',
                    '备份已经完成'
                  );
              } finally {
                setMaintenanceBusy(false);
              }
            },
            () => appState.view === 'backup'
          ),
        'primary'
      ),
      'backup-create'
    );
    const restoreButton = markReview(
      button('选择备份并恢复', () =>
        safe(
          async () => {
            if (maintenanceBusy) return;
            setMaintenanceBusy(true);
            try {
              const r = await call('maintenance.restore');
              if (!r.cancelled)
                showMaintenanceResult(
                  '独立恢复副本：' +
                    r.directory +
                    '。记录核对' +
                    (r.verified ? '通过' : '未通过') +
                    '，保持隔离状态；当前资料没有切换。' +
                    (r.withdrawals?.applied
                      ? ' 已应用可核对的停用记录至第 ' + r.withdrawals.sequence + ' 次。'
                      : ' 未核对到匹配的独立停用记录。'),
                  '恢复副本已生成'
                );
            } finally {
              setMaintenanceBusy(false);
            }
          },
          () => appState.view === 'backup'
        )
      ),
      'backup-restore'
    );
    const maintenanceActions = [backupButton, restoreButton];
    const saveActions = el('div', 'card-footer'),
      restoreActions = el('div', 'card-footer');
    saveActions.append(backupButton);
    restoreActions.append(restoreButton);
    if (reviewWritable()) {
      const open = markReview(
        button(
          '打开已恢复的副本',
          () =>
            safe(
              async () => {
                if (maintenanceBusy) return;
                setMaintenanceBusy(true);
                try {
                  const opened = await call('review.backup.open', {});
                  if (opened?.opened && appState.view === 'backup') notify('恢复副本已在另一个窗口打开。');
                } finally {
                  setMaintenanceBusy(false);
                }
              },
              () => appState.view === 'backup'
            ),
          'quiet'
        ),
        'backup-open'
      );
      restore.append(
        el('p', 'muted', '选择当前评审档生成的恢复副本中的 life.sqlite，在独立窗口查看原对话、记忆和稿件。')
      );
      restoreActions.append(open);
      maintenanceActions.push(open);
    }
    for (const b of maintenanceActions) {
      b.dataset.maintenanceAction = 'true';
      b.disabled = maintenanceBusy;
    }
    save.append(saveActions);
    restore.append(restoreActions);
    grid.append(save, restore);
    content.append(
      grid,
      result,
      el(
        'div',
        'wide-note',
        '本阶段恢复用于本地核对。旧备份可能早于后来的删除或撤销，尚未完成这些核对前不会开放外部调用。跨电脑恢复时，本机保护的凭证不保证可用。'
      )
    );
    if (status.withdrawals) drawWithdrawalPanel(content, status.withdrawals, context);
    if (status.turnRepair) drawTurnRepair(content, status.turnRepair, context);
  }

  return {drawBackup, paintWithdrawalWarning};
}
