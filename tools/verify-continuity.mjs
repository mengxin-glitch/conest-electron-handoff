// 在仓库根目录运行：node tools/verify-continuity.mjs
// 只创建合成资料。每次运行使用新目录，然后在同一目录关闭、重开真实 SQLite。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns';
import childProcess from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const expectedRoot = process.env.CONEST_VERIFY_ROOT ? path.resolve(process.env.CONEST_VERIFY_ROOT) : root;
const baseline = '0.26.1-beta.1';
const verificationRoot = path.join(root, 'profiles', 'verify');
const preview = path.join(root, 'preview');
const reportFile = path.join(preview, 'continuity.json');
const loopback = 'http://127.0.0.1:9/v1';
const modelId = 'continuity-local-substitute';
const privateRoom = 'desktop';
const topic = '琥珀邮筒';
const choiceTopic = '玻璃书签';
const choiceTag = 'SYN_D_ROLE_CHOICE_63';
const choiceInput = `对于${choiceTopic}，你自己愿意作什么选择？`;
const choiceOriginal = `我愿意保留${choiceTopic}的原样，只有磨损时才换一张。${choiceTag}`;
const choiceQuery = `你以前关于${choiceTopic}说过什么选择？`;
const originalTag = 'SYN_D_ORIGINAL_32';
const correctedTag = 'SYN_D_CORRECTED_76';
const momTag = 'SYN_M_ORIGINAL_51';
const fishTag = 'SYN_F_ORIGINAL_83';
const facts = {
  original: `如果${topic}的纸签是银色，就放入方形信封；下雨当天先不投。${originalTag}`,
  corrected: `如果${topic}的纸签是蓝色，就放入圆形信封；下雨当天照常投。${correctedTag}`,
  mom: `关于${topic}，妈妈约定只放绿色卡片。${momTag}`,
  fish: `关于${topic}，另一位伙伴约定只放紫色卡片。${fishTag}`,
};
const query = `关于${topic}，我们以前的约定是什么？`;
const notFound = 'SYN_NO_MATCH';
const plan = { title: 'SYN_STORY_TITLE 合成的小灯', steps: ['写出开头', '沿用计划保存下一稿'] };
const storyRequests = ['请开始写合成故事并保存第一稿。', '请继续写合成故事并保存第二稿。', '请沿用这个故事，手动保存第三稿。'];
const draftTexts = ['SYN_DRAFT_1 纸船带回一盏灯。', 'SYN_DRAFT_2 纸船找到灯的主人。', 'SYN_DRAFT_3 灯的主人跟着纸船回家。'];
const draftTags = ['SYN_DRAFT_1', 'SYN_DRAFT_2', 'SYN_DRAFT_3'];
const publicInput = 'SYN_LOUNGE_INPUT 今晚一起核对公开话题。';
const publicAnswer = 'SYN_LOUNGE_REPLY 这轮只谈公开话题。';
const matchLabel = '文字线索匹配';

const checks = {
  environment: '限定工作区新建合成档与本地 adapter',
  seed: '预建三位角色，客厅复用小女儿身份并绑定原始来信',
  originalDrafts: '经真实发送保存两稿，采纳带来源的原文',
  firstReopen: '关闭库和执行锁，重开同一物理文件与原会话',
  originalSource: '关开后核对已采纳原文、候选来源与角色归属',
  homeReturn: '客厅回访令牌打开原会话及原两稿，零自动发送',
  ownRecall: '原文超出近期历史后，实际进入小女儿的召回和回复',
  scope: '妈妈和另一位伙伴只召回自己的原文，其他会话与客厅隔离',
  correction: '更正后仅召回新版本，旧正文和旧生成回复退出新请求',
  withdrawal: '撤回版本和原始来信，后续请求没有停用正文',
  manualDraft: '回访后由手动来信保存第三稿，原两稿逐字保留',
  finalReopen: '再次关开后保留同一身份、三稿与停用状态',
  offline: '核对全部本地调用、凭据访问与网络拦截计数',
};
const report = {
  format: 'cohabit-continuity-v1',
  status: 'failed',
  fixture: 'synthetic-only',
  appVersion: null,
  schemaVersion: null,
  node: process.versions.node,
  syntheticProfile: null,
  checks: [],
  counts: {},
  boundaries: [
    '本验收使用当前工作区 app 副本的 Studio、桌面命令分派器与 SQLite。三次打开在同一 Node 进程，前两次关闭后核对旧连接和执行锁失效。',
    '合成档以现版本新建。实际副本、旧版本迁移、Electron 窗口点击与渲染、真实模型效果、外部接入均另行验收。',
    '原始来信先用合成历史移出近期模型窗口。更正停止旧记忆版本及其衍生上下文，原来信保留为独立来源，直到单独撤回。',
    '网络统计仅覆盖验收进程封锁的 Node 入口，未开启监听、浏览器或系统防火墙。',
  ],
};
const counts = {
  sqliteOpens: 0, sqliteCloses: 0, sqliteReopens: 0, localModelCalls: 0,
  blockedNetworkAttempts: 0, blockedProcessAttempts: 0, connectorAttempts: 0, credentialAccesses: 0,
};
let runDir, libraryDir, active, firstFile, latestLock;
let Studio, createCommandDispatcher, storyReceipt;

