const {contextBridge, ipcRenderer} = require('electron');

const changeChannel = 'studio:change';
const changeListeners = new Set();

function notifyChange() {
  for (const notify of [...changeListeners]) notify();
}

contextBridge.exposeInMainWorld('studio', {
  invoke: (action, args = {}) => ipcRenderer.invoke('studio:command', action, args),
  onDraftClose: callback => {
    const listener = (_event, nonce) => callback(nonce);
    ipcRenderer.on('studio:drafts-before-close', listener);
    return () => ipcRenderer.removeListener('studio:drafts-before-close', listener);
  },
  onNavigate: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('studio:navigate', listener);
    return () => ipcRenderer.removeListener('studio:navigate', listener);
  },
  onChange: callback => {
    const notify = () => callback();
    changeListeners.add(notify);
    if (changeListeners.size === 1) ipcRenderer.on(changeChannel, notifyChange);
    return () => {
      if (changeListeners.delete(notify) && changeListeners.size === 0)
        ipcRenderer.removeListener(changeChannel, notifyChange);
    };
  },
  onTurnEvent: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('studio:turn-event', listener);
    return () => ipcRenderer.removeListener('studio:turn-event', listener);
  },
});
