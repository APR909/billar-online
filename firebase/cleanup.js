"use strict";

const GRACE_MS = 15 * 60 * 1000;
const PAGE_SIZE = 100;

function abandoned(room, cutoff) {
  if (!room || !(room.createdAt <= cutoff)) return false;
  return Object.values(room.players ?? {}).every(player => {
    const presence = player.presence;
    return !presence?.connections && (presence?.disconnectedAt ?? room.createdAt) <= cutoff;
  });
}

async function cleanRooms(rooms, now = Date.now()) {
  const cutoff = now - GRACE_MS;
  let cursor;
  let removed = 0;
  for (;;) {
    let query = rooms.orderByKey();
    if (cursor) query = query.startAfter(cursor);
    const page = await query.limitToFirst(PAGE_SIZE).once("value");
    const candidates = [];
    page.forEach(snapshot => {
      cursor = snapshot.key;
      if (abandoned(snapshot.val(), cutoff)) candidates.push(snapshot.ref);
    });
    for (const ref of candidates) {
      // Never delete from the stale scan: a player may already have rejoined
      // (or the code might have been reused) when the transaction runs.
      // An uncached initial null must reach the server for a compare/retry.
      const result = await ref.transaction(current => current == null || abandoned(current, cutoff) ? null : undefined);
      if (result.committed) removed++;
    }
    if (page.numChildren() < PAGE_SIZE) return removed;
  }
}

module.exports = { cleanRooms };
