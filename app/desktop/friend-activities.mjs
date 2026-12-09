import {contentHash} from '../core/memory-policy.mjs';
import {prepareRead} from '../core/read-statement.mjs';

const settingsKey = 'friend.activities.v1';
const room = 'desktop';
const owner = 'human:local-owner';
const freshFor = 2 * 60 * 1000;
const factCooldown = 6 * 60 * 60 * 1000;
const experienced = new Set(['desktop', 'godot']);
const actions = new Set([
  'activities.journal',
  'activities.nudges.set',
  'activities.nudges.dismiss',
  'activities.plugin.set',
  'activities.plugin.run',
]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const lamp = Object.freeze({
  id: 'lamp-helper',
  name: '台灯帮手',
  version: 1,
  capabilities: Object.freeze(['home.use:lamp']),
});
const defaults = Object.freeze({nudgesEnabled: false, pluginEnabled: false});
const failure = (code, message) => Object.assign(new Error(message), {code});
const argumentsError = () => failure('ACTIVITIES_ARGUMENTS', '小屋日记或玩法的参数不正确。');
const unavailable = () => failure('ACTIVITIES_UNAVAILABLE', '小屋原私聊或家事来源需要核对。');

function fields(value, allowed) {
  if (
    !value ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).some(
      key => !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')
    )
  )
    throw argumentsError();
}

function factKey(event) {
  // Distinguish events from their semantic fact: visiting the park is logged
  // twice by the current transition. Those writes should not prompt twice.
  const payload = event.payload;
  if (!payload || typeof payload !== 'object') return null;
  const id =
    event.type === 'place.enter'
      ? payload.place
      : event.type === 'room.enter'
        ? payload.room
        : ['furniture.use', 'item.place'].includes(event.type)
          ? payload.object
          : null;
  if (typeof id !== 'string' || !id) return null;
  const item = event.type === 'item.place' ? payload.item : '';
  if (typeof item !== 'string') return null;
  return contentHash(JSON.stringify([event.type, id, item.normalize('NFKC').trim().replace(/\s+/gu, ' ')]));
}

function scopeAt(store, studio, fixed) {
  const seats = studio.family.record()?.members.filter(member => member.key === 'fish') ?? [];
  const roleId = seats.length === 1 ? seats[0].id : null;
  if (typeof roleId !== 'string' || !uuid.test(roleId) || (fixed && roleId !== fixed.roleId)) return null;
  const existing = prepareRead(
    store.db,
    `SELECT c.id,c.scene_id,s.version FROM conversations c JOIN scenes s ON s.id=c.scene_id
    WHERE c.role_id=? AND c.room='desktop' AND c.channel='desktop' AND c.audience_verified=1
      AND s.kind='private' AND s.world_id IS NULL AND s.state='active'`
  ).get(roleId);
  if (
    !existing ||
    (fixed &&
      (existing.id !== fixed.conversationId ||
        existing.scene_id !== fixed.sceneId ||
        existing.version !== fixed.sceneVersion))
  )
    return null;
  // scope() may create a conversation. The existing-row check above and the
  // single owned Studio make this a lookup only, even in safe mode.
  const scope = store.memory.scope(roleId, room);
  const role = 'role:' + roleId;
  const members = scope.members;
  if (
    scope.conversation.id !== existing.id ||
    scope.sceneId !== existing.scene_id ||
    scope.scene.version !== existing.version ||
    !scope.verifiedAudience ||
    scope.route.kind !== 'desktop' ||
    scope.route.room !== room ||
    scope.route.owner !== owner ||
    scope.audience.length !== 2 ||
    !scope.audience.includes(owner) ||
    !scope.audience.includes(role) ||
    members.length !== 2 ||
    ![owner, role].every(principal =>
      members.some(
        member =>
          member.principal === principal &&
          Number.isSafeInteger(member.joined_version) &&
          member.joined_version > 0 &&
          member.joined_version <= scope.scene.version
      )
    )
  )
    return null;
  return scope;
}

function bindingFor(scope) {
  return {
    roleId: scope.roleId,
    conversationId: scope.conversation.id,
    sceneId: scope.sceneId,
    sceneVersion: scope.scene.version,
  };
}

function pluginState(enabled, canRun) {
  return [{...lamp, capabilities: [...lamp.capabilities], enabled, canRun}];
}

const emptyStatus = () => ({
  available: false,
  readOnly: true,
  roleId: null,
  nudgesEnabled: false,
  prompt: null,
  plugins: pluginState(false, false),
});
const byLine = (text, at) => JSON.stringify([text, at]);

/** An owner-window projection over the current Studio. No model, QQ,
 * notification, original-chat write, or arbitrary plugin runner is involved. */
