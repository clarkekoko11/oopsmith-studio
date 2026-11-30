// The posting queue and the runway: pure rules (no files, no Electron), so they can be tested on their own.
//
// Buffer only holds so many scheduled posts per channel (10 on the free plan). Shorts that are ready to post wait in
// one queue across every team, first finished first (a Short you pressed "Publish now" / "Send on" for goes first),
// and the head of the queue goes into Buffer whenever a slot is free, on the next free posting day. A slot frees up
// when Buffer reports a post went live.
//
// The runway is how many Shorts are lined up and not live yet (being made, waiting, scheduled). The daily run only
// starts as many teams as it takes to keep the runway at its target, so three teams fill it fast and then settle at
// about one Short per posting day instead of piling up Shorts that can't be posted.

export interface QShort {
  id: string;
  team: string;
  status?: string;
  publish_at?: string;
  /** you asked for this one (Publish now / Send on / Try again): it jumps the queue */
  prio?: boolean;
}

/** In Buffer and taking one of its slots (scheduled or saved as a draft). */
export const IN_BUFFER = /^(queued_buffer|draft_in_buffer)$/;
/** Still being made, or made and waiting for you (delivered = needs Approve / Request changes). */
const MAKING = /^(planned|scripted|voiced|building|ready_to_render|rendering|render_failed|in_review|reviewing|changes_requested|approved|delivered)$/;
/** Made and waiting to be posted. */
const WAITING = /^(ready_to_publish|publish_failed)$/;
/** Scheduled somewhere and not live until its time. */
const SCHEDULED = /^(queued_buffer|draft_in_buffer|uploaded_scheduled|uploaded_private)$/;

/** How many Buffer slots are taken right now. */
export function bufferUsed(all: QShort[]): number {
  return all.filter((m) => IN_BUFFER.test(m.status ?? '')).length;
}

/**
 * Shorts waiting to go into Buffer, in the order they'll go: the ones you pushed first, then by ID (IDs are given out
 * in the order Shorts were started, across every team that shares a toolkit). A failed one only waits here once you
 * pressed Try again (prio).
 */
export function bufferQueue(all: QShort[], eligible: (m: QShort) => boolean = () => true): QShort[] {
  return all
    .filter((m) => (m.status === 'ready_to_publish' || (m.status === 'publish_failed' && m.prio)) && eligible(m))
    .sort((a, b) => Number(!!b.prio) - Number(!!a.prio) || a.id.localeCompare(b.id));
}

export type Gate = { ok: true } | { ok: false; why: string; position?: number };

/** May this Short go into Buffer now? Only the head of the queue, and only with a free slot. */
export function bufferGate(all: QShort[], id: string, limit: number, eligible?: (m: QShort) => boolean): Gate {
  const q = bufferQueue(all, eligible);
  const pos = q.findIndex((m) => m.id === id);
  const used = bufferUsed(all);
  if (used >= limit) {
    return { ok: false, position: pos + 1, why: `Waiting for a Buffer slot (${used}/${limit} scheduled)${pos >= 0 ? ` · #${pos + 1} in line` : ''}` };
  }
  if (pos > 0) return { ok: false, position: pos + 1, why: `#${pos + 1} in line for Buffer, after ${q[0].id}` };
  return { ok: true };
}

/** Shorts lined up and not live yet, across every team. */
export function runwayCount(all: QShort[], now = Date.now()): number {
  let n = 0;
  for (const m of all) {
    const st = m.status ?? '';
    if (MAKING.test(st) || WAITING.test(st)) n++;
    else if (SCHEDULED.test(st) && (!m.publish_at || Date.parse(m.publish_at) > now)) n++;
  }
  return n;
}

/** The runway target in Shorts: `days` days' worth at this many posting days a week. */
export function runwayTarget(days: number, postingDaysPerWeek: number): number {
  return Math.max(1, Math.ceil((Math.max(1, days) * Math.max(1, postingDaysPerWeek)) / 7));
}

/** How many teams the daily run should start today (0 = the runway is full: everyone rests). */
export function teamsToStart(runway: number, target: number, teamsReady: number): number {
  return Math.max(0, Math.min(teamsReady, target - runway));
}

/** Buffer refused a post because its queue/plan limit is full (rather than a real error). */
export function isBufferFullError(message: string): boolean {
  return /(queue|scheduled posts?|post) (is )?(full|limit)|limit (of|reached)|maximum (number of )?(scheduled )?posts|too many (scheduled )?posts|upgrade (your plan|to)/i.test(message);
}
