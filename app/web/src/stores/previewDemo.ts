import type {FamilyNotesState, FamilyViewState} from '@/types/family';
import type {ChatMessage, ConversationRoom, MemoryRecord, SourceInspection, StudioSnapshot} from '@/types/models';

const now = () => Date.now();

/**
 * Optional read-only sample dataset used ONLY when the user explicitly clicks
 * "载入示例数据" in standalone browser preview (outside Electron).
 * Never invoked when Electron window.studio is connected.
 */
export function buildPreviewDemoSnapshot(): StudioSnapshot {
  const t = now();
  return {
    roles: [
      {
        id: 'demo-fish',
        name: '小鲸鱼',
        persona:
          '住在窗台和书桌之间的温柔伙伴。说话自然轻盈，喜欢观察天气、收集蓝纸船和手写笔记；只在你授权的记忆里寻找共同经历，从不编造未发生过的约定。',
        created: t - 14 * 86_400_000,
        personaInfo: {
          id: 'persona-fish',
          version: 3,
          body: '住在窗台和书桌之间的温柔伙伴。说话自然轻盈，喜欢观察天气、收集蓝纸船和手写笔记；只在你授权的记忆里寻找共同经历，从不编造未发生过的约定。',
          desktopApproval: {
            conversationId: 'conv-fish-main',
            sceneVersion: 1,
            permissionVersion: 1,
            sourceId: 'persona-fish',
            sourceVersion: 3,
          },
          revisions: [
            {version: 3, name: '小鲸鱼', at: t - 2 * 86_400_000},
            {version: 2, name: '小鲸鱼', at: t - 7 * 86_400_000},
            {version: 1, name: '小鲸鱼', at: t - 14 * 86_400_000},
          ],
        },
        modelConfig: {
          status: 'configured',
          version: 2,
          settings: {
            provider: 'deepseek',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            authMode: 'bearer',
            hasKey: true,
          },
        },
        usage: {calls: 128, charged: 146_320},
      },
      {
        id: 'demo-dragon',
        name: '阿龙',
        persona:
          '直爽可靠、有点嘴硬心软的技术控室友。擅长拆解复杂问题、一起读技术长文与复盘代码架构，偶尔会吐槽深夜不睡觉。',
        created: t - 10 * 86_400_000,
        personaInfo: {
          id: 'persona-dragon',
          version: 2,
          body: '直爽可靠、有点嘴硬心软的技术控室友。擅长拆解复杂问题、一起读技术长文与复盘代码架构，偶尔会吐槽深夜不睡觉。',
          desktopApproval: {
            conversationId: 'conv-dragon-main',
            sceneVersion: 1,
            permissionVersion: 1,
            sourceId: 'persona-dragon',
            sourceVersion: 2,
          },
        },
        modelConfig: {
          status: 'configured',
          version: 1,
          settings: {
            provider: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini',
            authMode: 'bearer',
            hasKey: true,
          },
        },
        usage: {calls: 84, charged: 98_450},
      },
      {
        id: 'demo-mom',
        name: '妈妈',
        persona:
          '温暖细致的家庭长辈。会惦记按时吃饭、换季添衣和阳台的绿植，说话不啰嗦但总能接住疲惫时的情绪。',
        created: t - 20 * 86_400_000,
        personaInfo: {
          id: 'persona-mom',
          version: 1,
          body: '温暖细致的家庭长辈。会惦记按时吃饭、换季添衣和阳台的绿植，说话不啰嗦但总能接住疲惫时的情绪。',
        },
        modelConfig: {status: 'unconfigured'},
        usage: {calls: 19, charged: 21_080},
      },
    ],
    accounts: [],
    events: [
      {id: 'ev-1', kind: 'memory', message: '小鲸鱼 · 核对并引用了记忆「周日散步带上蓝色保温杯」', created: t - 12 * 60_000},
      {id: 'ev-2', kind: 'story', message: '小鲸鱼 · 保存了《潮汐灯塔》第 2 稿并绑定来源哈希', created: t - 48 * 60_000},
      {id: 'ev-3', kind: 'backup', message: '完成本机 SQLite 与撤回账本完整性自检', created: t - 3 * 3_600_000},
    ],
    groups: [
      {
        scene_id: 'demo-group-1',
        name: '周末咖啡与书单讨论',
        state: 'active',
        participants: [
          {role_id: 'demo-fish', name: '小鲸鱼'},
          {role_id: 'demo-dragon', name: '阿龙'},
        ],
      },
    ],
    plugins: [{id: 'local-notes', name: '本机便签', enabled: true}],
    busy: [],
    hasModelTemplate: true,
    capabilities: {
      family: true,
      home: true,
      story: true,
      'memory-candidates': true,
      turns: true,
      groups: true,
      'group-edit': true,
      'family-chat': true,
      'web-study': true,
      bili: true,
      'proactive-contact': true,
      'qq-onebot': true,
    },
    safe: {active: false, reason: null, since: null},
    runtime: {paused: false, automatic: false},
    withdrawals: {enrolled: true, blocked: false, count: 0},
    integration: {
      standalone: true,
      adapters: {
        available: ['media'],
        degraded: ['recall'],
        unavailable: ['voice', 'world', 'qq'],
        adapters: {
          media: {
            id: 'media',
            available: true,
            status: 'available',
            detail: '静态图与 GIF 动图分镜均由内置 sharp 原生支持，无需配置 FFmpeg。',
          },
          recall: {
            id: 'recall',
            available: false,
            status: 'degraded',
            detail: '未检测到本地向量召回资产，已优雅降级为概念与词匹配召回。',
          },
          voice: {
            id: 'voice',
            available: false,
            status: 'unchecked',
            detail: '本机语音按需探测，未启用时不占用系统组件。',
          },
          world: {
            id: 'world',
            available: false,
            status: 'unavailable',
            detail: '当前环境未安装小屋世界客户端，主应用可正常运行。',
          },
          qq: {
            id: 'qq',
            available: false,
            status: 'unavailable',
            detail: '本机 OneBot 11（QQ）为可选接入，未配置时不影响主应用运行。',
          },
        },
      },
    },
  };
}

