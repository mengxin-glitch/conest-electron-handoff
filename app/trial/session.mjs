import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import '../core/features/index.mjs';
import {Studio} from '../core/service.mjs';
import {SCHEMA_VERSION, TABLE_COLUMNS, inspectDatabase} from '../core/schema.mjs';
import {createCoreTurnApi} from '../core/core-turn-api.mjs';
import {acquireExecutionLock} from '../core/executor-lock.mjs';
import {transaction} from '../core/role-models.mjs';
import {enrollmentSetting} from '../core/withdrawal-ledger.mjs';

export const PROFILE_ROOT = 'CoNestFriendTrial';
const TRIAL_VERSION = '0.1.0';
const markerName = 'friend-trial-profile.json';
const profileKey = 'friendTrial.profile.v1';
const createdAtRole = '小鲸鱼';
const room = 'desktop';
const owner = 'human:local-owner';
const persona =
  '你是小鲸鱼，住在虚构的小屋里。对刚来的读者说话温暖、自然；别假定曾和对方相识，不编造现实关系、访客的回忆或共同经历。只有对方送进这间小屋的文字才算来信。虚构故事和示例不代表现实。';
const modelName = 'friend-trial-local-replay-v1';
const modelUrl = 'https://friend-trial.invalid/v1';
export const FIRST_DRAFT_INPUT = '从窗边的纸鲸鱼写一段故事。';
export const NEXT_DRAFT_INPUT = '接着上次写一稿。';
export const CUP_STATEMENT = '周日一起散步时带上蓝色保温杯';
const fictionLabel = '试玩示例 · 虚构资料';
const failure = (code, message) => Object.assign(new Error(message), {code});
const badArgs = () => failure('TRIAL_ARGUMENTS', '试玩命令的参数不匹配。');
const badProfile = () => failure('TRIAL_PROFILE', '此处已有未核对的资料。请保留原文件，试玩不会打开或迁移它。');
const hidden = () => failure('TRIAL_SOURCE', '这条记录现在无法核对，请刷新后再试。');
const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const isId = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 160 &&
  value.trim() === value &&
  value.isWellFormed() &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function statAt(file, kind, {publication = false} = {}) {
  let stat;
  try {
    stat = fs.lstatSync(file, {bigint: true});
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const expectedFile = stat.isFile() && (stat.nlink === 1n || (publication && stat.nlink === 2n));
  if (
    stat.isSymbolicLink() ||
    (kind === 'directory' ? !stat.isDirectory() : !expectedFile) ||
    !samePath(fs.realpathSync.native(file), file)
  )
    throw badProfile();
  return stat;
}

function mkdirOwned(directory) {
  if (!statAt(directory, 'directory')) {
    try {
      fs.mkdirSync(directory);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!statAt(directory, 'directory')) throw badProfile();
  }
  return directory;
}

export function prepareTrialProfile(localAppData) {
  if (typeof localAppData !== 'string' || localAppData.includes('\0') || !path.isAbsolute(localAppData))
    throw badProfile();
  const location = path.resolve(localAppData);
  if (!statAt(location, 'directory')) throw badProfile();
  return mkdirOwned(path.join(mkdirOwned(path.join(location, PROFILE_ROOT)), 'profile'));
}

export function prepareTrialWindowData(localAppData) {
  return mkdirOwned(path.join(prepareTrialProfile(localAppData), 'window'));
}

function sqliteFiles(base, options) {
  const stat = statAt(base, 'file', options);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (statAt(base + suffix, 'file') && !stat) throw badProfile();
  }
  return stat;
}

function scopeFiles(library, initializing) {
  const ledger = library + '.withdrawal-ledger';
  const witness = library + '.withdrawal-head.sqlite';
  const ledgerStat = statAt(ledger, 'directory');
  // Only an in-progress owned enrollment may have the core's unpublished extra link.
  const witnessStat = sqliteFiles(witness, {publication: initializing});
  const ledgerFile = sqliteFiles(path.join(ledger, 'ledger.sqlite'));
  const sqlite = sqliteFiles(path.join(library, 'life.sqlite'));
  const executor = sqliteFiles(path.join(library, '.cohabit-executor.sqlite'));
  if ((ledgerStat && !witnessStat) || (!sqlite && (ledgerStat || witnessStat || executor))) throw badProfile();
  for (const name of ['BACKUP_BUNDLE.json', 'RESTORE_INCOMPLETE.json', 'INCOMPLETE.json']) {
    if (statAt(path.join(library, name), 'file')) throw badProfile();
  }
  return {sqlite, ledgerFile, witnessStat, other: !!(ledgerStat || witnessStat)};
}

