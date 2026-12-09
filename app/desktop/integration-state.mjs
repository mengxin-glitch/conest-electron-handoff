import {transaction} from '../core/role-models.mjs';
import {isPrivateCandidate} from '../core/offline-environment.mjs';
export const INTEGRATION_STATE_KEY = 'desktop.integration.rooms.v1';

const rooms = ['厨房', '客厅', '走廊', '女儿房', '主卧', '门廊', '浴室'];
const defaultRoom = '客厅';
const coreLocations = {客厅: 'living', 卧室: 'bedroom', 厨房: 'kitchen', 公园: 'park'};
const coreNames = Object.fromEntries(Object.entries(coreLocations).map(([name, id]) => [id, name]));
const moveFields = ['roleId', 'location', 'revision'];
const appearanceFields = ['whale', 'revision'];
const validRevision = revision => Number.isSafeInteger(revision) && revision >= 0;
const roomView = ({residents, revision, locations = rooms}) => ({rooms: [...locations], residents, revision});

export function projectWhaleDisplay(studio, integration, roleId) {
  const {db, family, jobs} = studio;
  const home = family.record();
  if (!roleId || home?.members.find(member => member.key === 'fish')?.id !== roleId) {
    throw Error('大肥鱼的角色绑定已变化，请回小屋核对后重新打开桌宠。');
  }
  const {residents, revision} = integration.view();
  const resident = residents.find(entry => entry.roleId === roleId);
  if (!resident) throw Error('小屋房间状态未找到已绑定的大肥鱼。');
  const {name} = db.role(roleId);
  const mode = db.setting('family.lastMode', 'preview') === 'model' ? 'model' : 'preview';
  const sceneId = home[mode];
  const active = family.active;
  const busy =
    (active?.sceneId === sceneId && active?.speaker?.id === roleId) ||
    Array.from(jobs.values()).some(job => job.roleId === roleId);
  const archive = !!db.recoveryStatus()?.isolated;
  const paused = !!(
    archive ||
    db.runtime.control('platform', 'all').paused ||
    db.runtime.control('role', roleId).paused ||
    (sceneId && (family.groups.space(sceneId).state !== 'active' || db.runtime.control('scene', sceneId).paused)) ||
    db.turnOrderStatus().externalBlocked ||
    db.withdrawals.status({refresh: false}).blocked ||
    db.setting('safe.mode', null)?.active ||
    (db.setting('offline.profile') && !isPrivateCandidate(db))
  );
  return {roleId, name, location: resident.location, busy, paused, archive, revision};
}

export class IntegrationState {
  constructor(studio, {coreHome = false} = {}) {
    this.studio = studio;
    this.coreHome = coreHome;
  }

  #read() {
    const {db, family} = this.studio;
    const saved = db.setting(INTEGRATION_STATE_KEY);
    const locations = new Map();
    for (const entry of Array.isArray(saved?.residents) ? saved.residents : []) {
      if (typeof entry?.roleId === 'string' && rooms.includes(entry.location)) {
        locations.set(entry.roleId, entry.location);
      }
    }
    const members = family.record()?.members ?? [];
    const residents = members.map(({id}) => ({roleId: id, location: locations.get(id) ?? defaultRoom}));
    const revision = validRevision(saved?.revision) ? saved.revision : 0;
    const hasFish = members.some(({key, id}) => key === 'fish' && !!id);
    if (this.coreHome) {
      const states = members.map(({id}) => this.studio.home.read(id));
      const actual = states.map(({roleId, actor}) => ({
        roleId,
        location: coreNames[actor.place === 'park' ? 'park' : actor.room] || defaultRoom,
      }));
      return {
        residents: actual,
        revision: revision + states.reduce((sum, state) => sum + state.seq, 0),
        baseRevision: revision,
        locations: Object.keys(coreLocations),
        hasFish,
        whale: hasFish && saved?.whale !== false,
      };
    }
    return {residents, revision, hasFish, whale: hasFish && saved?.whale === true};
  }

  #checkInput(input, fields) {
    if (this.studio.closed) throw Error('程序正在退出。');
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some(key => !fields.includes(key))
    )
      throw Error('请求参数无效。');
    if (input.revision !== undefined && !validRevision(input.revision)) throw Error('房间面板版本无效。');
  }

  #save(next, expectedRevision) {
    // 读写均为同步 Store 操作，在原 Studio 的同一个执行实例中完成。
    if (expectedRevision !== undefined && expectedRevision !== next.revision)
      throw Error('房间面板已变化，请刷新后重试。');
    if (next.revision === Number.MAX_SAFE_INTEGER) throw Error('房间面板版本已达上限。');
    this.studio.db.assertWritable('更改桌宠显示');
    next.revision++;
    const {residents, revision, whale} = next;
    this.studio.db.setSetting(
      INTEGRATION_STATE_KEY,
      this.coreHome ? {revision: next.baseRevision + 1, whale} : {residents, revision, whale}
    );
    this.studio.update();
  }

  view() {
    return roomView(this.#read());
  }

  move(input) {
    this.#checkInput(input, moveFields);
    const {roleId, location, revision} = input;
    if (
      typeof roleId !== 'string' ||
      !roleId ||
      !(this.coreHome ? Object.hasOwn(coreLocations, location) : rooms.includes(location))
    )
      throw Error('请选择家庭成员和有效房间。');
    const next = this.#read();
    const resident = next.residents.find(entry => entry.roleId === roleId);
    if (!resident) throw Error('只可移动已绑定的家庭伙伴。');
    if (this.coreHome) {
      if (revision !== next.revision) throw Error('房间面板已变化，请刷新后重试。');
      if (resident.location === location) return roomView(next);
      this.studio.db.assertWritable('改动家里');
      transaction(this.studio.db.db, () => {
        if (location === '公园') this.studio.home.apply({roleId, action: 'move', place: 'park', source: 'desktop'});
        else {
          if (resident.location === '公园')
            this.studio.home.apply({roleId, action: 'move', place: 'home', source: 'desktop'});
          if (this.studio.home.read(roleId).actor.room !== coreLocations[location])
            this.studio.home.apply({roleId, action: 'move', room: coreLocations[location], source: 'desktop'});
        }
      });
      this.studio.update();
      return this.view();
    }
    if (resident.location !== location) {
      resident.location = location;
      this.#save(next, revision);
    }
    return roomView(next);
  }

  appearance(input) {
    if (input !== undefined) {
      this.#checkInput(input, appearanceFields);
      if (typeof input.whale !== 'boolean') throw Error('请选择要使用的立绘。');
    }
    const next = this.#read();
    if (input && next.whale !== input.whale) {
      if (!next.hasFish) throw Error('请先在小屋确认大肥鱼席位的角色绑定。');
      next.whale = input.whale;
      this.#save(next, input.revision);
    }
    return {whale: next.whale, revision: next.revision};
  }
}
