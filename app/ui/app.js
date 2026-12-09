import {createCoreEdition} from './core-edition.js';
import {bindDailyLayout, createDailyDrafts, createDailyHistory, createDailyPortraits} from './daily-convergence.js';
import {createFriendPanelsView} from './views/friend-panels.js';
import {createChatView} from './views/chat.js';
import {createMemorySocialView} from './views/memory-social.js';
import {createGroupsView} from './views/groups.js';
import {createSettingsView} from './views/settings.js';
import {createRuntimeView} from './views/runtime.js';
import {createMaintenanceView} from './views/maintenance.js';
import {createStudyBiliView} from './views/study-bili.js';
import {createFamilyView, householdPortraits, matchesHomeDraft} from './views/family.js';

let friendPanelsView,
  chatView,
  memorySocialView,
  groupsView,
  settingsView,
  runtimeView,
  maintenanceView,
  studyBiliView,
  familyView;
const drawFriendPreferences = (...args) => friendPanelsView.drawFriendPreferences(...args);
const drawFriendConnections = (...args) => friendPanelsView.drawFriendConnections(...args);
const drawChat = (...args) => chatView.drawChat(...args);
const drawWorks = (...args) => chatView.drawWorks(...args);
const stopVoiceOutsideChat = (...args) => chatView.stopVoiceOutsideChat(...args);
const drawContacts = (...args) => memorySocialView.drawContacts(...args);
const drawMemory = (...args) => memorySocialView.drawMemory(...args);
const drawAccounts = (...args) => memorySocialView.drawAccounts(...args);
const drawGroups = (...args) => groupsView.drawGroups(...args);
const drawSettings = (...args) => settingsView.drawSettings(...args);
const drawRuntime = (...args) => runtimeView.drawRuntime(...args);
const paintWithdrawalWarning = (...args) => maintenanceView.paintWithdrawalWarning(...args);
const drawBackup = (...args) => maintenanceView.drawBackup(...args);
const drawBili = (...args) => studyBiliView.drawBili(...args);
const drawStudy = (...args) => studyBiliView.drawStudy(...args);
const drawFamily = (...args) => familyView.drawFamily(...args);
const openHomePrivate = (...args) => familyView.openHomePrivate(...args);
const openCorePrivateRecord = (...args) => familyView.openCorePrivateRecord(...args);
let familyUI;

const api = window.studio;

const $ = s => document.querySelector(s),
  el = (tag, cls, value) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (value !== undefined) n.textContent = value;
    return n;
  };

const button = (label, fn, cls = '') => {
  const b = el('button', cls, label);
  b.type = 'button';
  b.onclick = fn;
  return b;
};

let snapshot = {roles: [], accounts: [], events: [], model: {}, busy: []},
  view = location.hash === '#family' ? 'family' : 'roles',
  selected = null,
  room = 'desktop',
  noticeTimer,
  saveEditor = null,
  activeImagePainter = null,
  refreshQueued = false,
  renderGeneration = 0,
  snapshotGeneration = 0,
  selectionGeneration = 0;

let selectedGroup = null;

const groupDrafts = new Map(),
  groupTargets = new Map();

const simulationDrafts = new Map();

const sendingRoles = new Set(),
  chatDrafts = new Map(),
  imageDrafts = new Map();

const storyExpanded = new Map(),
  memoryChoices = new Map();

let homeStoryIntent = null,
  homeInputIntent = null;

const storyChoice = {
  continue: '继续',
  revise: '调整计划',
  pause: '暂缓',
  abandon: '放弃这次计划',
  unchanged: '本轮不改变创作',
};

function memoryDisplayContent(memory) {
  const operation = memory.claim?.operation;
  return memory.claim?.creationMethod === 'story_progress_choice' && operation?.state === 'succeeded'
    ? operation.actor + '：' + operation.action + '。\n作品：' + operation.target + '。'
    : memory.content;
}

const roleImages = id => imageDrafts.get(id) || [];

const nav = [
  ['family', '⌂', '家庭客厅'],
  ['roles', '◉', '伙伴们'],
  ['groups', '◎', '共同空间'],
  ['chat', '☷', '单独聊天'],
  ['study', '▤', '网页阅读'],
  ['bili', '▷', 'B 站窗口'],
  ['contacts', '◴', '主动联系'],
  ['memory', '⌘', '记忆书架'],
  ['works', '◇', '作品'],
  ['days', '◷', '一起的日子'],
  ['accounts', '⌁', 'Snow 接入'],
  ['runtime', '⏯', '运行与预算'],
  ['settings', '⚙', '模型与用量'],
  ['preferences', '⚙', '设置'],
  ['connections', '⌁', '接入'],
  ['backup', '▣', '备份与恢复'],
  ['events', '◷', '活动记录'],
];

const isStandalone = () => snapshot.integration?.standalone === true;

const isReview = () => snapshot.integration?.review === true;

const isFriend = () => isReview() && snapshot.integration.friend === true;

const isDailyCandidate = () => !!snapshot.integration?.candidate;

const isDailyConvergence = () => snapshot.integration?.daily === true;

const isCoreEdition = () => snapshot.integration?.coreEdition === true;

const originalTrial = () => snapshot.integration?.originalTrial ?? null;

const reviewArchive = () => isReview() && snapshot.integration.archive === true;

const usesHomeLanding = () =>
  isStandalone() || isFriend() || (!isReview() && (isDailyCandidate() || snapshot.integration?.archive === true));

const FRIEND_DEMO = {
  id: 'conest-local-demo',
  base: 'http://127.0.0.1:9/v1',
  model: 'conest-local-demo',
  label: '本机示例（无需账号）',
  models: [],
};

function modelBaseForUi(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      return null;
    const base = url.pathname
      .replace(/\/+$/u, '')
      .replace(/\/chat\/completions$/u, '')
      .replace(/\/+$/u, '');
    return url.origin + base;
  } catch {
    return null;
  }
}

const isDemoEndpoint = base => modelBaseForUi(base) === FRIEND_DEMO.base;

const isFriendDemo = config =>
  isFriend() &&
  config?.settings?.provider === FRIEND_DEMO.id &&
  config.settings.model === FRIEND_DEMO.model &&
  config.settings.authMode === 'none' &&
  isDemoEndpoint(config.settings.baseUrl);

const friendLocalNotice = '本机示例在此设备生成回复，无需账号或 API 密钥，不会把聊天发给第三方。';

const friendExternalNotice = '发送消息时，本轮内容和获准引用的上下文会发给你配置的模型服务。';

const onHomeLanding = () => view === 'family' && usesHomeLanding();

const reviewWritable = () => isReview() && !reviewArchive();

const portablePets = () => reviewWritable() && snapshot.integration.portablePets === true;

const markReview = (node, part, value = '') => {
  if (isReview()) node.setAttribute('data-review-' + part, value);
  return node;
};

const pageLabel = id =>
  isReview() && id === 'settings'
    ? '模型设置'
    : isReview() && id === 'roles'
      ? '角色管理'
      : nav.find(n => n[0] === id)[2];

let reviewModelReturn = null,
  snapshotLoaded = false;

async function call(action, args = {}) {
  const r = await api.invoke(action, args);
  if (!r.ok) throw Object.assign(new Error(r.error), {hostRejected: true});
  return r.value;
}

function notify(message, error = false) {
  $('#notice').textContent = message;
  $('#notice').classList.toggle('error', error);
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => ($('#notice').textContent = ''), 6500);
}

const dailyDrafts = createDailyDrafts({api, call, el, button, enabled: isDailyConvergence, notify});

const dailyHistory = createDailyHistory({call, el, button});

const coreEdition = createCoreEdition({
  call,
  el,
  button,
  notify,
  canManage: () =>
    isCoreEdition() &&
    !snapshot.integration?.archive &&
    !snapshot.recovery?.isolated &&
    !snapshot.safe?.active &&
    !snapshot.withdrawals?.blocked &&
    !snapshot.integrity?.externalBlocked &&
    !(snapshot.offline?.profile && !snapshot.offline.active),
  openChat: (roleId, context) => (context.current() ? openHomePrivate(roleId) : undefined),
  locateChat: openCorePrivateRecord,
});

