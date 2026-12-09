export class ContactNotifications {
  constructor(studio, window, Notification) {
    this.studio = studio;
    this.window = window;
    this.items = new Map();
    this.closed = false;
    this.Notification = Notification;
    this.ready = ({id}) => {
      try {
        this.show(id);
      } catch {}
    };
    this.changed = () => this.reconcile();
    studio.on('contact-ready', this.ready);
    studio.on('change', this.changed);
  }
  show(id) {
    if (this.closed) return;
    const notice = this.studio.contacts.takeNotification(id);
    if (!notice) return;
    if (!this.Notification.isSupported()) {
      this.unavailable(id);
      return;
    }
    const notification = new this.Notification({
      title: '共栖 · ' + notice.name,
      body: '有一条待你查看的联系提议。',
      silent: true,
    });
    this.items.set(id, notification);
    notification.on('click', () => {
      if (this.closed || this.window.isDestroyed()) return;
      try {
        const e = this.studio.contacts.event(id);
        if (
          e.roleId !== notice.roleId ||
          e.decision !== 'pending' ||
          this.studio.contacts.reason(e.roleId, {event: e}) ||
          !this.studio.contacts.publicEvent(e).usable
        )
          return;
        if (this.window.isMinimized()) this.window.restore();
        this.window.show();
        this.window.focus();
        this.window.webContents.send('studio:navigate', {
          page: 'contacts',
          roleId: notice.roleId,
          room: 'desktop',
          contactEventId: id,
        });
      } catch {}
    });
    notification.on('close', () => this.items.delete(id));
    notification.on('failed', () => {
      this.items.delete(id);
      this.unavailable(id);
    });
    try {
      notification.show();
    } catch {
      this.items.delete(id);
      this.unavailable(id);
    }
    this.studio.update();
  }
  unavailable(id) {
    if (this.closed) return;
    try {
      const e = this.studio.contacts.event(id);
      this.studio.contacts.writeEvent({...e, notification: 'unavailable'});
      this.studio.update();
    } catch {}
  }
  reconcile() {
    if (this.closed) return;
    for (const [id, n] of this.items) {
      let usable = false;
      try {
        const e = this.studio.contacts.event(id);
        usable =
          e.decision === 'pending' &&
          !this.studio.contacts.reason(e.roleId, {event: e}) &&
          this.studio.contacts.publicEvent(e).usable;
      } catch {}
      if (!usable) {
        this.items.delete(id);
        n.close();
      }
    }
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.studio.off('contact-ready', this.ready);
    this.studio.off('change', this.changed);
    for (const n of this.items.values()) n.close();
    this.items.clear();
  }
}
