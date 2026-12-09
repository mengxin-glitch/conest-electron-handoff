const {contextBridge, ipcRenderer} = require('electron');
const channel = 'cohabit-trial:invoke';
const allowed = new Set([
  'health',
  'home',
  'turn.submit',
  'turn.status',
  'turn.read',
  'memory.save',
  'memory.source',
  'draft.read',
]);

contextBridge.exposeInMainWorld(
  'conest',
  Object.freeze({
    invoke(action, args = {}) {
      if (!allowed.has(action))
        return Promise.resolve({ok: false, code: 'TRIAL_COMMAND', error: '这个操作没有在朋友试玩中开放。'});
      return ipcRenderer.invoke(channel, action, args);
    },
  })
);