const syncDailyLayout = bindDailyLayout(isDailyConvergence);

const dailyPortraits = createDailyPortraits({
  call,
  el,
  button,
  enabled: isDailyConvergence,
  metadata: () => snapshot.portraits,
  defaultArt: key => (Object.hasOwn(householdPortraits, key) ? householdPortraits[key] : null),
  onChange: (scope, revision) => {
    const portraits = snapshot.portraits;
    if (portraits) {
      if (scope.kind === 'brand') snapshot.portraits = {...portraits, brand: revision};
      else
        snapshot.portraits = {
          ...portraits,
          roles: [
            ...(portraits.roles || []).filter(item => item.roleId !== scope.roleId),
            ...(revision ? [{roleId: scope.roleId, revision}] : []),
          ],
        };
    }
    void refresh(false).catch(() => {});
  },
});

let dailyHistoryJump = null,
  deferredDailyChat = false;

function dailyDraftAccess(data) {
  return JSON.stringify([
    data.conversation?.state,
    !!snapshot.safe?.active,
    !!snapshot.recovery?.isolated,
    !!snapshot.withdrawals?.blocked,
    !!snapshot.integrity?.externalBlocked,
    !!snapshot.offline?.profile,
    !!snapshot.offline?.active,
  ]);
}

function dailyChatGuard(currentRole) {
  return JSON.stringify([
    currentRole?.modelConfig?.status,
    currentRole?.modelConfig?.id,
    !!snapshot.safe?.active,
    !!snapshot.recovery?.isolated,
    !!snapshot.withdrawals?.blocked,
    !!snapshot.integrity?.externalBlocked,
    !!snapshot.runtime?.paused,
    !!snapshot.offline?.profile,
    !!snapshot.offline?.active,
  ]);
}

async function safe(fn, current = () => true) {
  try {
    return await fn();
  } catch (e) {
    if (current()) notify(e.message, true);
  }
}

function role() {
  return snapshot.roles.find(x => x.id === selected);
}

function choose(id) {
  selected = id;
  room = 'desktop';
  selectionGeneration++;
  homeStoryIntent = null;
  homeInputIntent = null;
}

function defaultModelStatusText(config, ready) {
  if (view === 'family') return '软件内小屋 · 无需 QQ';
  if (snapshot.withdrawals?.blocked) return '停用记录待核对 · 自动调用关闭';
  if (snapshot.offline?.profile) return snapshot.offline.active ? '离线演练 · 合成回复' : '离线资料 · 外部调用关闭';
  if (snapshot.integrity?.externalBlocked) return '旧资料待核对 · 外部调用关闭';
  if (snapshot.recovery?.isolated) return '恢复副本 · 外部调用关闭';
  if (view === 'groups') return '共同空间 · 各自的模型';
  if (ready) return role().name + ' · 模型 v' + config.version;
  return config?.status === 'needs_credentials' ? '当前角色缺少凭证' : '当前角色尚未配置模型';
}

function reviewProfileLabel() {
  if (originalTrial()) return '原档试接 · 本机示例';
  if (isCoreEdition() && !reviewArchive()) return '核心初版 · 独立本机资料';
  if (isDailyConvergence() && !reviewArchive()) return '日用合流候选 · 独立本机资料';
  if (isStandalone() && !reviewArchive()) return '独立版 · 本机资料';
  if (isFriend()) return reviewArchive() ? '共栖朋友版 · 隔离恢复副本' : '共栖朋友版 · 独立本机资料';
  return reviewArchive() ? '评审版 · 恢复副本' : '独立评审档';
}

function applyReviewTopbarStatus(status, stop, config) {
  if (isFriend() && onHomeLanding()) status.removeAttribute('data-review-model-status');
  else markReview(status, 'model-status');
  if (reviewArchive()) status.textContent = '恢复副本 · 隔离查阅';
  else if (isFriend()) {
    if (snapshot.safe?.active || snapshot.withdrawals?.blocked || snapshot.integrity?.externalBlocked)
      status.textContent = '当前只读 · 模型调用关闭';
    else if (isFriendDemo(config)) status.textContent = role().name + ' · 本机示例';
    else if (config?.status === 'configured') status.textContent = role().name + ' · 自设模型';
    else status.textContent = config?.status === 'needs_credentials' ? '当前角色缺少模型凭据' : '当前角色尚未配置模型';
  } else if (view === 'family') {
    status.textContent =
      snapshot.withdrawals?.blocked || snapshot.integrity?.externalBlocked
        ? '资料待核对 · 模型调用关闭'
        : '家庭客厅 · 角色模型';
  }
  $('#integration-profile').textContent = reviewProfileLabel();
  stop.hidden = reviewArchive() || (isFriend() && view !== 'runtime');
  const pets = $('#open-pets');
  pets.hidden = isFriend() || !portablePets();
  if (isFriend()) pets.removeAttribute('data-review-pets-open');
  else if (portablePets()) {
    pets.textContent = '桌面伙伴';
    pets.title = '打开桌面伙伴，选中伙伴后点「单独聊聊」回到原私聊';
    markReview(pets, 'pets-open');
  }
  $('#open-motion-pet').hidden = true;
  const create = $('#new-role');
  create.hidden = reviewArchive() || (isFriend() && view !== 'roles');
  markReview(create, 'new-role');
  markReview(stop, 'global-stop');
}

function updateModelStatus() {
  const config = role()?.modelConfig;
  const ready =
    !snapshot.withdrawals?.blocked &&
    !snapshot.offline?.profile &&
    view !== 'groups' &&
    view !== 'family' &&
    config?.status === 'configured' &&
    !snapshot.recovery?.isolated &&
    !snapshot.integrity?.externalBlocked;
  const status = $('#model-status'),
    stop = $('#global-stop');
  status.textContent = defaultModelStatusText(config, ready);
  status.classList.toggle('ready', ready);
  if (isReview()) {
    applyReviewTopbarStatus(status, stop, config);
  } else if (snapshot.integration) {
    status.textContent = isDailyCandidate()
      ? '自用候选 · 本机合成回复'
      : snapshot.integration.archive
        ? '原档副本 · 本机查阅'
        : '本地演练 · 合成回复';
    $('#integration-profile').textContent = isDailyCandidate()
      ? '自用候选 · 独立合成资料'
      : snapshot.integration.archive
        ? '独立整合版 · 原档副本'
        : '独立整合版 · 本地演练';
    stop.hidden = snapshot.integration.archive;
  }
  stop.textContent = snapshot.recovery?.isolated
    ? '恢复副本隔离中'
    : snapshot.runtime?.paused
      ? '恢复运行'
      : '暂停全部';
  stop.disabled =
    !!snapshot.recovery?.isolated ||
    !!snapshot.integrity?.externalBlocked ||
    !!(snapshot.offline?.profile && !snapshot.offline.active) ||
    !!(snapshot.withdrawals?.blocked && snapshot.runtime?.paused);
  paintIntegrityWarning();
  paintOfflineWarning();
  paintWithdrawalWarning();
  if (snapshot.integrity?.externalBlocked) $('#content .composer')?.remove();
}

