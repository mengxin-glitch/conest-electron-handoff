import assert from 'node:assert/strict';
import {test} from 'node:test';
import {windowDriverResult} from '../../tools/verify-desktop-window.mjs';
import {readTurnPhase} from '../../tools/desktop-verification-runner.mjs';

const complete = {
  electron: '45.2.1',
  appVersion: '0.27.1',
  schemaVersion: 12,
  windows: ['main', 'pet', 'recovery'],
  petHasTransparentPixels: true,
  experience: {
    visibleRememberAction: true,
    showsSavedState: true,
    compactLayout: {width: 940, height: 640, shelfAlongsideChat: true, fullMemoryLabel: true},
    startsWithShelfClosed: true,
  },
  recall: {
    originalOnDemand: true,
    deniedCrossRole: true,
    supersededBodyHidden: true,
    correctedVersionRead: true,
    withdrawnBodyHidden: true,
    historyPreserved: true,
    exactReferences: true,
    photoParaphrase: true,
    bicycleTireParaphrase: true,
    bedtimeFanParaphrase: true,
    localClarification: true,
    refreshedMultipleCards: true,
    clearedOnRoleSwitch: true,
    noChangeListenerWarning: true,
  },
  recovery: {readOnly: true, databaseSha256: 'a'.repeat(64), reportSha256: 'b'.repeat(64)},
  closingRequestsRejected: true,
};

function result(evidence, code = 0) {
  return windowDriverResult({
    code,
    signal: null,
    output: `CONEST_DESKTOP_OK ${JSON.stringify(evidence)}\n`,
    electronVersion: complete.electron,
  });
}

test('the desktop verifier requires evidence from all three native windows and a clean driver exit', () => {
  assert.equal(result(complete).ok, true);
  for (const evidence of [
    {},
    {...complete, electron: '42.0.0'},
    {...complete, appVersion: undefined},
    {...complete, schemaVersion: 0},
    {...complete, windows: ['main', 'pet']},
    {...complete, windows: ['main', 'pet', 'pet']},
    {...complete, petHasTransparentPixels: false},
    {...complete, experience: undefined},
    {...complete, recall: {...complete.recall, correctedVersionRead: undefined}},
    {...complete, recall: {...complete.recall, withdrawnBodyHidden: false}},
    {...complete, recall: {...complete.recall, exactReferences: undefined}},
    {...complete, recall: {...complete.recall, photoParaphrase: undefined}},
    {...complete, recall: {...complete.recall, bicycleTireParaphrase: undefined}},
    {...complete, recall: {...complete.recall, bedtimeFanParaphrase: undefined}},
    {...complete, recall: {...complete.recall, localClarification: undefined}},
    {...complete, recall: {...complete.recall, noChangeListenerWarning: false}},
    {...complete, closingRequestsRejected: undefined},
    {...complete, recovery: {...complete.recovery, readOnly: false}},
    {...complete, recovery: {...complete.recovery, databaseSha256: 'invalid'}},
    {...complete, recovery: {...complete.recovery, reportSha256: undefined}},
  ]) {
    assert.equal(result(evidence).ok, false, JSON.stringify(evidence));
  }
  assert.equal(result(complete, 1).ok, false);
});

test('missing or repeated success markers do not pass desktop acceptance', () => {
  const marker = `CONEST_DESKTOP_OK ${JSON.stringify(complete)}\n`;
  for (const output of ['', marker + marker]) {
    assert.equal(windowDriverResult({code: 0, signal: null, output, electronVersion: complete.electron}).ok, false);
  }
});

test('a truncated report preserves the Electron exit code and reports missing evidence', () => {
  const result = windowDriverResult({
    code: 0x80000003,
    signal: null,
    output: 'CONEST_DESKTOP_OK {"windows":\n',
    electronVersion: complete.electron,
  });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, '0x80000003');
  assert.equal(result.evidence, null);
  assert.ok(result.error);
});

test('numbered-turn verification requires one report from the expected process phase', () => {
  const expected = {mode: 'running', phase: 'reopen', electronVersion: '45.2.1'};
  const evidence = {mode: 'running', phase: 'reopen', electron: '45.2.1', pid: 123};
  const marker = `CONEST_TURN_OK ${JSON.stringify(evidence)}\n`;
  const result = {code: 0, signal: null, output: marker};
  assert.deepEqual(readTurnPhase(result, expected), evidence);
  assert.throws(() => readTurnPhase({...result, code: 1}, expected));
  assert.throws(() => readTurnPhase({...result, output: marker + marker}, expected));
  assert.throws(() => readTurnPhase(result, {...expected, phase: 'send'}));
  assert.throws(() => readTurnPhase(result, {...expected, mode: 'lost-text'}));
});
