import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from '../dist/worker.js';
import { now, tryLock } from '../dist/state.js';
import { configure, interrupt, requestManualOpening, resume, stop } from '../dist/actions.js';
import { fixture, wireUsage, json, completed } from './helpers.mjs';

const sends = f => f.calls.filter(call => call.path === '/responses').length;
const events = f => f.store.read().status.events.map(entry => entry.text).join('\n');
async function until(check, timeout = 4000) {
  const end = performance.now() + timeout;
  while (!check()) {
    if (performance.now() > end) throw new Error('Timed out waiting for the manual opening worker');
    await delay(10);
  }
}
function fakeClock(t, value = Date.now()) {
  t.mock.method(Date, 'now', () => value);
  return seconds => { value += seconds * 1000; };
}
// The TUI reads these values from a snapshot; tests build the same intent.
const intent = f => {
  const state = f.store.read();
  return {
    generation: state.generation, configKey: state.configKey,
    workerId: state.status.workerId, accountId: f.auth.load().accountId,
  };
};
async function start(f) {
  const seen = f.calls.length;
  const worker = new Worker(f.store, f.api), running = worker.run({ signals: false });
  // busy is cleared only in the cycle's finally, so a recorded GET plus no
  // busy flag proves the startup usage query actually completed.
  await until(() => {
    const state = f.store.read();
    return !!state.status.workerId && !state.status.busy &&
      f.calls.slice(seen).some(call => call.path === '/usage');
  });
  return { worker, running };
}
async function finish(worker, running) { worker.shutdown(); await withTimeout(running, 'the shutdown'); }
// Gate waits must never turn a broken expectation into a hung test run.
const withTimeout = (promise, label, ms = 4000) => Promise.race([
  promise,
  delay(ms, undefined, { ref: false }).then(() => { throw new Error(`Timed out waiting for ${label}`); }),
]);
// Wakes the real worker after a simulated clock change without moving deadlines.
const wake = async f => { await f.store.updateRuntime(s => { s.status.heartbeat = now(); }); };

test('a manual opening on a paused account sends one command and confirms 30 seconds later', async t => {
  const advance = fakeClock(t);
  let sent = false;
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') { sent = true; response.end(completed); }
    else json(response, wireUsage({ idle: true, remaining: sent ? 17970 : 18000 }));
  });
  const { worker, running } = await start(f);
  try {
    assert.equal(f.store.read().enabled, false, 'manual opening works while automatic sending is paused');
    await requestManualOpening(f.store, f.auth, intent(f));
    await until(() => sends(f) === 1 && !f.store.read().status.busy);
    const hold = f.store.read().hold;
    assert.ok(hold, 'a manual command leaves a pending hold for confirmation');
    assert.equal(hold.task.manual, true);
    assert.deepEqual(hold.task.targets, ['primary'], 'only the intended five-hour window is targeted');
    assert.equal(f.store.read().status.manualOpen, undefined, 'the queued request is cleared with the reservation');
    assert.match(events(f), /Executing manual opening command/);
    assert.match(events(f), /Opening command completed; checking in 30 seconds/);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
    advance(29);
    await wake(f);
    await delay(50);
    assert.equal(sends(f), 1, 'the confirmation waits the full 30 seconds');
    advance(1);
    await wake(f);
    await until(() => f.store.read().hold === null);
    assert.equal(sends(f), 1, 'a manual command never sends a second time');
    assert.match(events(f), /Window opening confirmed/);
  } finally { await finish(worker, running); }
});

test('a manual opening works outside permitted automatic hours without changing the enable flag', async t => {
  fakeClock(t, Date.UTC(2030, 0, 1, 2, 0, 0)); // 02:00 UTC, outside 04:30-19:30
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') response.end(completed);
    else json(response, wireUsage());
  });
  await f.store.update(s => { s.settings.timezone = 'UTC'; s.settings.start = '04:30'; s.settings.end = '19:30'; });
  await resume(f.store, f.auth);
  const { worker, running } = await start(f);
  try {
    await requestManualOpening(f.store, f.auth, intent(f));
    await until(() => sends(f) === 1 && !f.store.read().status.busy);
    assert.equal(sends(f), 1);
    assert.equal(f.store.read().enabled, true, 'manual opening does not change the automatic enable flag');
  } finally { await finish(worker, running); }
});