async function refresh(render = true) {
  const request = ++snapshotGeneration,
    whenRequested = renderGeneration;
  let next;
  try {
    next = await call('snapshot');
  } catch (e) {
    if (request === snapshotGeneration && whenRequested === renderGeneration) throw e;
    return false;
  }
  if (request !== snapshotGeneration) return false;
  snapshot = next;
  if (!snapshotLoaded) {
    snapshotLoaded = true;
    if (isStandalone()) {
      view = 'family';
      if (!reviewArchive()) document.title = '共栖';
    }
    if (isFriend()) familyUI.notesOpen = false;
    if (isDailyCandidate()) choose(snapshot.integration.candidate.roleId);
    if (isReview()) {
      view = 'family';
      document.title = reviewArchive()
        ? '共栖 · 隔离恢复副本'
        : isStandalone()
          ? '共栖'
          : isFriend()
            ? '共栖 · 朋友版'
            : '共栖 · 评审版';
      const stylesheet = el('link');
      stylesheet.rel = 'stylesheet';
      stylesheet.href = './review.css';
      document.head.append(stylesheet);
    }
  }
  if (!role() && snapshot.roles.length) choose(snapshot.roles[0].id);
  if (isReview()) {
    document.body.dataset.review = 'true';
    document.body.dataset.reviewArchive = String(reviewArchive());
    document.body.dataset.friend = String(isFriend());
  }
  updateModelStatus();
  document.body.dataset.standalone = String(isStandalone());
  document.body.toggleAttribute('data-core-edition', isCoreEdition());
  if (isCoreEdition()) document.body.dataset.coreEdition = 'true';
  if (isDailyConvergence()) {
    document.body.dataset.daily = 'true';
    syncDailyLayout();
    dailyPortraits.sync();
  }
  if (render && whenRequested === renderGeneration) {
    await draw();
    return renderGeneration === whenRequested + 1;
  }
  return false;
}

function field(parent, label, value = '', type = 'text', placeholder = '') {
  const wrap = el('div', 'form-row'),
    caption = el('label', '', label);
  let input = el(type === 'textarea' ? 'textarea' : 'input');
  if (type !== 'textarea') input.type = type;
  if (isReview()) input.setAttribute('aria-label', label);
  input.value = value;
  input.placeholder = placeholder;
  caption.append(input);
  wrap.append(caption);
  caption.style.display = 'contents';
  parent.append(wrap);
  return input;
}

function selector(parent, label, items, value) {
  const wrap = el('div', 'form-row'),
    caption = el('label', '', label),
    input = el('select');
  input.setAttribute('aria-label', label);
  for (const item of items) {
    const o = el('option', '', item.label);
    o.value = item.value;
    input.append(o);
  }
  input.value = value || '';
  caption.append(input);
  wrap.append(caption);
  caption.style.display = 'contents';
  parent.append(wrap);
  return input;
}

function closeEditor() {
  saveEditor = null;
  $('#editor').close();
  if (view === 'family') void safe(() => draw());
}

function openEditor(title, build, save, submitLabel = '保存') {
  $('#editor-title').textContent = title;
  $('#editor-fields').replaceChildren();
  $('#editor-error').textContent = '';
  const fields = build($('#editor-fields')),
    session = {submitting: false};
  session.current = () => saveEditor === session && $('#editor').open;
  session.save = () => save(fields, session);
  saveEditor = session;
  $('#editor-form button[type="submit"]').disabled = false;
  $('#editor-form button[type="submit"]').textContent = submitLabel;
  $('#editor').showModal();
}

$('#editor-close').onclick = closeEditor;

$('#editor').oncancel = e => {
  e.preventDefault();
  closeEditor();
};

$('#editor').onclose = () => {
  if (!$('#editor').open) saveEditor = null;
};

$('#editor-form').onsubmit = async event => {
  event.preventDefault();
  const session = saveEditor;
  if (!session?.current() || session.submitting) return;
  session.submitting = true;
  const submit = event.submitter || $('#editor-form button[type="submit"]'),
    controls = [...$('#editor-fields').querySelectorAll('input,textarea,select')].map(control => ({
      control,
      disabled: control.disabled,
    }));
  submit.disabled = true;
  for (const item of controls) item.control.disabled = true;
  try {
    await session.save();
    if (session.current()) {
      closeEditor();
      await refresh();
    }
  } catch (e) {
    if (session.current()) $('#editor-error').textContent = e.message;
  } finally {
    if (session.current()) {
      session.submitting = false;
      submit.disabled = false;
      for (const item of controls) item.control.disabled = item.disabled;
    }
  }
};

function editRole(existing) {
  openEditor(
    existing ? '编辑角色' : '迎接一位新伙伴',
    box => {
      const f = {
        name: field(box, '名字', existing?.name || ''),
        aliases: field(box, '别名（逗号分隔，仍是同一个角色）', existing?.aliases?.join('，') || ''),
        persona: field(
          box,
          '角色设定',
          existing?.persona || '',
          'textarea',
          '性格、说话方式、兴趣，以及你希望它记住的身份。'
        ),
        limit: field(box, '每日模型用量上限（token）', existing?.daily_limit || 30000, 'number'),
      };
      if (isReview()) for (const [name, input] of Object.entries(f)) markReview(input, 'role-field', name);
      if (existing?.personaInfo?.desktopApproval) {
        f.approval = el('input');
        f.approval.type = 'checkbox';
        const label = el('label', 'check');
        label.append(f.approval, document.createTextNode('确认将这次填写的名字和设定用于同一段原私聊'));
        box.append(label);
        box.append(el('p', 'muted', '其他对话的授权保持原样；旧设定下的回复留给你查阅。'));
      }
      if ((isDailyCandidate() || (isFriend() && reviewWritable())) && existing?.personaInfo?.revisions?.length) {
        const versions = existing.personaInfo.revisions.map(revision => ({
          value: String(revision.version),
          label: '第 ' + revision.version + ' 版 · ' + revision.name,
        }));
        const pick = selector(box, '曾保存的设定', versions, versions[0].value);
        box.append(
          button(
            '把选中的旧版填入编辑框',
            () =>
              safe(async () => {
                const revision = await call('persona.revision', {roleId: existing.id, version: Number(pick.value)});
                if (!revision || !pick.isConnected || !$('#editor').open) return;
                f.name.value = revision.name;
                f.persona.value = revision.body;
                if (f.approval) f.approval.checked = false;
                $('#editor-error').textContent = '旧版已填入；保存时会作为一版新设定。';
              }),
            'quiet'
          )
        );
      }
      if (!existing && snapshot.hasModelTemplate) {
        const label = el('label', 'check'),
          check = el('input');
        check.type = 'checkbox';
        check.checked = true;
        label.append(check, document.createTextNode('从默认模板建立一份独立模型配置'));
        box.append(label);
        f.template = check;
      }
      return f;
    },
    async (f, session) => {
      const name = f.name.value,
        body = f.persona.value;
      const personaApproval = f.approval?.checked
        ? {...existing.personaInfo.desktopApproval, name: name.trim().slice(0, 60), body: body.trim().slice(0, 12000)}
        : undefined;
      const r = await call('role.save', {
        id: existing?.id,
        name,
        aliases: f.aliases.value,
        persona: body,
        dailyLimit: f.limit.value,
        useTemplate: f.template?.checked || false,
        ...(personaApproval ? {personaApproval} : {}),
      });
      if (session.current()) {
        choose(r.id);
        notify(personaApproval ? '新版设定已接回原私聊' : '角色已经保存');
      }
    }
  );
}

$('#new-role').onclick = () => editRole();

$('#global-stop').onclick = () =>
  safe(async () => {
    const paused = snapshot.runtime?.paused;
    await call(paused ? 'runtime.resume' : 'runtime.stop', {scope: {type: 'platform', id: 'all'}});
    await refresh();
    notify(
      paused
        ? isReview()
          ? '已恢复接收新任务，已取消的任务保持取消。'
          : '已恢复接收新任务；已取消任务保持取消。QQ可在接入页面重新连接。'
        : '已暂停全部；已提交的操作仍可能返回回执或产生用量。'
    );
  });

const navigationGroups = [
  ['小家', ['family', 'chat', 'roles', 'memory']],
  ['本机记录', ['runtime', 'events']],
];

const friendNavigationGroups = [
  ['小家', ['family', 'chat', 'memory', 'works']],
  ['管理', ['preferences']],
];

const friendSettingsPages = new Set(['preferences', 'settings', 'roles', 'runtime', 'backup', 'connections']);

