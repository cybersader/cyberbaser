// One render at a time across the whole server. Memory is the binding limit
// when several sites share one node process, so every renderer launch (boot
// catch-up builds, previews and checks included) waits its turn here. A site
// waiting for its turn keeps serving its last good output.
//
// All sites run in one node process, so an in-process first-come queue is the
// whole mechanism. Renders are never nested, so the queue cannot deadlock.
let tail = Promise.resolve();
let active = 0;
let waiting = 0;

/** Run `task` once no other render on this server is running. */
export async function withRenderLease(task, { onWait } = {}) {
  const previous = tail;
  let release;
  tail = new Promise((resolve) => { release = resolve; });
  if (active > 0 || waiting > 0) onWait?.();
  waiting += 1;
  try {
    await previous;
  } finally { waiting -= 1; }
  active += 1;
  try { return await task(); }
  finally { active -= 1; release(); }
}

/** For status displays and tests: renders running and waiting now. */
export function renderLeaseState() { return Object.freeze({ active, waiting }); }