function fileIdentity(stat) {
  if (!stat || stat.ino === 0n) throw badProfile();
  return `${stat.dev}:${stat.ino}`;
}

function publishMarker(profile, marker) {
  const temporary = path.join(profile, '.friend-trial-marker-' + randomUUID());
  try {
    fs.writeFileSync(temporary, JSON.stringify(marker) + '\n', {flag: 'wx', mode: 0o600, flush: true});
    fs.renameSync(temporary, path.join(profile, markerName));
  } finally {
    if (statAt(temporary, 'file')) fs.unlinkSync(temporary);
  }
}

function readMarker(profile) {
  const file = path.join(profile, markerName);
  const stat = statAt(file, 'file');
  if (!stat) return null;
  if (stat.size > 1024n) throw badProfile();
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw badProfile();
  }
  if (
    marker?.format !== 1 ||
    !isUuid(marker.instanceId) ||
    !['initializing', 'ready'].includes(marker.state) ||
    (marker.database !== undefined && !/^\d+:\d+$/u.test(marker.database)) ||
    (marker.state === 'ready' && (!marker.database || !isUuid(marker.libraryId)))
  )
    throw badProfile();
  return marker;
}

function prepareInstall(profile, library, checkpoint) {
  let marker = readMarker(profile);
  const libraryStat = statAt(library, 'directory');
  const files = scopeFiles(library, marker?.state === 'initializing' && !!marker.database);
  if (!marker) {
    if (libraryStat || files.sqlite || files.other) throw badProfile();
    marker = {format: 1, state: 'initializing', instanceId: randomUUID()};
    publishMarker(profile, marker);
    checkpoint('install-claimed');
  }
  if (marker.state === 'ready') {
    if (marker.database !== fileIdentity(files.sqlite) || !files.ledgerFile || !files.witnessStat) throw badProfile();
    return marker;
  }
  if (files.sqlite) {
    if (marker.database !== fileIdentity(files.sqlite)) throw badProfile();
    return marker;
  }
  mkdirOwned(library);
  const allocation = path.join(library, '.friend-trial-allocate-' + marker.instanceId);
  let stat = statAt(allocation, 'file');
  if (!marker.database) {
    if (!stat) {
      fs.closeSync(fs.openSync(allocation, 'wx', 0o600));
      stat = statAt(allocation, 'file');
      checkpoint('empty-file-allocated');
    }
    if (stat.size !== 0n) throw badProfile();
    marker = {...marker, database: fileIdentity(stat)};
    publishMarker(profile, marker);
    checkpoint('empty-file-bound');
  }
  if (fileIdentity(stat) !== marker.database || stat.size !== 0n) throw badProfile();
  fs.renameSync(allocation, path.join(library, 'life.sqlite'));
  checkpoint('empty-file-published');
  return marker;
}

