import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {HOST_PROFILES, resolveEarlyWindowData, resolveHostProfile} from '../desktop/host-profile.mjs';
import {integrationProfile} from '../desktop/integration-profile.mjs';
import {makeTestTempDir} from './test-temp.mjs';

test('resolveHostProfile maps all packaged standard editions to unified standard runtime', () => {
  const cases = [
    ['conest-review', 'review', 'CoNestReview', 'CoNest.Review', {friend: false, standalone: false, extensions: false, lifeViews: false}],
    [
      'conest-friend-full',
      'friend',
      'CoNestFriendTest',
      'CoNest.FriendTest',
      {friend: true, standalone: false, extensions: false, lifeViews: false},
    ],
    [
      'conest-friend-complete',
      'friend-complete',
      'CoNestFriendTest',
      'CoNest.FriendTest',
      {friend: true, completeFriend: true, privateVoicePlayback: false, extensions: true},
    ],
    [
      'conest-standalone',
      'standalone',
      'CoNest',
      'CoNest.Standalone',
      {friend: true, standalone: true, daily: false, privateVoicePlayback: true},
    ],
    [
      'conest-daily-candidate',
      'daily',
      'CoNestDailyCandidate',
      'CoNest.DailyCandidate',
      {standalone: true, daily: true, coreEdition: false},
    ],
    [
      'conest-core-initial',
      'core-edition',
      'CoNestCoreInitial',
      'CoNest.CoreInitial',
      {daily: true, coreEdition: true, originalTrial: false},
    ],
    [
      'conest-origin-trial',
      'origin-trial',
      'CoNestOriginTrial',
      'CoNest.OriginTrial',
      {coreEdition: true, originalTrial: true},
    ],
  ];

  for (const [packageName, expectedProfile, expectedAppName, expectedAumid, capChecks] of cases) {
    const resolved = resolveHostProfile({packageName});
    assert.equal(resolved.runtime, 'standard', packageName);
    assert.equal(resolved.scheme, 'cohabit', packageName);
    assert.equal(resolved.profile, expectedProfile, packageName);
    assert.equal(resolved.appName, expectedAppName, packageName);
    assert.equal(resolved.profileRoot, expectedAppName, packageName);
    assert.equal(resolved.appUserModelId, expectedAumid, packageName);
    assert.equal(resolved.capabilities.hardened, true, packageName);
    assert.equal(resolved.capabilities.recoveryViewer, true, packageName);
    for (const [key, value] of Object.entries(capChecks)) {
      assert.equal(resolved.capabilities[key], value, `${packageName}.${key}`);
    }
  }
});

test('resolveHostProfile supports CLI profile overrides and rejects duplicate flags', () => {
  assert.ok(HOST_PROFILES.includes('standard'));
  assert.ok(HOST_PROFILES.includes('rehearsal'));
  assert.ok(HOST_PROFILES.includes('readonly-recovery'));
  assert.ok(HOST_PROFILES.includes('trial'));

  const standard = resolveHostProfile({argv: ['electron', '.', '--conest-profile=standard']});
  assert.equal(standard.runtime, 'standard');
  assert.equal(standard.edition, 'conest-standalone');

  const review = resolveHostProfile({argv: ['electron', '.', '--conest-profile=review']});
  assert.equal(review.runtime, 'standard');
  assert.equal(review.edition, 'conest-review');

  const trial = resolveHostProfile({argv: ['electron', '.', '--conest-profile=trial']});
  assert.equal(trial.runtime, 'trial');
  assert.equal(trial.scheme, 'cohabit-trial');
  assert.equal(trial.appName, 'CoNestFriendTrial');

  const rehearsal = resolveHostProfile({argv: ['electron', '.', '--conest-profile=rehearsal']});
  assert.equal(rehearsal.runtime, 'rehearsal');
  assert.equal(rehearsal.profile, 'rehearsal');
  assert.equal(rehearsal.capabilities.writable, true);
  assert.equal(rehearsal.capabilities.archive, false);

  const recovery = resolveHostProfile({argv: ['electron', '.', '--conest-profile=readonly-recovery']});
  assert.equal(recovery.runtime, 'rehearsal');
  assert.equal(recovery.profile, 'readonly-recovery');
  assert.equal(recovery.capabilities.writable, false);
  assert.equal(recovery.capabilities.archive, true);

  assert.throws(
    () => resolveHostProfile({argv: ['electron', '.', '--conest-profile=review', '--conest-profile=trial']}),
    /--conest-profile/
  );
});