for (const [label, body, reason] of [
  ['an active five-hour window', () => wireUsage({ idle: false, remaining: 9000 }), /No clearly unopened window found/],
  ['partial five-hour usage inside the idle tolerance', () => wireUsage({ idle: true, used: 5, remaining: 17997 }), /No clearly unopened window found/],
  ['an unsupported usage structure', () => {
    const sample = wireUsage();
    sample.rate_limit.primary_window.limit_window_seconds = 3600;
    return sample;
  }, /Unsupported main five-hour\/weekly usage structure/],
  ['an exhausted weekly allowance', () => wireUsage({ weekly: 100 }), /Weekly allowance exhausted/],
]) test(`a manual opening does not send for ${label}`, async t => {
  const f = await fixture(t, (_call, response) => json(response, body()));
  const { worker, running } = await start(f);
  try {
    await requestManualOpening(f.store, f.auth, intent(f));
    await until(() => !f.store.read().status.manualOpen && !f.store.read().status.busy);
    assert.equal(sends(f), 0);
    assert.equal(f.store.read().hold, null);
    assert.match(events(f), /Manual opening skipped/);
    assert.match(events(f), reason);
  } finally { await finish(worker, running); }
});

test('an expired manual request is dropped without a query or a command', async t => {
  const f = await fixture(t, (_call, response) => json(response, wireUsage()));
  const { worker, running } = await start(f);
  try {
    const queued = intent(f);
    await f.store.updateRuntime(s => {
      s.status.manualOpen = { id: 'expired-request', ...queued, expiresAt: now() - 1 };
    });
    await until(() => !f.store.read().status.manualOpen);
    assert.equal(sends(f), 0);
    assert.equal(f.calls.length, 1, 'an expired request never starts a usage query');
    assert.match(events(f), /Manual opening expired; nothing sent/);
  } finally { await finish(worker, running); }
});

test('expiry during credential preparation reports expiration, not a stopped backend', async t => {
  const advance = fakeClock(t);
  const f = await fixture(t, (_call, response) => json(response, wireUsage()));
  const { worker, running } = await start(f);
  try {
    const usable = f.auth.usable.bind(f.auth);
    t.mock.method(f.auth, 'usable', async (...args) => {
      const credential = await usable(...args);
      advance(30);
      return credential;
    });
    const calls = f.calls.length;
    await requestManualOpening(f.store, f.auth, intent(f));
    await until(() => !f.store.read().status.manualOpen && !f.store.read().status.busy);
    assert.equal(f.calls.length, calls, 'the expired request performs neither GET nor POST');
    assert.match(events(f), /Manual opening expired; nothing sent/);
    assert.doesNotMatch(events(f), /Account operation stopped/);
  } finally { await finish(worker, running); }
});

for (const [label, mutate] of [
  ['pausing', store => interrupt(store)],
  ['changing settings', async store => configure(store, { ...store.read().settings, model: 'changed-model' })],
  ['invalidating the credential', async (_store, f) => f.auth.save({ ...f.auth.load(), needsLogin: true })],
]) test(`a manual request queued before ${label} never sends`, async t => {
  let gate = null;
  const f = await fixture(t, async (call, response) => {
    if (call.path === '/responses') { response.end(completed); return; }
    if (gate) { const held = gate; gate = null; held.entered(); await held.blocked; }
    try { json(response, wireUsage()); } catch { /* the stopped client aborted */ }
  });
  const { worker, running } = await start(f);
  let entered, releaseGate;
  try {
    const enteredP = new Promise(resolve => { entered = resolve; });
    const blocked = new Promise(resolve => { releaseGate = resolve; });
    gate = { entered, blocked };
    await requestManualOpening(f.store, f.auth, intent(f));
    await withTimeout(enteredP, 'the queued manual usage query');
    await mutate(f.store, f);
    releaseGate();
    await until(() => !f.store.read().status.busy);
    assert.equal(sends(f), 0);
    assert.equal(f.store.read().status.manualOpen, undefined);
  } finally { releaseGate?.(); await finish(worker, running); }
});

