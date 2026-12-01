import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from '../dist/worker.js';
import { Store, now } from '../dist/state.js';
import { resume } from '../dist/actions.js';
import { fixture, json, completed } from './helpers.mjs';

const FIVE_HOURS = 18000, WEEK = 604800;
// Synthetic samples keep reset_at/reset_after_seconds self-consistent with the
// observation time, so every response is a valid server observation.
function window(duration, { used = 0, remaining = duration, resetAt } = {}) {
  const at = now(), left = resetAt === undefined ? remaining : resetAt - at;
  return { used_percent: used, reset_at: at + left, reset_after_seconds: left, limit_window_seconds: duration };
}
const wire = ({ primary = {}, weekly = {}, allowed = true, limited = false } = {}) => ({
  rate_limit: {
    allowed, limit_reached: limited,
    primary_window: window(FIVE_HOURS, { remaining: FIVE_HOURS, ...primary }),
    secondary_window: window(WEEK, { remaining: WEEK, ...weekly }),
  },
});
function fakeClock(t, value = Date.now()) {
  t.mock.method(Date, 'now', () => value);
  return seconds => { value += seconds * 1000; };
}
const sends = f => f.calls.filter(call => call.path === '/responses').length;
// Tokens issue with a one-hour lifetime; long simulated gaps re-save them.
const keepToken = f => f.auth.save({ ...f.auth.load(), expiresAt: now() + 3600 });
const weeklyCheck = f => f.store.read().status.nextWeeklyRefresh ?? null;
async function until(check) {
  const deadline = performance.now() + 4000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error('Timed out waiting for the weekly check');
    await delay(10);
  }
}

for (const [label, weekly, limited] of [
  ['an exhausted weekly window', { used: 100, remaining: 1700 }, false],
  ['a rate-limited account', { used: 60, remaining: 1700 }, true],
]) test(`a weekly reset inside the poll horizon gets its own reset+30 check: ${label}`, async t => {
  fakeClock(t);
  const f = await fixture(t, (_call, response) => json(response, wire({ primary: { used: 40, remaining: 6000 }, weekly, limited })));
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api), reset = now() + 1700;
  await worker.cycle();
  assert.equal(weeklyCheck(f), reset + 30);
  assert.equal(f.store.read().status.nextRefresh, null);
  assert.equal(sends(f), 0);
});

test('a due five-hour check keeps the independent future weekly check, and that check still opens the week', async t => {
  const advance = fakeClock(t);
  const start = now(), primaryReset = start + 600, weeklyReset = start + 1700;
  const f = await fixture(t, (_call, response) => {
    if (now() < primaryReset + 30) return json(response, wire({ primary: { used: 40, remaining: 600 }, weekly: { used: 60, remaining: 1700 } }));
    if (now() < weeklyReset) return json(response, wire({ primary: { used: 100, remaining: FIVE_HOURS }, weekly: { used: 60, resetAt: weeklyReset } }));
    return json(response, wire({ primary: { used: 10, resetAt: start + FIVE_HOURS }, weekly: { used: 0, remaining: WEEK } }));
  });
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(f.store.read().status.nextRefresh, primaryReset + 30);
  assert.equal(weeklyCheck(f), weeklyReset + 30);
  advance(640);
  await worker.cycle();
  assert.equal(f.store.read().status.nextRefresh, null, 'the due five-hour check is consumed');
  assert.equal(weeklyCheck(f), weeklyReset + 30, 'its outcome cannot discard the future weekly check');
  assert.equal(sends(f), 0);
  advance(1200);
  await worker.cycle();
  assert.equal(sends(f), 1, 'the preserved weekly check is the one that opens the window');
  assert.deepEqual(f.store.read().hold.task.targets, ['weekly']);
});

test('a restarted worker honors the weekly grace period and wakes before the next regular poll', async t => {
  const advance = fakeClock(t), reset = now() + 60;
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') return response.end(completed);
    json(response, wire({
      primary: { used: 40, remaining: 6000 },
      weekly: now() < reset ? { used: 100, resetAt: reset } : { used: 0, remaining: WEEK },
    }));
  });
  await resume(f.store, f.auth);
  const original = new Worker(f.store, f.api), originalRun = original.run({ signals: false });
  try { await until(() => weeklyCheck(f) === reset + 30 && !f.store.read().status.busy); }
  finally { original.shutdown(); await originalRun; }
  advance(65);
  const reopened = new Store(f.home), worker = new Worker(reopened, f.api), running = worker.run({ signals: false });
  try {
    await until(() => f.calls.length >= 2 && !reopened.read().status.busy);
    assert.equal(sends(f), 0);
    assert.equal(weeklyCheck(f), reset + 30, 'startup must not bypass the persisted deadline');
    assert(reopened.read().status.nextPoll > reset + 30);
    advance(25);
    // Notify the real worker of the simulated clock jump without moving its due times.
    await reopened.updateRuntime(s => { s.status.heartbeat = now(); });
    await until(() => sends(f) === 1 && !reopened.read().status.busy);
    assert.deepEqual(f.calls.map(call => call.method), ['GET', 'GET', 'GET', 'POST']);
  } finally { worker.shutdown(); await running; }
});