function readLibrary(library, marker) {
  const initializing = marker.state === 'initializing';
  const {sqlite, other} = scopeFiles(library, initializing);
  if (marker.database !== fileIdentity(sqlite)) throw badProfile();
  const file = path.join(library, 'life.sqlite');
  const probe = inspectDatabase(file);
  if (initializing && probe.layout === 'empty' && probe.schemaVersion === 0 && !other) return null;
  if (probe.layout !== 'current' || probe.schemaVersion !== SCHEMA_VERSION) throw badProfile();
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const setting = key => JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');
    const entry = setting(profileKey);
    if (!entry && initializing) {
      // A physically bound, current-schema store can be resumed only before any business records exist.
      const settingNames = new Set(['p1b.libraryIdentity', enrollmentSetting]);
      if (
        !isUuid(setting('p1b.libraryIdentity')) ||
        db
          .prepare('SELECT key FROM settings')
          .all()
          .some(row => !settingNames.has(row.key)) ||
        Object.keys(TABLE_COLUMNS).some(
          table =>
            !['settings', 'withdrawal_state'].includes(table) && db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()
        )
      )
        throw badProfile();
      return null;
    }
    if (
      entry?.format !== 1 ||
      entry.instanceId !== marker.instanceId ||
      entry.libraryId !== setting('p1b.libraryIdentity') ||
      (!initializing && entry.libraryId !== marker.libraryId) ||
      !isUuid(entry.libraryId) ||
      !isUuid(entry.roleId) ||
      !isUuid(entry.conversationId) ||
      setting('offline.profile') ||
      setting('p0.restoreIsolation') ||
      setting('model') ||
      db.prepare("SELECT 1 FROM settings WHERE key LIKE 'secret:%' LIMIT 1").get() ||
      db.prepare('SELECT 1 FROM accounts LIMIT 1').get()
    )
      throw badProfile();
    const roles = db.prepare('SELECT id,name,persona FROM roles LIMIT 2').all();
    const conversations = db.prepare('SELECT id,room,channel,role_id FROM conversations LIMIT 2').all();
    const c = conversations[0];
    if (
      roles.length !== 1 ||
      roles[0].id !== entry.roleId ||
      roles[0].name !== createdAtRole ||
      roles[0].persona !== persona ||
      conversations.length !== 1 ||
      c.id !== entry.conversationId ||
      c.role_id !== entry.roleId ||
      c.room !== room ||
      c.channel !== 'desktop'
    )
      throw badProfile();
    return entry;
  } finally {
    db.close();
  }
}

function seed(studio, instanceId) {
  const store = studio.db;
  return transaction(store.db, () => {
    if (
      store.roles().length ||
      store.accounts().length ||
      store.db.prepare('SELECT 1 FROM messages LIMIT 1').get() ||
      store.db.prepare('SELECT 1 FROM memories LIMIT 1').get()
    )
      throw badProfile();
    const role = store.saveRole({
      name: createdAtRole,
      persona,
      color: '#397495',
      dailyLimit: 2000000,
      useTemplate: false,
    });
    store.publishModel({
      roleId: role.id,
      settings: {
        provider: 'friend-trial-replay',
        baseUrl: modelUrl,
        model: modelName,
        authMode: 'none',
        maxHistoryChars: 9000,
        maxOutputTokens: 1000,
      },
    });
    const conversation = store.memory.conversation(role.id, room);
    const marker = {
      format: 1,
      instanceId,
      libraryId: store.withdrawals.libraryId,
      roleId: role.id,
      conversationId: conversation.id,
    };
    store.setSetting(profileKey, marker);
    return marker;
  });
}

const plan = {
  title: '窗边的纸鲸鱼',
  steps: ['让窗边的纸鲸鱼听见风', '把小海图送到门前的水洼', '留下一盏灯照着回家的路'],
};
const drafts = [
  '窗缝漏进一点风，纸鲸鱼把尾巴抬了起来。它原本趴在玻璃罐旁，隔着一层薄雾看不清街口。等窗台上的灯一亮，玻璃罐里那枚蓝纽扣也亮了。\n\n纸鲸鱼绕着罐子游了一圈，才发现那不是夜空，是一张折了三次的小海图。它试着用鼻尖推开一角，图上有一条很短的航线：从窗台出发，到门前水洼。有人在终点画了个小小的问号。',
  '门前的水洼盛着半扇窗的倒影。纸鲸鱼叼着小海图滑过门槛，把图铺在水边。风正好从街口吹来，纸角翻了起来，露出背面那行极小的字：要是走远了，就看窗台上的灯。\n\n它抬起头。那盏灯隔着玻璃亮在屋里，在水洼里也亮了一遍。它把蓝纽扣放到两道光之间，当作一座刚刚建成的小灯塔。',
  '雨停以后，街道上有两道细细的水线。纸鲸鱼绕开长的那一条，顺短的那一条往回游。蓝纽扣留在水洼边，路过的人只当是谁丢了一枚扣子，只有纸鲸鱼知道该在哪里转弯。\n\n它回到窗台，给小海图添了一个记号。画完才发觉，玻璃的另一边起了新的雾，它伸出尾巴，给窗上擦出一小块清楚的地方。',
];
const followUp = /(?:接着|继续|续写|下一稿|第[二三四两2-9]稿)/u;
const startStory = /(?:纸鲸鱼.{0,24}写|(?:开始|开启|开个).{0,20}(?:故事|共创|写)|写(?:一[段篇个]|个)(?:短)?故事)/u;
const cupQuestion = /(?:保温杯|散步.{0,20}约定|约定.{0,20}散步)/u;
const question = /[?？]|(?:哪个|哪一个|什么|吗|么|是不是|还记得)/u;
const statementParts = value =>
  typeof value === 'string' ? value.split(/[。！!；;\n]/u).map(part => part.trim()) : [];