test('stopping the backend after a manual request cancels it without sending', async t => {
  let gate = null;
  const f = await fixture(t, async (call, response) => {
    if (call.path === '/responses') { response.end(completed); return; }
    if (gate) { const held = gate; gate = null; held.entered(); await held.blocked; }
    try { json(response, wireUsage()); } catch { /* the stopped client aborted */ }
  });
  const { worker, running } = await start(f);
  let releaseGate;
  try {
    let entered;
    const enteredP = new Promise(resolve => { entered = resolve; });
    const blocked = new Promise(resolve => { releaseGate = resolve; });
    gate = { entered, blocked };
    await requestManualOpening(f.store, f.auth, intent(f));
    await withTimeout(enteredP, 'the queued manual usage query');
    await stop(f.store);
    releaseGate();
    await withTimeout(running, 'the stopped backend');
    const state = f.store.read();
    assert.equal(sends(f), 0);
    assert.equal(state.stop, true);
    assert.equal(state.status.manualOpen, undefined);
    assert.equal(state.status.workerId, undefined, 'a stopped worker publishes no identity');
  } finally { releaseGate?.(); await finish(worker, running).catch(() => {}); }
});

test('with automation enabled an ambiguous manual command never retries, even across restart', async t => {
  const advance = fakeClock(t);
  let idle = false;
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') response.end('data: {"type":"response.created"}\n\n');
    else json(response, wireUsage({ idle }));
  });
  await resume(f.store, f.auth);
  const { worker, running } = await start(f);
  try {
    idle = true;
    await requestManualOpening(f.store, f.auth, intent(f));
    await until(() => sends(f) === 1 && !f.store.read().status.busy);
    assert.ok(f.store.read().hold, 'an ambiguous command stays pending');
    advance(30);
    await wake(f);
    await until(() => f.store.read().hold?.task?.confirmAt == null && !f.store.read().status.busy);
    assert.equal(sends(f), 1, 'an unconfirmed manual command is not resent');
    assert.match(events(f), /Manual opening not confirmed; no automatic retry/);
  } finally { await finish(worker, running); }
  const reopened = await start(f);
  try {
    assert.equal(sends(f), 1, 'a restart does not resend the manual command');
    assert.equal(f.store.read().enabled, true, 'automation remains enabled while the manual hold blocks sending');
    const before = f.calls.length;
    advance(1800);
    await wake(f);
    await until(() => f.calls.length > before && !f.store.read().status.busy);
    assert.equal(sends(f), 1, 'regular polls never turn the manual command into a retry');
    assert.equal(f.store.read().hold.task.manual, true);
  } finally { await finish(reopened.worker, reopened.running); }
});

test('a manual request inside the automatic reset grace is skipped and the plan is retained', async t => {
  const advance = fakeClock(t);
  let idle = false;
  const f = await fixture(t, (_call, response) => json(response, idle
    ? wireUsage({ idle: true, remaining: 18000 })
    : wireUsage({ idle: false, remaining: 600, used: 40 })));
  await resume(f.store, f.auth);
  const { worker, running } = await start(f);
  try {
    const started = now(), reset = started + 600, plan = f.store.read().status.nextRefresh;
    assert.equal(plan, reset + 30, 'the automatic reset+30 check is planned');
    advance(605); // reset + 5: inside the 30-second grace window
    idle = true; // a fresh sample that would otherwise look eligible
    await requestManualOpening(f.store, f.auth, intent(f));
    await until(() => !f.store.read().status.manualOpen && !f.store.read().status.busy);
    assert.equal(sends(f), 0, 'the reset grace is honored before the manual one-shot');
    assert.equal(f.store.read().status.nextRefresh, plan, 'the automatic reset grace is retained');
    assert.match(events(f), /Manual opening skipped/);
  } finally { await finish(worker, running); }
});

