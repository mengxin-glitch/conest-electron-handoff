const {contextBridge, ipcRenderer} = require('electron');
const request = (action, args = {}) => ipcRenderer.invoke('pets:request', action, args);
contextBridge.exposeInMainWorld('companions', {
  read: () => request('state'),
  select: roleId => request('select', {roleId}),
  privateChat: roleId => request('private', {roleId}),
  company: roleId => request('company', {roleId}),
  home: () => request('home'),
  pause: () => request('pause'),
  hide: () => request('hide'),
  close: () => request('close'),
  drag: (phase, x, y, token) => request('drag', {phase, ...(phase === 'end' ? {} : {x, y}), ...(token ? {token} : {})}),
  quit: () => request('quit'),
  onChange: callback => {
    const listener = () => callback();
    ipcRenderer.on('pets:changed', listener);
    return () => ipcRenderer.removeListener('pets:changed', listener);
  },
});