const reviewNavigationGroups = [
  ['小家', ['family', 'chat', 'roles', 'groups', 'memory', 'works']],
  ['本机记录', ['settings', 'runtime', 'backup']],
];

const archiveReviewNavigationGroups = [['恢复副本', ['family', 'chat', 'roles', 'groups', 'memory', 'works']]];

let navigationProfile;

function drawNavigation() {
  const profile =
    isCoreEdition() && !snapshot.integration?.archive
      ? 'core-edition'
      : isStandalone() && !reviewArchive()
        ? 'standalone'
        : isFriend() && !reviewArchive()
          ? 'friend'
          : isDailyCandidate()
            ? 'candidate'
            : reviewArchive()
              ? 'archive-review'
              : isReview()
                ? 'review'
                : 'legacy';
  if (navigationProfile === profile) return;
  navigationProfile = profile;
  const target = $('#nav');
  target.replaceChildren();
  const groups =
    profile === 'core-edition'
      ? [
          ['日常', ['family', 'chat', 'memory', 'works', 'days']],
          ['管理', ['preferences']],
        ]
      : profile === 'standalone'
        ? [
            ['日常', ['family', 'chat', 'memory', 'works']],
            ['管理', ['preferences']],
          ]
        : profile === 'friend'
          ? friendNavigationGroups
          : isDailyCandidate()
            ? [
                ['小家', ['family', 'chat', 'roles', 'memory']],
                ['本机记录', ['backup', 'events']],
              ]
            : reviewArchive()
              ? archiveReviewNavigationGroups
              : isReview()
                ? reviewNavigationGroups
                : navigationGroups;
  for (const [groupLabel, ids] of groups) {
    const group = el('div', 'navigation-group');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', groupLabel);
    group.append(el('span', 'navigation-label', groupLabel));
    for (const id of ids) {
      const icon = nav.find(entry => entry[0] === id)[1];
      const label = isStandalone()
        ? {family: '客厅', chat: '私聊', works: '共创作品'}[id] || pageLabel(id)
        : pageLabel(id);
      const entry = button(label, () => {
        if (isStandalone()) return void friendPage(id);
        navigationGeneration++;
        if (isReview() && id === 'settings') {
          if (view === 'settings') return;
          if (role()) return void safe(() => openReviewModel(selected, view === 'chat' ? room : 'desktop'));
        }
        view = id;
        void draw();
      });
      const symbol = el('span', 'navigation-icon', icon);
      symbol.setAttribute('aria-hidden', 'true');
      entry.prepend(symbol);
      entry.dataset.view = id;
      if (id === 'days') entry.dataset.coreNav = id;
      markReview(entry, 'nav', id);
      group.append(entry);
    }
    target.append(group);
  }
}

function friendPage(id, {focusHeading = true} = {}) {
  const navigation = ++navigationGeneration;
  view = id;
  return draw().then(() => {
    if (focusHeading && view === id && navigation === navigationGeneration) {
      const heading = id === 'family' && isStandalone() ? $('#home-landing-title') : $('#page-title');
      heading?.focus();
    }
  });
}

async function openReviewModel(roleId, backRoom = 'desktop') {
  if (!reviewWritable()) return;
  const navigation = ++navigationGeneration;
  if (!snapshot.roles.some(r => r.id === roleId)) await refresh(false);
  if (navigation !== navigationGeneration) return;
  if (!snapshot.roles.some(r => r.id === roleId)) throw Error('请先建立这位伙伴的角色。');
  choose(roleId);
  reviewModelReturn = {roleId, room: backRoom};
  view = 'settings';
  await draw();
  if (view === 'settings' && navigation === navigationGeneration) $('#page-title').focus();
}

function reviewModelButton(roleId, label = '模型设置', backRoom = 'desktop', style = 'quiet') {
  return markReview(
    button(label, () => safe(() => openReviewModel(roleId, backRoom)), style),
    'model-open',
    roleId
  );
}

function paintIntegrityWarning(content = $('#content .page-content')) {
  if (!content) return;
  content.querySelector('.integrity-warning')?.remove();
  if (snapshot.integrity?.externalBlocked) {
    const warning = el('section', 'wide-note integrity-warning');
    warning.setAttribute('role', 'alert');
    warning.append(
      el('h2', '', '旧资料需要核对'),
      el('p', '', snapshot.integrity.message || '发现旧版本会话顺序异常。模型与QQ调用已关闭，原记录仍可查看和备份。'),
      el(
        'p',
        'muted',
        '涉及 ' +
          snapshot.integrity.roleCount +
          ' 个角色、' +
          snapshot.integrity.conversationCount +
          ' 个会话。旧关联不会被自动改写；可在备份页核对可修正项。普通恢复运行不能解除此保护。'
      ),
      button(
        '查看备份与恢复',
        () => {
          view = 'backup';
          draw();
        },
        'quiet'
      )
    );
    content.prepend(warning);
  }
}

function sectionHead(box, title, action) {
  const head = el('div', 'section-head');
  head.append(el('h2', '', title));
  if (action) head.append(action);
  box.append(head);
}

function paintOfflineWarning(content = $('#content .page-content')) {
  if (!content) return;
  content.querySelector('.offline-note')?.remove();
  if (onHomeLanding() && snapshot.offline?.active) return;
  if (snapshot.offline?.profile) {
    const note = el('section', 'wide-note offline-note');
    note.append(
      el('strong', '', snapshot.offline.active ? '当前是离线演练资料' : '离线演练执行已关闭'),
      el(
        'p',
        '',
        snapshot.offline.active
          ? '所有回复来自合成器。不会使用这里填写的真实模型接口，也不会建立真实QQ连接；远程图片、转发与媒体工具关闭。'
          : '聊天、模型、QQ和工具执行已关闭。仍可查看、编辑允许的本地资料并备份；普通启动不会改接真实服务或恢复旧模拟世界。'
      )
    );
    content.prepend(note);
    if (!snapshot.offline.active) content.querySelector('.composer')?.remove();
  }
}

async function drawSimulation(content, context) {
  if (!snapshot.offline?.active || snapshot.withdrawals?.blocked) {
    content.append(el('p', 'wide-note', '当前未运行模拟群聊天；仍可查看记录和编辑允许的本地资料。'));
    return;
  }
  const data = await call('simulation.status', {sceneId: context.groupId});
  if (!context.current()) return;
  const panel = el('section', 'card simulation-panel');
  panel.append(
    el('h3', '', '离线群消息演练'),
    el(
      'p',
      'muted',
      '模拟群 ' +
        data.groupId +
        ' · 当前主接入 ' +
        data.ingressSelfId +
        ' · 已收到 ' +
        data.accepted +
        ' 条模拟回执。其他账号接到消息时只观察。'
    )
  );
  const controls = el('div', 'toolbar'),
    ingress = selector(
      controls,
      '主接入模拟账号',
      data.accounts.map(id => ({value: id, label: '模拟账号 ' + id})),
      data.ingressSelfId
    );
  controls.append(
    button('重新激活或切换接入', () =>
      safe(async () => {
        await call('simulation.ingress', {sceneId: context.groupId, selfId: ingress.value});
        await refresh(context.current());
        notify('已建立新的接收起点，旧任务和旧消息不会补发。');
      }, context.current)
    ),
    button(
      '修改模拟成员',
      () =>
        openEditor(
          '模拟群的实际成员',
          box => {
            const members = field(box, '模拟QQ号（空格分隔）', data.members.join(' '));
            box.append(el('p', 'muted', '这是本机模拟器的成员名单。移除承担接入或发送的账号，会暂停相关任务。'));
            return {members};
          },
          async (f, session) => {
            await call('simulation.members', {
              sceneId: context.groupId,
              members: f.members.value.split(/\s+/).filter(Boolean),
            });
            if (session.current()) notify('模拟成员已更新，旧介绍和分享会按新范围重新核对。');
          }
        ),
      'quiet'
    )
  );
  panel.append(controls);
  if (!data.available || !data.automatic)
    panel.append(
      el(
        'p',
        'wide-note',
        !data.available
          ? '模拟接入当前未就绪，请核对账号与成员后重新激活。'
          : '尚未开启自动回应。消息只作观察，需在运行与预算中明确选择运行限额。'
      )
    );
  const draft = simulationDrafts.get(context.groupId) || {senderId: data.senders[0], text: ''};
  const choices = data.senders.map(id => ({value: id, label: '模拟成员 ' + id}));
  if (!data.senders.includes(draft.senderId)) choices.unshift({value: '', label: '请重新选择模拟发言人'});
  const composer = el('div', 'simulation-composer');
  const sender = selector(composer, '模拟发言人', choices, data.senders.includes(draft.senderId) ? draft.senderId : '');
  const input = field(composer, '模拟群消息', draft.text, 'textarea', '例如：小鱼，你好。可以点名一位伙伴。');
  const remember = () => simulationDrafts.set(context.groupId, {senderId: sender.value, text: input.value});
  sender.onchange = remember;
  input.oninput = remember;
  composer.append(
    button(
      '投递模拟消息',
      () =>
        safe(async () => {
          const content = input.value;
          if (!content.trim()) return;
          if (!data.senders.includes(sender.value)) throw Error('请选择当前群内的模拟发言人');
          input.value = '';
          remember();
          await call('simulation.message', {sceneId: context.groupId, senderId: sender.value, content});
          if (context.current()) await refresh();
        }, context.current),
      'primary'
    )
  );
  panel.append(composer);
  content.append(panel);
}

