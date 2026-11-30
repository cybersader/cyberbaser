import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { exactKeys, isToken, PROOF_PATH, token, verifySetupProof } from '../../apps/owner-alpha/src/setup-management.js';
import { ADD_COMPUTER, bridgeStream, githubConnect, socketBridge } from './setup-browser.js';
import { inviteOwnerAction } from './setup-invite.js';
import { setupProviders, setupRecord } from './setup-transport.js';
import { addComputerAction, isFresh } from './setup-pair-computer.js';
import { removeTree } from '../../apps/owner-alpha/src/safe-remove.js';

const seconds = (n) => n * 1000;

async function prove(session, record, browserStream = null) {
  const nonce = token();
  const stream = browserStream ?? session.openService('setup');
  let timer;
  try {
    const proof = await new Promise((resolve, reject) => {
      let bytes = Buffer.alloc(0);
      const failure = () => finish(new Error('wrong-instance'));
      function finish(error, proof) {
        stream.output.off('data', collect);
        stream.output.off('error', failure);
        stream.output.off('end', failure);
        if (error) reject(error); else resolve(proof);
      }
      function collect(chunk) {
        if (bytes.length + chunk.length > 4096) return failure();
        bytes = Buffer.concat([bytes, chunk]);
        const split = bytes.indexOf('\r\n\r\n');
        if (split < 0) return;
        const header = bytes.subarray(0, split).toString('ascii');
        const lengths = [...header.matchAll(/\r\nContent-Length: (\d+)\b/gi)];
        if (!header.startsWith('HTTP/1.1 200 OK\r\n') || lengths.length !== 1 || /\r\nTransfer-Encoding:/i.test(header)) return failure();
        const length = Number(lengths[0][1]);
        if (length < 64 || length > 2048) return failure();
        const end = split + 4 + length;
        if (bytes.length < end) return;
        if (bytes.length !== end) return failure();
        stream.output.pause();
        try { finish(null, verifySetupProof(JSON.parse(bytes.subarray(split + 4).toString('utf8')), record, nonce)); }
        catch { failure(); }
      }
      timer = setTimeout(failure, seconds(6)).unref();
      stream.output.on('data', collect);
      stream.output.once('end', failure);
      stream.output.once('error', failure);
      stream.input.write(`GET ${PROOF_PATH}?${nonce} HTTP/1.1\r\nHost: 127.0.0.1:${record.port}\r\nConnection: ${browserStream ? 'keep-alive' : 'close'}\r\n\r\n`);
    });
    return proof;
  } finally { clearTimeout(timer); if (!browserStream) stream.close(); }
}

// The trusted installer's Add server screen verifies the imported pins without
// minting invitations, installing anything on the server, or opening HTTP.
export async function verifyServerRecord(value, { runtime, providers = setupProviders(), signal = AbortSignal.timeout(180_000), onCheck = () => {} }) {
  const record = setupRecord(value);
  const directory = await mkdtemp(path.join(runtime, 'v-'));
  let session;
  try {
    session = await providers[record.transport.provider].connect(record, { directory, signal, onCheck });
    const proof = await prove(session, record);
    if (signal.aborted || proof.mode !== 'normal-ready') throw new Error('server-not-ready');
  } finally {
    try { await session?.close(); }
    finally { await removeTree(directory); }
  }
  return record;
}