test('manual read-only checks keep a pending weekly reset check both early and when it is due', async t => {
  const advance = fakeClock(t);
  const start = now(), weeklyReset = start + 1700;
  const f = await fixture(t, (_call, response) => json(response, wire({
    primary: { used: 40, remaining: 6000 },
    weekly: now() < weeklyReset ? { used: 60, resetAt: weeklyReset } : { used: 0, remaining: WEEK },
  })));
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api), check = weeklyReset + 30;
  await worker.cycle();
  assert.equal(weeklyCheck(f), check);
  advance(400);
  await worker.cycle(true);
  assert.equal(weeklyCheck(f), check, 'an early read-only check keeps the pending check');
  assert.equal(sends(f), 0);
  advance(1400);
  await worker.cycle(true);
  assert.equal(weeklyCheck(f), check, 'a read-only check that overruns the deadline cannot consume it');
  assert.equal(sends(f), 0);
  await worker.cycle();
  assert.equal(sends(f), 1);
  assert.deepEqual(f.store.read().hold.task.targets, ['weekly']);
});

for (const [remaining, expected] of [[604790, 1], [604800, 1], [604810, 1], [604789, 0], [604811, 0]]) test(`a partially used five-hour window plus a full-week sample (${remaining}s left) ${expected ? 'sends once' : 'cannot send'}`, async t => {
  fakeClock(t);
  const f = await fixture(t, (call, response) => call.path === '/responses' ? response.end(completed) : json(response, wire({
    primary: { used: 15, remaining: 9000 }, weekly: { used: 0, remaining },
  })));
  await resume(f.store, f.auth);
  await new Worker(f.store, f.api).cycle();
  assert.equal(sends(f), expected);
  if (expected) assert.deepEqual(f.store.read().hold.task.targets, ['weekly']);
});

test('both idle windows share a single hello and both stay on the task', async t => {
  const advance = fakeClock(t);
  const start = now();
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') return response.end(completed);
    json(response, wire({ primary: { used: 0, resetAt: start + FIVE_HOURS }, weekly: { used: 0, resetAt: start + WEEK } }));
  });
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(sends(f), 1);
  assert.deepEqual(f.store.read().hold.task.targets, ['primary', 'weekly']);
  advance(30);
  await worker.cycle();
  assert.equal(sends(f), 1);
  assert.equal(f.store.read().hold, null, 'one observation confirms both targets');
});

test('a due weekly check and a successful five-hour confirmation share one fresh read', async t => {
  const advance = fakeClock(t), start = now();
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') return response.end(completed);
    json(response, wire({ primary: { resetAt: start + FIVE_HOURS },
      weekly: now() === start ? { used: 40, remaining: 5 } : { remaining: WEEK } }));
  });
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(weeklyCheck(f), start + 35);
  advance(35); // both deadlines have passed before the query starts
  await worker.cycle();
  assert.deepEqual(f.calls.map(call => call.method), ['GET', 'POST', 'GET', 'POST']);
  assert.deepEqual(f.store.read().hold.task.targets, ['weekly']);
  assert.equal(weeklyCheck(f), null);
});

test('a weekly reset first within reach during five-hour confirmation still gets its 30-second grace', async t => {
  const advance = fakeClock(t), start = now(), reset = start + 1820;
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') return response.end(completed);
    json(response, wire({ primary: { resetAt: start + FIVE_HOURS },
      weekly: now() < reset ? { used: 40, resetAt: reset } : { remaining: WEEK } }));
  });
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(weeklyCheck(f), null);
  advance(30);
  await worker.cycle();
  assert.equal(f.store.read().hold, null);
  assert.equal(weeklyCheck(f), reset + 30);
  advance(1800); // regular poll ten seconds after the weekly reset, still too early
  await worker.cycle();
  assert.equal(sends(f), 1);
  assert.equal(weeklyCheck(f), reset + 30);
  advance(20);
  await worker.cycle();
  assert.equal(sends(f), 2);
  assert.deepEqual(f.store.read().hold.task.targets, ['weekly']);
});

test('partial confirmation of a shared request retries only because the intended week is still idle', async t => {
  const advance = fakeClock(t), start = now();
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') return response.end(completed);
    const primaryExpired = now() >= start + FIVE_HOURS;
    json(response, wire(primaryExpired ? { weekly: { used: 1, remaining: 500000 } } :
      { primary: { resetAt: start + FIVE_HOURS }, weekly: { remaining: WEEK } }));
  });
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(sends(f), 1);
  advance(30);
  await worker.cycle();
  assert.equal(sends(f), 2);
  assert.equal(f.store.read().hold.task.attempts, 2);
  assert.deepEqual(f.store.read().hold.task.targets, ['weekly']);
  advance(30);
  await worker.cycle();
  assert.equal(sends(f), 2);
  assert.equal(f.store.read().hold.task.confirmAt, null, 'the active primary cannot confirm the two-target task');
  advance(FIVE_HOURS);
  keepToken(f);
  await worker.cycle();
  assert.equal(sends(f), 2);
  assert.equal(f.store.read().hold, null, 'opening is confirmed even if the already-confirmed primary later expires');
});