function selectRole(box) {
  const bar = el('div', 'toolbar'),
    s = el('select');
  for (const r of snapshot.roles) {
    const o = el('option', '', r.name);
    o.value = r.id;
    s.append(o);
  }
  s.value = selected || '';
  if (isReview() || isStandalone()) {
    s.setAttribute('aria-label', '选择角色');
    markReview(s, 'role-select');
  }
  s.onchange = () => {
    choose(s.value);
    draw();
  };
  bar.append(s);
  box.append(bar);
  return bar;
}

function newConversation(r) {
  openEditor(
    '为' + r.name + '新建会话',
    box => {
      const name = field(box, '会话名称'),
        kind = selector(
          box,
          '会话性质',
          [
            {value: 'private', label: '私人主题'},
            {value: 'fiction', label: '虚构故事'},
          ],
          'private'
        ),
        label = el('label', 'check'),
        include = el('input');
      include.type = 'checkbox';
      label.append(include, document.createTextNode('将下方角色设定带入新会话'));
      box.append(label);
      const preview = field(box, '本次可带入的设定', r.personaInfo?.body || r.persona || '', 'textarea');
      preview.readOnly = true;
      box.append(el('p', 'muted', '仅你与当前角色可见。旧会话的聊天和记忆不会自动搬入。'));
      return {name, kind, include};
    },
    async (f, session) => {
      const p = r.personaInfo;
      const created = await call('conversation.create', {
        roleId: r.id,
        name: f.name.value,
        kind: f.kind.value,
        includePersona: f.include.checked,
        personaApproval: f.include.checked
          ? {sourceId: p?.id, sourceVersion: p?.version, body: p?.body || r.persona || ''}
          : undefined,
      });
      if (session.current()) {
        selected = r.id;
        room = created.room;
        selectionGeneration++;
        view = 'chat';
        notify('新会话已建立');
      }
    }
  );
}

function addConversationSelector(bar, data, activeRoom) {
  const select = el('select');
  if (isReview() || isStandalone()) {
    select.setAttribute('aria-label', '选择会话');
    markReview(select, 'conversation-select');
  }
  for (const v of [{room: 'desktop', name: '桌面对话'}, ...(data.rooms || []).filter(x => x.room !== 'desktop')]) {
    const o = el('option', '', v.name || v.room.split(':').slice(-2).join(' · '));
    o.value = v.room;
    select.append(o);
  }
  select.value = activeRoom;
  select.onchange = () => {
    room = select.value;
    selectionGeneration++;
    draw();
  };
  bar.append(select);
  return select;
}

function sceneControls(content, bar, r, data, context) {
  bar.append(button('＋ 新会话', () => newConversation(r), 'quiet'));
  const c = data.conversation;
  if (!c) {
    if (reviewArchive()) bar.lastElementChild?.remove();
    return;
  }
  if (snapshot.integration?.archive) {
    bar.lastElementChild?.remove();
    const note = el('p', 'wide-note', c.name + ' · 原会话记录');
    content.append(note);
    return;
  }
  const route = c.route_json ? JSON.parse(c.route_json) : {},
    note = el('div', 'wide-note'),
    who =
      c.channel === 'desktop'
        ? '你与' + r.name
        : c.channel === 'qq-private'
          ? route.selfId && route.userId
            ? 'QQ ' + route.selfId + ' 与 ' + route.userId + ' 的私聊（' + r.name + '）'
            : '当前QQ私聊对方与' + r.name
          : '受众尚未核对';
  note.append(el('p', '', c.name + ' · ' + who + ' · ' + (c.state === 'active' ? '使用中' : '已关闭或待核对')));
  note.append(
    el(
      'p',
      'muted',
      c.worldId ? '这是独立剧情会话，剧情不会自动成为现实记忆。' : '这里使用当前角色、当前会话允许带入的资料。'
    )
  );
  note.append(
    button(
      c.personaAllowed ? '停止带入角色设定' : '查看并批准角色设定',
      () => {
        if (c.personaAllowed)
          return safe(async () => {
            await call('conversation.persona', {roleId: r.id, sceneId: c.scene_id, enabled: false});
            await refresh(context.current());
          }, context.current);
        openEditor(
          '允许这份设定用于“' + c.name + '”',
          box => {
            box.append(el('p', 'wide-note', '可见范围：' + who + '。确认后只允许这份设定用于本会话。'));
            const p = field(box, '本次确认的角色设定', c.personaInfo?.body || '', 'textarea');
            p.readOnly = true;
            return {};
          },
          async (_f, session) => {
            await call('conversation.persona', {
              roleId: r.id,
              sceneId: c.scene_id,
              enabled: true,
              approval: {
                sourceId: c.personaInfo?.id,
                sourceVersion: c.personaInfo?.version,
                sceneVersion: c.version,
                body: c.personaInfo?.body || '',
              },
            });
            if (session.current()) notify('本会话的设定授权已保存');
          }
        );
      },
      'quiet'
    )
  );
  if (c.audience_verified)
    note.append(
      button(
        c.state === 'closed' ? '重新打开此会话' : '关闭此会话',
        () =>
          safe(async () => {
            await call('conversation.update', {
              roleId: r.id,
              sceneId: c.scene_id,
              state: c.state === 'closed' ? 'active' : 'closed',
            });
            await refresh(context.current());
          }, context.current),
        'quiet'
      )
    );
  content.append(note);
}

function showDiag(text) {
  let box = document.getElementById('diag-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'diag-box';
    box.className = 'diag-box';
    document.body.append(box);
  }
  const area = document.createElement('textarea');
  area.className = 'diag-text';
  area.readOnly = true;
  area.value = text;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'safe-bar-exit';
  close.textContent = '关闭';
  close.onclick = () => box.remove();
  box.replaceChildren(area, close);
  area.focus();
  area.select();
}

