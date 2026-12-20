import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { api, ApiError } from '../../src/api.ts';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('API supports Headers instances without replacing an explicit content type', async () => {
  let observed;
  globalThis.fetch = async (url, init) => { observed = { url, init }; return new Response('{"ok":true}', { status: 200 }); };
  assert.deepEqual(await api('/fixture', { method: 'POST', body: 'test', headers: new Headers({ 'content-type': 'text/plain', 'x-test': 'yes' }) }), { ok: true });
  assert.equal(observed.url, '/api/fixture');
  assert.equal(observed.init.credentials, 'include');
  assert.equal(observed.init.headers.get('content-type'), 'text/plain');
  assert.equal(observed.init.headers.get('x-test'), 'yes');
});

test('API preserves abort errors and reports actual connection failures', async () => {
  const controller = new AbortController(); controller.abort();
  const abort = new DOMException('cancelled', 'AbortError');
  globalThis.fetch = async () => { throw abort; };
  await assert.rejects(api('/fixture', { signal: controller.signal }), (error) => error === abort);
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  await assert.rejects(api('/fixture'), (error) => error instanceof ApiError && error.status === 0);
});

test('API retains backend HTTP error messages', async () => {
  globalThis.fetch = async () => new Response('{"error":"fixture denied"}', { status: 403 });
  await assert.rejects(api('/fixture'), (error) => error instanceof ApiError && error.status === 403 && error.message === 'fixture denied');
});