test('a retry rejected after its selection keeps the partial confirmation without sending', async t => {
  const advance = fakeClock(t, Date.parse('2026-11-14T19:29:30Z')), start = now();
  let crossEnd = false;
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') return response.end(completed);
    if (now() === start + 30) crossEnd = true;
    json(response, wire({ primary: { resetAt: start + FIVE_HOURS }, weekly: { remaining: WEEK } }));
  });
  const load = f.auth.load.bind(f.auth);
  t.mock.method(f.auth, 'load', () => {
    if (crossEnd) { crossEnd = false; advance(1); }
    return load();
  });
  await f.store.update(s => { s.settings.timezone = 'UTC'; s.settings.start = '04:30'; s.settings.end = '19:30'; });
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(sends(f), 1);
  advance(30);
  await worker.cycle();
  assert.equal(now(), start + 31, 'the allowed end was crossed inside send admission');
  assert.equal(sends(f), 1);
  const task = f.store.read().hold.task;
  assert.equal(task.attempts, 1, 'no second request was reserved');
  assert.equal(task.confirmAt, null, 'the overdue retry timer was consumed');
  assert.deepEqual(task.targets, ['weekly'], 'the observed five-hour activation was still saved');
});

for (const [label, weeklyAfter] of [
  ['a shortened weekly countdown', { used: 0, remaining: 604770 }],
  ['positive weekly usage', { used: 1, remaining: WEEK }],
]) test(`a weekly-triggered opening is confirmed by the weekly sample itself: ${label}`, async t => {
  const advance = fakeClock(t);
  const start = now();
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') return response.end(completed);
    json(response, wire({ primary: { used: 15, resetAt: start + 9000 }, weekly: now() < start + 30 ? { used: 0, remaining: WEEK } : weeklyAfter }));
  });
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(sends(f), 1);
  advance(30);
  await worker.cycle();
  assert.equal(sends(f), 1);
  assert.equal(f.store.read().hold, null);
});

test('an already active five-hour window never confirms a weekly opening: one retry, never a third, across a reopened store', async t => {
  const advance = fakeClock(t);
  const start = now();
  const f = await fixture(t, (call, response) => {
    if (call.path === '/responses') return response.end(completed);
    json(response, wire({ primary: { used: 15, resetAt: start + 9000 }, weekly: { used: 0, remaining: WEEK } }));
  });
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(sends(f), 1);
  const deadline = f.store.read().hold.task.confirmAt;
  assert.equal(f.store.read().hold.task.confirmAt, start + 30);
  advance(10);
  await worker.cycle(true);
  assert.equal(sends(f), 1, 'a read-only check cannot send the retry');
  assert.equal(f.store.read().hold.task.confirmAt, deadline, 'nor consume the confirmation deadline');
  advance(20);
  await worker.cycle(true);
  assert.equal(sends(f), 1, 'a due read-only check is still read-only');
  assert.equal(f.store.read().hold.task.confirmAt, deadline);
  await worker.cycle();
  // The five-hour window is active in every sample. Had that confirmed the
  // opening, the hold would be gone and no retry would have been sent.
  assert.equal(sends(f), 2, 'a still idle weekly sample after 30 seconds retries exactly once');
  assert(f.store.read().hold, 'primary activity alone cannot confirm a weekly opening');
  assert.equal(f.store.read().hold.task.attempts, 2);
  advance(30);
  const reopened = new Store(f.home);
  await reopened.init();
  await new Worker(reopened, f.api).cycle();
  assert.equal(sends(f), 2, 'the second confirmation never sends a third time');
  assert.equal(reopened.read().hold.task.confirmAt, null);
  for (let index = 0; index < 3; index++) {
    advance(1800);
    keepToken(f);
    await new Worker(reopened, f.api).cycle();
  }
  assert.equal(sends(f), 2, 'regular polling cannot reopen a spent weekly task');
});

test('a five-hour quota exhausted after the weekly reset blocks the weekly hello', async t => {
  const advance = fakeClock(t);
  const start = now(), weeklyReset = start + 60;
  const f = await fixture(t, (_call, response) => json(response, wire({
    primary: now() < weeklyReset ? { used: 100, resetAt: start + 60 } : { used: 100, remaining: FIVE_HOURS },
    weekly: now() < weeklyReset ? { used: 100, resetAt: weeklyReset } : { used: 0, remaining: WEEK },
  })));
  await resume(f.store, f.auth);
  const worker = new Worker(f.store, f.api);
  await worker.cycle();
  assert.equal(weeklyCheck(f), weeklyReset + 30);
  advance(95);
  await worker.cycle();
  assert.equal(sends(f), 0, 'a weekly reset cannot open a window when the five-hour quota is spent');
  assert.equal(weeklyCheck(f), null);
  assert.equal(f.store.read().status.nextRefresh, null);
});
