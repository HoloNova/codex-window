import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { event, lock, now, pause, setResetChecks, validateSettings } from './state.js';
import type { ManualOpeningIntent, Settings, State, Store } from './state.js';
import type { Auth } from './auth.js';
import type { Api, Model } from './api.js';

export async function interrupt(store: Store): Promise<void> {
  await store.update(s => { pause(s); event(s, '自动开窗已暂停，继续查询额度'); });
}
export function applySettings(state: State, settings: Settings): void {
  pause(state); state.settings = settings; state.status.nextPoll = now(); state.status.stale = true;
  event(state, '设置已保存，保持暂停；请手动启用');
}
export async function configure(store: Store, settings: Settings, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const valid = validateSettings(settings);
  await store.update(s => {
    signal?.throwIfAborted();
    applySettings(s, valid);
  });
}
export async function resume(store: Store, auth: Auth, signal?: AbortSignal, generation = store.read().generation, configKey = store.read().configKey): Promise<void> {
  // Review must happen after an in-flight send/refresh has drained, otherwise
  // Resume could erase a hold before that request turns out to be ambiguous.
  const release = await lock(join(store.home, 'account.lock'), 120_000, signal);
  try {
    signal?.throwIfAborted();
    const credential = auth.load();
    if (!credential || credential.needsLogin) throw new Error('请先完成登录');
    await store.update(s => {
      signal?.throwIfAborted();
      if (s.generation !== generation || s.configKey !== configKey) throw new Error('等待期间控制状态已改变，请重新操作启用');
      if (!s.settings.model) throw new Error('请先选择模型');
      s.enabled = true; s.stop = false; s.generation++; s.hold = null; s.checked = s.check;
      delete s.status.manualOpen;
      s.status.nextPoll = now(); setResetChecks(s.status); s.status.stale = true;
      event(s, '已启用，开始查询额度');
    });
  } finally { release(); }
}
export async function check(store: Store): Promise<void> {
  await store.update(s => { s.check++; });
}
export function manualOpeningWorker(store: Store, state: State): string {
  const workerId = store.workerIdentity();
  if (state.stop || workerId === null) throw new Error('当前账号后台未运行，无法手动开窗');
  if (state.status.workerId !== workerId) throw new Error('当前后台尚未就绪或不支持手动开窗');
  return workerId;
}
export async function requestManualOpening(store: Store, auth: Auth, intent: ManualOpeningIntent, signal?: AbortSignal): Promise<void> {
  const expiresAt = now() + 30;
  await store.update(s => {
    signal?.throwIfAborted();
    const at = now();
    if (manualOpeningWorker(store, s) !== intent.workerId) throw new Error('后台已更换，请重新确认手动开窗');
    if (at >= expiresAt) throw new Error('手动开窗请求已过期，未发送');
    const credential = auth.load();
    if (!credential || credential.needsLogin) throw new Error('请先完成登录');
    if (!s.settings.model) throw new Error('请先选择模型');
    if (s.generation !== intent.generation || s.configKey !== intent.configKey || credential.accountId !== intent.accountId) {
      throw new Error('账号或配置已改变，请重新确认手动开窗');
    }
    if (s.hold) throw new Error('已有开窗待确认，无法手动开窗');
    if (s.status.manualOpen && s.status.manualOpen.expiresAt > at) throw new Error('已有手动开窗请求，请等待结果');
    s.status.manualOpen = { ...intent, id: randomUUID(), expiresAt };
  });
}
export async function stop(store: Store): Promise<void> {
  try { await store.update(s => { pause(s); s.stop = true; event(s, '正在停止后台…'); }); }
  catch {
    // Broken/manual configuration must never prevent a Stop or be overwritten
    // with guessed defaults. The persisted stop remains until explicit review
    // or a disabled configuration permits a safe read-only restart.
    await store.updateRuntime(s => { s.stop = true; s.generation++; delete s.status.manualOpen; setResetChecks(s.status); event(s, '后台保持停止；请修正 config.json 并设 enabled=false，或手动复核启用'); });
  }
}
export async function login(store: Store, auth: Auth, browser: boolean, announce: (message: string, userCode?: string) => void, signal?: AbortSignal): Promise<void> {
  await interrupt(store);
  const release = await lock(join(store.home, 'account.lock'), 120_000, signal);
  try {
    if (browser) await auth.browserLogin(announce, signal); else await auth.deviceLogin(announce, signal);
    await store.update(s => { pause(s); s.status.usage = null; s.status.stale = true; s.status.nextPoll = now(); event(s, '独立登录成功，保持暂停；选择模型后手动启用'); });
  } finally { release(); }
}
export async function models(store: Store, api: Api, signal?: AbortSignal): Promise<Model[]> {
  signal?.throwIfAborted();
  // Browsing a fresh local catalog need not wait for an unrelated query or
  // token rotation. Only an actual network fetch takes the account lock.
  const cached = api.cachedModels();
  if (cached) return cached;
  const release = await lock(join(store.home, 'account.lock'), 120_000, signal);
  try { return await api.models(signal); }
  finally { release(); }
}
