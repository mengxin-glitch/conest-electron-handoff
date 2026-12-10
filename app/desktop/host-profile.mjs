import path from 'node:path';

// Single declarative source of truth for CoNest desktop launch profiles and capabilities.
// Pure ESM module with zero Electron imports so unit tests and packagers can inspect it directly.

const STANDARD_EDITIONS = Object.freeze({
  'conest-review': {
    profile: 'review',
    appName: 'CoNestReview',
    displayName: '共栖评审版',
    windowTitle: '共栖 · 评审版',
    appUserModelId: 'CoNest.Review',
    flags: {},
  },
  'conest-friend-full': {
    profile: 'friend',
    appName: 'CoNestFriendTest',
    displayName: '共栖朋友测试版',
    windowTitle: '共栖 · 朋友测试版',
    appUserModelId: 'CoNest.FriendTest',
    flags: {friend: true},
  },
  'conest-friend-complete': {
    profile: 'friend-complete',
    appName: 'CoNestFriendTest',
    displayName: '共栖全装候选',
    windowTitle: '共栖 · 全装候选',
    appUserModelId: 'CoNest.FriendTest',
    flags: {friend: true, completeFriend: true},
  },
  'conest-standalone': {
    profile: 'standalone',
    appName: 'CoNest',
    displayName: '共栖',
    windowTitle: '共栖',
    appUserModelId: 'CoNest.Standalone',
    flags: {friend: true, standalone: true},
  },
  'conest-daily-candidate': {
    profile: 'daily',
    appName: 'CoNestDailyCandidate',
    displayName: '共栖 · 日用合流候选',
    windowTitle: '共栖 · 日用合流候选',
    appUserModelId: 'CoNest.DailyCandidate',
    flags: {friend: true, standalone: true, daily: true},
  },
  'conest-core-initial': {
    profile: 'core-edition',
    appName: 'CoNestCoreInitial',
    displayName: '共栖 · 核心初版',
    windowTitle: '共栖 · 核心初版',
    appUserModelId: 'CoNest.CoreInitial',
    flags: {friend: true, standalone: true, daily: true, coreEdition: true},
  },
  'conest-origin-trial': {
    profile: 'origin-trial',
    appName: 'CoNestOriginTrial',
    displayName: '共栖 · 原档试接',
    windowTitle: '共栖 · 原档试接',
    appUserModelId: 'CoNest.OriginTrial',
    flags: {friend: true, standalone: true, daily: true, coreEdition: true, originalTrial: true},
  },
});

const PROFILE_TO_EDITION = Object.freeze({
  standard: 'conest-standalone',
  review: 'conest-review',
  friend: 'conest-friend-full',
  'friend-complete': 'conest-friend-complete',
  standalone: 'conest-standalone',
  daily: 'conest-daily-candidate',
  'core-edition': 'conest-core-initial',
  'origin-trial': 'conest-origin-trial',
});

export const HOST_PROFILES = Object.freeze([
  'standard',
  'rehearsal',
  'readonly-recovery',
  'review',
  'friend',
  'friend-complete',
  'standalone',
  'daily',
  'core-edition',
  'origin-trial',
  'trial',
]);

function readProfileArg(argv = []) {
  const matches = argv.filter(arg => typeof arg === 'string' && arg.startsWith('--conest-profile='));
  if (matches.length > 1) throw Error('请只选择一个启动模式（--conest-profile）。');
  return matches[0] ? matches[0].slice('--conest-profile='.length).trim() : '';
}

function resolveStandardSpec(edition, env, verification) {
  const base = STANDARD_EDITIONS[edition] || STANDARD_EDITIONS['conest-review'];
  const originalTrial = Boolean(base.flags.originalTrial || (verification && env.CONEST_ORIGINAL_VERIFY === '1'));
  const coreEdition = Boolean(
    originalTrial || base.flags.coreEdition || (verification && env.CONEST_CORE_VERIFY === '1')
  );
  const daily = Boolean(coreEdition || base.flags.daily || (verification && env.CONEST_DAILY_VERIFY === '1'));
  const standalone = Boolean(daily || base.flags.standalone);
  const completeFriend = Boolean(base.flags.completeFriend);
  const friend = Boolean(standalone || completeFriend || base.flags.friend);
  const effectiveEdition = originalTrial
    ? 'conest-origin-trial'
    : coreEdition
      ? 'conest-core-initial'
      : daily
        ? 'conest-daily-candidate'
        : standalone
          ? 'conest-standalone'
          : completeFriend
            ? 'conest-friend-complete'
            : friend
              ? 'conest-friend-full'
              : 'conest-review';
  const meta = STANDARD_EDITIONS[effectiveEdition];
  return Object.freeze({
    runtime: 'standard',
    scheme: 'cohabit',
    profile: meta.profile,
    edition: effectiveEdition,
    appName: meta.appName,
    profileRoot: meta.appName,
    displayName: meta.displayName,
    windowTitle: meta.windowTitle,
    appUserModelId: meta.appUserModelId,
    verification,
    capabilities: Object.freeze({
      writable: true,
      hardened: true,
      friend,
      standalone,
      daily,
      coreEdition,
      originalTrial,
      completeFriend,
      rehearsal: false,
      archive: false,
      recoveryViewer: true,
      privateVoicePlayback: standalone && !originalTrial && !completeFriend,
      extensions: completeFriend,
      lifeViews: standalone,
    }),
  });
}