function paintSafeBar() {
  const active = snapshot?.safe?.active === true;
  let bar = document.getElementById('safe-bar');
  if (!active) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'safe-bar';
    bar.className = 'safe-bar';
    document.body.prepend(bar);
  }
  if (!bar.querySelector('button')) {
    const label = document.createElement('span');
    label.className = 'safe-bar-text';
    const exit = document.createElement('button');
    exit.type = 'button';
    exit.className = 'safe-bar-exit';
    exit.textContent = '退出安全模式';
    exit.onclick = () =>
      safe(
        async () => {
          await call('safe.exit', {});
          await refresh(true);
        },
        () => true
      );
    const diag = document.createElement('button');
    diag.type = 'button';
    diag.className = 'safe-bar-exit';
    diag.textContent = '导出诊断';
    diag.onclick = () =>
      safe(
        async () => {
          const data = await call('diag.snapshot', {roleId: selected});
          showDiag(JSON.stringify(data, null, 2));
        },
        () => true
      );
    bar.replaceChildren(label, exit, diag);
  }
  const reason = snapshot.safe.reason ? '原因：' + snapshot.safe.reason : '手动进入';
  bar.querySelector('.safe-bar-text').textContent =
    '安全模式：插件与外网已关闭，数据只读。' + reason + '。看完再退出，不会丢东西。';
}

async function draw() {
  if (isCoreEdition()) coreEdition.clearEvidence();
  stopVoiceOutsideChat();
  paintSafeBar();
  if (view !== 'family') familyUI.sourceRequest++;
  if (view !== 'chat' || room !== 'desktop') {
    homeStoryIntent = null;
    homeInputIntent = null;
  }
  if (view === 'groups' && !(snapshot.groups || []).some(g => g.scene_id === selectedGroup))
    selectedGroup = snapshot.groups?.[0]?.scene_id || null;
  const generation = ++renderGeneration,
    context = {view, roleId: selected, room, groupId: selectedGroup, selection: selectionGeneration};
  context.current = () =>
    generation === renderGeneration &&
    context.view === view &&
    context.roleId === selected &&
    context.room === room &&
    context.selection === selectionGeneration &&
    (context.view !== 'groups' || context.groupId === selectedGroup);
  return safe(() => renderPage(context), context.current);
}

function paintPageWarnings(content) {
  paintIntegrityWarning(content);
  paintOfflineWarning(content);
  paintWithdrawalWarning(content);
}

async function renderChatHost(host, content, context) {
  const scope = JSON.stringify([selected, room]);
  content.dataset.chatScope = scope;
  const sameScope = host.firstElementChild?.dataset.chatScope === scope;
  if (!sameScope) host.replaceChildren(content);
  paintPageWarnings(content);
  await drawChat(content, context);
  if (!context.current()) return;
  const old = document.activeElement,
    input = content.querySelector('.composer textarea'),
    oldLog = host.querySelector('.messages'),
    oldPage = host.firstElementChild;
  const caret = input && old?.matches('.composer textarea') ? [old.selectionStart, old.selectionEnd] : null;
  const shareFocus = old?.dataset.coreShareFocus,
    chatFocus = sameScope ? old?.dataset.chatFocus : null;
  const reading =
    sameScope && oldLog
      ? {top: oldLog.scrollTop, bottom: oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight < 48}
      : null;
  if (input) input.value = content.dailyDraft?.text ?? (chatDrafts.get(scope) || '');
  content.refreshMemoryChoice?.();
  host.replaceChildren(content);
  const log = content.querySelector('.messages');
  if (log)
    log.scrollTop = reading && (!reading.bottom || content.dailyHistoryState?.around) ? reading.top : log.scrollHeight;
  content.dailyDraftMounted?.();
  content.dailyHistoryControls?.mount(old, oldPage?.dailyHistoryState);
  const jump = dailyHistoryJump;
  dailyHistoryJump = null;
  if (
    jump?.roleId === context.roleId &&
    jump.room === context.room &&
    jump.conversationId === content.dataset.dailyConversation
  ) {
    void content.dailyHistoryControls?.locate(jump.messageId);
  }
  if (!document.querySelector('dialog[open]')) {
    if (homeInputIntent?.roleId === selected && homeInputIntent.selection === context.selection && room === 'desktop') {
      homeInputIntent = null;
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    } else if (caret) {
      input.focus({preventScroll: true});
      input.setSelectionRange(...caret);
    } else if (chatFocus) {
      [...content.querySelectorAll('[data-chat-focus]')]
        .find(node => node.dataset.chatFocus === chatFocus)
        ?.focus({preventScroll: true});
    } else if (shareFocus) {
      const next = [...content.querySelectorAll('[data-core-share-focus]')].find(
        node => node.dataset.coreShareFocus === shareFocus
      );
      if (next && !next.closest('[hidden]') && !next.disabled) next.focus({preventScroll: true});
    }
  }
}

async function renderFamilyHost(host, content, context) {
  content.dataset.familyView = 'true';
  const entering = !host.firstElementChild?.dataset.familyView;
  if (entering) host.replaceChildren();
  paintPageWarnings(content);
  await drawFamily(content, context);
  if (!context.current()) return;
  const old = document.activeElement,
    input = content.querySelector('.family-composer textarea');
  const caret =
    input && old?.matches('.family-composer textarea') && old.dataset.mode === input.dataset.mode
      ? [old.selectionStart, old.selectionEnd]
      : null;
  const houseFocus = old?.dataset.familyFocus;
  const previousTools = host.querySelector('.home-window-tools'),
    nextTools = content.querySelector('.home-window-tools');
  if (previousTools && nextTools) nextTools.open = familyUI.windowToolsOpen = previousTools.open;
  if (input) input.value = familyUI.drafts[input.dataset.mode] || '';
  host.replaceChildren(content);
  const log = content.querySelector('.family-log');
  if (log) log.scrollTop = log.scrollHeight;
  if (entering && onHomeLanding()) window.scrollTo(0, 0);
  if (caret) {
    input.focus({preventScroll: true});
    input.setSelectionRange(...caret);
  } else if (houseFocus)
    [...content.querySelectorAll('[data-family-focus]')]
      .find(node => node.dataset.familyFocus === houseFocus)
      ?.focus({preventScroll: true});
}

function renderIntegrationRoles(content) {
  const grid = el('div', 'role-grid');
  if (isReview()) sectionHead(content, reviewArchive() ? '副本中的伙伴' : '住在这里的伙伴 · ' + snapshot.roles.length);
  for (const r of snapshot.roles) {
    const card = markReview(el('article', 'card'), 'role', r.id);
    if (isDailyConvergence()) {
      const head = el('div', 'daily-card-face');
      head.append(dailyPortraits.face(r.id, r.name, 'avatar'), dailyPortraits.trigger(r.id, r.name));
      card.append(head);
    } else card.append(el('div', 'avatar', r.name[0]));
    card.append(
      el('h3', '', r.name),
      el('p', 'muted', r.aliases?.length ? '也叫 ' + r.aliases.join('、') : '家庭角色记录')
    );
    if (reviewWritable())
      card.append(
        el(
          'p',
          'muted',
          r.modelConfig?.status === 'configured'
            ? '模型已设置'
            : r.modelConfig?.status === 'needs_credentials'
              ? '模型待补充密钥'
              : '尚未设置模型'
        )
      );
    const actions = el('div', 'card-footer');
    if (!isFriend())
      actions.append(
        markReview(
          button(
            '单独聊聊',
            () => {
              choose(r.id);
              view = 'chat';
              draw();
            },
            'primary'
          ),
          'role-chat',
          r.id
        ),
        button('记忆书架', () => {
          choose(r.id);
          view = 'memory';
          draw();
        })
      );
    if (reviewWritable())
      actions.append(
        markReview(
          button('编辑角色', () => editRole(r)),
          'role-edit',
          r.id
        )
      );
    if (reviewWritable() && !isFriend()) actions.append(reviewModelButton(r.id));
    card.append(actions);
    grid.append(card);
  }
  if (reviewWritable() && !snapshot.roles.length) grid.append(el('p', 'empty', '点击「新建角色」迎接第一位伙伴。'));
  content.append(grid);
}