test('a queued manual request is an exclusive slot while its usage query is in flight', async t => {
  let gate = null;
  const f = await fixture(t, async (call, response) => {
    if (call.path === '/responses') { response.end(completed); return; }
    if (gate) { const held = gate; gate = null; held.entered(); await held.blocked; }
    try { json(response, wireUsage()); } catch { /* aborted client */ }
  });
  const { worker, running } = await start(f);
  let entered, releaseGate;
  try {
    const enteredP = new Promise(resolve => { entered = resolve; });
    const blocked = new Promise(resolve => { releaseGate = resolve; });
    gate = { entered, blocked };
    await requestManualOpening(f.store, f.auth, intent(f));
    await withTimeout(enteredP, 'the queued manual usage query');
    await assert.rejects(requestManualOpening(f.store, f.auth, intent(f)), /已有手动开窗请求/);
    releaseGate();
    await until(() => sends(f) === 1 && !f.store.read().status.busy);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
    assert.equal(f.store.read().status.manualOpen, undefined);
  } finally { releaseGate?.(); await finish(worker, running); }
});

test('a pending opening outcome refuses a new manual request', async t => {
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') response.end(completed);
    else json(response, wireUsage());
  });
  await resume(f.store, f.auth);
  const { worker, running } = await start(f);
  try {
    await until(() => sends(f) === 1 && !f.store.read().status.busy);
    assert.ok(f.store.read().hold, 'the automatic command is pending confirmation');
    await assert.rejects(requestManualOpening(f.store, f.auth, intent(f)), /已有开窗待确认/);
    assert.equal(sends(f), 1);
  } finally { await finish(worker, running); }
});

test('an accepted manual intent wins over a simultaneous automatic decision', async t => {
  let gate = null;
  const f = await fixture(t, async (call, response) => {
    if (call.path === '/responses') { response.end(completed); return; }
    if (gate) { const held = gate; gate = null; held.entered(); await held.blocked; }
    json(response, wireUsage());
  });
  await resume(f.store, f.auth);
  let entered, releaseGate;
  const enteredP = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { releaseGate = resolve; });
  gate = { entered, blocked };
  const worker = new Worker(f.store, f.api), running = worker.run({ signals: false });
  try {
    await withTimeout(enteredP, 'the automatic deciding usage query');
    await requestManualOpening(f.store, f.auth, intent(f));
    releaseGate();
    await until(() => sends(f) === 1 && !f.store.read().status.busy);
    const hold = f.store.read().hold;
    assert.equal(hold.task.manual, true, 'the accepted manual intent owns the single command');
    assert.equal(f.store.read().status.manualOpen, undefined);
    assert.equal(sends(f), 1);
  } finally { releaseGate?.(); await finish(worker, running); }
});

test('without a running backend manual opening is refused, and read-only checks leave a queued request alone', async t => {
  const f = await fixture(t, (_call, response) => json(response, wireUsage()));
  const base = f.store.read();
  const offline = { generation: base.generation, configKey: base.configKey, workerId: 'not-running', accountId: 'test-account' };
  await assert.rejects(requestManualOpening(f.store, f.auth, offline), /后台未运行/);
  const legacyLock = tryLock(join(f.store.home, 'worker.lock'));
  assert.ok(legacyLock);
  try { await assert.rejects(requestManualOpening(f.store, f.auth, offline), /尚未就绪或不支持/); }
  finally { legacyLock(); }
  const queued = {
    id: 'queued-request', workerId: 'stale-worker', accountId: 'test-account',
    generation: base.generation, configKey: base.configKey, expiresAt: now() + 30,
  };
  await f.store.updateRuntime(s => { s.status.manualOpen = queued; });
  await new Worker(f.store, f.api).cycle(true);
  assert.equal(sends(f), 0);
  assert(f.calls.every(call => call.method === 'GET'));
  assert.deepEqual(f.store.read().status.manualOpen, queued, 'a read-only check never consumes the queued request');
});