test('the generic Windows package opens a writable standalone profile with no launch flags', () => {
  const profile = resolveHostProfile({isPackaged: true});
  assert.equal(profile.edition, 'conest-standalone');
  assert.equal(profile.capabilities.hardened, true);
  assert.equal(profile.capabilities.writable, true);
  assert.equal(profile.capabilities.archive, false);

  const archive = resolveHostProfile({isPackaged: true, argv: ['CoNest.exe', '--conest-profile=readonly-recovery']});
  assert.equal(archive.capabilities.archive, true);
  assert.equal(resolveHostProfile().capabilities.archive, true);
});

test('resolveHostProfile gates verification flags strictly to source defaultApp launches', () => {
  const packagedVerify = resolveHostProfile({
    packageName: 'conest-review',
    env: {CONEST_REVIEW_VERIFY: '1', CONEST_DAILY_VERIFY: '1', CONEST_CORE_VERIFY: '1'},
    isDefaultApp: false,
  });
  assert.equal(packagedVerify.verification, false);
  assert.equal(packagedVerify.capabilities.daily, false);
  assert.equal(packagedVerify.capabilities.coreEdition, false);

  const sourceVerify = resolveHostProfile({
    packageName: 'cohabit-studio',
    env: {CONEST_REVIEW_VERIFY: '1', CONEST_DAILY_VERIFY: '1', CONEST_CORE_VERIFY: '1'},
    isDefaultApp: true,
  });
  assert.equal(sourceVerify.runtime, 'standard');
  assert.equal(sourceVerify.verification, true);
  assert.equal(sourceVerify.edition, 'conest-core-initial');
  assert.equal(sourceVerify.capabilities.coreEdition, true);

  const packagedTrial = resolveHostProfile({
    packageName: 'conest-friend-trial',
    env: {COHABIT_TRIAL_TEST: '1'},
    isDefaultApp: false,
  });
  assert.equal(packagedTrial.runtime, 'trial');
  assert.equal(packagedTrial.verification, false);

  const sourceTrial = resolveHostProfile({
    packageName: 'conest-friend-trial',
    env: {COHABIT_TRIAL_TEST: '1'},
    isDefaultApp: true,
  });
  assert.equal(sourceTrial.verification, true);
});

test('resolveEarlyWindowData calculates isolated paths without mutating disk or allowing traversal', () => {
  const baseDir = makeTestTempDir('conest-host-profile-');
  const fakeAppRoot = path.join(baseDir, 'app');

  const standard = resolveHostProfile({packageName: 'conest-standalone'});
  assert.equal(
    resolveEarlyWindowData({root: fakeAppRoot, hostProfile: standard, env: {LOCALAPPDATA: baseDir}}),
    path.join(baseDir, 'CoNest', 'window-data')
  );

  const trialVerify = resolveHostProfile({
    packageName: 'conest-friend-trial',
    env: {COHABIT_TRIAL_TEST: '1'},
    isDefaultApp: true,
  });
  assert.equal(
    resolveEarlyWindowData({
      root: fakeAppRoot,
      hostProfile: trialVerify,
      env: {COHABIT_TRIAL_TEST_ROOT: baseDir, LOCALAPPDATA: 'C:\\ignored'},
    }),
    path.join(baseDir, 'CoNestFriendTrial', 'window-data')
  );

  const rehearsal = resolveHostProfile({argv: ['electron', '.', '--conest-profile=rehearsal']});
  assert.equal(
    resolveEarlyWindowData({root: fakeAppRoot, hostProfile: rehearsal}),
    path.join(baseDir, 'profiles', 'rehearsal')
  );

  const traversal = resolveHostProfile({argv: ['electron', '.', '--conest-profile=../escape']});
  assert.equal(resolveEarlyWindowData({root: fakeAppRoot, hostProfile: traversal}), null);
  assert.equal(resolveEarlyWindowData({root: fakeAppRoot, hostProfile: standard, env: {}}), null);
});

test('integrationProfile accepts readonly-recovery as a read-only archive profile', () => {
  const workspace = makeTestTempDir('conest-readonly-profile-');
  const appRoot = path.join(workspace, 'app');
  const profile = integrationProfile(appRoot, ['electron', '.', '--conest-profile=readonly-recovery']);
  assert.equal(profile.name, 'readonly-recovery');
  assert.equal(profile.archive, true);
  assert.equal(profile.directory, path.join(workspace, 'profiles', 'readonly-recovery'));
});