// 断言和命令失败只报告固定标记，避免把异常、请求或数据库正文打进输出。
class CheckFailure extends Error {}
function expect(ok, code) { if (!ok) throw new CheckFailure(code); }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const safeCode = error => error instanceof CheckFailure ? error.message : 'UNEXPECTED_RUNTIME_ERROR';
async function check(id, run) {
  try {
    const evidence = await run();
    report.checks.push({ id, label: checks[id], status: 'passed', ...(evidence ? { evidence } : {}) });
  } catch (error) {
    report.checks.push({ id, label: checks[id], status: 'failed', code: safeCode(error) });
    throw error;
  }
}

function plainDirectory(directory) {
  const entry = fs.lstatSync(directory);
  expect(entry.isDirectory() && !entry.isSymbolicLink(), 'DIRECTORY_TYPE');
  expect(path.relative(directory, fs.realpathSync(directory)) === '', 'DIRECTORY_REDIRECT');
}
function plainFile(file) {
  const entry = fs.lstatSync(file, { bigint: true });
  expect(entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1n && entry.ino !== 0n, 'FILE_TYPE');
  expect(path.relative(file, fs.realpathSync(file)) === '', 'FILE_REDIRECT');
  return entry;
}
function optionalFile(file) {
  try { return plainFile(file); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
}

function blockExternalCalls() {
  function denyNetwork() {
    counts.blockedNetworkAttempts++;
    throw new CheckFailure('NETWORK_CALL_BLOCKED');
  }
  function denyProcess() {
    counts.blockedProcessAttempts++;
    throw new CheckFailure('PROCESS_CALL_BLOCKED');
  }
  function replace(object, keys, action) {
    for (const key of keys) if (typeof object[key] === 'function') object[key] = action;
  }
  replace(globalThis, ['fetch', 'WebSocket', 'EventSource'], denyNetwork);
  for (const module of [http, https]) replace(module, ['request', 'get'], denyNetwork);
  replace(http2, ['connect'], denyNetwork);
  replace(net, ['connect', 'createConnection'], denyNetwork);
  replace(net.Socket.prototype, ['connect'], denyNetwork);
  replace(net.Server.prototype, ['listen'], denyNetwork);
  replace(tls, ['connect'], denyNetwork);
  replace(dgram, ['createSocket'], denyNetwork);
  const dnsMethods = ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse'];
  for (const module of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    replace(module, dnsMethods, denyNetwork);
  }
  replace(childProcess, ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork'], denyProcess);
  syncBuiltinESMExports();
}

function memoryLines(request) {
  return request.messages[0].content.split('\n')
    .filter(line => line.startsWith('{"性质":'))
    .map(line => JSON.parse(line));
}
function storyState(request) {
  return request.messages[0].content.split('\n')
    .filter(line => line.startsWith('{"id":'))
    .map(line => JSON.parse(line))
    .find(state => Object.hasOwn(state, 'latestDraft'));
}
function modelAdapter(studio, calls, request) {
  counts.localModelCalls++;
  const { requestContext, messages } = request;
  const task = studio.db.runtime.task(requestContext.taskId);
  const input = JSON.parse(task.input_json);
  const currentUser = messages.at(-1);
  expect(request.config.authMode === 'none' && request.config.baseUrl === loopback &&
    request.config.model === modelId && request.key === '', 'ADAPTER_MODEL_SCOPE');
  expect(currentUser.role === 'user' && currentUser.content === input.text &&
    task.role_id === requestContext.roleId, 'ADAPTER_INPUT_SCOPE');
  request.beforeSubmit();
  calls.push({ request, task, input });

  let answer = 'SYN_LOCAL_ACK';
  if (input.action === 'chat_memory_candidate') {
    if (input.memoryCandidate.format === 1) {
      answer = JSON.stringify({ format: 'conest-memory-chat-v1', answer, candidate: { content: currentUser.content, reason: 'SYN_SOURCE_CHECK' } });
    } else {
      expect(input.memoryCandidate.format === 2 && currentUser.content === choiceInput, 'ADAPTER_CANDIDATE_KIND');
      answer = JSON.stringify({ format: 'conest-memory-chat-v2', answer: choiceOriginal, candidate: { reason: 'SYN_ROLE_CHOICE_CHECK' } });
    }
  } else if (input.action === 'story_turn') {
    const index = storyRequests.indexOf(currentUser.content);
    expect(index !== -1, 'UNEXPECTED_STORY_GENERATION');
    answer = JSON.stringify({
      format: 'conest-story-v1', reply: 'SYN_STORY_REPLY', decision: 'continue', reason: 'SYN_STORY_CHOICE',
      plan: index === 0 ? plan : null, draft: draftTexts[index], remember: index === 0,
    });
  } else if (input.family) {
    expect(input.family.mode === 'model' && currentUser.content === publicInput, 'ADAPTER_LOUNGE_INPUT');
    answer = JSON.stringify({ say: publicAnswer, next: null });
  } else {
    expect(!input.action, 'UNEXPECTED_BACKGROUND_ACTION');
    if ([query, choiceQuery].includes(currentUser.content)) {
      // 只从实际交给 adapter 的结构化匹配行读取，找不到就返回空召回标记。
      const subject = currentUser.content === query ? topic : choiceTopic;
      answer = memoryLines(request).find(row => row.检索性质 === matchLabel && row.内容.includes(subject))?.内容 ?? notFound;
    }
  }
  return { answer, usage: { prompt_tokens: 20, completion_tokens: 20 } };
}

function openStudio({ reopening = false } = {}) {
  plainDirectory(runDir);
  plainDirectory(libraryDir);
  const sqlitePath = path.join(libraryDir, 'life.sqlite');
  if (reopening) {
    const file = plainFile(sqlitePath);
    expect(file.dev === firstFile.dev && file.ino === firstFile.ino, 'SQLITE_FILE_CHANGED');
  } else {
    expect(fs.readdirSync(libraryDir).length === 0, 'LIBRARY_NOT_EMPTY');
  }
  const calls = [];
  function denyCredential() {
    counts.credentialAccesses++;
    throw new CheckFailure('CREDENTIAL_ACCESS_ATTEMPT');
  }
  const studio = new Studio({
    directory: libraryDir,
    vault: { get: denyCredential, set: denyCredential, encrypt: denyCredential },
    autoEnrollNewWithdrawals: true,
    connectorFactory() {
      counts.connectorAttempts++;
      throw new CheckFailure('CONNECTOR_ATTEMPT');
    },
    model: async request => modelAdapter(studio, calls, request),
  });
  const db = studio.db.db;
  active = { studio, db, calls, invoke: createCommandDispatcher({ studio }) };
  counts.sqliteOpens++;
  const opened = plainFile(sqlitePath);
  if (reopening) {
    expect(opened.dev === firstFile.dev && opened.ino === firstFile.ino, 'SQLITE_FILE_CHANGED_AFTER_OPEN');
    expect(studio.db.executionLock.id !== latestLock, 'EXECUTION_LOCK_REUSED');
    counts.sqliteReopens++;
  } else {
    firstFile = opened;
  }
  latestLock = studio.db.executionLock.id;
  expect(path.relative(libraryDir, studio.db.directory) === '' && db.prepare('PRAGMA user_version').get().user_version === report.schemaVersion,
    'STUDIO_LIBRARY_SCOPE');
  return active;
}

const tick = () => new Promise(resolve => setImmediate(resolve));
async function closeStudio() {
  if (!active) return;
  const { studio, db } = active;
  active = null;
  const lock = studio.db.executionLock;
  await tick();
  const drained = !studio.family.active && studio.jobs.size === 0 && studio.runner.pending.size === 0;
  try { studio.shutdown(); }
  finally {
    try { studio.db.close(); }
    finally { lock.close(); }
  }
  let dbClosed = false, lockClosed = false;
  try { db.prepare('SELECT 1').get(); } catch { dbClosed = true; }
  try { lock.assert(); } catch (error) { lockClosed = error.code === 'EXECUTOR_CLOSED'; }
  expect(dbClosed && lockClosed, 'SQLITE_OR_LOCK_NOT_CLOSED');
  counts.sqliteCloses++;
  expect(drained, 'BACKGROUND_WORK_REMAINED');
}

async function command(action, args = {}) {
  const result = await active.invoke(action, args);
  expect(result.ok, `COMMAND_FAILED:${action}`);
  return result.value;
}
async function denied(action, args) {
  const result = await active.invoke(action, args);
  expect(!result.ok, `COMMAND_MUST_REJECT:${action}`);
}
const history = (roleId, room = privateRoom) => command('history', { roleId, room });
const source = (roleId, id) => command('memory.source', { roleId, room: privateRoom, id });
const dbCount = sql => active.db.prepare(sql).get().n;
const activity = () => [active.calls.length, dbCount('SELECT COUNT(*) n FROM runtime_tasks'),
  dbCount('SELECT COUNT(*) n FROM model_requests'), dbCount('SELECT COUNT(*) n FROM messages')];
const proof = (call, key) => active.db.prepare('SELECT version FROM context_sources WHERE context_id=? AND source_key=?')
  .get(call.request.requestContext.contextId, key);
const serialized = call => JSON.stringify(call.request.messages);
const excludes = (value, tags) => tags.every(tag => !value.includes(tag));
const contextStatus = call => active.db.prepare('SELECT status FROM scoped_contexts WHERE id=?')
  .get(call.request.requestContext.contextId)?.status;
function lastCall(before, roleId, { room = privateRoom, action } = {}) {
  expect(active.calls.length === before + 1, 'ONE_LOCAL_CALL_PER_SEND');
  const call = active.calls.at(-1);
  expect(call.task.role_id === roleId && call.task.room === room && call.input.action === action &&
    active.studio.db.runtime.task(call.task.id).state === 'completed' && contextStatus(call) === 'valid', 'ADOPTED_RUNTIME_TASK');
  return call;
}
async function send(roleId, content, { room = privateRoom, memoryCandidate = false, action } = {}) {
  const before = active.calls.length;
  const answer = await command('chat.send', { roleId, room, content, memoryCandidate });
  const call = lastCall(before, roleId, { room, action });
  return { answer, call };
}
function privateProofSource(roleId, messageId, conversationId) {
  const binding = active.db.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=? AND conversation_id=?")
    .get(messageId, roleId, conversationId);
  expect(binding?.id, 'SOURCE_ROW_MISSING');
  return binding.id;
}
function memoryOf(hist, memoryId) {
  return hist.memories.find(row => row.id === memoryId);
}
function verifyMatch(result, content, memoryId, versionId, subject = topic) {
  const rows = memoryLines(result.call.request).filter(row => row.检索性质 === matchLabel && row.内容.includes(subject));
  expect(rows.length === 1 && rows[0].内容 === content && result.answer === content, 'MATCH_NOT_IN_MODEL_INPUT_OR_REPLY');
  expect(proof(result.call, `M:${memoryId}`)?.version === versionId, 'MEMORY_VERSION_PROOF');
  return rows[0];
}

let daughter, mom, fish, roster, daughterConversation, originalMessageId, originalSourceId;
let candidate, originalMemoryId, originalVersion, roleChoice, roleChoiceMemoryId, momMemory, fishMemory, storyId, twoDrafts, thirdDraft;
let originalRecall, correctedRecall, libraryIdentity, originalHome;

async function readDrafts(view, roleId) {
  const snapshots = [];
  for (const item of [...view.drafts].reverse()) {
    const draft = await command('story.draft', { roleId, storyId: view.work.id, taskId: item.taskId });
    const receipt = storyReceipt(active.db, item.taskId);
    expect(draft.usable && draft.number === item.number && draft.body.endsWith(`\n\n${draftTexts[item.number - 1]}`) &&
      receipt.event.roleId === roleId && receipt.event.conversationId === daughterConversation && receipt.event.storyId === storyId &&
      receipt.event.draft.number === item.number && receipt.draft.content === draft.body && receipt.draft.source === 'story-draft', 'DRAFT_RECEIPT');
    snapshots.push({ taskId: item.taskId, number: item.number, body: draft.body, binding: receipt.event.draft });
  }
  return snapshots;
}

// 同一脚本走与小屋按钮相同的两次 token 核对，窗口渲染由独立验收负责。
async function returnFromHome({ paused = false, draftCount = 2 } = {}) {
  const before = activity();
  const room = await command('family.view', { mode: 'preview' });
  expect(room.members.some(member => member.key === 'dragon' && member.id === daughter), 'LOUNGE_DAUGHTER_ROLE');
  const entry = await command('story.homeResume');
  expect(entry?.roleId === daughter && entry.conversationId === daughterConversation && entry.storyId === storyId &&
    entry.draftCount === draftCount && entry.paused === paused && /^[a-f0-9]{64}$/.test(entry.token), 'LOUNGE_STORY_ENTRY');
  const rechecked = await command('story.homeResume', { expected: entry.token });
  expect(same(rechecked, entry), 'LOUNGE_STORY_STALE');
  const view = await command('story.view', { roleId: entry.roleId, resumeToken: entry.token });
  expect(view.resumeValid === true && view.work.id === storyId && view.work.conversationId === daughterConversation &&
    view.work.draftCount === draftCount, 'LOUNGE_STORY_SCOPE');
  expect(same(activity(), before), 'LOUNGE_NAVIGATION_MUST_BE_PASSIVE');
  return { entry, view };
}

async function seedOtherMemory(roleId, content) {
  await send(roleId, content);
  const h = await history(roleId);
  const original = h.messages.find(message => message.speaker === 'user' && message.content === content);
  expect(original?.id, 'CONTROL_MESSAGE_MISSING');
  const id = await command('memory.save', { roleId, kind: 'observation', content, sourceId: original.id });
  const memory = memoryOf(await history(roleId), id);
  expect(memory?.usable && memory.claim.verification === 'observed_statement', 'CONTROL_MEMORY_MISSING');
  return memory;
}

try {
  await check('environment', async () => {
    expect(process.platform === 'win32' && path.relative(expectedRoot, root) === '' && process.argv.length === 2, 'FIXED_WORKSPACE_NO_ARGUMENTS');
    for (const directory of [root, path.join(root, 'app'), path.join(root, 'app', 'core'), path.join(root, 'app', 'desktop'),
      path.join(root, 'profiles'), preview]) plainDirectory(directory);
    optionalFile(reportFile);
    if (!fs.existsSync(verificationRoot)) fs.mkdirSync(verificationRoot);
    plainDirectory(verificationRoot);
    runDir = fs.mkdtempSync(path.join(verificationRoot, 'continuity-'));
    libraryDir = path.join(runDir, 'library');
    fs.mkdirSync(libraryDir);
    report.syntheticProfile = path.relative(root, runDir).split(path.sep).join('/');
    blockExternalCalls();
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'app', 'package.json'), 'utf8'));
    const { APP_VERSION, SCHEMA_VERSION } = await import('../app/core/schema.mjs');
    report.appVersion = APP_VERSION;
    report.schemaVersion = SCHEMA_VERSION;
    expect(pkg.name === 'cohabit-studio' && pkg.version === baseline && APP_VERSION === baseline && SCHEMA_VERSION === 12, 'BASELINE_VERSION');
    ({ Studio } = await import('../app/core/service.mjs'));
    ({ createCommandDispatcher } = await import('../app/desktop/commands.mjs'));
    ({ storyReceipt } = await import('../app/core/story-evidence.mjs'));
    openStudio();
    expect((await command('snapshot')).roles.length === 0, 'FIXTURE_NOT_FRESH');
    return { currentSchema: SCHEMA_VERSION, emptyInitialRoles: 0, acceptsProfileOverride: false };
  });

  await check('seed', async () => {
    const roles = [
      { name: '小女儿', aliases: ['龙娘'], persona: 'SYN_PERSONA_D' },
      { name: 'GPT妈妈', persona: 'SYN_PERSONA_M' },
      { name: '大肥鱼', persona: 'SYN_PERSONA_F' },
    ];
    const ids = [];
    for (const role of roles) {
      const created = await command('role.save', { ...role, dailyLimit: 1_000_000 });
      ids.push(created.id);
      const config = await command('model.save', { roleId: created.id, authMode: 'none', baseUrl: loopback, model: modelId });
      expect(config.status === 'configured' && config.hasCredential === false, 'FIXTURE_MODEL_CONFIGURATION');
    }
    [daughter, mom, fish] = ids;
    const home = await command('family.setup', { mode: 'preview' });
    roster = home.members.map(({ key, id }) => ({ key, id }));
    expect(same(roster, [{ key: 'mom', id: mom }, { key: 'dragon', id: daughter }, { key: 'fish', id: fish }]) &&
      (await command('snapshot')).roles.length === 3, 'EXISTING_ROLES_NOT_REUSED');
    momMemory = await seedOtherMemory(mom, facts.mom);
    fishMemory = await seedOtherMemory(fish, facts.fish);
    await send(daughter, facts.original, { memoryCandidate: true, action: 'chat_memory_candidate' });
    const hist = await history(daughter);
    daughterConversation = hist.conversation.id;
    originalMessageId = hist.messages.find(message => message.speaker === 'user' && message.content === facts.original)?.id;
    expect(originalMessageId && hist.conversation.channel === 'desktop', 'ORIGINAL_PRIVATE_MESSAGE');
    originalSourceId = privateProofSource(daughter, originalMessageId, daughterConversation);
    const candidates = await command('memory.candidates', { roleId: daughter });
    candidate = candidates[0];
    expect(candidates.length === 1 && candidate.roleId === daughter && candidate.status === 'pending' && candidate.usable &&
      candidate.sourceId === originalSourceId && candidate.sourceMessageId === originalMessageId && candidate.content === facts.original, 'PENDING_ORIGINAL_SOURCE');
    // 越过 24 条候选历史，让两条原话彼此独立，也让后续故事不依赖其正文。
    for (let i = 0; i < 26; i++) active.studio.db.addMessage(daughter, privateRoom, 'user', `SYN_PADDING_A_${i}`);
    const choice = await send(daughter, choiceInput, { memoryCandidate: 'role-choice', action: 'chat_memory_candidate' });
    expect(choice.answer === choiceOriginal && excludes(serialized(choice.call), [originalTag]), 'ROLE_CHOICE_ADAPTER_REPLY');
    roleChoice = (await command('memory.candidates', { roleId: daughter })).find(item => item.id === choice.call.task.id);
    expect(roleChoice?.status === 'pending' && roleChoice.usable && roleChoice.quoteKind === 'role-choice' &&
      roleChoice.content === choiceOriginal && roleChoice.sourceMessageId === roleChoice.answerMessageId &&
      roleChoice.sourceId === privateProofSource(daughter, roleChoice.answerMessageId, daughterConversation), 'ROLE_CHOICE_SOURCE');
    for (let i = 0; i < 26; i++) active.studio.db.addMessage(daughter, privateRoom, 'user', `SYN_PADDING_B_${i}`);
    return { roles: 3, reusedRoles: 3, sourceBoundPending: 2, neutralHistoryItems: 52 };
  });

  await check('originalDrafts', async () => {
    const before = activity();
    const started = await command('story.start', { roleId: daughter, allowMemory: true, expectedStoryId: null, expectedVersion: 0 });
    storyId = started.work.id;
    expect(started.work.draftCount === 0 && started.work.conversationId === daughterConversation && same(activity(), before), 'STORY_START_PASSIVE');
    for (const text of storyRequests.slice(0, 2)) {
      const turn = await send(daughter, text, { action: 'story_turn' });
      expect(excludes(serialized(turn.call), [originalTag, choiceTag, momTag, fishTag]), 'STORY_CONTEXT_MUST_BE_INDEPENDENT');
    }
    const view = await command('story.view', { roleId: daughter });
    twoDrafts = await readDrafts(view, daughter);
    expect(view.usable && view.work.draftCount === 2 && same(twoDrafts.map(d => d.number), [1, 2]), 'ORIGINAL_DRAFT_COUNT');
    const progress = (await history(daughter)).memories.filter(memory => memory.claim.creationMethod === 'story_progress_choice');
    expect(progress.length === 1 && progress[0].usable && progress[0].claim.createdBy === `role:${daughter}` &&
      progress[0].claim.verification === 'system_evidence', 'ROLE_STORY_PROGRESS_PROVENANCE');
    async function adopt(original) {
      const saved = await command('memory.candidate.review', {
        roleId: daughter, id: original.id, expectedVersion: original.version, reviewHash: original.reviewHash, decision: 'accepted',
      });
      const memory = memoryOf(await history(daughter), saved.memoryId);
      expect(saved.status === 'accepted' && !saved.duplicate && memory?.usable, 'ORIGINAL_MEMORY_ADOPTION');
      return memory;
    }
    const memory = await adopt(candidate);
    originalMemoryId = memory.id;
    originalVersion = memory.version_id;
    roleChoiceMemoryId = (await adopt(roleChoice)).id;
    libraryIdentity = active.studio.db.withdrawals.libraryId;
    return { persistedDrafts: 2, roleSelectedProgressRecords: 1, ownerAcceptedOriginals: 2 };
  });

  await check('firstReopen', async () => {
    const oldDb = active.db;
    const before = activity().slice(1);
    await closeStudio();
    openStudio({ reopening: true });
    await tick();
    const [snapshot, home, hist] = await Promise.all([command('snapshot'), command('family.view', { mode: 'preview' }), history(daughter)]);
    expect(active.db !== oldDb && active.studio.db.withdrawals.libraryId === libraryIdentity, 'LIBRARY_IDENTITY_CHANGED');
    expect(snapshot.roles.length === 3 && snapshot.roles.find(role => role.id === daughter)?.name === '小女儿' &&
      snapshot.roles.some(role => role.id === mom) && snapshot.roles.some(role => role.id === fish) &&
      same(home.members.map(({ key, id }) => ({ key, id })), roster), 'REOPEN_ROLE_IDENTITY');
    expect(hist.conversation.id === daughterConversation && privateProofSource(daughter, originalMessageId, daughterConversation) === originalSourceId &&
      same(activity(), [0, ...before]), 'REOPEN_ORIGINAL_CONVERSATION');
    return { sqliteClosedAndReopened: 1, stableRosterIds: 3, originalConversationRetained: true, automaticCalls: 0 };
  });

  await check('originalSource', async () => {
    const [hist, decisionSource, original, choiceSource, choiceProposal] = await Promise.all([
      history(daughter), command('memory.candidate.source', { roleId: daughter, id: candidate.id }), source(daughter, originalSourceId),
      command('memory.candidate.source', { roleId: daughter, id: roleChoice.id }), source(daughter, roleChoice.proposalSourceId),
    ]);
    const memory = memoryOf(hist, originalMemoryId);
    expect(memory?.usable && memory.version_id === originalVersion && memory.content === facts.original && memory.claim.kind === 'observation' &&
      memory.claim.speaker === 'human:local-owner' && memory.claim.verification === 'observed_statement' &&
      memory.claim.proposedBy === `role:${daughter}` && memory.claim.acceptedBy === 'human:local-owner' &&
      memory.sourceIds.length === 1 && memory.sourceIds[0] === candidate.proposalSourceId, 'REOPEN_MEMORY_PROVENANCE');
    expect(decisionSource.id === originalSourceId && decisionSource.kind === 'message' && decisionSource.body === facts.original &&
      original.body === facts.original && original.status === 'active', 'REOPEN_SOURCE_BODY');
    const own = memoryOf(hist, roleChoiceMemoryId);
    expect(own?.usable && own.content === choiceOriginal && own.claim.speaker === `role:${daughter}` &&
      own.claim.proposal?.format === 2 && own.claim.proposal.sourceMessageId === roleChoice.answerMessageId &&
      choiceSource.id === roleChoice.sourceId && choiceSource.kind === 'message' && choiceSource.body === choiceOriginal &&
      choiceProposal.kind === 'role_choice_proposal' && choiceProposal.body === choiceOriginal, 'REOPEN_ROLE_CHOICE_PROVENANCE');
    await denied('memory.candidate.source', { roleId: mom, id: candidate.id });
    await denied('memory.source', { roleId: fish, id: originalSourceId });
    await denied('memory.candidate.source', { roleId: mom, id: roleChoice.id });
    return { verifiedOriginalSources: 2, roleAuthoredOriginals: 1, crossRoleSourceDenials: 3 };
  });

  await check('homeReturn', async () => {
    const before = activity();
    const { entry, view } = await returnFromHome();
    originalHome = entry;
    expect(same(await readDrafts(view, daughter), twoDrafts) && same(activity(), before), 'DRAFTS_CHANGED_ON_HOME_RETURN');
    await denied('story.draft', { roleId: mom, storyId, taskId: twoDrafts[0].taskId });
    await denied('story.draft', { roleId: fish, storyId, taskId: twoDrafts[1].taskId });
    expect(!(await command('story.view', { roleId: mom, resumeToken: entry.token })).work, 'HOME_TOKEN_MUST_NOT_SWITCH_ROLE');
    return { originalDraftsVerified: 2, readOnlyHomeVisits: 1, crossRoleDraftDenials: 2, automaticCalls: 0 };
  });

  await check('ownRecall', async () => {
    const paused = await command('story.control', { roleId: daughter, storyId, expectedVersion: originalHome.version, userPaused: true });
    expect(paused.work.userPaused && paused.work.draftCount === 2, 'STORY_PAUSE_FOR_ORDINARY_CHAT');
    originalRecall = await send(daughter, query);
    expect(originalRecall.call.task.conversation_id === daughterConversation, 'RECALL_WRONG_CONVERSATION');
    verifyMatch(originalRecall, facts.original, originalMemoryId, originalVersion);
    expect(excludes(JSON.stringify(originalRecall.call.request.messages.slice(1)), [originalTag, choiceTag]) &&
      excludes(serialized(originalRecall.call), [momTag, fishTag, correctedTag]), 'RECALL_MUST_NOT_COME_FROM_HISTORY_OR_OTHER_ROLES');
    const ownMemory = memoryOf(await history(daughter), roleChoiceMemoryId);
    const own = await send(daughter, choiceQuery);
    const row = verifyMatch(own, choiceOriginal, roleChoiceMemoryId, ownMemory.version_id, choiceTopic);
    expect(row.陈述者 === `role:${daughter}` && own.call.task.conversation_id === daughterConversation &&
      excludes(JSON.stringify(own.call.request.messages.slice(1)), [choiceTag]), 'ROLE_CHOICE_RECALL_PROVENANCE');
    return { matchedUserOriginals: 1, matchedRoleOriginals: 1, originalOccurrencesInRecentHistory: 0, repliesFromMatchedOriginals: 2 };
  });

  await check('scope', async () => {
    for (const [roleId, canary, fact, others] of [
      [mom, momMemory, facts.mom, [originalTag, correctedTag, choiceTag, fishTag, ...draftTags]],
      [fish, fishMemory, facts.fish, [originalTag, correctedTag, choiceTag, momTag, ...draftTags]],
    ]) {
      const control = await send(roleId, query);
      verifyMatch(control, fact, canary.id, canary.version_id);
      expect(excludes(serialized(control.call), others) && !proof(control.call, `M:${originalMemoryId}`), 'CROSS_ROLE_MEMORY_OR_STORY');
    }
    const separate = await command('conversation.create', { roleId: daughter, name: 'SYN_SEPARATE_DESKTOP' });
    const alternate = await send(daughter, query, { room: separate.room });
    const privateTags = [originalTag, correctedTag, choiceTag, momTag, fishTag, ...draftTags, 'SYN_PERSONA_D', 'SYN_PERSONA_M', 'SYN_PERSONA_F'];
    expect(alternate.call.task.conversation_id !== daughterConversation && alternate.answer === notFound &&
      excludes(serialized(alternate.call), privateTags) && !proof(alternate.call, `M:${originalMemoryId}`), 'CROSS_PRIVATE_CONVERSATION');

    const home = await command('family.view', { mode: 'model' });
    const before = active.calls.length;
    const sent = await command('family.send', {
      mode: 'model', content: publicInput, limit: 1, requestId: randomUUID(), targetRoleId: daughter, targetKey: 'dragon',
      expectedModels: Object.fromEntries(home.members.map(member => [member.id, member.configId])),
    });
    await active.studio.family.active?.done;
    const after = await command('family.view', { mode: 'model' });
    const lounge = active.calls.at(-1);
    expect(active.calls.length === before + 1 && lounge.task.scene_id === home.sceneId && lounge.task.role_id === daughter &&
      lounge.task.conversation_id !== daughterConversation && contextStatus(lounge) === 'valid', 'LOUNGE_REAL_GROUP_PATH');
    expect(after.posts.length === 2 && after.posts[0].id === sent.postId && after.posts.at(-1).body === publicAnswer &&
      excludes(serialized(lounge) + JSON.stringify(after.posts), privateTags) && !proof(lounge, `M:${originalMemoryId}`), 'LOUNGE_PRIVATE_LEAK');
    return { otherRolesWithTheirOwnRecall: 2, separatePrivateConversations: 1, loungeAdapterCalls: 1, loungePublicPosts: 2, privateMarkerLeaks: 0 };
  });

  await check('correction', async () => {
    await command('memory.revise', { roleId: daughter, id: originalMemoryId, expectedVersionId: originalVersion, kind: 'observation', content: facts.corrected });
    const memory = memoryOf(await history(daughter), originalMemoryId);
    expect(memory?.usable && memory.version === 2 && memory.version_id !== originalVersion && memory.claim.correctsVersion === originalVersion &&
      memory.claim.creationMethod === 'correction' && memory.claim.createdBy === 'human:local-owner' && contextStatus(originalRecall.call) !== 'valid', 'CORRECTION_VERSION_CHAIN');
    await denied('memory.revise', { roleId: daughter, id: originalMemoryId, expectedVersionId: originalVersion, kind: 'observation', content: facts.original });
    const preservedSource = await source(daughter, originalSourceId);
    expect(preservedSource.status === 'active' && preservedSource.body === facts.original, 'CORRECTION_AND_SOURCE_MUST_BE_SEPARATE');
    correctedRecall = await send(daughter, query);
    verifyMatch(correctedRecall, facts.corrected, originalMemoryId, memory.version_id);
    expect(excludes(serialized(correctedRecall.call), [originalTag, momTag, fishTag]), 'OLD_TEXT_AFTER_CORRECTION');
    return { activeVersion: 2, matchingCorrectedRecords: 1, staleVersionDenied: true, oldContextInvalidated: true, originalSourceStillAuditable: true };
  });

  await check('withdrawal', async () => {
    const head = memoryOf(await history(daughter), originalMemoryId);
    await command('memory.revise', { roleId: daughter, id: originalMemoryId, expectedVersionId: head.version_id, status: 'retracted' });
    const retracted = memoryOf(await history(daughter), originalMemoryId);
    expect(retracted?.status === 'retracted' && retracted.version === 3 && !retracted.usable &&
      contextStatus(correctedRecall.call) !== 'valid' && active.studio.db.withdrawals.hasLocalEffect('memory_version', head.version_id), 'MEMORY_WITHDRAWAL_NOT_RECORDED');
    const result = await send(daughter, query);
    expect(result.answer === notFound && !proof(result.call, `M:${originalMemoryId}`) &&
      excludes(serialized(result.call), [originalTag, correctedTag]), 'WITHDRAWN_MEMORY_IN_REQUEST');
    await command('memory.source.retract', { roleId: daughter, id: originalSourceId });
    await denied('memory.candidate.source', { roleId: daughter, id: candidate.id });
    expect((await source(daughter, originalSourceId)).status === 'retracted' &&
      active.studio.db.withdrawals.hasLocalEffect('source', originalSourceId), 'SOURCE_WITHDRAWAL_NOT_RECORDED');
    const postSource = await send(daughter, query);
    expect(postSource.answer === notFound && !proof(postSource.call, `S:${originalSourceId}`) &&
      excludes(serialized(postSource.call), [originalTag, correctedTag]), 'WITHDRAWN_SOURCE_IN_REQUEST');
    return { memoryVersionWithdrawals: 1, independentSourceWithdrawals: 1, postWithdrawalRecallHits: 0, oldContextsInvalidated: 2 };
  });

  await check('manualDraft', async () => {
    const pausedHome = await returnFromHome({ paused: true });
    expect(same(await readDrafts(pausedHome.view, daughter), twoDrafts), 'ORIGINAL_DRAFTS_LOST_AFTER_WITHDRAWAL');
    const before = activity();
    const resuming = await command('story.control', { roleId: daughter, storyId, expectedVersion: pausedHome.entry.version, userPaused: false });
    expect(resuming.usable && !resuming.work.userPaused && resuming.work.draftCount === 2 && same(activity(), before), 'RESUME_MUST_BE_PASSIVE');
    expect((await command('story.homeResume', { expected: pausedHome.entry.token })) === null, 'OLD_HOME_TOKEN_STILL_VALID');
    const { view } = await returnFromHome();
    expect(same(await readDrafts(view, daughter), twoDrafts), 'DRAFTS_LOST_ON_RESUME');
    const turn = await send(daughter, storyRequests[2], { action: 'story_turn' });
    const state = storyState(turn.call.request);
    expect(state?.id === storyId && same(state.plan, plan) && state.latestDraft?.number === 2 && state.latestDraft.text === twoDrafts[1].body &&
      !!proof(turn.call, `S:${twoDrafts[1].binding.sourceId}`) &&
      excludes(serialized(turn.call), [originalTag, correctedTag, momTag, fishTag, 'SYN_LOUNGE_INPUT', 'SYN_LOUNGE_REPLY']), 'MANUAL_CONTINUATION_INPUT');
    const updated = await command('story.view', { roleId: daughter });
    const drafts = await readDrafts(updated, daughter);
    thirdDraft = drafts[2];
    const receipt = storyReceipt(active.db, thirdDraft?.taskId);
    expect(updated.usable && updated.work.id === storyId && updated.work.conversationId === daughterConversation && updated.work.draftCount === 3 &&
      same(drafts.slice(0, 2), twoDrafts) && thirdDraft?.number === 3 && thirdDraft.taskId === turn.call.task.id &&
      receipt.user.content === storyRequests[2] && active.calls.length === before[0] + 1, 'MANUAL_DRAFT_SAVE');
    return { draftsBeforeManualSend: 2, draftsAfterManualSend: 3, manualModelCalls: 1, originalDraftsUntouched: 2, automaticCalls: 0 };
  });

  await check('finalReopen', async () => {
    const before = activity().slice(1);
    await closeStudio();
    openStudio({ reopening: true });
    await tick();
    const { view } = await returnFromHome({ draftCount: 3 });
    const h = await history(daughter);
    expect(h.conversation.id === daughterConversation &&
      privateProofSource(daughter, originalMessageId, daughterConversation) === originalSourceId &&
      memoryOf(h, originalMemoryId)?.status === 'retracted' && !memoryOf(h, originalMemoryId)?.usable &&
      memoryOf(h, roleChoiceMemoryId)?.usable && (await source(daughter, originalSourceId)).status === 'retracted', 'WITHDRAWAL_NOT_PERSISTED');
    await denied('memory.candidate.source', { roleId: daughter, id: candidate.id });
    const drafts = await readDrafts(view, daughter);
    expect(active.studio.db.withdrawals.libraryId === libraryIdentity && same(drafts, [...twoDrafts, thirdDraft]) &&
      same(activity(), [0, ...before]), 'FINAL_PERSISTENCE');
    return { sqliteReopens: counts.sqliteReopens, persistedDrafts: 3, persistedWithdrawals: 2, automaticCalls: 0 };
  });

  await check('offline', async () => {
    const snapshots = await command('snapshot');
    const requests = dbCount('SELECT COUNT(*) n FROM model_requests');
    const completed = dbCount("SELECT COUNT(*) n FROM model_requests WHERE status='completed'");
    expect(snapshots.accounts.length === 0 && snapshots.roles.every(role => role.modelConfig.hasCredential === false) &&
      counts.blockedNetworkAttempts === 0 && counts.blockedProcessAttempts === 0 && counts.connectorAttempts === 0 && counts.credentialAccesses === 0,
      'EXTERNAL_NETWORK_OR_CREDENTIAL_ACTIVITY');
    expect(requests > 0 && requests === completed && completed === counts.localModelCalls, 'MODEL_REQUEST_COUNTS');
    await closeStudio();
    return { completedLocalRequests: completed, realModelCalls: 0, realQqCalls: 0, onlineApiAttempts: 0, credentialAccesses: 0 };
  });
  report.status = 'passed';
} catch (error) {
  report.failureCode = safeCode(error);
} finally {
  try { await closeStudio(); }
  catch (error) { report.status = 'failed'; report.cleanupFailure = safeCode(error); }
  for (const [id, label] of Object.entries(checks)) {
    if (!report.checks.some(entry => entry.id === id)) report.checks.push({ id, label, status: 'skipped' });
  }
  report.counts = {
    ...counts,
    passedChecks: report.checks.filter(entry => entry.status === 'passed').length,
    failedChecks: report.checks.filter(entry => entry.status === 'failed').length,
    skippedChecks: report.checks.filter(entry => entry.status === 'skipped').length,
  };
  report.finishedAt = new Date().toISOString();
  try {
    if (runDir) {
      plainDirectory(preview);
      plainDirectory(runDir);
      optionalFile(reportFile);
      const temp = path.join(runDir, 'continuity-report.tmp');
      fs.writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
      fs.renameSync(temp, reportFile);
    }
  } catch {
    console.error('CONTINUITY_REPORT_WRITE_FAILED');
    report.status = 'failed';
  }
  for (const entry of report.checks) {
    if (entry.status !== 'skipped') console.log(`${entry.status.toUpperCase()} ${entry.id}${entry.code ? ` ${entry.code}` : ''}`);
  }
  console.log(`CONTINUITY ${report.status.toUpperCase()} ${JSON.stringify(report.counts)}`);
  if (report.status !== 'passed') process.exitCode = 1;
}
