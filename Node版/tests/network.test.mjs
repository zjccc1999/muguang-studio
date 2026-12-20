import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import express from 'express';
import { createNetworkController, initialLanEnabled, isLoopback, lanAddresses } from '../server/network.js';

test('network settings default to loopback and honor persisted preference', () => {
  assert.equal(initialLanEnabled('', '127.0.0.1'), false);
  assert.equal(initialLanEnabled('false', '0.0.0.0'), false);
  assert.equal(initialLanEnabled('true', '127.0.0.1'), true);
  assert.equal(initialLanEnabled('', '0.0.0.0'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('192.168.1.8'), false);
});
test('LAN URLs only contain active non-loopback IPv4 interfaces', () => {
  const urls = lanAddresses(8787, { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }], eth: [{ address: '192.168.1.8', family: 'IPv4', internal: false }, { address: '::1', family: 'IPv6', internal: false }] });
  assert.deepEqual(urls, ['http://192.168.1.8:8787']);
});
test('administrator network change can rebind without restarting application', { timeout: 10000 }, async (t) => {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const app = express();
  app.get('/health', (req, res) => res.json({ ok: true }));
  const network = createNetworkController({ app, port, initialEnabled: false });
  t.after(async () => {
    const server = network.currentServer();
    if (server?.listening) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  });
  await network.change(false);
  assert.equal(network.state().boundHost, '127.0.0.1');
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  await network.change(true);
  assert.equal(network.state().boundHost, '0.0.0.0');
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  await network.change(false);
  assert.equal(network.state().boundHost, '127.0.0.1');
});
