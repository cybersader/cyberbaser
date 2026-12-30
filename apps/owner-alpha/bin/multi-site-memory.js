#!/usr/bin/env bun
// Memory on a server that hosts several sites in one node process: the
// process alone, then two idle synthetic sites (owner app, HTTP listener,
// device registry and Iroh endpoint each), then one synthetic render while
// both sites stay up. Synthetic fixtures only; the real Cyberchief design and
// vault are measured separately, later. Prints one JSON line, in MiB.
//
//   bun apps/owner-alpha/bin/multi-site-memory.js [--notes <n>]
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { openDeviceStore } from '../src/core/device-store.js';
import { createPairingManager } from '../src/core/pairing.js';
import { bindIrohNode, loadNodeSecret, PAIR_ALPN } from '../src/iroh-carrier.js';
import { withRenderLease } from '../src/render-lease.js';
import { removeTree } from '../src/safe-remove.js';
import { createOwnerAlphaHandler } from '../src/server.js';

const mib = (kib) => Math.round((kib / 1024) * 10) / 10;
async function status(pid = 'self') {
  const text = await readFile(`/proc/${pid}/status`, 'utf8');
  const field = (name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'mu').exec(text)?.[1] ?? 0);
  return { rss: field('VmRSS'), peak: field('VmHWM') };
}
const settle = async () => { Bun.gc(true); await Bun.sleep(300); Bun.gc(true); };

const notesIndex = process.argv.indexOf('--notes');
const notes = notesIndex > 0 ? Number(process.argv[notesIndex + 1]) : 2000;
if (!Number.isSafeInteger(notes) || notes < 1 || notes > 50_000) throw new Error('--notes must be 1 to 50000');

const example = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
const root = await mkdtemp(path.join(os.tmpdir(), 'cb-multi-site-memory-'));
const servers = [];
const endpoints = [];
try {
  await settle();
  const base = await status();
  for (const slug of ['alpha', 'beta']) {
    const iroh = path.join(root, slug, 'iroh');
    await mkdir(path.join(iroh, 'devices'), { recursive: true, mode: 0o700 });
    const workspaceRoot = `.workspace/sites/${slug}/owner-alpha`;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 404 }) });
    const config = validateOwnerAlphaConfig({ ...example, listen: { host: '127.0.0.1', port: server.port },
      workspace: { root: workspaceRoot, store: `${workspaceRoot}/store`, site: `${workspaceRoot}/site`, cache: `${workspaceRoot}/cache` } });
    const store = await openDeviceStore({ directory: path.join(iroh, 'devices'), parentDirectory: iroh, ownerId: config.owner.identity });
    const pairing = createPairingManager({ ownerId: config.owner.identity, store });
    const handler = createOwnerAlphaHandler({ config, saveEdit: async () => {}, lookupJob: async () => null, devices: { store, pairing } });
    server.reload({ fetch: handler });
    servers.push(server);
    try {
      const secretKey = await loadNodeSecret(iroh);
      const binding = await bindIrohNode({ secretKey, config: { relay: 'none', reach: 'direct' }, alpns: [PAIR_ALPN] });
      endpoints.push(binding.endpoint ?? binding);
    } catch { endpoints.push(null); }
  }
  await settle();
  const idle = await status();
  // One synthetic render while both sites stay up: a child that renders
  // `notes` small Markdown notes to HTML, the shape of a site build.
  const out = path.join(root, 'render');
  await mkdir(out, { mode: 0o700 });
  const script = `const fs=require('node:fs');const out=process.argv[1];const n=Number(process.argv[2]);
const pages=[];for(let i=0;i<n;i++){const body='# Note '+i+'\\n\\n'+('Synthetic paragraph with [[link '+(i+1)+']] text. ').repeat(40);
pages.push({i,html:'<h1>Note '+i+'</h1><p>'+body.replace(/\\[\\[([^\\]]+)\\]\\]/g,'<a href="$1">$1</a>')+'</p>'});}
const index=pages.map(p=>({i:p.i,words:p.html.split(' ').length}));
for(const p of pages)fs.writeFileSync(out+'/'+p.i+'.html',p.html);fs.writeFileSync(out+'/index.json',JSON.stringify(index));`;
  const render = await withRenderLease(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, out, String(notes)], { stdio: 'ignore' });
    let peak = 0;
    const poll = setInterval(async () => {
      try { peak = Math.max(peak, (await status(child.pid)).rss); } catch { /* exited */ }
    }, 20);
    child.once('error', reject);
    child.once('close', async (code) => { clearInterval(poll); code === 0 ? resolve(peak) : reject(new Error(`render exited ${code}`)); });
  }));
  const during = await status();
  process.stdout.write(`${JSON.stringify({
    notes, irohEndpoints: endpoints.filter(Boolean).length,
    processAloneMiB: mib(base.rss), twoSitesIdleMiB: mib(idle.rss), perIdleSiteMiB: mib((idle.rss - base.rss) / 2),
    renderChildPeakMiB: mib(render), nodeAfterRenderMiB: mib(during.rss),
    twoIdlePlusOneRenderMiB: mib(during.rss + render),
  })}\n`);
} finally {
  for (const server of servers) server.stop(true);
  for (const endpoint of endpoints) await endpoint?.close?.().catch?.(() => {});
  await removeTree(root);
}
process.exit(0);