function resolveTrialSpec(env, isDefaultApp) {
  const verification = isDefaultApp === true && env.COHABIT_TRIAL_TEST === '1';
  return Object.freeze({
    runtime: 'trial',
    scheme: 'cohabit-trial',
    profile: 'trial',
    edition: 'conest-friend-trial',
    appName: 'CoNestFriendTrial',
    profileRoot: 'CoNestFriendTrial',
    displayName: '共栖试玩',
    windowTitle: '小鲸鱼的小屋 · 朋友试玩',
    appUserModelId: 'CoNest.FriendTrial',
    verification,
    capabilities: Object.freeze({
      writable: true,
      hardened: true,
      friend: false,
      standalone: false,
      daily: false,
      coreEdition: false,
      originalTrial: false,
      completeFriend: false,
      rehearsal: false,
      archive: false,
      recoveryViewer: false,
      extensions: false,
      lifeViews: false,
    }),
  });
}

function resolveRehearsalSpec(profileArg) {
  const folder = profileArg || 'daily-copy';
  const archive = folder === 'daily-copy' || folder === 'readonly-recovery';
  return Object.freeze({
    runtime: 'rehearsal',
    scheme: 'cohabit',
    profile: archive ? 'readonly-recovery' : 'rehearsal',
    edition: 'cohabit-studio',
    appName: 'CoNestIntegrated',
    profileRoot: folder,
    displayName: '共栖 · 整合版',
    windowTitle: archive ? '共栖 · 整合版 · 原档副本' : '共栖 · 整合版 · 本地演练',
    appUserModelId: 'CoNest.Integrated',
    verification: false,
    capabilities: Object.freeze({
      writable: !archive,
      hardened: false,
      friend: false,
      standalone: false,
      daily: false,
      coreEdition: false,
      originalTrial: false,
      completeFriend: false,
      rehearsal: !archive,
      archive,
      recoveryViewer: false,
      privateVoicePlayback: false,
      extensions: false,
      lifeViews: false,
    }),
  });
}

export function resolveHostProfile({
  packageName = 'cohabit-studio',
  argv = [],
  env = {},
  isDefaultApp = false,
  isPackaged = false,
} = {}) {
  const profileArg = readProfileArg(argv);
  if (packageName === 'conest-friend-trial' || profileArg === 'trial') {
    return resolveTrialSpec(env, isDefaultApp);
  }
  const verification = isDefaultApp === true && env.CONEST_REVIEW_VERIFY === '1';
  if (Object.hasOwn(STANDARD_EDITIONS, packageName)) {
    return resolveStandardSpec(packageName, env, verification);
  }
  if (profileArg && Object.hasOwn(PROFILE_TO_EDITION, profileArg)) {
    return resolveStandardSpec(PROFILE_TO_EDITION[profileArg], env, verification);
  }
  if (verification) {
    return resolveStandardSpec('conest-review', env, true);
  }
  if (isPackaged && packageName === 'cohabit-studio' && !profileArg) {
    return resolveStandardSpec(PROFILE_TO_EDITION.standard, env, false);
  }
  return resolveRehearsalSpec(profileArg);
}

function isSafeAbsolutePath(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    path.isAbsolute(value) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/iu.test(value))
  );
}

/**
 * Pure pre-ready path calculation for Electron `userData` / `sessionData` so `main.mjs`
 * can configure paths synchronously before importing the runtime host module.
 * Performs zero filesystem mutations; each runtime host still executes its strict validator.
 */
export function resolveEarlyWindowData({root, hostProfile, env = {}} = {}) {
  if (!hostProfile) return null;
  if (hostProfile.runtime === 'rehearsal') {
    const folder = hostProfile.profileRoot;
    if (!root || !folder || /[\\/]/u.test(folder) || folder === '.' || folder === '..') return null;
    return path.join(path.resolve(root, '..', 'profiles'), folder);
  }
  const baseRaw =
    hostProfile.runtime === 'trial' && hostProfile.verification ? env.COHABIT_TRIAL_TEST_ROOT : env.LOCALAPPDATA;
  if (!isSafeAbsolutePath(baseRaw)) return null;
  return path.join(path.resolve(baseRaw), hostProfile.profileRoot, 'window-data');
}
