export function createSettingsView(appCtx) {
  const {
    FRIEND_DEMO,
    button,
    call,
    choose,
    el,
    field,
    friendDisclosure,
    friendExternalNotice,
    friendLocalNotice,
    friendPage,
    isDailyConvergence,
    isDemoEndpoint,
    isFriend,
    isFriendDemo,
    isStandalone,
    markReview,
    modelBaseForUi,
    notify,
    openEditor,
    originalTrial,
    refresh,
    reviewWritable,
    role,
    safe,
    selectRole,
    selector,
    state: appState,
  } = appCtx;

  const modelPresets = [
    {
      id: 'openai',
      label: 'OpenAI',
      base: 'https://api.openai.com/v1',
      models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1'],
    },
    {
      id: 'deepseek',
      label: 'DeepSeek',
      base: 'https://api.deepseek.com/v1',
      models: ['deepseek-chat', 'deepseek-reasoner'],
    },
    {
      id: 'qwen',
      label: '通义千问（DashScope）',
      base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      models: ['qwen-plus', 'qwen-turbo', 'qwen-max'],
    },
    {
      id: 'zhipu',
      label: '智谱 GLM',
      base: 'https://open.bigmodel.cn/api/paas/v4',
      models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus'],
    },
    {
      id: 'moonshot',
      label: 'Moonshot（Kimi）',
      base: 'https://api.moonshot.cn/v1',
      models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
    },
    {
      id: 'siliconflow',
      label: '硅基流动',
      base: 'https://api.siliconflow.cn/v1',
      models: ['Qwen/Qwen2.5-7B-Instruct', 'deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1'],
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      base: 'https://openrouter.ai/api/v1',
      models: ['openai/gpt-4o-mini', 'google/gemini-2.0-flash-001', 'anthropic/claude-3.5-sonnet'],
    },
    {
      id: 'groq',
      label: 'Groq',
      base: 'https://api.groq.com/openai/v1',
      models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    },
    {
      id: 'gemini',
      label: 'Google Gemini（OpenAI 兼容）',
      base: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      models: ['gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash'],
    },
    {
      id: 'ollama',
      label: '本机 Ollama',
      base: 'http://127.0.0.1:11434/v1',
      models: [],
      authMode: 'none',
      placeholder: '例如 qwen2.5:7b（先用 ollama list 查看已安装模型）',
    },
    {
      id: 'lmstudio',
      label: '本机 LM Studio',
      base: 'http://127.0.0.1:1234/v1',
      models: [],
      authMode: 'none',
      placeholder: '填写 LM Studio 已加载的模型名',
    },
    {id: 'custom', label: '自定义（OpenAI 兼容）', base: '', models: [], placeholder: '填写服务商提供的模型 ID'},
  ];

  function modelPresetFor(base) {
    const clean = String(base || '')
      .replace(/\/+$/, '')
      .toLowerCase();
    return (
      modelPresets.find(item => item.base && item.base.replace(/\/+$/, '').toLowerCase() === clean) ||
      modelPresets.at(-1)
    );
  }

  function buildSettingsFields(form, {r, binding, c, friend, savedDemo, presets, initialPreset}) {
    form.append(
      el('h2', '', r.name + '的模型设置'),
      el(
        'p',
        'muted',
        reviewWritable()
          ? '只修改当前角色。请填写你自己的 OpenAI 兼容服务地址和模型名称。远程使用 HTTPS；本机回环可使用 HTTP。'
          : '只修改当前角色。使用OpenAI兼容接口；已保存配置版本 ' + (binding?.version || '—') + '。'
      )
    );
    if (reviewWritable())
      form.append(
        markReview(
          el(
            'p',
            'muted',
            savedDemo
              ? '本机示例 · 已保存'
              : binding?.status === 'configured'
                ? '已保存配置 v' + binding.version
                : binding?.status === 'needs_credentials'
                  ? '已保存模型地址，等待补充密钥'
                  : '尚未保存配置'
          ),
          'model-config-state'
        )
      );
    if (friend) {
      const mode = el('div', 'wide-note friend-model-mode');
      mode.append(
        el('strong', '', savedDemo ? '当前：本机示例' : '当前：自设模型'),
        el('p', 'muted', savedDemo ? friendLocalNotice : '你可以在原私聊中继续使用这份模型配置。')
      );
      form.classList.add('friend-settings-form');
      form.append(markReview(mode, 'model-mode', savedDemo ? 'local-demo' : 'external'));
      form.append(
        markReview(el('p', 'muted friend-model-privacy', '改用自设模型后，' + friendExternalNotice), 'model-privacy')
      );
    }
    const preset = selector(
        form,
        '常用服务商',
        presets.map(item => ({value: item.id, label: item.label})),
        initialPreset.id
      ),
      provider = field(form, '服务商备注', c.provider || 'custom'),
      base = field(
        form,
        '接口地址',
        c.baseUrl || '',
        'url',
        reviewWritable() ? '选择服务商后自动填写，也可手改' : 'https://你的服务商/v1'
      ),
      model = field(
        form,
        '文字模型',
        c.model || '',
        'text',
        reviewWritable() ? '选择服务商后自动填写，也可手动输入' : ''
      ),
      vision = field(form, '识图模型（留空使用同一模型）', c.visionModel || '');
    if (friend) markReview(preset, 'model-preset');
    const modelChoices = el('datalist');
    modelChoices.id = 'model-choices-' + r.id.replace(/[^a-zA-Z0-9_-]/g, '');
    model.setAttribute('list', modelChoices.id);
    form.append(modelChoices);
    const modelPick = markReview(el('select'), 'model-pick');
    modelPick.setAttribute('aria-label', '可用模型');
    const modelPickRow = el('div', 'form-row'),
      modelPickLabel = el('label', '', '可用模型');
    modelPickLabel.style.display = 'contents';
    modelPickLabel.append(modelPick);
    modelPickRow.append(modelPickLabel);
    modelPickRow.hidden = true;
    form.append(modelPickRow);
    const fillModelChoices = p => {
      modelChoices.replaceChildren();
      for (const id of p.models) {
        const option = el('option');
        option.value = id;
        modelChoices.append(option);
      }
      model.placeholder = p.placeholder || '填写服务商提供的模型 ID';
    };
    fillModelChoices(initialPreset);
    const auth = selector(
        form,
        '认证方式',
        [
          {value: 'bearer', label: '使用API密钥'},
          {value: 'none', label: '无需密钥的本地或匿名服务'},
        ],
        binding?.status === 'unconfigured' ? 'bearer' : c.authMode || 'bearer'
      ),
      key = field(
        form,
        binding?.hasCredential
          ? friend
            ? 'API密钥（原地址留空时保留）'
            : 'API密钥（留空保留当前角色原值）'
          : 'API密钥',
        '',
        'password'
      );
    const output = field(form, '每次回复上限（token）', c.maxOutputTokens || 1200, 'number'),
      history = field(form, '历史对话文字上限', c.maxHistoryChars || 10000, 'number'),
      timeout = field(form, '等待上限（秒，5–180）', (c.timeoutMs || 45000) / 1000, 'number'),
      temperature = field(form, '生成温度（留空由服务商决定）', c.temperature ?? '', 'number');
    temperature.step = '0.1';
    const temperaturePreset = isDailyConvergence()
      ? selector(
          form,
          '发挥度',
          [
            {value: '', label: '跟随自定温度'},
            {value: 'steady', label: '稳'},
            {value: 'natural', label: '自然'},
            {value: 'lively', label: '活泼'},
          ],
          c.temperaturePreset || ''
        )
      : null;
    const presetHint = temperaturePreset ? el('p', 'muted') : null;
    if (temperaturePreset) {
      temperaturePreset.dataset.generationPreset = '';
      temperature.step = 'any';
      temperature.min = '0';
      temperature.max = '2';
      const paint = () => {
        presetHint.textContent = temperaturePreset.value
          ? '当前档位覆盖自定温度，原数值仍保留。'
          : '数值留空时沿用服务商默认值。';
      };
      temperaturePreset.onchange = paint;
      paint();
      form.append(presetHint);
    }
    const ffmpeg = field(
      form,
      '本角色的FFmpeg程序路径',
      reviewWritable() ? (c.ffmpeg === 'ffmpeg' ? '' : c.ffmpeg || '') : c.ffmpeg === 'ffmpeg' ? '' : c.ffmpeg || '',
      'text',
      '无需填写（GIF 已内置支持）；仅在需自定义覆盖时填写'
    );
    if (reviewWritable()) {
      markReview(form, 'model-form');
      for (const [name, input] of Object.entries({
        provider,
        baseUrl: base,
        model,
        visionModel: vision,
        authMode: auth,
        key,
        ffmpeg,
        maxOutputTokens: output,
        maxHistoryChars: history,
        timeout,
        temperature,
      }))
        markReview(input, 'model-field', name);
      base.required = model.required = true;
      key.setAttribute('aria-label', 'API密钥');
      key.autocomplete = 'off';
      base.spellcheck = model.spellcheck = false;
    }
    if (friend) {
      const advanced = friendDisclosure('高级参数', 'model:' + r.id, 'friend-model-advanced');
      const fields = el('div', 'friend-disclosure__body');
      for (const input of [provider, vision, output, history, timeout, temperature, ffmpeg])
        fields.append(input.closest('.form-row'));
      if (temperaturePreset) fields.append(temperaturePreset.closest('.form-row'), presetHint);
      advanced.append(fields);
      form.append(advanced);
    }
    return {
      preset,
      provider,
      base,
      model,
      vision,
      modelChoices,
      modelPick,
      modelPickRow,
      fillModelChoices,
      auth,
      key,
      output,
      history,
      timeout,
      temperature,
      temperaturePreset,
      ffmpeg,
    };
  }

  function wireModelListController({r, binding, c, friend, savedDemo, presets, fields, form, context}) {
    const {preset, provider, base, model, vision, modelChoices, modelPick, modelPickRow, fillModelChoices, auth, key} =
      fields;
    const updateAuth = () => {
      key.disabled = auth.value === 'none';
      if (key.disabled) key.value = '';
    };
    updateAuth();
    const listStatus = markReview(el('p', 'muted'), 'model-list-status');
    const showModels = models => {
      const makeOptions = () =>
        models.map(id => {
          const option = el('option');
          option.value = id;
          option.textContent = id;
          return option;
        });
      modelChoices.replaceChildren(...makeOptions());
      modelPick.replaceChildren(...makeOptions());
      modelPickRow.hidden = !models.length;
      if (models.length && !model.value.trim()) model.value = models[0];
    };
    let modelFetch = 0,
      autoTimer,
      draftEndpoint = base.value.trim(),
      listButton;
    const savedEndpoint = friend ? modelBaseForUi(c.baseUrl) : null;
    const friendListAllowed = () =>
      !savedDemo && !!savedEndpoint && !isDemoEndpoint(savedEndpoint) && modelBaseForUi(base.value) === savedEndpoint;
    const paintFriendList = () => {
      if (!friend || !listButton) return;
      listButton.disabled = !friendListAllowed();
      if (listButton.disabled)
        listStatus.textContent = isDemoEndpoint(base.value)
          ? '本机示例没有服务商模型列表。'
          : '请先手填模型名并保存新地址，再读取服务商模型列表。';
      else listStatus.textContent = '只从当前角色已保存的地址读取列表。';
    };
    const dropDemoFields = () => {
      if (!friend || isDemoEndpoint(base.value)) return;
      if (provider.value.trim() === FRIEND_DEMO.id) provider.value = 'custom';
      if (model.value.trim() === FRIEND_DEMO.model) model.value = '';
      if (vision.value.trim() === FRIEND_DEMO.model) vision.value = '';
      if (preset.value === FRIEND_DEMO.id) preset.value = 'custom';
    };
    const forgetKeyOnEndpointChange = () => {
      const next = base.value.trim();
      if (next === draftEndpoint) return;
      const leavingDemo = friend && isDemoEndpoint(draftEndpoint) && !isDemoEndpoint(next);
      draftEndpoint = next;
      key.value = '';
      modelFetch++;
      clearTimeout(autoTimer);
      modelPick.replaceChildren();
      modelPickRow.hidden = true;
      if (friend) {
        dropDemoFields();
        if (leavingDemo) {
          auth.value = 'bearer';
          updateAuth();
        }
        paintFriendList();
      } else listStatus.textContent = '地址已变更；如需密钥，请填写新地址对应的密钥。';
    };
    const fetchModels = async ({quiet = true} = {}) => {
      if (!context.current()) return;
      forgetKeyOnEndpointChange();
      // In the friend build the address and credential must already be saved.
      if (friend && !friendListAllowed()) {
        paintFriendList();
        return;
      }
      const token = ++modelFetch,
        url = friend ? c.baseUrl : base.value.trim(),
        authMode = friend ? c.authMode : auth.value,
        keyValue = friend ? '' : key.value.trim();
      if (!url) {
        if (!quiet) listStatus.textContent = '请先选择服务商或填写接口地址。';
        return;
      }
      if (authMode !== 'none' && !keyValue && !binding?.hasCredential) {
        if (!quiet) listStatus.textContent = friend ? '请为已保存的地址填写并保存 API 密钥。' : '请先填写 API 密钥。';
        return;
      }
      if (!quiet) listStatus.textContent = '正在读取模型列表…';
      try {
        const result = await call('model.list', {roleId: r.id, baseUrl: url, authMode, key: keyValue});
        if (token !== modelFetch || !context.current()) return;
        showModels(result.models);
        listStatus.textContent = '已读取 ' + result.models.length + ' 个模型，可在「可用模型」里选择。';
        if (!quiet) notify('已读取 ' + result.models.length + ' 个模型');
      } catch (error) {
        if (token !== modelFetch || !context.current()) return;
        listStatus.textContent = quiet ? '未能自动读取模型列表，可点下方按钮重试或手填模型名。' : error.message;
        if (!quiet) notify(error.message, true);
      }
    };
    const scheduleFetch = () => {
      clearTimeout(autoTimer);
      if (!friend)
        autoTimer = setTimeout(() => {
          void fetchModels({quiet: true});
        }, 650);
    };
    const applyPreset = () => {
      const p = presets.find(item => item.id === preset.value) || modelPresets.at(-1);
      if (!friend) {
        if (p.base) {
          base.value = p.base;
          provider.value = p.id;
        }
        if (p.authMode) {
          auth.value = p.authMode;
          updateAuth();
        }
        if (p.models.length) model.value = p.models[0];
        fillModelChoices(p);
        return;
      }
      const old = base.value.trim(),
        previousModel = model.value;
      base.value = p.base || (isDemoEndpoint(old) ? '' : old);
      forgetKeyOnEndpointChange();
      provider.value = p.id;
      auth.value = p.id === FRIEND_DEMO.id ? 'none' : p.authMode || 'bearer';
      updateAuth();
      if (p.id === FRIEND_DEMO.id) {
        model.value = FRIEND_DEMO.model;
        vision.value = '';
      } else if (p.models.length) model.value = p.models[0];
      else model.value = old === base.value && previousModel !== FRIEND_DEMO.model ? previousModel : '';
      if (old !== base.value) vision.value = '';
      fillModelChoices(p);
      paintFriendList();
    };
    preset.onchange = () => {
      applyPreset();
      forgetKeyOnEndpointChange();
      scheduleFetch();
    };
    auth.onchange = () => {
      updateAuth();
      scheduleFetch();
    };
    base.addEventListener('input', forgetKeyOnEndpointChange);
    base.addEventListener('change', () => {
      forgetKeyOnEndpointChange();
      scheduleFetch();
    });
    key.addEventListener('change', scheduleFetch);
    key.addEventListener('blur', scheduleFetch);
    modelPick.onchange = () => {
      if (modelPick.value) model.value = modelPick.value;
    };
    if (reviewWritable()) {
      listButton = markReview(
        button(
          friend ? '读取已保存服务的模型列表' : '重新读取服务商模型列表',
          () => safe(() => fetchModels({quiet: false}), context.current),
          'quiet'
        ),
        'model-list'
      );
      const row = el('div', 'card-footer');
      row.append(listButton);
      form.append(row, listStatus);
      if (friend) {
        listStatus.setAttribute('role', 'status');
        paintFriendList();
        form.append(el('p', 'muted', '填好模型名和所需密钥后再保存。'));
      } else
        form.append(
          el('p', 'muted', '选中服务商并填写密钥后会自动读取可用模型；也可以点按钮重试。模型名会随服务商更新。')
        );
    }
    return {
      prepareSave: () => {
        forgetKeyOnEndpointChange();
        dropDemoFields();
        clearTimeout(autoTimer);
        modelFetch++;
      },
    };
  }

  function formatModelRequestStatus(q) {
    const ext = q.outcome?.externalOutcome;
    if (ext === 'unknown') return '外部结果未知';
    if (ext === 'not_submitted') return '尚未提交外部请求';
    if (ext === 'rejected') return '服务明确拒绝';
    if (ext === 'response_received' && q.status !== 'completed') return '已收到响应，但本地未采用';
    const labels = {
      completed: '已完成',
      failed: '失败',
      cancelled: '已停止',
      interrupted: '中断待核对',
      preparing: '准备中',
      submitted: '已提交',
    };
    return labels[q.status] || q.status;
  }

  function buildSettingsGuide(guide, {r, friend, savedDemo, requests, context}) {
    guide.append(
      el('h2', '', '各自独立，也能沿用模板'),
      el(
        'p',
        'muted',
        '修改这里不会改变其他角色。已排队或正在生成的任务继续使用当时的配置；新提问采用新版本。需要取消旧任务时，可在运行管理中暂停该角色。'
      ),
      el(
        'div',
        'wide-note',
        '密钥由Windows保护保存，界面只显示是否已设置。角色名称、别名和家庭身份不会替你决定模型，也不会授予管理权限。'
      ),
      el(
        'div',
        'wide-note',
        '你可以把当前角色已保存的配置设成创建模板。以后新角色会获得自己的配置与凭证引用，现有角色不会跟着模板改变。'
      ),
      button('把已保存配置设为新角色模板', () =>
        safe(async () => {
          await call('model.template', {roleId: r.id});
          if (await refresh(context.current())) notify('已设置创建模板，现有角色未改变');
        }, context.current)
      )
    );
    if (friend && reviewWritable() && !savedDemo)
      guide.append(
        markReview(
          button(
            '切回本机示例',
            () =>
              openEditor(
                '切回本机示例',
                box => {
                  box.append(
                    el('p', '', '这会把' + r.name + '当前使用的模型切回本机示例。角色、私聊、记忆和稿件原样保留。'),
                    el('p', 'muted', '以后改用自设模型时，请重新核对地址、模型名及所需密钥。')
                  );
                  return {};
                },
                async (_fields, session) => {
                  await call('friend.demo.enable', {roleId: r.id});
                  if (session.current()) notify(r.name + '已切回本机示例');
                },
                '确认切回本机示例'
              ),
            'quiet'
          ),
          'demo-enable'
        )
      );
    guide.append(
      button('检查当前角色的本机凭证', () =>
        safe(async () => {
          const check = await call('model.checkCredential', {roleId: r.id});
          if (context.current())
            notify(
              check.readable
                ? '本机凭证可读取；尚未验证服务商认证。'
                : savedDemo
                  ? '本机示例不使用服务商凭据。'
                  : '当前角色使用无需密钥模式。'
            );
        }, context.current)
      ),
      button('重新载入已保存设置', () => safe(() => refresh(), context.current))
    );
    const log = el('div', 'wide-note');
    log.append(el('h3', '', '当前角色最近的模型调用'));
    if (!requests.length) log.append(el('p', 'muted', '还没有调用记录。模型配置保存成功不代表服务商已经验证通过。'));
    for (const q of requests.slice(0, 8)) {
      log.append(
        el('p', 'muted', 'v' + q.config_version + ' · ' + q.requested_model + ' · ' + formatModelRequestStatus(q))
      );
      if (q.id && ['completed', 'failed', 'cancelled', 'interrupted'].includes(q.status))
        log.append(
          button(
            '记下这次请求状态',
            () =>
              safe(async () => {
                await call('memory.operation', {roleId: r.id, room: q.room, requestId: q.id});
                if (context.current()) notify('状态记录已保存到该请求所在会话');
              }, context.current),
            'quiet'
          )
        );
    }
    guide.append(
      log,
      el('div', 'wide-note', '每日额度按角色分别记录。token用量不等于服务商扣费金额；未知请求仍保留额度。')
    );
  }

  async function drawSettings(content, context) {
    if (originalTrial()) {
      content.append(el('article', 'card', '原档试接固定使用本机示例。可在原私聊核对回复和续稿。'));
      return;
    }
    if (!role()) {
      content.append(el('div', 'empty', '先创建一个角色，再为它连接模型。'));
      return;
    }
    selectRole(content);
    const r = role(),
      binding = r.modelConfig,
      c = binding?.settings || {},
      grid = el('div', 'settings-grid'),
      form = el('form', 'card'),
      guide = el('article', 'card');
    const friend = isFriend(),
      savedDemo = isFriendDemo(binding),
      presets = savedDemo ? [FRIEND_DEMO, ...modelPresets] : modelPresets;
    const initialPreset = savedDemo ? FRIEND_DEMO : modelPresetFor(c.baseUrl);
    const fields = buildSettingsFields(form, {r, binding, c, friend, savedDemo, presets, initialPreset});
    const {prepareSave} = wireModelListController({r, binding, c, friend, savedDemo, presets, fields, form, context});
    const {provider, base, model, vision, auth, key, output, history, timeout, temperature, temperaturePreset, ffmpeg} =
      fields;
    const save = markReview(el('button', 'primary', '保存 ' + r.name + ' 的设置'), 'model-save');
    save.type = 'submit';
    if (reviewWritable()) {
      const back = appState.reviewModelReturn?.roleId === r.id ? appState.reviewModelReturn.room : 'desktop';
      const actions = el('div', 'card-footer');
      actions.append(
        save,
        markReview(
          button(
            '回到私聊',
            () => {
              choose(r.id);
              appState.room = back;
              if (isStandalone() && back === 'desktop')
                appState.homeInputIntent = {roleId: r.id, selection: appState.selectionGeneration};
              void friendPage('chat', {focusHeading: !isStandalone() || back !== 'desktop'});
            },
            'quiet'
          ),
          'model-return'
        )
      );
      form.append(actions);
    } else form.append(save);
    form.onsubmit = e => {
      e.preventDefault();
      safe(async () => {
        prepareSave();
        if (friend && isDemoEndpoint(base.value)) {
          if (
            savedDemo &&
            provider.value.trim() === FRIEND_DEMO.id &&
            model.value.trim() === FRIEND_DEMO.model &&
            auth.value === 'none' &&
            !key.value
          ) {
            notify('当前已在使用本机示例。选择服务商或填写新地址可切换模型。');
            return;
          }
          throw Error('本机示例用固定配置。要切回，请使用「切回本机示例」；要使用服务商，请填写它的地址。');
        }
        if (friend && (!base.value.trim() || !model.value.trim())) throw Error('请填写要使用的服务地址和模型名。');
        save.disabled = true;
        try {
          const result = await call('model.save', {
            roleId: r.id,
            expectedConfigId: binding?.id || null,
            provider: provider.value,
            baseUrl: base.value,
            model: model.value,
            visionModel: vision.value,
            authMode: auth.value,
            key: key.value,
            ffmpeg: ffmpeg.value,
            maxOutputTokens: Number(output.value),
            maxHistoryChars: Number(history.value),
            timeoutMs: Number(timeout.value) * 1000,
            temperature: temperature.value === '' ? null : Number(temperature.value),
            ...(temperaturePreset ? {temperaturePreset: temperaturePreset.value} : {}),
          });
          key.value = '';
          if (await refresh(context.current()))
            notify(
              r.name +
                '的模型配置已保存' +
                (reviewWritable() && result?.status === 'needs_credentials' ? '，还需要填写 API 密钥。' : '')
            );
        } finally {
          save.disabled = false;
        }
      }, context.current);
    };
    const requests = await call('model.requests', {roleId: r.id});
    if (!context.current()) return;
    buildSettingsGuide(guide, {r, friend, savedDemo, requests, context});
    if (friend) {
      grid.classList.add('friend-settings-grid');
      const tools = friendDisclosure('模板、凭据与调用记录', 'model-tools:' + r.id, 'friend-model-advanced');
      const demo = guide.querySelector('[data-review-demo-enable]');
      if (demo) form.append(demo);
      tools.append(guide);
      grid.append(form, tools);
    } else grid.append(form, guide);
    content.append(grid);
  }

  return {drawSettings};
}
