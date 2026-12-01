import { windowNames } from './state.js';
import type { Settings, Usage, WindowName, WindowUsage } from './state.js';
import { clock } from './timezones.js';

function localTime(timestamp: number, timezone: string): { hour: number; minute: number; second: number } {
  const parts = clock(timezone).formatToParts(timestamp * 1000);
  const get = (key: string): number => Number(parts.find(p => p.type === key)?.value);
  return { hour: get('hour'), minute: get('minute'), second: get('second') };
}
export function allows(settings: Settings, timestamp: number): boolean {
  // Equal endpoints explicitly mean all day; overnight bands cross midnight.
  if (settings.start === settings.end) return true;
  const local = localTime(timestamp, settings.timezone);
  const seconds = local.hour * 3600 + local.minute * 60 + local.second;
  const parse = (s: string): number => Number(s.slice(0, 2)) * 3600 + Number(s.slice(3)) * 60;
  const start = parse(settings.start), end = parse(settings.end);
  return start < end ? seconds >= start && seconds <= end : seconds >= start || seconds <= end;
}
export function nextPoll(settings: Settings, after: number): number {
  // The interval starts when the previous attempt finishes, not at a
  // wall-clock slot. Startup and manual checks therefore move the cadence.
  return after + settings.pollMinutes * 60;
}
const durations = { primary: 18000, weekly: 604800 } as const;
const tolerance = 10;
function idle(window: WindowUsage, at: number, name: WindowName): boolean {
  return window.duration === durations[name] && (name === 'primary' || window.used === 0) &&
    Math.abs(window.resetAt - at - window.duration) <= tolerance;
}
export function active(usage: Usage, at: number, name: WindowName = 'primary'): boolean {
  const window = usage[name];
  // Time spent processing a weekly sample must not make its sliding, full
  // countdown look as though it had already started at observation time.
  const remaining = window.resetAt - (name === 'primary' ? at : usage.fetchedAt);
  return observationProblem(usage, at) === null && window.duration === durations[name] && window.resetAt > at &&
    (remaining < window.duration - tolerance || (name === 'weekly' && window.used > 0 && remaining <= window.duration + tolerance));
}
function observationProblem(usage: Usage, at: number): string | null {
  if (at < usage.fetchedAt || at - usage.fetchedAt > 120) return '额度数据已过期，等待重新查询';
  const p = usage.primary, w = usage.weekly;
  if (p.duration !== durations.primary || w.duration < durations.weekly) return '不是支持的主五小时/周额度结构';
  if (Math.abs(p.resetAt - usage.fetchedAt - p.remaining) > 120 || Math.abs(w.resetAt - usage.fetchedAt - w.remaining) > 120) return '服务端时间与本地不一致，禁止猜测发送';
  return null;
}
function resetCandidate(settings: Settings, usage: Usage, at: number, name: WindowName): number | null {
  const window = usage[name], remaining = window.resetAt - at;
  if (window.duration !== durations[name] || remaining <= 0 || remaining > Math.min(settings.pollMinutes * 60, window.duration + tolerance) ||
      idle(window, name === 'primary' ? at : usage.fetchedAt, name) ||
      (name === 'primary' && usage.weekly.used >= 100)) return null;
  return window.resetAt + 30;
}
export function resetCheck(settings: Settings, usage: Usage, at: number, name: WindowName): number | null {
  if (observationProblem(usage, at)) return null;
  const candidate = resetCandidate(settings, usage, at, name);
  return candidate !== null && allows(settings, candidate) ? candidate : null;
}
export type Decision = { kind: 'wait'; reason: string } | { kind: 'schedule'; at: number } | { kind: 'send'; targets: WindowName[] };
export function decide(settings: Settings, usage: Usage, at: number, names: readonly WindowName[] = windowNames, manual = false): Decision {
  const wait = (reason: string): Decision => ({ kind: 'wait', reason });
  const problem = observationProblem(usage, at);
  if (problem) return wait(problem);
  const { primary, weekly } = usage;
  const targets = names.filter(name => (!manual || usage[name].used === 0) && idle(usage[name], name === 'primary' ? at : usage.fetchedAt, name));
  const restricted = !usage.allowed || usage.limited || primary.used >= 100;
  if (targets.length && weekly.used < 100 && !restricted && (manual || allows(settings, at))) return { kind: 'send', targets };
  if (manual) return wait(weekly.used >= 100 ? '周额度已用完' : restricted ? '账号额度受限' : '未发现明确未开的窗口');
  const candidates = names.map(name => resetCandidate(settings, usage, at, name)).filter(at => at !== null);
  const next = Math.min(...candidates.filter(candidate => allows(settings, candidate)));
  if (Number.isFinite(next)) return { kind: 'schedule', at: next };
  if (weekly.used >= 100) return wait('周额度已用完');
  if (targets.length) return wait(restricted ? '账号额度受限' : '不在允许发送时段');
  if (candidates.length) return wait('重置后不在允许发送时段');
  const remaining = primary.resetAt - at;
  if (remaining <= 0 || remaining > durations.primary + tolerance) return wait('等待服务端更新重置后的额度');
  return wait('窗口进行中，距重置还早');
}