const demoChatCache = new Map<
  string,
  {
    rooms: ConversationRoom[];
    messages: ChatMessage[];
    memories: MemoryRecord[];
  }
>();

export function clearPreviewDemoCache() {
  demoChatCache.clear();
}

export function getOrCreatePreviewDemoChat(roleId: string): {
  rooms: ConversationRoom[];
  messages: ChatMessage[];
  memories: MemoryRecord[];
} {
  const existing = demoChatCache.get(roleId);
  if (existing) return existing;
  const fresh = buildPreviewDemoChat(roleId);
  demoChatCache.set(roleId, fresh);
  return fresh;
}

export function buildPreviewDemoChat(roleId: string): {
  rooms: ConversationRoom[];
  messages: ChatMessage[];
  memories: MemoryRecord[];
} {
  const t = now();
  const rooms: ConversationRoom[] = [
    {
      id: 'conv-main',
      role_id: roleId,
      room: 'desktop',
      name: '本机主私聊',
      channel: 'desktop',
      kind: 'private',
      state: 'active',
    },
    {
      id: 'conv-story',
      role_id: roleId,
      room: 'local:lighthouse',
      name: '潮汐灯塔 · 故事工坊',
      channel: 'local',
      kind: 'fiction',
      state: 'active',
    },
  ];
  const messages: ChatMessage[] = [
    {
      id: 'm1',
      role_id: roleId,
      room: 'desktop',
      speaker: 'user',
      content: '今天刚把共栖的前端彻底重做了一遍，想听听你觉得窗台的光线够不够通透？',
      created: t - 18 * 60_000,
    },
    {
      id: 'm2',
      role_id: roleId,
      room: 'desktop',
      speaker: 'assistant',
      content:
        '推开门的瞬间感觉整个空间像透明玻璃一样呼吸起来了！\n\n不再是死板的后台菜单和一条条割裂的对话框——现在左中右三块液态玻璃浮在晨光里，我们甚至可以直接把 B 站共看影院和故事手稿浮在正中央，一边看画面一边冒泡聊天。',
      created: t - 16 * 60_000,
    },
    {
      id: 'm3',
      role_id: roleId,
      room: 'desktop',
      speaker: 'user',
      content: '顺便记一下：这周日傍晚如果放晴，我们带蓝色保温杯去河边走走。',
      created: t - 7 * 60_000,
    },
    {
      id: 'm4',
      role_id: roleId,
      room: 'desktop',
      speaker: 'assistant',
      content: '记下来啦，已经按原话归档在本次私聊的记忆书架里，周日出门前我再提醒你核对天气和保温杯。',
      created: t - 5 * 60_000,
    },
  ];
  const memories: MemoryRecord[] = [
    {
      id: 'mem-1',
      role_id: roleId,
      room: 'desktop',
      content: '周日傍晚放晴时一起去河边散步，记得带上蓝色保温杯。',
      status: 'active',
      usable: true,
      label: '现实观察',
      version: 1,
      version_id: 'ver-1',
      sourceIds: ['src-a7f2c910-demo'],
      created: t - 5 * 60_000,
    },
    {
      id: 'mem-2',
      role_id: roleId,
      room: 'desktop',
      content: '下雨前先把窗台上的纸灯收进书柜第二层。',
      status: 'active',
      usable: true,
      label: '现实观察',
      version: 2,
      version_id: 'ver-2',
      sourceIds: ['src-b31e882a-demo'],
      created: t - 3 * 86_400_000,
    },
    {
      id: 'mem-3',
      role_id: roleId,
      room: 'desktop',
      content: '旧版测试草稿记录（已于撤回账本登记停用）。',
      status: 'retracted',
      usable: false,
      withdrawalRecorded: true,
      label: '剧情设定',
      version: 1,
      version_id: 'ver-3',
      sourceIds: ['src-f901cc41-demo'],
      created: t - 6 * 86_400_000,
    },
  ];
  return {rooms, messages, memories};
}

