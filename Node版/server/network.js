// JavaScript ESM, server/network.js, Node.js 24+, runtime listener configuration.
import os from 'node:os';

export function isLoopback(address = '') {
  const ip = String(address).replace(/^::ffff:/, '');
  return ip === '::1' || /^127\./.test(ip);
}

export function lanAddresses(port, interfaces = os.networkInterfaces()) {
  const urls = new Set();
  for (const entries of Object.values(interfaces)) {
    for (const item of entries || []) {
      if (!item.internal && (item.family === 'IPv4' || item.family === 4)) urls.add(`http://${item.address}:${port}`);
    }
  }
  return [...urls];
}

export function initialLanEnabled(setting, envHost) {
  if (setting === 'true' || setting === 'false') return setting === 'true';
  return Boolean(envHost && !['127.0.0.1', 'localhost', '::1'].includes(envHost));
}

export function createNetworkController({ app, port, initialEnabled, onServer = () => {} }) {
  let server;
  let enabled = Boolean(initialEnabled);
  let boundHost = '';
  let changing = false;
  let chain = Promise.resolve();
  const state = () => ({ lanEnabled: enabled, boundHost, port: server?.address()?.port || port,
    localUrl: `http://127.0.0.1:${server?.address()?.port || port}`, lanUrls: lanAddresses(server?.address()?.port || port), changing });
  async function listen(host) {
    const { createServer } = await import('node:http');
    server = createServer(app);
    server.requestTimeout = 120000;
    server.headersTimeout = 15000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
    });
    boundHost = host;
    onServer(server);
  }
  function change(nextEnabled) {
    chain = chain.then(async () => {
      const next = Boolean(nextEnabled);
      const targetHost = next ? '0.0.0.0' : '127.0.0.1';
      if (server?.listening && boundHost === targetHost) { enabled = next; return state(); }
      changing = true;
      const oldHost = boundHost;
      const oldEnabled = enabled;
      enabled = next;
      try {
        if (server?.listening) {
          await new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
            server.closeIdleConnections();
          });
        }
        try { await listen(targetHost); }
        catch (error) {
          enabled = oldEnabled;
          if (oldHost) await listen(oldHost);
          throw error;
        }
        return state();
      } finally { changing = false; }
    });
    const current = chain;
    chain = chain.catch(() => {});
    return current;
  }
  return { state, change, currentServer: () => server, enabled: () => enabled };
}
