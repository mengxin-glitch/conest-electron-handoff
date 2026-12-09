import {transaction} from './role-models.mjs';
import {uid} from './database.mjs';

// 家庭状态是核心资料，不属于任何一个渲染客户端。
// 目前存放在 settings 的版本化 JSON 中，后续可以无损迁移到独立表。
const KEY = 'home.state.v1';
const ROOMS = Object.freeze([
  {id: 'living', name: '客厅'},
  {id: 'bedroom', name: '卧室'},
  {id: 'kitchen', name: '厨房'},
]);
// 家以外的地方。房间描述室内分区，地点描述这栋房子之外的世界。
const PLACES = Object.freeze([
  {id: 'home', name: '小屋'},
  {id: 'park', name: '小屋旁的公园'},
]);
const OBJECTS = Object.freeze([
  {id: 'sofa', name: '沙发', room: 'living'},
  {id: 'table', name: '桌子', room: 'living'},
  {id: 'chair', name: '椅子', room: 'living'},
  {id: 'rug', name: '地毯', room: 'living'},
  {id: 'bed', name: '床', room: 'bedroom'},
  {id: 'bookshelf', name: '书架', room: 'bedroom'},
  {id: 'lamp', name: '台灯', room: 'bedroom'},
  {id: 'counter', name: '料理台', room: 'kitchen'},
  {id: 'fridge', name: '冰箱', room: 'kitchen'},
]);
const ROOM_IDS = new Set(ROOMS.map(r => r.id));
const PLACE_IDS = new Set(PLACES.map(p => p.id));
const OBJECT_IDS = new Set(OBJECTS.map(o => o.id));
// 只有这些家事值得进记忆；走路和重置只留世界流水。
const MEMORY_EVENT_TYPES = new Set(['place.enter', 'room.enter', 'furniture.use', 'item.place']);
// 同一条家事被主动提起后，这段时间内不再重复。
const SURFACE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function cleanId(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`请指定${label}`);
  return value.trim();
}

export class HomeState {
  constructor(studio, {now = () => studio.db.now()} = {}) {
    this.studio = studio;
    this.db = studio.db;
    this.now = now;
    // 记忆层撤回一条家事来源时回调这里，世界端才会显示「不再作为记忆」。
    if (this.db?.memory) {
      this.db.memory.homeEventRetracted = (roleId, eventId) => this.markMemoryRetracted(roleId, eventId);
      // 刚提过的家事不再反复注入；提过之后记下时间。
      this.db.memory.homeEventAllowed = (roleId, eventIds) => this.surfaceableIds(roleId, eventIds);
      this.db.memory.homeEventSurfaced = (roleId, eventIds) => this.markSurfaced(roleId, eventIds);
      this.db.memory.homeDayDigest = (roleId, resolveMemory) => this.dayDigest(roleId, {resolveMemory});
    }
  }

  key(roleId) {
    return KEY + '.' + roleId;
  }

  defaultState(roleId) {
    return {
      format: 1,
      roleId,
      actor: {roleId, place: 'home', room: 'living', x: 225, y: 520},
      rooms: ROOMS.map(room => ({...room})),
      places: PLACES.map(place => ({...place})),
      furniture: Object.fromEntries(
        OBJECTS.map(item => [
          item.id,
          {
            id: item.id,
            name: item.name,
            room: item.room,
            used: false,
            items: [],
          },
        ])
      ),
      events: [],
      seq: 0,
      updatedAt: null,
    };
  }

  read(roleId) {
    this.db.role(roleId);
    const stored = this.db.setting(this.key(roleId), null);
    if (!stored || stored.format !== 1 || stored.roleId !== roleId) return this.defaultState(roleId);
    const state = clone(stored);
    // 旧状态没有地点字段：补齐为「在小屋」，不改动已记录的房间和事件。
    if (!state.actor || typeof state.actor !== 'object') state.actor = {roleId};
    if (!PLACE_IDS.has(state.actor.place)) state.actor.place = 'home';
    if (!Array.isArray(state.places) || state.places.length !== PLACES.length)
      state.places = PLACES.map(place => ({...place}));
    if (!Array.isArray(state.events)) state.events = [];
    if (!Number.isSafeInteger(state.seq)) state.seq = state.events.length;
    return state;
  }

  snapshot(roleId) {
    return this.read(roleId);
  }

  events(roleId, {after = 0, limit = 50} = {}) {
    const state = this.read(roleId);
    const seq = Number.isSafeInteger(after) && after >= 0 ? after : 0;
    const capped = Math.min(200, Math.max(1, Number(limit) || 50));
    return state.events.filter(event => event.seq > seq).slice(-capped);
  }