export function createFriendActivities(studio) {
  const store = studio?.db,
    memory = store?.memory,
    home = studio?.home;
  if (!memory || !home || home.db !== store || home.studio !== studio || !studio.family)
    throw TypeError('需要当前 Studio 的家庭核心。');
  let binding = null;
  try {
    const scope = !studio.closed && scopeAt(store, studio, null);
    if (scope) binding = Object.freeze(bindingFor(scope));
  } catch {
    /* A new host may not have finished confirming its household. */
  }

  let closed = false,
    tracked = null,
    prompt = null,
    expiryTimer,
    clock = null;
  const recent = new Map();

  function clearPrompt() {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    prompt = null;
  }

  function fence() {
    clearPrompt();
    tracked = null;
    clock = null;
  }

  function current() {
    if (
      !binding ||
      closed ||
      studio.closed ||
      store.recoveryStatus()?.isolated ||
      store.setting('offline.profile', null)
    )
      throw unavailable();
    store.executionLock.assert();
    const authority = store.withdrawals.status({refresh: false});
    if (authority.state !== 'active' || authority.blocked) throw unavailable();
    const scope = scopeAt(store, studio, binding);
    if (!scope) throw unavailable();
    const saved = store.setting(settingsKey, null);
    const prefs =
      saved?.format === 1 &&
      Object.entries(binding).every(([key, value]) => saved[key] === value) &&
      typeof saved.nudgesEnabled === 'boolean' &&
      typeof saved.pluginEnabled === 'boolean'
        ? {nudgesEnabled: saved.nudgesEnabled, pluginEnabled: saved.pluginEnabled}
        : defaults;
    const safe = store.setting('safe.mode', null)?.active === true;
    const paused = [
      ['platform', 'all'],
      ['role', binding.roleId],
      ['scene', binding.sceneId],
    ].some(([type, id]) => store.runtime.control(type, id).paused);
    const readOnly = safe || paused || store.turnOrderStatus().externalBlocked;
    return {scope, prefs, safe, readOnly};
  }

  function verify(event, scope, {realOnly = false} = {}) {
    if (
      !experienced.has(event?.source) ||
      !factKey(event) ||
      event.memoryRetracted ||
      !uuid.test(event.id) ||
      !Number.isSafeInteger(event.at) ||
      !uuid.test(event.memoryId ?? '') ||
      !uuid.test(event.memorySourceId ?? '')
    )
      return null;
    const proofs = new Map();
    const version = memory.homeMemory(event, scope, proofs);
    if (
      !version ||
      typeof version.content !== 'string' ||
      !version.content ||
      !proofs.has('M:' + event.memoryId) ||
      !proofs.has('S:' + event.memorySourceId)
    )
      return null;
    const recorded = version.claim.creationMethod === 'home_event' && version.claim.verification === 'system_evidence';
    const corrected = !recorded && version.claim.creationMethod === 'correction';
    if (!recorded && (!corrected || realOnly)) return null;
    return {
      text: version.content,
      at: event.at,
      eventId: event.id,
      memoryId: event.memoryId,
      sourceId: event.memorySourceId,
      versionId: version.id,
      corrected,
    };
  }

  function journal(ctx, days) {
    return memory.withdrawalRead(() => {
      // dayDigest remains the authority for date buckets, order and count.
      // Each line gets its own proof, even if two lines have identical text/time.
      const evidence = new Map();
      const groups = home.dayDigest(binding.roleId, {
        days,
        resolveMemory(event) {
          const allowed = verify(event, ctx.scope);
          if (!allowed) return null;
          const key = byLine(allowed.text, allowed.at);
          const versions = evidence.get(key) ?? [];
          versions.push(allowed);
          evidence.set(key, versions);
          return allowed.text;
        },
      });
      return {
        roleId: binding.roleId,
        conversationId: binding.conversationId,
        days: groups.map(({offset, label, date, items}) => ({
          offset,
          label,
          date,
          items: items.map(({text, at}) => evidence.get(byLine(text, at)).pop()),
        })),
      };
    });
  }

  function keepPrompt(view, now) {
    prompt = view;
    const candidate = view;
    expiryTimer = setTimeout(
      () => {
        if (prompt !== candidate) return;
        clearPrompt();
        if (!closed && !studio.closed) studio.update();
      },
      Math.max(1, view.expiresAt - now)
    );
    expiryTimer.unref?.();
  }

  function observe(ctx) {
    if (!ctx.prefs.nudgesEnabled || ctx.readOnly) return fence();
    const now = store.now();
    if (!Number.isSafeInteger(now) || now < 0) return fence();
    const state = home.snapshot(binding.roleId);
    const previous = tracked;
    tracked = new Set(state.events.map(event => event.id));
    if (clock !== null && now < clock) {
      clearPrompt();
      recent.clear();
      clock = now;
      return;
    }
    clock = now;
    if (!previous) return;
    for (const [key, expiry] of recent) if (now >= expiry) recent.delete(key);
    const fresh = state.events.filter(event => !previous.has(event.id) && event.at <= now && event.at > now - freshFor);
    if (!fresh.length && !prompt) return;
    memory.withdrawalRead(() => {
      if (prompt) {
        const event = state.events.find(event => event.id === prompt.eventId);
        const actual = now < prompt.expiresAt ? verify(event, ctx.scope, {realOnly: true}) : null;
        if (actual?.versionId !== prompt.versionId) clearPrompt();
      }
      if (prompt) return;
      for (const event of fresh.reverse()) {
        const key = experienced.has(event.source) ? factKey(event) : null;
        if (!key || recent.has(key)) continue;
        const checked = verify(event, ctx.scope, {realOnly: true});
        if (!checked) continue;
        recent.set(key, now + factCooldown);
        if (recent.size > 128) recent.delete(recent.keys().next().value);
        keepPrompt({...checked, id: event.id, expiresAt: event.at + freshFor}, now);
        return;
      }
    });
  }

  function lampHere() {
    const state = home.snapshot(binding.roleId);
    return state.actor.place === 'home' && state.actor.room === 'bedroom' && state.furniture.lamp?.room === 'bedroom';
  }

  function status() {
    try {
      const ctx = current();
      observe(ctx);
      const publicPrompt = prompt
        ? {id: prompt.id, text: prompt.text, at: prompt.at, eventId: prompt.eventId, expiresAt: prompt.expiresAt}
        : null;
      return {
        available: true,
        readOnly: ctx.readOnly,
        roleId: binding.roleId,
        nudgesEnabled: ctx.prefs.nudgesEnabled,
        prompt: publicPrompt,
        plugins: pluginState(ctx.prefs.pluginEnabled, ctx.prefs.pluginEnabled && !ctx.readOnly && lampHere()),
      };
    } catch {
      fence();
      return emptyStatus();
    }
  }

  function requireWrite(ctx) {
    if (ctx.safe) throw failure('SAFE_MODE', '安全模式只可查看小屋日记。');
    if (ctx.readOnly) throw failure('ACTIVITIES_READ_ONLY', '当前只能查看小屋日记。');
    store.runtime.assertGate(binding.roleId, binding.sceneId);
  }

  function setPreference(ctx, key, enabled) {
    if (ctx.prefs[key] === enabled) return status();
    if (key === 'nudgesEnabled') fence(); // Enabling starts after the current history; no backlog.
    store.setSetting(settingsKey, {format: 1, ...binding, ...ctx.prefs, [key]: enabled});
    const next = status();
    studio.update();
    return next;
  }

  function invoke(action, args = {}) {
    if (!actions.has(action)) throw argumentsError();
    if (action === 'activities.nudges.dismiss') {
      fields(args, ['id']);
      if (typeof args.id !== 'string' || !uuid.test(args.id)) throw argumentsError();
      const was = status();
      if (was.prompt?.id === args.id) {
        clearPrompt();
        studio.update();
      }
      return status();
    }
    const ctx = current();
    if (action === 'activities.journal') {
      fields(args, ['days']);
      const days = Object.hasOwn(args, 'days') ? args.days : 3;
      if (!Number.isSafeInteger(days) || days < 1 || days > 7) throw argumentsError();
      return journal(ctx, days);
    }
    requireWrite(ctx);
    if (action === 'activities.nudges.set') {
      fields(args, ['enabled']);
      if (typeof args.enabled !== 'boolean') throw argumentsError();
      return setPreference(ctx, 'nudgesEnabled', args.enabled);
    }
    if (action === 'activities.plugin.set') {
      fields(args, ['id', 'enabled']);
      if (args.id !== lamp.id || typeof args.enabled !== 'boolean') throw argumentsError();
      return setPreference(ctx, 'pluginEnabled', args.enabled);
    }
    fields(args, ['id']);
    if (args.id !== lamp.id) throw argumentsError();
    if (!ctx.prefs.pluginEnabled) throw failure('ACTIVITIES_PLUGIN_DISABLED', '台灯帮手尚未启用。');
    if (!lampHere()) throw failure('ACTIVITIES_LAMP_LOCATION', '回家到卧室后再使用台灯帮手。');
    const {event} = home.apply({
      roleId: binding.roleId,
      action: 'use',
      object: 'lamp',
      source: 'plugin:' + lamp.id,
      note: '由台灯帮手代劳，不是角色亲历。',
    });
    studio.update();
    return {
      event: {id: event.id, at: event.at, type: event.type, source: event.source, text: '台灯帮手代劳：' + event.text},
    };
  }

  const onChange = () => {
    status();
  };
  studio.on('change', onChange);
  status();
  return Object.freeze({
    status,
    handles: action => actions.has(action),
    invoke,
    close() {
      if (closed) return;
      closed = true;
      studio.off('change', onChange);
      fence();
      recent.clear();
    },
  });
}