const cupEvidence = value =>
  statementParts(value).find(
    part =>
      !question.test(part) &&
      (part.includes(CUP_STATEMENT) || /散步.{0,24}(?:带上?|是)蓝色保温杯/u.test(part)) &&
      !/(?:不带|不用|取消|别带|不再)/u.test(part)
  );
const usage = {prompt_tokens: 18, completion_tokens: 28};

function replayAnswer({userText, history, verifiedMemories, draftCount, write, story}) {
  let reply;
  if (write && story) {
    if (draftCount >= drafts.length) {
      return {
        answer: JSON.stringify({
          format: 'conest-story-v1',
          reply: '纸鲸鱼已经游过这份试玩准备的三段航线了。稿件还在左边，可以慢慢翻看。',
          decision: 'unchanged',
          reason: '',
          plan: null,
          draft: null,
          remember: false,
        }),
        usage,
      };
    }
    return {
      answer: JSON.stringify({
        format: 'conest-story-v1',
        reply:
          draftCount === 0
            ? '从窗台开始吧。我给纸鲸鱼折了一张小海图。'
            : '我沿着上一稿的航线往下写了，这回纸鲸鱼走到了新的地方。',
        decision: 'continue',
        reason: draftCount === 0 ? '让纸鲸鱼先遇见一个可以追下去的问题。' : '沿用之前的计划，给纸鲸鱼多走一段路。',
        plan: draftCount === 0 ? plan : null,
        draft: drafts[draftCount],
        remember: false,
      }),
      usage,
    };
  }
  if (cupEvidence(userText)) {
    reply = '这句来信我收到了。想把原话留在记忆架上，可以点来信下面的「记入记忆」。';
  } else if (cupQuestion.test(userText)) {
    const proof = verifiedMemories.map(cupEvidence).find(Boolean) || history.map(cupEvidence).find(Boolean);
    reply = proof
      ? `${proof.includes(fictionLabel) ? '按你刚才发送的虚构练习，' : '按你在这里留下的来信，'}散步要带蓝色保温杯。`
      : '我还没有能核对的散步约定。你可以先把这句约定告诉我，再问一次。';
  } else if (!story && followUp.test(userText)) {
    reply = '这里还没有上一稿。可以先从「从窗边的纸鲸鱼写一段故事」开始，添上自己的想法，再把第一封来信送进来。';
  } else {
    reply = '我看到这封来信了。你可以说说今天带来的一个念头，或和我写一小段纸鲸鱼的故事。';
  }
  return {
    answer: story
      ? JSON.stringify({
          format: 'conest-story-v1',
          reply,
          decision: 'unchanged',
          reason: '',
          plan: null,
          draft: null,
          remember: false,
        })
      : reply,
    usage,
  };
}

function argsWith(args, allowed) {
  if (
    !args ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
    Reflect.ownKeys(args).some(
      key => !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key), 'value')
    )
  )
    throw badArgs();
  return args;
}

