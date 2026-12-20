export const DEMO_CONCURRENCY_LIMIT = 1;

export function canStartTask({ provider, activeChannel = 0, channelLimit = 1, activeDemo = 0 }) {
  if (provider === 'demo') return activeDemo < DEMO_CONCURRENCY_LIMIT;
  return activeChannel < Math.max(1, Number(channelLimit) || 1);
}

export function isTaskTimedOut(startedAt, timeoutSeconds, now = Date.now()) {
  const startedMs = Date.parse(startedAt || '');
  const timeoutMs = Number(timeoutSeconds) * 1000;
  return Number.isFinite(startedMs) && timeoutMs > 0 && now - startedMs >= timeoutMs;
}

export function nextTransientFailure(previous, message) {
  return { count: (previous?.count || 0) + 1, message: String(message || '任务暂时失败') };
}

export function transientFailureMessage(entry, fallback) {
  return typeof entry?.message === 'string' ? entry.message : String(fallback || '任务失败');
}

export function pollStateChanged(current, next) {
  return current.progress !== next.progress || current.stage !== next.stage || current.status !== next.status;
}

export function canApplyTaskPatch(currentStatus, nextStatus) {
  return currentStatus !== 'canceled' || nextStatus === 'canceled';
}
