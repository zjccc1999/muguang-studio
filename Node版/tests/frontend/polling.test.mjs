import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startVisibilityPolling } from '../../src/components/polling.ts';

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function fixture(hidden = false) {
  const previous = { document: globalThis.document, window: globalThis.window };
  const listeners = new Set();
  const timers = new Map();
  let now = 0;
  let id = 0;
  globalThis.document = {
    hidden,
    addEventListener: (_, listener) => listeners.add(listener),
    removeEventListener: (_, listener) => listeners.delete(listener)
  };
  globalThis.window = {
    setTimeout: (callback, delay) => { timers.set(++id, { callback, at: now + delay }); return id; },
    clearTimeout: (timer) => timers.delete(timer)
  };
  return {
    timers, listeners,
    async advance(ms) {
      now += ms;
      for (const [key, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(key); timer.callback(); }
      }
      await flush();
    },
    async hidden(value) {
      globalThis.document.hidden = value;
      for (const listener of listeners) listener();
      await flush();
    },
    restore() {
      if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
      if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
    }
  };
}

test('polls only after the prior asynchronous request settles', async () => {
  const env = fixture();
  let calls = 0;
  let finish;
  const stop = startVisibilityPolling(() => { calls++; return new Promise((resolve) => { finish = resolve; }); }, 10);
  try {
    await env.advance(10);
    assert.equal(calls, 1);
    await env.advance(1000);
    assert.equal(calls, 1);
    assert.equal(env.timers.size, 0);
    finish(); await flush();
    await env.advance(9); assert.equal(calls, 1);
    await env.advance(1); assert.equal(calls, 2);
    finish(); await flush();
  } finally { stop(); assert.equal(env.timers.size, 0); env.restore(); }
});

test('pauses hidden tabs and resumes immediately without overlapping an active flight', async () => {
  const env = fixture(true);
  let calls = 0;
  let finish;
  const stop = startVisibilityPolling(() => { calls++; return new Promise((resolve) => { finish = resolve; }); }, 10);
  try {
    await env.advance(100); assert.equal(calls, 0);
    await env.hidden(false); assert.equal(calls, 1);
    await env.hidden(true); await env.hidden(false); assert.equal(calls, 1);
    finish(); await flush();
    await env.hidden(true); assert.equal(env.timers.size, 0);
    await env.advance(100); assert.equal(calls, 1);
    await env.hidden(false); assert.equal(calls, 2);
    finish(); await flush();
  } finally { stop(); assert.equal(env.listeners.size, 0); env.restore(); }
});

test('dependency restarts wait for the shared request and abort the retired signal', async () => {
  const env = fixture();
  const flight = { current: null };
  let finish;
  let signal;
  let newCalls = 0;
  const stopOld = startVisibilityPolling((s) => { signal = s; return new Promise((resolve) => { finish = resolve; }); }, 10, { immediate: true }, flight);
  await flush();
  stopOld();
  assert.equal(signal.aborted, true);
  const stopNew = startVisibilityPolling(() => { newCalls++; }, 10, { immediate: true }, flight);
  try {
    await flush(); assert.equal(newCalls, 0);
    finish(); await flush(); assert.equal(newCalls, 1);
  } finally { stopNew(); env.restore(); }
});

test('rejections are observed and polling recovers without unhandled rejections', async () => {
  const env = fixture();
  const errors = [];
  let calls = 0;
  const stop = startVisibilityPolling(async () => { calls++; throw new Error('mock failure'); }, 10, { immediate: true, onError: (error) => errors.push(error.message) });
  try {
    await flush(); assert.deepEqual(errors, ['mock failure']);
    await env.advance(10); assert.equal(calls, 2);
  } finally { stop(); env.restore(); }
});