export function openTrialSession({localAppData, checkpoint = () => {}}) {
  const profile = prepareTrialProfile(localAppData);
  const library = path.join(profile, 'library');
  let installLock, lock, studio, binding;
  const unavailable = () => {
    throw failure('TRIAL_OFFLINE', '本机试玩仅使用固定文字回放。');
  };
  try {
    sqliteFiles(path.join(profile, '.cohabit-executor.sqlite'));
    installLock = acquireExecutionLock(profile);
    const marker = prepareInstall(profile, library, checkpoint);
    binding = readLibrary(library, marker);
    lock = acquireExecutionLock(library);
    if (JSON.stringify(readLibrary(library, marker)) !== JSON.stringify(binding)) throw badProfile();
    const initializing = marker.state === 'initializing';
    studio = new Studio({
      directory: library,
      executionLock: lock,
      autoEnrollNewWithdrawals: initializing,
      vault: Object.freeze({get: unavailable, encrypt: unavailable}),
      connectorFactory: unavailable,
      model: async ({config, key, messages, signal, requestContext, beforeSubmit}) => {
        signal.throwIfAborted();
        const task = studio.db.runtime.task(requestContext.taskId);
        const input = JSON.parse(task.input_json);
        if (
          key ||
          config.baseUrl !== modelUrl ||
          config.model !== modelName ||
          config.authMode !== 'none' ||
          task.role_id !== binding.roleId ||
          task.conversation_id !== binding.conversationId ||
          task.room !== room ||
          task.source !== 'desktop' ||
          !input.coreTurn ||
          input.coreTurn.principal !== owner ||
          input.coreTurn.roleId !== binding.roleId ||
          input.coreTurn.conversationId !== binding.conversationId ||
          input.messageId !== task.input_id ||
          (input.action !== undefined && !['story_turn', 'chat_memory_candidate'].includes(input.action)) ||
          !Array.isArray(input.images) ||
          input.images.length !== 0
        )
          return unavailable();
        const row = visitorInput(task.input_id);
        if (
          row.task_id !== task.id ||
          row.body !== input.text ||
          messages.at(-1)?.role !== 'user' ||
          messages.at(-1)?.content !== row.body
        )
          return unavailable();
        const story = input.action === 'story_turn' ? studio.story.context(task).state : null;
        const proofs = studio.db.db
          .prepare("SELECT source_key FROM context_sources WHERE context_id=? AND source_key LIKE 'M:%'")
          .all(requestContext.contextId);
        const verifiedMemories = proofs.map(({source_key: proofKey}) => {
          try {
            return memorySource(proofKey.slice(2)).sourceText;
          } catch {
            return null;
          }
        });
        beforeSubmit();
        return replayAnswer({
          userText: row.body,
          history: messages
            .slice(1, -1)
            .filter(message => message.role === 'user')
            .map(message => message.content),
          verifiedMemories,
          draftCount: story?.latestDraft?.number ?? 0,
          write: studio.db.setting('friendTrial.write.v1:' + task.id, false) === true,
          story: !!story,
        });
      },
    });
    if (initializing && !binding && studio.db.withdrawals.status().state !== 'active') studio.db.withdrawals.enroll();
    if (initializing) checkpoint('database-opened');
    if (!binding) {
      binding = seed(studio, marker.instanceId);
      checkpoint('seed-committed');
    }
    const {roleId, conversationId} = binding;
    const store = studio.db;
    const db = store.db;
    const turns = createCoreTurnApi(studio, {roleId, conversationId});
    const status = store.withdrawals.status();
    const model = store.modelConfig(roleId);
    if (
      status.state !== 'active' ||
      model?.settings.baseUrl !== modelUrl ||
      model.settings.model !== modelName ||
      model.settings.authMode !== 'none' ||
      model.credentialRef
    )
      throw badProfile();
    if (initializing) {
      publishMarker(profile, {...marker, state: 'ready', libraryId: binding.libraryId});
      checkpoint('install-ready');
    }
    installLock.close();
    installLock = undefined;
    let closed = false;

    function visitorInput(messageId) {
      const message = db
        .prepare(
          `SELECT m.id,t.id AS task_id,s.id AS source_id,t.input_json
        FROM messages m JOIN task_messages tm ON tm.message_id=m.id AND tm.phase='input'
        JOIN runtime_tasks t ON t.id=tm.task_id AND t.input_id=m.id AND t.role_id=m.role_id AND t.conversation_id=? AND t.room=m.room
        JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id AND s.conversation_id=t.conversation_id AND s.role_id=m.role_id
        WHERE m.id=? AND m.role_id=? AND m.room=? AND m.speaker='user' AND m.source='desktop' AND m.external_id IS NULL
        AND t.source='desktop' AND t.event_id IS NULL AND t.parent_id IS NULL`
        )
        .get(conversationId, messageId, roleId, room);
      if (!message || turns.status({turnId: message.task_id}) === null) throw hidden();
      const source = store.memory.readSourceForContext(roleId, room, message.source_id);
      if (source.kind !== 'message' || source.speaker !== owner || JSON.parse(message.input_json).text !== source.body)
        throw hidden();
      return {...message, body: source.body};
    }

    function memorySource(memoryId) {
      return store.withdrawals.read(() => {
        const item = store.memories(roleId, room).find(memory => memory.id === memoryId);
        if (
          !item ||
          !item.source_id ||
          item.sourceIds.length !== 1 ||
          !store.memory.memoryAvailable(roleId, room, memoryId)
        )
          throw hidden();
        const source = visitorInput(item.source_id);
        if (item.sourceIds[0] !== source.source_id || item.content !== source.body) throw hidden();
        return {
          id: item.id,
          text: item.content,
          version: item.version,
          sourceId: source.source_id,
          messageId: source.id,
          sourceKind: 'message',
          sourceText: source.body,
          label: source.body.startsWith(fictionLabel) ? fictionLabel : '本机来信原话',
        };
      });
    }

    function readableDraft(taskId, storyId) {
      const output = turns.read({turnId: taskId});
      if (output?.draft.status !== 'available' || output.draft.storyId !== storyId) throw hidden();
      const draft = studio.story.draft({roleId, room, storyId, taskId});
      if (!draft.usable || output.draft.text !== draft.body || output.draft.version !== draft.number) throw hidden();
      return {title: draft.title, number: draft.number, created: draft.created, text: draft.body};
    }

    const storyView = () => studio.story.view({roleId, room});
    function home() {
      return store.withdrawals.read(() => {
        const memories = store.memories(roleId, room).flatMap(item => {
          try {
            const checked = memorySource(item.id);
            return [
              {
                id: checked.id,
                text: checked.text,
                version: checked.version,
                messageId: checked.messageId,
                label: checked.label,
              },
            ];
          } catch {
            return [];
          }
        });
        const saved = new Set(memories.map(memory => memory.messageId));
        const messages = db
          .prepare(
            `SELECT m.id,m.speaker,s.id AS source_id FROM messages m
          JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id AND s.role_id=m.role_id AND s.conversation_id=?
          WHERE m.role_id=? AND m.room=? AND ((m.speaker='user' AND m.source='desktop') OR (m.speaker='assistant' AND m.source IN ('desktop','story-reply')))
          ORDER BY m.created DESC,m.rowid DESC LIMIT 60`
          )
          .all(conversationId, roleId, room)
          .reverse()
          .flatMap(row => {
            try {
              const source = store.memory.readSourceForContext(roleId, room, row.source_id);
              if (source.speaker !== (row.speaker === 'user' ? owner : 'role:' + roleId)) return [];
              return [{id: row.id, speaker: row.speaker, text: source.body, saved: saved.has(row.id)}];
            } catch {
              return [];
            }
          });
        const {work, drafts: items} = storyView();
        const drafts = items.flatMap(item => {
          try {
            const {title, number, created} = readableDraft(item.taskId, work.id);
            return [{taskId: item.taskId, title, number, created}];
          } catch {
            return [];
          }
        });
        return {
          roleName: createdAtRole,
          messages,
          memories,
          story: {title: drafts[0]?.title ?? null, draftCount: drafts.length, drafts},
        };
      });
    }

    function submit(args) {
      const {submissionId, text: raw, continueWrite} = argsWith(args, ['submissionId', 'text', 'continueWrite']);
      if (
        !isId(submissionId) ||
        typeof raw !== 'string' ||
        raw.length > 10000 ||
        !raw.isWellFormed() ||
        !raw.trim() ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(raw) ||
        (Object.hasOwn(args, 'continueWrite') && typeof continueWrite !== 'boolean')
      )
        throw badArgs();
      const text = raw.trim();
      const prior = turns.status({submissionId});
      if (prior) return turns.submit({submissionId, text});
      const view = storyView();
      // A request to resume something that does not exist is a normal chat turn.
      const write = view.work
        ? continueWrite === true || followUp.test(text) || startStory.test(text)
        : !followUp.test(text) && (continueWrite === true || startStory.test(text));
      if (write && !view.work) {
        const previous = turns.status();
        if (previous && ['queued', 'running', 'ready', 'sending'].includes(previous.state))
          throw failure('TRIAL_BUSY', '等上一封来信处理完，再打开故事。');
        studio.story.start({roleId, room, allowMemory: false, expectedStoryId: null, expectedVersion: 0});
      }
      const receipt = turns.submit({submissionId, text});
      if (write && !receipt.reused) store.setSetting('friendTrial.write.v1:' + receipt.turnId, true);
      return receipt;
    }

    function invoke(action, input = {}) {
      try {
        if (closed) throw failure('TRIAL_CLOSED', '小屋已关闭。');
        let value;
        switch (action) {
          case 'health': {
            argsWith(input, []);
            const withdrawals = store.withdrawals.status();
            value = {
              status: withdrawals.state === 'active' ? 'ready' : 'blocked',
              version: TRIAL_VERSION,
              schemaVersion: SCHEMA_VERSION,
              offline: true,
              withdrawals: withdrawals.state,
            };
            break;
          }
          case 'home':
            argsWith(input, []);
            value = home();
            break;
          case 'turn.submit':
            value = submit(input);
            break;
          case 'turn.status':
            value = turns.status(argsWith(input, ['turnId', 'submissionId']));
            break;
          case 'turn.read':
            value = turns.read(argsWith(input, ['turnId']));
            break;
          case 'memory.save': {
            const {messageId} = argsWith(input, ['messageId']);
            if (!isUuid(messageId)) throw badArgs();
            value = store.withdrawals.read(() => {
              const source = visitorInput(messageId);
              if (source.body.length > 1600)
                throw failure('TRIAL_MEMORY_LENGTH', '这封来信超过记忆原话的长度上限。请另发一条较短的来信。');
              const old = store.memories(roleId, room).find(memory => memory.source_id === messageId);
              const id =
                old?.id ??
                studio.saveMemory({roleId, room, kind: 'observation', sourceId: messageId, content: source.body});
              return memorySource(id);
            });
            break;
          }
          case 'memory.source': {
            const {memoryId} = argsWith(input, ['memoryId']);
            if (!isUuid(memoryId)) throw badArgs();
            value = memorySource(memoryId);
            break;
          }
          case 'draft.read': {
            const {taskId} = argsWith(input, ['taskId']);
            if (!isUuid(taskId)) throw badArgs();
            const work = storyView().work;
            if (!work) throw hidden();
            value = readableDraft(taskId, work.id);
            break;
          }
          default:
            throw failure('TRIAL_COMMAND', '这个操作没有在朋友试玩中开放。');
        }
        return {ok: true, value};
      } catch (error) {
        const code =
          typeof error?.code === 'string' && /^[A-Z_]{3,50}$/u.test(error.code) ? error.code : 'TRIAL_FAILED';
        const known =
          code.startsWith('TRIAL_') ||
          ['SUBMISSION_CONFLICT', 'TURN_ARGUMENTS', 'TURN_SCOPE', 'TURN_TRANSACTION'].includes(code);
        return {ok: false, code, error: known ? error.message : '本机记录暂时未能处理，请刷新后再试。'};
      }
    }

    return Object.freeze({
      invoke,
      close() {
        if (closed) return;
        closed = true;
        try {
          studio.shutdown();
        } finally {
          try {
            store.close();
          } finally {
            lock.close();
          }
        }
      },
    });
  } catch (error) {
    try {
      studio?.shutdown();
    } finally {
      try {
        studio?.db.close();
      } finally {
        try {
          lock?.close();
        } finally {
          installLock?.close();
        }
      }
    }
    throw error;
  }
}
