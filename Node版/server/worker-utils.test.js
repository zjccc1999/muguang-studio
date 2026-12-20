import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canStartTask,
  canApplyTaskPatch,
  isTaskTimedOut,
  nextTransientFailure,
  pollStateChanged,
  transientFailureMessage
} from './worker-utils.js';

test('demo work shares one global slot across channels and image/video queues', () => {
  assert.equal(canStartTask({ provider: 'demo', activeDemo: 0 }), true);
  assert.equal(canStartTask({ provider: 'demo', activeDemo: 1, activeChannel: 0, channelLimit: 8 }), false);
});

test('real channel work respects its own concurrency limit', () => {
  assert.equal(canStartTask({ provider: 'seedance', activeChannel: 1, channelLimit: 2 }), true);
  assert.equal(canStartTask({ provider: 'seedance', activeChannel: 2, channelLimit: 2 }), false);
});

test('timeout starts from startedAt and ignores queued work without a start time', () => {
  const now = Date.parse('2026-12-20T12:00:10.000Z');
  assert.equal(isTaskTimedOut('2026-12-20T12:00:00.000Z', 10, now), true);
  assert.equal(isTaskTimedOut('2026-12-20T12:00:00.000Z', 11, now), false);
  assert.equal(isTaskTimedOut(null, 1, now), false);
});

test('transient error state keeps both retry count and readable message', () => {
  const first = nextTransientFailure(undefined, 'temporary 503');
  const second = nextTransientFailure(first, 'temporary 504');
  assert.deepEqual(second, { count: 2, message: 'temporary 504' });
  assert.equal(transientFailureMessage(second, 2), 'temporary 504');
});

test('unchanged poll state does not need a database write', () => {
  const current = { status: 'processing', progress: 42, stage: '模型生成中' };
  assert.equal(pollStateChanged(current, { ...current }), false);
  assert.equal(pollStateChanged(current, { ...current, progress: 43 }), true);
});

test('canceled tasks cannot be changed to success or failure by a late finalize', () => {
  assert.equal(canApplyTaskPatch('canceled', 'succeeded'), false);
  assert.equal(canApplyTaskPatch('canceled', 'failed'), false);
  assert.equal(canApplyTaskPatch('canceled', 'canceled'), true);
});