function renderStandardRoles(content) {
  const hero = el('section', 'intro'),
    copy = el('div');
  copy.append(
    el('h2', '', '每一个伙伴，都有自己的世界。'),
    el('p', '', '从一句问候开始，慢慢积累属于它的记忆。你可以创建不同的角色，让它们拥有各自的性格与聊天空间。')
  );
  hero.append(copy, el('div', 'orbit'));
  content.append(hero);
  sectionHead(
    content,
    '住在这里的伙伴 · ' + snapshot.roles.length,
    button(
      '导入已有角色',
      () =>
        safe(async () => {
          const added = await call('roles.import');
          await refresh();
          notify('已导入 ' + added.length + ' 个角色设定');
        }),
      'quiet'
    )
  );
  const grid = el('div', 'role-grid');
  for (const r of snapshot.roles) {
    const card = el('article', 'card'),
      avatar = el('div', 'avatar', r.name[0]);
    card.append(
      avatar,
      el('h3', '', r.name),
      el(
        'p',
        '',
        r.persona ? r.persona.slice(0, 85) + (r.persona.length > 85 ? '…' : '') : '还没有写下角色设定，可以先聊聊。'
      ),
      el('p', '', `今日模型调用 ${r.usage.calls} 次 · 用量 ${r.usage.charged.toLocaleString()}`)
    );
    const actions = el('div', 'card-footer');
    actions.append(
      button(
        '去聊聊',
        () => {
          choose(r.id);
          view = 'chat';
          draw();
        },
        'primary'
      ),
      button('编辑', () => editRole(r)),
      button('主动联系', () => {
        choose(r.id);
        view = 'contacts';
        draw();
      })
    );
    card.append(actions);
    grid.append(card);
  }
  const add = el('article', 'card add-card');
  add.append(el('span', 'add-mark', '＋'), el('span', '', '新建一位伙伴'));
  add.tabIndex = 0;
  add.onclick = () => editRole();
  add.onkeydown = e => {
    if (e.key === 'Enter') editRole();
  };
  grid.append(add);
  content.append(grid);
  const future = el('div', 'roadmap');
  for (const [title, description] of [
    ['愿望与作品', '把兴趣变成小计划，完成后留下真正的作品。'],
    ['一起生活', '多个角色分别做选择，再形成共同的经历。'],
    ['连接更大的世界', '逐项接入浏览、B站与经过验证的工具。'],
  ]) {
    const c = el('article'),
      h = el('h3', '', title);
    h.append(el('span', 'stage', '接入计划'));
    c.append(h, el('p', '', description));
    future.append(c);
  }
  content.append(future);
}

function renderEventsView(content) {
  content.append(el('p', 'muted', '记录连接、生成与消息回执。没有发送确认时，不会显示为发送成功。'));
  if (!snapshot.events.length) content.append(el('div', 'empty', '还没有活动记录。'));
  for (const event of snapshot.events) {
    const row = el('div', 'event-row');
    row.append(
      el('small', '', new Date(event.created).toLocaleString('zh-CN')),
      el('p', '', (snapshot.roles.find(r => r.id === event.role_id)?.name || '工作台') + ' · ' + event.detail)
    );
    content.append(row);
  }
}

async function renderPage(context) {
  activeImagePainter = null;
  document.body.dataset.page = view;
  document.body.classList.toggle('home-landing-page', onHomeLanding());
  if (view !== 'settings') reviewModelReturn = null;
  drawNavigation();
  updateModelStatus();
  const privateRole = view === 'chat' && room === 'desktop' ? role() : null;
  dailyPortraits.header(view === 'chat' ? role() : null);
  $('#page-title').textContent = privateRole
    ? isStandalone()
      ? privateRole.name + ' · 私聊'
      : '和' + privateRole.name + '单独聊聊'
    : pageLabel(view);
  for (const entry of $('#nav').querySelectorAll('[data-view]')) {
    const active =
      entry.dataset.view === view ||
      ((isFriend() || isStandalone()) &&
        entry.dataset.view === 'preferences' &&
        (friendSettingsPages.has(view) || (view === 'events' && !isReview())));
    entry.classList.toggle('active', active);
    if (active) entry.setAttribute('aria-current', 'page');
    else entry.removeAttribute('aria-current');
  }
  const content = el('div', 'page-content'),
    host = $('#content');
  if (view === 'chat' && role()) return renderChatHost(host, content, context);
  if (view === 'family') return renderFamilyHost(host, content, context);
  host.replaceChildren(content);
  paintPageWarnings(content);
  if (view === 'roles') {
    return snapshot.integration ? renderIntegrationRoles(content) : renderStandardRoles(content);
  }
  if (['chat', 'memory', 'contacts'].includes(view) && !role()) {
    content.append(el('div', 'empty', '先新建一个角色，就能开始聊天和积累记忆。'));
    return;
  }
  if (view === 'days' && isCoreEdition() && !snapshot.integration?.archive) {
    const resident = role();
    if (!resident) {
      content.append(el('p', 'empty', '先迎接一位伙伴，再回看一起的日子。'));
      return;
    }
    selectRole(content);
    content.coreEditionRefresh = coreEdition.mountDays(content, {roleId: resident.id, context});
    return;
  }
  const pageHandlers = {
    groups: () => drawGroups(content, context),
    contacts: () => drawContacts(content, context),
    chat: () => drawChat(content, context),
    memory: () => drawMemory(content, context),
    works: () => drawWorks(content, context),
    study: () => drawStudy(content, context),
    bili: () => drawBili(content, context),
    accounts: () => drawAccounts(content),
    preferences: () =>
      isFriend() || (isStandalone() && !reviewArchive()) ? drawFriendPreferences(content) : undefined,
    connections: () => (isFriend() ? drawFriendConnections(content, context) : undefined),
    settings: () => drawSettings(content, context),
    runtime: () => drawRuntime(content, context),
    backup: () => drawBackup(content, context),
    events: () => renderEventsView(content),
  };
  return pageHandlers[view]?.();
}

let navigationGeneration = 0;

for (const type of ['pointerdown', 'keydown'])
  document.addEventListener(
    type,
    event => {
      if (event.isTrusted) navigationGeneration++;
    },
    {capture: true}
  );

api.onNavigate?.(
  navigation =>
    void safe(async () => {
      const generation = ++navigationGeneration;
      if (navigation?.kind === 'contact') {
        if (document.querySelector('dialog[open]')) return;
        const before = {view, selected, selectionGeneration};
        const unchanged = () =>
          !document.querySelector('dialog[open]') &&
          generation === navigationGeneration &&
          view === before.view &&
          selected === before.selected &&
          selectionGeneration === before.selectionGeneration;
        const data = await call('contact.status', {roleId: navigation.roleId});
        if (!unchanged()) return;
        const event = data.events.find(e => e.id === navigation.eventId);
        if (!event?.usable) return;
        await refresh(false);
        if (!unchanged()) return;
        choose(navigation.roleId);
        view = 'contacts';
        const expectedRender = renderGeneration + 1,
          expectedSelection = selectionGeneration;
        await draw();
        const current = () =>
          !document.querySelector('dialog[open]') &&
          generation === navigationGeneration &&
          view === 'contacts' &&
          selected === navigation.roleId &&
          renderGeneration === expectedRender &&
          selectionGeneration === expectedSelection;
        if (!current()) return;
        const target = [...document.querySelectorAll('[data-contact-event-id]')].find(
            n => n.dataset.contactEventId === event.id
          ),
          body = target?.querySelector('[data-contact-body]');
        if (!body) return;
        target.scrollIntoView({block: 'center'});
        await new Promise(resolve => requestAnimationFrame(resolve));
        const rect = body.getBoundingClientRect();
        if (
          current() &&
          body.isConnected &&
          document.visibilityState === 'visible' &&
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > 0 &&
          rect.top < innerHeight
        ) {
          await call('contact.review', {roleId: navigation.roleId, id: event.id, decision: 'seen'});
          if (current()) notify('已打开这位伙伴的联系提议。');
        }
        return;
      }
      if (!['select', 'private', 'home'].includes(navigation?.kind)) return;
      if (navigation.kind === 'home') {
        if (generation !== navigationGeneration) return;
        view = 'family';
        await draw();
        return;
      }
      const family = await call('family.view', isReview() ? {mode: 'model'} : {});
      const member = family.members.find(m => m.id === navigation.roleId);
      if (!member || generation !== navigationGeneration) return;
      await refresh(false);
      if (generation !== navigationGeneration) return;
      if (navigation.kind === 'private') {
        choose(member.id);
        view = 'chat';
      } else {
        view = 'family';
        familyUI.mode = family.mode;
        familyUI.target = member.key;
        familyUI.houseRoleId = member.id;
      }
      await draw();
      if (generation === navigationGeneration && view === 'family')
        document.querySelector('.family-composer textarea')?.focus();
    })
);