  apply({roleId, action, place, room, object, item, x, y, note, source} = {}) {
    this.db.assertWritable?.('改动家里');
    const id = cleanId(roleId, '角色');
    const kind = String(action || '').trim();
    if (!['move', 'use', 'place', 'reset'].includes(kind)) throw new Error('不支持的家庭动作');
    return transaction(this.db.db, () => {
      let state = this.read(id);
      let event = null;
      if (kind === 'reset') {
        state = this.defaultState(id);
        event = this.#event(state, 'home.reset', '家被重新收拾回最初的样子。');
      } else if (kind === 'move') {
        if (place !== undefined) {
          if (!PLACE_IDS.has(place)) throw new Error('地点不存在');
          state.actor.place = place;
          const placeName = PLACES.find(p => p.id === place)?.name || place;
          event = this.#event(state, 'place.enter', `去了${placeName}。`, {place});
        } else {
          if (!ROOM_IDS.has(room)) throw new Error('房间不存在');
          state.actor.room = room;
          const name = ROOMS.find(r => r.id === room)?.name || room;
          event = this.#event(state, 'room.enter', `走进了${name}。`, {room});
        }
        if (Number.isFinite(x)) state.actor.x = Math.max(0, Math.min(1280, Number(x)));
        if (Number.isFinite(y)) state.actor.y = Math.max(0, Math.min(720, Number(y)));
      } else if (kind === 'use') {
        const target = this.#object(state, object);
        target.used = true;
        event = this.#event(state, 'furniture.use', `使用了${target.name}。`, {object: target.id, room: target.room});
      } else if (kind === 'place') {
        const target = this.#object(state, object);
        const text = String(item || '').trim();
        if (!text) throw new Error('请指定要放下的物品');
        target.items.push({text, at: this.now()});
        event = this.#event(state, 'item.place', `把${text}放在了${target.name}上。`, {
          object: target.id,
          item: text,
          room: target.room,
        });
      }
      if (note) event.note = String(note).slice(0, 500);
      if (source) event.source = String(source).slice(0, 80);
      this.#remember(state, event);
      state.updatedAt = this.now();
      this.db.setSetting(this.key(id), state);
      return {state: clone(state), event: clone(event)};
    });
  }

  /** 哪些家事现在可以被他主动提起：刚刚提过的不再重复。 */
  surfaceableIds(roleId, eventIds) {
    if (!Array.isArray(eventIds) || eventIds.length === 0) return [];
    const state = this.read(roleId);
    const now = this.now();
    const window = SURFACE_COOLDOWN_MS;
    const byId = new Map(state.events.map(event => [event.id, event]));
    return eventIds.filter(id => {
      const event = byId.get(id);
      if (!event || event.memoryRetracted) return false;
      const surfacedAt = Number(event.surfacedAt || 0);
      return !surfacedAt || now - surfacedAt >= window;
    });
  }

  /** 记下这些家事已经被提起过，短时间内不再重复。 */
  markSurfaced(roleId, eventIds) {
    if (!Array.isArray(eventIds) || eventIds.length === 0) return [];
    return transaction(this.db.db, () => {
      const state = this.read(roleId);
      const at = this.now();
      const marked = [];
      for (const event of state.events) {
        if (!eventIds.includes(event.id)) continue;
        event.surfacedAt = at;
        marked.push(event.id);
      }
      if (marked.length) this.db.setSetting(this.key(roleId), state);
      return marked;
    });
  }

  /** 按北京时间分组。只负责挑选和显示；入模正文须由当前会话核对。 */
  dayDigest(roleId, {days = 3, perDay = 3, resolveMemory} = {}) {
    if (resolveMemory === undefined) {
      const memory = this.db.memory;
      try {
        return memory.withdrawalRead(() => {
          const scope = memory.scope(roleId, 'desktop');
          return this.dayDigest(roleId, {
            days,
            perDay,
            resolveMemory: event => memory.homeMemory(event, scope, new Map())?.content,
          });
        });
      } catch (error) {
        if (String(error?.code || '').startsWith('WITHDRAWAL_')) return [];
        throw error;
      }
    }
    if (typeof resolveMemory !== 'function') return [];
    const state = this.read(roleId);
    const now = this.now();
    const keyOf = at => new Date(Number(at) + 8 * 3600000).toISOString().slice(0, 10);
    const labels = ['今天', '昨天', '前天', '大前天'];
    const buckets = new Map();
    for (const event of state.events) {
      // 只算已经进过记忆、且没被撤回的事，避免把流水当成回忆。
      if (
        !event.memoryId ||
        event.memoryRetracted ||
        !Number.isSafeInteger(event.at) ||
        !Number.isFinite(new Date(event.at + 8 * 3600000).getTime())
      )
        continue;
      const key = keyOf(event.at);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(event);
    }
    const out = [];
    const span = Math.max(1, Math.min(7, Number(days) || 3));
    const cap = Math.max(1, Math.min(10, Number(perDay) || 3));
    for (let offset = 0; offset < span; offset += 1) {
      const key = keyOf(now - offset * 86400000);
      const events = buckets.get(key) || [];
      const items = [];
      for (let i = events.length - 1; i >= 0 && items.length < cap; i--) {
        const event = events[i];
        const text = resolveMemory(event);
        if (typeof text === 'string' && text) items.unshift({text, at: event.at});
      }
      out.push({offset, label: labels[offset] || `${offset} 天前`, date: key, items});
    }
    return out;
  }

  /** 家庭记忆同步开关。环境变量或设置项任一关闭都视为关闭。 */
  memorySyncEnabled() {
    if (process.env.CONEST_HOME_MEMORY_SYNC === '0') return false;
    return this.db.setting('home.memorySync', true) !== false;
  }

  setMemorySync(enabled) {
    this.db.setSetting('home.memorySync', enabled !== false);
  }

  /** 查哪些家事已经进了记忆，以及它们现在是否还生效。 */
  memoryIndex(roleId, {after = 0, limit = 50} = {}) {
    const state = this.read(roleId);
    const rows = this.db.db
      .prepare("SELECT ref_id,status FROM content_sources WHERE kind='home_event' AND role_id=?")
      .all(roleId);
    const status = new Map(rows.map(row => [row.ref_id, row.status]));
    const seq = Number.isSafeInteger(after) && after >= 0 ? after : 0;
    const capped = Math.min(200, Math.max(1, Number(limit) || 50));
    return state.events
      .filter(event => event.seq > seq && event.memoryId)
      .slice(-capped)
      .map(event => ({
        id: event.id,
        seq: event.seq,
        type: event.type,
        text: event.memoryText || event.text,
        at: event.at,
        memoryId: event.memoryId,
        sourceId: event.memorySourceId || null,
        status: status.get(event.id) || 'missing',
      }));
  }

  /** 来源被撤回后，在世界那边把这条事件标成不再作为记忆。 */
  markMemoryRetracted(roleId, eventId) {
    return transaction(this.db.db, () => {
      const state = this.read(roleId);
      const event = state.events.find(item => item.id === eventId);
      if (!event) return false;
      event.memoryRetracted = true;
      this.db.setSetting(this.key(roleId), state);
      return true;
    });
  }

  #remember(state, event) {
    if (!event || !MEMORY_EVENT_TYPES.has(event.type)) return null;
    // 插件代劳的事可以改变家里，但不计入「他做过」的记忆。
    if (String(event.source || '').startsWith('plugin:')) {
      event.memorySkipped = '插件代劳，不计入他的记忆';
      return null;
    }
    if (!this.memorySyncEnabled()) {
      event.memorySkipped = '家庭记忆同步已关闭';
      return null;
    }
    if (this.#tooSoon(state, event)) {
      event.memorySkipped = '同类事件在窗口内已记过';
      return null;
    }
    const content = this.#memoryText(state, event);
    event.memoryText = content;
    try {
      const result = this.db.memory.saveHomeEvent({
        roleId: state.roleId,
        room: 'desktop',
        eventId: event.id,
        content,
        eventType: event.type,
        place: event.payload?.place ?? null,
        homeRoom: event.payload?.room ?? null,
        at: event.at,
      });
      event.memoryId = result.memoryId;
      event.memorySourceId = result.sourceId;
      return result;
    } catch (error) {
      // 记忆层暂时不可用不该让走动卡住：事件上留原因，家照常记录。
      event.memoryError = String(error?.message || error).slice(0, 200);
      return null;
    }
  }

  #tooSoon(state, event) {
    const useObject = event.type === 'furniture.use';
    if (!useObject && event.type !== 'room.enter') return false;
    const key = useObject ? event.payload?.object : event.payload?.room;
    if (key === undefined || key === null) return false;
    const window = useObject ? 30 * 60 * 1000 : 24 * 60 * 60 * 1000;
    return state.events.some(
      other =>
        other !== event &&
        other.type === event.type &&
        (useObject ? other.payload?.object : other.payload?.room) === key &&
        !!other.memoryText &&
        !other.memoryRetracted &&
        Math.abs(event.at - other.at) < window
    );
  }

  #memoryText(state, event) {
    if (event.type === 'place.enter') {
      const place = event.payload?.place;
      if (place === 'home') return '他回到了家里。';
      const name = PLACES.find(item => item.id === place)?.name || place;
      return `他从家里出门，去了${name}。`;
    }
    if (event.type === 'room.enter') {
      const name = ROOMS.find(item => item.id === event.payload?.room)?.name || event.payload?.room;
      return `他在家里进了${name}。`;
    }
    const objectName = state.furniture?.[event.payload?.object]?.name || event.payload?.object;
    if (event.type === 'furniture.use') return `他在家里用了${objectName}。`;
    if (event.type === 'item.place') return `他在家里把${event.payload?.item}放在了${objectName}上。`;
    return `家里${event.text}`;
  }

  #object(state, id) {
    if (!OBJECT_IDS.has(id)) throw new Error('家具不存在');
    const target = state.furniture[id];
    if (!target) throw new Error('家具不存在');
    return target;
  }

  #event(state, type, text, payload = {}) {
    state.seq += 1;
    const event = {
      id: uid(),
      seq: state.seq,
      type,
      text,
      payload,
      at: this.now(),
    };
    state.events.push(event);
    while (state.events.length > 400) state.events.shift();
    return event;
  }
}