// One explicit owner action = one attempt. A reconnect is a new action;
// nothing here reconnects, falls back, or silently refreshes an invitation.
export async function startServerSetup(value, { runtime, providers = setupProviders(), browser: launchBrowser,
  onCheck = () => {}, onState = () => {}, signal, clock = Date.now, intervalMs = seconds(4),
  leaseMs = seconds(60 * 90), handoverMs = seconds(180), github = githubConnect, desktop }) {
  const record = setupRecord(value);
  const directory = await mkdtemp(path.join(runtime, 's-'));
  const cancel = new AbortController(), actionScope = new AbortController();
  let session, browser, invitation, stopAccepting = [], closing, setupGeneration, gate = false;
  let tickTimer, leaseTimer, connectTimer, resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const close = (reason = 'disconnected') => closing ??= (async () => {
    gate = false;
    actionScope.abort();
    clearTimeout(tickTimer); clearTimeout(leaseTimer); clearTimeout(connectTimer);
    signal?.removeEventListener('abort', abort);
    try {
      await browser?.close().catch(() => {});
      await Promise.allSettled(stopAccepting.map((stop) => stop()));
      if (invitation && session) await session.admin({ ...invitation, action: 'revoke-setup' }).catch(() => {});
    } finally {
      cancel.abort();
      try { await session?.close(); }
      finally { try { await removeTree(directory); } finally { resolveDone(reason); } }
    }
  })();
  const abort = () => { if (gate) void close('cancelled').catch(() => {}); else cancel.abort(); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    onState('connecting');
    connectTimer = setTimeout(() => cancel.abort(), seconds(180)).unref();
    session = await providers[record.transport.provider].connect(record, { directory, signal: cancel.signal,
      onCheck: (url) => { onState('waiting-for-check'); onCheck(url); } });
    onState('verifying');
    const proof = await prove(session, record);
    setupGeneration = proof.generation;
    const mode = proof.mode;
    const normal = mode === 'normal-ready';
    if (normal && record.version === 1) { await close('complete'); return { done, close, mode, focus() {} }; }
    if (!normal && mode !== 'setup') throw new Error('setup-switching');
    const request = (action) => ({ v: 1, action, id: record.id, port: record.port, generation: setupGeneration, requestId: token() });
    const current = async (stream) => {
      const peer = await prove(session, record, stream);
      if (peer.generation !== setupGeneration || (normal && peer.mode !== 'normal-ready')) throw new Error('wrong-instance');
      return peer;
    };
    const addComputer = normal && desktop ? addComputerAction({ record, session, request, checkCurrent: current,
      signal: actionScope.signal, clock, desktop }) : () => {};
    // Sites: the administrator's Invite owner, for an added site on this server.
    const invite = normal && desktop?.showInvitation ? inviteOwnerAction({ session, request, checkCurrent: current,
      signal: actionScope.signal, clock, desktop }) : () => {};
    const onAction = (line) => (line === ADD_COMPUTER ? addComputer(line) : invite(line));
    stopAccepting.push(await socketBridge(directory, 'browser.sock', (socket) => {
      if (!gate) return socket.destroy();
      const stream = session.openService('setup');
      socket.once('close', stream.close);
      const pending = [];
      let bytes = 0;
      const hold = (chunk) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) { socket.destroy(); return; }
        pending.push(chunk);
      };
      socket.on('data', hold);
      // Prove this exact connection before writing even its first browser
      // byte. A legitimate restart may put a new generation at the same path.
      void current(stream).then(() => {
        if (!gate || socket.destroyed) { socket.destroy(); stream.close(); return; }
        socket.off('data', hold);
        for (const chunk of pending) stream.input.write(chunk);
        bridgeStream(socket, stream);
      }).catch(() => {
        stream.close();
        if (!socket.destroyed && gate) void close('dropped').catch(() => {});
        socket.destroy();
      });
    }));
    // The console needs GitHub too: Connect repository for an added site runs
    // GitHub's own app pages. Same three-host allowlist as first setup.
    stopAccepting.push(await socketBridge(directory, 'github.sock', github));
    browser = await launchBrowser({ directory, port: record.port, mode, onAction: (payload) => {
      if (!gate) return;
      return onAction(payload);
    } }); // blank until the admin reply passes validation
    if (cancel.signal.aborted) throw new Error('cancelled');
    onState(normal ? 'opening-console' : 'starting-setup');
    const envelope = request(normal ? 'issue-signin' : 'issue-setup');
    if (!normal) invitation = envelope;
    const reply = await session.admin(envelope);
    if (!exactKeys(reply, 'ok,requestId,token,expiresAt') || reply.ok !== true || reply.requestId !== envelope.requestId
      || !isToken(reply.token) || !isFresh(reply.expiresAt, clock(), seconds(normal ? 60 : 3600))) {
      throw new Error(normal ? 'signin-unavailable' : 'invitation-unavailable');
    }
    if (cancel.signal.aborted) throw new Error('cancelled');
    gate = true;
    await browser.open(reply.token);
    clearTimeout(connectTimer);
    onState(normal ? 'console-open' : 'working');
    session.closed.then(() => { void close('dropped').catch(() => {}); });
    browser.closed.then(() => { void close('browser-closed').catch(() => {}); });
    leaseTimer = setTimeout(() => { void close('expired').catch(() => {}); }, leaseMs).unref();
    let switchingAt = null;
    const tick = async () => {
      try {
        if (closing) return;
        const current = await prove(session, record);
        if (closing) return;
        if (current.generation !== setupGeneration) return await close('wrong-instance');
        if (normal && current.mode !== 'normal-ready') return await close('wrong-instance');
        if (!normal && current.mode === 'normal-ready') return await close('complete');
        if (current.mode === 'switching') {
          if (switchingAt === null) { switchingAt = clock(); onState('switching'); }
          if (clock() - switchingAt > handoverMs) return await close('handover-timeout');
        } else if (switchingAt !== null) return await close('wrong-instance');
        tickTimer = setTimeout(() => { void tick(); }, intervalMs).unref();
      } catch { await close('dropped').catch(() => {}); }
    };
    tickTimer = setTimeout(() => { void tick(); }, intervalMs).unref();
    return { done, close, mode, focus: () => browser.focus?.() };
  } catch (error) {
    await close(signal?.aborted ? 'cancelled' : 'failed').catch(() => {});
    throw error;
  }
}
