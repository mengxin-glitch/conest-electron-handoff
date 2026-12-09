import {safeModeStatus, enterSafeMode, exitSafeMode} from '../../core/safe-mode.mjs';
import {auditLibrary} from '../../core/home-audit.mjs';
import {APP_VERSION, SCHEMA_VERSION} from '../../core/schema.mjs';

export function createHomePluginCommands({studio}) {
  return {
    'home.snapshot': args => studio.home.snapshot(args.roleId),
    'home.apply': args => studio.home.apply(args),
    'home.events': args => studio.home.events(args.roleId, {after: args.after, limit: args.limit}),
    'home.memory': args => studio.home.memoryIndex(args.roleId, {after: args.after, limit: args.limit}),
    'home.digest': args => studio.home.dayDigest(args.roleId, {days: args.days, perDay: args.perDay}),
    'home.audit': () => auditLibrary(studio.db.db),
    'plugins.list': () => studio.plugins.list(),
    'plugins.enable': args => ({id: args.id, enabled: studio.plugins.setEnabled(args.id, true)}),
    'plugins.disable': args => ({id: args.id, enabled: studio.plugins.setEnabled(args.id, false)}),
    'plugins.status': () => studio.pluginRunner.status(),
    'plugins.run': args => studio.pluginRunner.call(args.roleId, args.id, args.method || 'run', args.args || {}),
    'diag.snapshot'(args) {
      const snap = studio.snapshot();
      const guard = studio.pluginRunner.status().guard;
      const home = args.roleId ? studio.home.snapshot(args.roleId) : null;
      return {
        takenAt: new Date().toISOString(),
        appVersion: APP_VERSION,
        schemaVersion: SCHEMA_VERSION,
        safe: snap.safe,
        plugins: snap.plugins,
        guard,
        audit: auditLibrary(studio.db.db),
        roles: snap.roles.map(r => ({id: r.id, name: r.name, personaVersion: r.personaInfo?.version ?? null})),
        memoryCount: args.roleId ? studio.db.memories(args.roleId).length : null,
        home: home
          ? {
              place: home.actor?.place ?? null,
              room: home.actor?.room ?? null,
              events: home.events.slice(-5).map(e => ({
                at: e.at,
                type: e.type,
                text: e.memoryText || e.text,
                source: e.source || null,
                retracted: !!e.memoryRetracted,
              })),
            }
          : null,
      };
    },
    'safe.status': () => safeModeStatus(studio.db),
    'safe.enter'(args) {
      const result = enterSafeMode(studio.db, args.reason || '手动进入');
      studio.cancelInvalidated();
      studio.update();
      return result;
    },
    'safe.exit'() {
      const result = exitSafeMode(studio.db);
      studio.update();
      return result;
    },
  };
}
