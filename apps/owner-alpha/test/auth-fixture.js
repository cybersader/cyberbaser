import net from 'node:net';
import path from 'node:path';
import { readdir, rmdir, unlink } from 'node:fs/promises';
import { createAuthSocket } from '../src/publisher/auth-socket.js';
import { authPublisher } from '../src/auth/publisher.js';
import { startAuthService } from '../src/auth/server.js';
import { createPasskeyStore } from '../src/auth/better-auth-passkey.js';
import { clean, key, origin, token } from './enrollment-fixture.js';

export async function connectPublisher(f) {
  const address = path.join(f.root, 'publisher.sock');
  const server = net.createServer(createAuthSocket({ ring: f.ring, authUid: 1001, peerUid: () => 1001 }));
  await new Promise((resolve, reject) => server.once('error', reject).listen(address, resolve));
  clean.push(() => close(server, address));
  return authPublisher(address);
}
async function close(server, address) {
  await new Promise((resolve) => server.close(resolve));
  await unlink(address).catch((e) => { if (e.code !== 'ENOENT') throw e; });
}

// Use an actual Unix HTTP listener with an explicit Host and cookie jar.
export async function service(f, options = {}) {
  const socket = path.join(f.root, options.store ? 'console.sock' : 'ingress.sock');
  const publisher = options.publisher ?? await connectPublisher(f);
  const server = await startAuthService({ enabled: true, policy: f.policy, socket, now: () => f.clock.at, publisher, ...options });
  clean.push(() => close(server, socket));
  return authBrowser(socket, publisher);
}

export function authBrowser(socket, publisher) {
  const jar = new Map();
  const csrf = {};
  async function request(route, { method = 'GET', data, headers = {}, noCookies = false } = {}) {
    const h = new Headers({ host: new URL(origin).host });
    if (!noCookies && jar.size) h.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (method === 'POST') {
      h.set('origin', origin);
      h.set('content-type', 'application/json');
      if (csrf[route]) h.set('x-csrf-token', csrf[route]);
    }
    for (const [k, v] of Object.entries(headers)) if (v == null) h.delete(k); else h.set(k, v);
    const res = await fetch('http://auth.example.test/' + route, { unix: socket, headers: h, redirect: 'manual', method,
      body: data === undefined ? undefined : JSON.stringify(data) });
    const text = await res.text();
    for (const c of res.headers.getSetCookie()) {
      const [k, value] = c.split(';')[0].split('=');
      if (value) jar.set(k, value); else jar.delete(k);
    }
    if (text.startsWith('<!doctype')) for (const [, key, value] of text.matchAll(/data-([a-z]+)="([\w-]{43})"/gu)) csrf[key] = value;
    return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) };
  }
  const post = (route, data = {}, headers) => request(route, { method: 'POST', data, headers });
  async function begin(ref) {
    await request('');
    const review = await post('review', ref);
    if (review.status !== 200) return review;
    await request('review');
    return post('start');
  }
  return { socket, publisher, request, post, begin, jar, csrf };
}

export async function openStore(f, publisher) {
  const readKey = await key(9);
  const directory = path.join(f.root, 'accounts');
  const options = { policy: f.policy, publisher, directory, now: () => f.clock.at, secret: token(16),
    authEpoch: token(17), authPrivateKey: readKey.cryptoKey, authPublicKey: readKey.hex };
  let store = await createPasskeyStore(options);
  clean.push(async () => {
    store.close();
    for (const file of await readdir(directory)) await unlink(path.join(directory, file));
    await rmdir(directory);
  });
  async function restart() {
    store.close();
    store = await createPasskeyStore({ ...options, authEpoch: token(18) });
    return store;
  }
  return { store, directory, restart };
}
