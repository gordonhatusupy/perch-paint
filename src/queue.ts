/**
 * Shared background rendering queue for crayon drawings. Every drawing
 * prepares its paper surface and strokes in small time slices within a single
 * per-frame budget so page turns stay smooth.
 */

/** Background rendering budget per animation frame, shared by every drawing. */
export const CATCH_UP_BUDGET_MS = 6;

const reducedMotion: { matches: boolean } =
  typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

export const queueStats = { runs: 0, ms: 0, maxMs: 0 };

/** Whether motion (drawing animation) is allowed: not under prefers-reduced-motion. */
export function motionAllowed(): boolean {
  return !reducedMotion.matches;
}

// Background jobs share one queue with a fixed time budget per animation
// frame, however many drawings are waiting. A job returns true when finished.
type Job = (budgetMs: number) => boolean;
const queue = new Set<Job>();
let queueRaf = 0;
let queuePaused = false;
const idleListeners = new Set<() => void>();

function runQueue() {
  queueRaf = 0;
  if (queuePaused) return;
  const t0 = performance.now();
  for (const job of queue) {
    const left = CATCH_UP_BUDGET_MS - (performance.now() - t0);
    if (left <= 0) break;
    if (job(left)) queue.delete(job);
  }
  const spent = performance.now() - t0;
  queueStats.runs++;
  queueStats.ms += spent;
  queueStats.maxMs = Math.max(queueStats.maxMs, spent);
  // A job may have queued work (and the next frame) itself: never schedule twice.
  if (queue.size) queueRaf ||= requestAnimationFrame(runQueue);
  else for (const l of idleListeners) l();
}

/** Pause background crayon work while a cover open/close animation is in flight so frames stay silky smooth. */
export function setQueuePaused(paused: boolean): void {
  if (queuePaused === paused) return;
  queuePaused = paused;
  if (!paused && queue.size && !queueRaf) queueRaf = requestAnimationFrame(runQueue);
}

export function queueJob(job: Job, first = false): void {
  if (first && !queue.has(job)) {
    // Visible work goes ahead of prefetching.
    const rest = [...queue];
    queue.clear();
    queue.add(job);
    for (const j of rest) queue.add(j);
  } else queue.add(job);
  if (!queuePaused && !queueRaf) queueRaf = requestAnimationFrame(runQueue);
}

export function dropJob(job: Job): void {
  queue.delete(job);
}

/** Whether background rendering has nothing left to do. */
export function jobsIdle(): boolean {
  return queue.size === 0;
}

export function onJobsIdle(listener: () => void): () => void {
  idleListeners.add(listener);
  return () => idleListeners.delete(listener);
}
