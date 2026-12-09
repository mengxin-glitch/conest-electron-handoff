import {randomUUID} from 'node:crypto';

/** The host waits for the one trusted main renderer before closing its store. */
export function createDraftCloseGate(window, dialog, {timeout = 2400} = {}) {
  let pending = null;
  const alive = () => !window.isDestroyed() && !window.webContents.isDestroyed() && !window.webContents.isCrashed();
  function finish(ok) {
    if (!pending) return;
    const {timer, resolve} = pending;
    pending = null;
    clearTimeout(timer);
    resolve(ok);
  }
  function reply(args) {
    if (
      !pending ||
      !args ||
      Object.keys(args).length !== 2 ||
      args.nonce !== pending.nonce ||
      typeof args.ok !== 'boolean'
    ) {
      return {ok: false, code: 'DRAFT_CLOSE_STALE', error: '草稿保存回执已失效。'};
    }
    finish(args.ok);
    return {ok: true, value: null};
  }
  async function request() {
    if (!alive()) return true;
    const acknowledged = await new Promise(resolve => {
      const nonce = randomUUID();
      pending = {nonce, resolve, timer: setTimeout(() => finish(false), timeout)};
      try {
        window.webContents.send('studio:drafts-before-close', nonce);
      } catch {
        finish(false);
      }
    });
    if (acknowledged || !alive()) return true;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    const {response} = await dialog.showMessageBox(window, {
      type: 'warning',
      title: '还有草稿待保存',
      message: '未收到全部草稿的保存回执。',
      detail: '可回到小屋保留输入。现在退出可能丢失尚未保存的改动。',
      buttons: ['返回小屋', '现在退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return response === 1;
  }
  return Object.freeze({request, reply});
}