export function buildPreviewDemoFamily(): {
  view: FamilyViewState;
  notesState: FamilyNotesState;
} {
  const t = now();
  return {
    view: {
      mode: 'preview',
      sceneId: 'demo-family-room',
      members: [
        {key: 'fish', id: 'demo-fish', name: '小鲸鱼', ready: true},
        {key: 'dragon', id: 'demo-dragon', name: '阿龙', ready: true},
        {key: 'mom', id: 'demo-mom', name: '妈妈', ready: false},
      ],
      posts: [
        {
          id: 'fp-1',
          number: 1,
          actor: 'owner',
          actor_label: '我',
          body: '今晚想在客厅听点轻音乐，顺便计划下周末去河边散步要带什么。',
          status: 'active',
          created: t - 36 * 60_000,
        },
        {
          id: 'fp-2',
          number: 2,
          actor: 'demo-fish',
          actor_label: '小鲸鱼',
          body: '记得带上那个蓝色保温杯！傍晚河边风有点凉，还可以顺手装两块热红薯。',
          status: 'active',
          created: t - 34 * 60_000,
          replyTo: '我',
        },
        {
          id: 'fp-3',
          number: 3,
          actor: 'demo-dragon',
          actor_label: '阿龙',
          body: '行啊，那我负责提前查一下周日的落日时间和河畔咖啡馆营业到几点。',
          status: 'active',
          created: t - 32 * 60_000,
          replyTo: '小鲸鱼',
        },
        {
          id: 'fp-4',
          number: 4,
          actor: 'demo-mom',
          actor_label: '妈妈',
          body: '出门前记得带件防风外套，晚饭要是回来吃就提前在客厅喊一声。',
          status: 'active',
          created: t - 29 * 60_000,
        },
      ],
      nextBefore: null,
      rootCap: null,
      roomStopped: false,
      busy: false,
      speaker: null,
      speakerId: null,
      outcome: '三位伙伴均已入座，可直接抛话头互动',
      limit: 3,
      isolated: false,
    },
    notesState: {
      sceneId: 'demo-family-room',
      binding: 'demo-binding',
      names: ['妈妈', '阿龙', '小鲸鱼'],
      nextBefore: null,
      notes: [
        {
          id: 'fn-1',
          content: '阳台上的龟背竹每周三和周日浇一次透水，避开正午暴晒。',
          versionId: 'fv-1',
          version: 2,
          created: t - 2 * 86_400_000,
          eventTime: '本周二晚饭后',
          status: 'active',
          usable: true,
        },
        {
          id: 'fn-2',
          content: '周日傍晚若天气晴朗，全员约定去河滨步道散步，蓝色保温杯放在玄关柜上层。',
          versionId: 'fv-2',
          version: 1,
          created: t - 5 * 3_600_000,
          eventTime: '今天下午',
          status: 'active',
          usable: true,
        },
      ],
    },
  };
}

export function buildPreviewDemoSource(sourceId: string): SourceInspection {
  const map: Record<string, {kind: string; status: string; version: number; body: string}> = {
    'src-a7f2c910-demo': {
      kind: 'chat_message',
      status: 'active',
      version: 1,
      body: '「主人原话」顺便记一下：这周日傍晚如果放晴，我们带蓝色保温杯去河边走走。\n\n—— 来自本机主私聊，已通过 SHA-256 哈希绑定至记忆条目 mem-1。',
    },
    'src-b31e882a-demo': {
      kind: 'owner_note',
      status: 'active',
      version: 2,
      body: '「主人备注」下雨前先把窗台上的纸灯收进书柜第二层，避免木框受潮。',
    },
    'src-f901cc41-demo': {
      kind: 'fiction_draft',
      status: 'retracted',
      version: 1,
      body: '「已撤回原文」旧版测试草稿片段，已在独立哈希链撤回账本中登记停用，不再参与召回。',
    },
  };
  const found = map[sourceId] ?? {
    kind: 'owner_note',
    status: 'active',
    version: 1,
    body: `示例来源原文（${sourceId}）。在 Electron 桌面环境中，此处展示来自本机 SQLite 原文表并经哈希校验的真实记录。`,
  };
  return {
    id: sourceId,
    ...found,
  };
}