if ($('#open-pets')) $('#open-pets').onclick = () => safe(() => call('pets.open'));

const sharedChatSelected = () =>
  view === 'chat' &&
  room === 'desktop' &&
  snapshot.integration?.coreShare &&
  selected === snapshot.integration.coreTurn?.roleId;

const composingInputs = new WeakSet();

let deferredSharedRedraw = false;

function dailyChatComposing(page = $('#content .page-content')) {
  return !!(
    (page?.contains(document.activeElement) && document.activeElement?.dailyComposing) ||
    page?.dailyHistoryControls?.composing()
  );
}

const uiState = {
  get snapshot() {
    return snapshot;
  },
  set snapshot(v) {
    snapshot = v;
  },
  get view() {
    return view;
  },
  set view(v) {
    view = v;
  },
  get selected() {
    return selected;
  },
  set selected(v) {
    selected = v;
  },
  get room() {
    return room;
  },
  set room(v) {
    room = v;
  },
  get selectedGroup() {
    return selectedGroup;
  },
  set selectedGroup(v) {
    selectedGroup = v;
  },
  get homeStoryIntent() {
    return homeStoryIntent;
  },
  set homeStoryIntent(v) {
    homeStoryIntent = v;
  },
  get homeInputIntent() {
    return homeInputIntent;
  },
  set homeInputIntent(v) {
    homeInputIntent = v;
  },
  get reviewModelReturn() {
    return reviewModelReturn;
  },
  set reviewModelReturn(v) {
    reviewModelReturn = v;
  },
  get dailyHistoryJump() {
    return dailyHistoryJump;
  },
  set dailyHistoryJump(v) {
    dailyHistoryJump = v;
  },
  get deferredDailyChat() {
    return deferredDailyChat;
  },
  set deferredDailyChat(v) {
    deferredDailyChat = v;
  },
  get activeImagePainter() {
    return activeImagePainter;
  },
  set activeImagePainter(v) {
    activeImagePainter = v;
  },
  get renderGeneration() {
    return renderGeneration;
  },
  set renderGeneration(v) {
    renderGeneration = v;
  },
  get selectionGeneration() {
    return selectionGeneration;
  },
  set selectionGeneration(v) {
    selectionGeneration = v;
  },
  get navigationGeneration() {
    return navigationGeneration;
  },
  set navigationGeneration(v) {
    navigationGeneration = v;
  },
};

const uiCtx = {
  state: uiState,
  $,
  el,
  button,
  field,
  selector,
  sectionHead,
  markReview,
  openEditor,
  notify,
  safe,
  call,
  refresh,
  draw,
  choose,
  role,
  selectRole,
  addConversationSelector,
  sceneControls,
  friendPage,
  openReviewModel,
  reviewModelButton,
  drawSimulation,
  memoryDisplayContent,
  roleImages,
  storyChoice,
  FRIEND_DEMO,
  friendLocalNotice,
  friendExternalNotice,
  modelBaseForUi,
  isDemoEndpoint,
  isFriendDemo,
  isStandalone,
  isReview,
  isFriend,
  isDailyCandidate,
  isDailyConvergence,
  isCoreEdition,
  originalTrial,
  reviewArchive,
  usesHomeLanding,
  onHomeLanding,
  reviewWritable,
  portablePets,
  coreEdition,
  dailyDrafts,
  dailyHistory,
  dailyPortraits,
  dailyDraftAccess,
  dailyChatGuard,
  dailyChatComposing,
  chatDrafts,
  imageDrafts,
  sendingRoles,
  storyExpanded,
  memoryChoices,
  groupDrafts,
  groupTargets,
  matchesHomeDraft,
  get studySessions() {
    return studyBiliView.studySessions;
  },
  candidateOriginalButton: (...args) => chatView.candidateOriginalButton(...args),
  coreSharePanel: (...args) => chatView.coreSharePanel(...args),
  friendDisclosure: (...args) => chatView.friendDisclosure(...args),
  memoryCandidateCard: (...args) => chatView.memoryCandidateCard(...args),
  editMemory: (...args) => memorySocialView.editMemory(...args),
  showMemorySource: (...args) => memorySocialView.showMemorySource(...args),
  prepareShare: (...args) => groupsView.prepareShare(...args),
};

studyBiliView = createStudyBiliView(uiCtx);
friendPanelsView = createFriendPanelsView(uiCtx);
chatView = createChatView(uiCtx);
memorySocialView = createMemorySocialView(uiCtx);
groupsView = createGroupsView(uiCtx);
settingsView = createSettingsView(uiCtx);
runtimeView = createRuntimeView(uiCtx);
maintenanceView = createMaintenanceView(uiCtx);
familyView = createFamilyView(uiCtx);
familyUI = familyView.familyUI;

document.addEventListener('keydown', event => {
  if (
    !isDailyConvergence() ||
    view !== 'chat' ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    !event.ctrlKey ||
    event.altKey ||
    event.shiftKey ||
    event.metaKey ||
    event.key.toLowerCase() !== 'f' ||
    $('dialog[open]')
  )
    return;
  const page = $('#content .page-content');
  if (!page?.dailyHistoryControls || dailyChatComposing(page)) return;
  event.preventDefault();
  page.dailyHistoryControls.openSearch();
});

document.addEventListener('compositionstart', event => {
  if (event.target?.matches('.composer textarea') && sharedChatSelected()) composingInputs.add(event.target);
});

document.addEventListener('compositionend', event => {
  if (isDailyConvergence() && view === 'chat' && deferredDailyChat && !dailyChatComposing() && !$('dialog[open]')) {
    deferredDailyChat = false;
    void draw();
  }
  if (!composingInputs.delete(event.target)) return;
  if (deferredSharedRedraw) {
    deferredSharedRedraw = false;
    if (sharedChatSelected() && !$('#editor').open) void safe(() => draw());
  }
});

api.onChange(() => {
  if (isCoreEdition()) coreEdition.clearEvidence();
  if (refreshQueued) return;
  refreshQueued = true;
  setTimeout(async () => {
    refreshQueued = false;
    try {
      const focused = document.activeElement,
        editingGroup = view === 'groups' && !!focused?.closest('.group-composer');
      if (isDailyConvergence() && view === 'chat') {
        await refresh(false);
        if (view !== 'chat') return;
        paintSafeBar();
        const page = $('#content .page-content');
        void page?.coreEditionRefresh?.();
        if (page?.dailyDraft && page.dailyChatGuard !== dailyChatGuard(role())) {
          if (dailyChatComposing(page) || $('dialog[open]')) deferredDailyChat = true;
          else {
            deferredDailyChat = false;
            await draw();
          }
        } else {
          void page?.dailyRecapRefresh?.();
          page?.dailyDraft?.paint?.();
          if (deferredDailyChat && !dailyChatComposing(page) && !$('dialog[open]')) {
            deferredDailyChat = false;
            await draw();
          }
        }
        return;
      }
      const sharedChat = sharedChatSelected(),
        composing = sharedChat && composingInputs.has(focused);
      if (composing) deferredSharedRedraw = true;
      await refresh(
        !$('#editor').open &&
          !dailyPortraits.dialogOpen() &&
          view !== 'settings' &&
          !editingGroup &&
          (view !== 'chat' || (sharedChat && !composing && !chatView.isCoreShareBusy()))
      );
    } catch (e) {
      notify(e.message, true);
    }
  }, 400);
});

await safe(() => refresh());
