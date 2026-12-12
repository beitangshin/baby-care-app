// Optimistic-concurrency check for whole-snapshot writes.
//
// New clients send `X-Baby-Care-Base-Revision: <generation>:<revision>`
// (or `none` when they loaded an empty server) naming the snapshot their
// write is based on. If the stored snapshot has moved on since then, the
// write is rejected with a conflict instead of silently overwriting the
// other device's changes. Clients that send no header (older builds, the
// migration script) keep the previous last-writer-wins behavior.

export const BASE_REVISION_HEADER = "x-baby-care-base-revision";

export function formatBaseRevision(snapshot) {
  if (!snapshot) return "none";
  return `${snapshot.generation}:${snapshot.revision}`;
}

/**
 * @returns {{ ok: true } | { ok: false, malformed: true } |
 *   { ok: false, conflict: true, current: string }}
 */
export function checkBaseRevision(headerValue, currentSnapshot) {
  if (headerValue === undefined) return { ok: true };
  const current = formatBaseRevision(currentSnapshot);
  if (headerValue === "none") {
    return current === "none" ? { ok: true } : { ok: false, conflict: true, current };
  }
  if (typeof headerValue !== "string" || !/^\d+:\d+$/.test(headerValue)) {
    return { ok: false, malformed: true };
  }
  return headerValue === current ? { ok: true } : { ok: false, conflict: true, current };
}
