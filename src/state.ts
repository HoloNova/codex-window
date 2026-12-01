import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { deviceTimezone, migrateTimezone, validateTimezone } from './timezones.js';
import { english } from './i18n.js';

export interface Settings {
  model: string;
  timezone: string;
  start: string;
  end: string;
  pollMinutes: number;
}
export interface WindowUsage {
  used: number;
  resetAt: number;
  remaining: number;
  duration: number;
}
export interface Usage {
  fetchedAt: number;
  allowed: boolean;
  limited: boolean;
  primary: WindowUsage;
  weekly: WindowUsage;
}
export const windowNames = ['primary', 'weekly'] as const;
export type WindowName = typeof windowNames[number];
export type ResetChecks = Record<WindowName, number | null>;
export interface ManualOpeningIntent {
  generation: number;
  configKey: string;
  workerId: string;
  accountId: string;
}
export interface ManualOpeningRequest extends ManualOpeningIntent {
  id: string;
  expiresAt: number;
}
export interface OpeningTask {
  attempts: 1 | 2;
  confirmAt: number | null;
  manual?: true;
  // Targets that still need confirmation. Older tasks only targeted five hours.
  targets?: WindowName[];
  generation: number;
  // Task intent uses business configuration, not file metadata; every POST
  // still requires a fresh, unchanged metadata-sensitive State.configKey.
  configKey: string;
}
export interface OpeningHold { at: number; model: string; task?: OpeningTask }
export interface State {
  app: 'codex-window-node';
  version: 1 | 2;
  configKey: string;
  settings: Settings;
  enabled: boolean;
  stop: boolean;
  generation: number;
  check: number;
  checked: number;
  hold: OpeningHold | null;
  status: {
    heartbeat: number;
    workerId?: string;
    manualOpen?: ManualOpeningRequest;
    nextPoll: number | null;
    nextRefresh: number | null;
    nextWeeklyRefresh?: number;
    usage: Usage | null;
    stale: boolean;
    busy: string;
    reason: string;
    events: { at: number; text: string }[];
  };
}
export type RuntimeState = Omit<State, 'settings' | 'enabled' | 'configKey' | 'version'> & { version: 2 };
type Status = State['status'];
export const resetChecks = (status: Status): ResetChecks => ({ primary: status.nextRefresh, weekly: status.nextWeeklyRefresh ?? null });
export function setResetChecks(status: Status, { primary, weekly }: Partial<ResetChecks> = {}): void {
  status.nextRefresh = primary ?? null;
  if (weekly == null) delete status.nextWeeklyRefresh;
  else status.nextWeeklyRefresh = weekly;
}
export function nextResetCheck(status: Status): number | null {
  const { primary, weekly } = resetChecks(status);
  return primary === null ? weekly : weekly === null ? primary : Math.min(primary, weekly);
}
export interface Configuration extends Settings { app: 'codex-window-config'; version: 1; enabled: boolean }
export const now = (): number => Math.floor(Date.now() / 1000);
export const defaults: Settings = { model: '', timezone: deviceTimezone, start: '04:30', end: '19:30', pollMinutes: 30 };
export function initialState(): State {
  return {
    app: 'codex-window-node', version: 2, configKey: '', settings: { ...defaults }, enabled: false, stop: false, generation: 0,
    check: 0, checked: 0, hold: null,
    status: { heartbeat: 0, nextPoll: null, nextRefresh: null, usage: null, stale: true, busy: '', reason: english('请登录、选择模型，再手动启用'), events: [] },
  };
}
export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('数据格式无效');
  return value as Record<string, unknown>;
}
export function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('缺少必要文本字段');
  return value;
}
export function integer(value: unknown, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new Error('无效整数');
  return value;
}
export function validateSettings(value: unknown): Settings {
  const s = object(value);
  if (typeof s.model !== 'string' || !/^[a-zA-Z0-9._-]{0,128}$/.test(s.model)) throw new Error('模型 ID 无效');
  const timezone = validateTimezone(text(s.timezone));
  for (const key of ['start', 'end']) {
    if (typeof s[key] !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s[key])) throw new Error('时段必须使用 HH:MM');
  }
  const pollMinutes = integer(s.pollMinutes, 5);
  if (pollMinutes > 1440 || 1440 % pollMinutes !== 0) throw new Error('间隔须为 5–1440 分钟且能整除一天');
  return { model: s.model, timezone, start: s.start as string, end: s.end as string, pollMinutes };
}
export function validateWindow(value: unknown): WindowUsage {
  const w = object(value);
  if (typeof w.used !== 'number' || !Number.isFinite(w.used) || w.used < 0 || w.used > 100) throw new Error('额度百分比无效');
  return { used: w.used, resetAt: integer(w.resetAt, 1), remaining: integer(w.remaining), duration: integer(w.duration, 1) };
}
export function validateUsage(value: unknown): Usage {
  const u = object(value);
  if (typeof u.allowed !== 'boolean' || typeof u.limited !== 'boolean') throw new Error('缺少额度限制状态');
  return { fetchedAt: integer(u.fetchedAt, 1), allowed: u.allowed, limited: u.limited, primary: validateWindow(u.primary), weekly: validateWindow(u.weekly) };
}
function validateRuntime(value: unknown): RuntimeState {
  const s = object(value);
  if (s.app !== 'codex-window-node' || s.version !== 2 || 'settings' in s || 'enabled' in s || typeof s.stop !== 'boolean') throw new Error('状态文件无效，已禁止发送');
  for (const key of ['generation', 'check', 'checked']) integer(s[key]);
  if (s.hold !== null) {
    const h = object(s.hold); integer(h.at, 1); text(h.model);
    // Old pending outcomes have no task and must never acquire a retry budget.
    if (h.task !== undefined) {
      const task = object(h.task);
      if ((task.attempts !== 1 && task.attempts !== 2) || (task.manual !== undefined && (task.manual !== true || task.attempts !== 2))) throw new Error('开窗次数无效');
      if (task.confirmAt !== null) integer(task.confirmAt, 1);
      if (task.targets !== undefined && (!Array.isArray(task.targets) || !task.targets.length ||
          task.targets.some(name => name !== 'primary' && name !== 'weekly') || new Set(task.targets).size !== task.targets.length)) {
        throw new Error('开窗目标无效');
      }
      integer(task.generation); text(task.configKey);
    }
  }
  const status = object(s.status);
  integer(status.heartbeat);
  if (status.workerId !== undefined) text(status.workerId);
  if (status.manualOpen !== undefined) {
    const request = object(status.manualOpen);
    for (const key of ['id', 'workerId', 'configKey', 'accountId']) text(request[key]);
    integer(request.generation); integer(request.expiresAt, 1);
  }
  for (const key of ['nextPoll', 'nextRefresh']) if (status[key] !== null) integer(status[key], 1);
  if (status.nextWeeklyRefresh !== undefined) integer(status.nextWeeklyRefresh, 1);
  if (status.usage !== null) validateUsage(status.usage);
  if (typeof status.stale !== 'boolean' || typeof status.busy !== 'string' || typeof status.reason !== 'string' || !Array.isArray(status.events)) throw new Error('观察状态无效');
  if (status.events.length > 10) throw new Error('事件数量无效');
  for (const event of status.events) { const e = object(event); integer(e.at, 1); text(e.text); }
  return s as unknown as RuntimeState;
}
function runtimeOf(s: State | RuntimeState): RuntimeState {
  return validateRuntime({ app: s.app, version: 2, stop: s.stop, generation: s.generation, check: s.check, checked: s.checked, hold: s.hold, status: { ...s.status, busy: english(s.status.busy), reason: english(s.status.reason) } });
}
function legacyState(value: unknown): State {
  const s = object(value);
  if (s.app !== 'codex-window-node' || s.version !== 1 || typeof s.enabled !== 'boolean') throw new Error('旧状态文件无效，不会迁移');
  const oldSettings = object(s.settings);
  const settings = validateSettings({ ...oldSettings, timezone: migrateTimezone(text(oldSettings.timezone)) });
  const { settings: _settings, enabled: _enabled, ...rest } = s;
  return { ...validateRuntime({ ...rest, version: 2 }), version: 1, settings, enabled: s.enabled, configKey: JSON.stringify([settings, s.enabled]) };
}
function configuration(s: Pick<State, 'settings' | 'enabled'>): Configuration {
  if (typeof s.enabled !== 'boolean') throw new Error('自动发送开关必须为 true 或 false');
  return { app: 'codex-window-config', version: 1, ...validateSettings(s.settings), enabled: s.enabled };
}
export function event(state: Pick<RuntimeState, 'status'>, message: string): void {
  message = english(message);
  state.status.events.push({ at: now(), text: message });
  state.status.events = state.status.events.slice(-8);
  state.status.reason = message;
}
export function pause(state: State): void {
  state.enabled = false;
  state.generation++;
  delete state.status.manualOpen;
  setResetChecks(state.status);
  if (state.hold?.task) state.hold.task.confirmAt = null;
}
export function atomicJson(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); }
    finally { closeSync(fd); }
    // A Windows reader/scanner can briefly deny replacement even while this
    // writer owns state.lock. Retry the same durable file; never unlink the old
    // destination. Keep the synchronous credential-save contract and fail after
    // at most 250ms rather than hiding a persistent permission failure.
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temporary, path); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt >= 5) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10 * 2 ** attempt, 100));
      }
    }
    if (process.platform !== 'win32') {
      const directory = openSync(dirname(path), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
}
export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
interface Owner { pid: number; token: string }
function owner(path: string): Owner {
  const data = object(JSON.parse(readFileSync(path, 'utf8')));
  return { pid: integer(data.pid, 1), token: text(data.token) };
}
function liveLockOwner(path: string): Owner | null {
  try { const record = owner(path); return isAlive(record.pid) ? record : null; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
export function liveOwner(path: string): number | null { return liveLockOwner(path)?.pid ?? null; }
// Publish a complete owner record with an exclusive hard link: no empty lock
// can be mistaken for a dead process. A separate reaper serializes crash recovery.
export function tryLock(path: string): (() => void) | null {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const mine: Owner = { pid: process.pid, token: randomUUID() };
  writeFileSync(temporary, JSON.stringify(mine), { flag: 'wx', mode: 0o600 });
  const claim = (): boolean => {
    try { linkSync(temporary, path); return true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e; }
  };
  try {
    let acquired = claim();
    if (!acquired && !isAlive(owner(path).pid)) {
      const reaper = `${path}.reap`;
      try { linkSync(temporary, reaper); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null; throw e; }
      try {
        if (existsSync(path) && !isAlive(owner(path).pid)) unlinkSync(path);
        acquired = claim();
      } finally { unlinkSync(reaper); }
    }
    if (!acquired) return null;
    return () => { if (existsSync(path) && owner(path).token === mine.token) unlinkSync(path); };
  } finally { unlinkSync(temporary); }
}
export async function lock(path: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<() => void> {
  const deadline = Date.now() + timeoutMs;
  let accessFailure: unknown;
  do {
    signal?.throwIfAborted();
    try { const release = tryLock(path); if (release) return release; }
    catch (e) {
      const error = e as NodeJS.ErrnoException;
      if (error.code !== 'ENOENT') {
        // An unreadable owner is unknown, never dead. Windows may briefly
        // refuse opening a live lock; wait within the existing deadline only.
        if (process.platform !== 'win32' || error.path !== path || error.syscall !== 'open' ||
            !['EPERM', 'EACCES', 'EBUSY'].includes(error.code ?? '')) throw e;
        accessFailure = e;
      }
    }
    await delay(25, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error('本地操作忙或锁文件异常，请稍后重试', { cause: accessFailure });
}
export class Store {
  readonly home: string;
  readonly path: string;
  readonly configPath: string;
  private readonly snapshots = new WeakMap<State, { value: Configuration; key: string }>();
  constructor(home = process.env.CODEX_WINDOW_HOME || join(homedir(), '.codex-window-node')) {
    this.home = resolve(home);
    if (this.home === dirname(this.home) || this.home === resolve(homedir())) throw new Error('请指定专用数据子目录，不能使用磁盘根目录或用户主目录');
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.home).isDirectory() || lstatSync(this.home).isSymbolicLink()) throw new Error('数据目录不能是符号链接');
    this.path = join(this.home, 'state.json');
    this.configPath = join(this.home, 'config.json');
    const entries = readdirSync(this.home);
    if (entries.length && !entries.every(name => /^(state\.lock(\.reap|\.[0-9a-f-]+\.tmp)?|\.[0-9a-f-]+\.tmp)$/.test(name))) {
      try {
        if (lstatSync(this.path).isSymbolicLink()) throw new Error();
        this.stored();
      } catch { throw new Error('目录不是本工具的有效数据目录；请使用全新专用目录，不会读取其中的凭证'); }
    }
    if (process.platform === 'win32') {
      const sid = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).match(/S-1-[\d-]+/)?.[0];
      if (!sid) throw new Error('无法确认 Windows 用户身份');
      execFileSync('icacls', [this.home, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], { stdio: 'pipe', windowsHide: true });
    } else chmodSync(this.home, 0o700);
  }
  private stored(): State | RuntimeState {
    const value: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
    return object(value).version === 1 ? legacyState(value) : validateRuntime(value);
  }
  legacyFormat(): boolean { return this.stored().version === 1; }
  async init(signal?: AbortSignal): Promise<void> {
    const release = await lock(join(this.home, 'state.lock'), 30_000, signal);
    try {
      signal?.throwIfAborted();
      if (!existsSync(this.path)) {
        const initial = initialState();
        atomicJson(this.path, runtimeOf(initial)); atomicJson(this.configPath, configuration(initial));
      } else {
        const state = this.stored();
        if (state.version === 1) {
          // A running old binary must keep seeing its own schema until the user
          // explicitly stops it. The legacy write path is only for that stop.
          if (this.running() || liveOwner(join(this.home, 'pool.lock')) !== null) return;
          if (existsSync(this.configPath)) this.readConfiguration();
          else atomicJson(this.configPath, configuration(state as State));
          atomicJson(this.path, runtimeOf(state));
        }
      }
    } finally { release(); }
  }
  private readConfiguration(): { value: Configuration; key: string } {
    let raw: string, stamp: string;
    try {
      if (lstatSync(this.configPath).isSymbolicLink()) throw new Error();
      const fd = openSync(this.configPath, 'r');
      try {
        raw = readFileSync(fd, 'utf8'); const stat = fstatSync(fd, { bigint: true });
        stamp = `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } finally { closeSync(fd); }
    } catch { throw new Error('config.json 无法读取、缺失或为符号链接；不会重建配置'); }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error('config.json 不是有效 JSON，已禁止发送；请修正文件'); }
    try {
      const value = object(parsed);
      if (value.app !== 'codex-window-config' || value.version !== 1 || typeof value.enabled !== 'boolean' || Object.keys(value).some(key => !['app', 'version', 'model', 'timezone', 'start', 'end', 'pollMinutes', 'enabled'].includes(key))) throw new Error('配置字段或版本无效');
      return { value: configuration({ settings: validateSettings(value), enabled: value.enabled }), key: createHash('sha256').update(raw).update(stamp).digest('hex') };
    } catch (e) { throw new Error(`config.json: ${e instanceof Error ? e.message : '配置无效'}；已禁止发送`); }
  }
  readRuntime(): RuntimeState { return runtimeOf(this.stored()); }
  read(): State {
    const runtime = this.stored();
    if (runtime.version === 1) return runtime as State;
    const snapshot = this.readConfiguration(), { app: _app, version: _version, enabled, ...settings } = snapshot.value;
    const state: State = { ...runtime, settings, enabled, configKey: snapshot.key };
    this.snapshots.set(state, snapshot); return state;
  }
  // Caller holds state.lock. Runtime-only writes never rewrite config.json.
  write(state: State): void {
    const runtime = runtimeOf(state);
    if (state.version === 1) {
      atomicJson(this.path, { ...runtime, version: 1, settings: state.settings, enabled: state.enabled }); return;
    }
    const snapshot = this.snapshots.get(state);
    if (!snapshot) throw new Error('状态快照无效，请重新读取');
    const next = configuration(state), changed = JSON.stringify(next) !== JSON.stringify(snapshot.value);
    if (changed && this.readConfiguration().key !== snapshot.key) throw new Error('配置已被其他操作修改，请重新读取；不会覆盖手工配置');
    // Disable first; enable last. A crash between files must never expose a
    // fresh enabling configuration before its explicit review is durable.
    if (changed && !next.enabled) atomicJson(this.configPath, next);
    atomicJson(this.path, runtime);
    if (changed && next.enabled) {
      if (this.readConfiguration().key !== snapshot.key) throw new Error('配置已在启用前修改，未覆盖；请重新读取后复核启用');
      atomicJson(this.configPath, next);
    }
  }
  async update(change: (state: State) => void): Promise<State> {
    const release = await lock(join(this.home, 'state.lock'));
    try { const state = this.read(); change(state); this.write(state); return state; }
    finally { release(); }
  }
  async updateRuntime(change: (state: RuntimeState) => void): Promise<void> {
    const release = await lock(join(this.home, 'state.lock'));
    try {
      const old = this.stored(), runtime = runtimeOf(old); change(runtime); validateRuntime(runtime);
      if (old.version === 1) atomicJson(this.path, { ...runtime, version: 1, settings: (old as State).settings, enabled: (old as State).enabled });
      else atomicJson(this.path, runtime);
    } finally { release(); }
  }
  workerIdentity(): string | null { return liveLockOwner(join(this.home, 'worker.lock'))?.token ?? null; }
  running(): boolean { return this.workerIdentity() !== null; }
}
