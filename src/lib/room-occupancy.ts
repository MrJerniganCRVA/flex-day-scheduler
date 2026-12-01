import type { RotationSlot } from "@prisma/client";

/**
 * Pure room-occupancy logic for one Flex Day, shared by the server (double-book
 * checks in the session routes) and the admin Rooms board (which already holds
 * every session of the day and so can work out free rooms without a round trip).
 *
 * A session's room is its per-day override if it has one, else its club's
 * default room. One-off sessions have no club and always carry an override.
 */
export interface RoomSessionRef {
  id: string;
  rotations: RotationSlot[];
  roomOverrideId: string | null;
  club: { defaultRoomId: string | null } | null;
}

export function effectiveRoomId(session: RoomSessionRef): string | null {
  return session.roomOverrideId ?? session.club?.defaultRoomId ?? null;
}

/**
 * Rooms taken by any of `sessions` during any of `rotations`, except the
 * session being edited — so it keeps seeing its own room as available.
 */
export function occupiedRoomIds(
  sessions: RoomSessionRef[],
  rotations: RotationSlot[],
  excludeSessionId?: string
): Set<string> {
  const occupied = new Set<string>();
  if (rotations.length === 0) return occupied;
  const wanted = new Set(rotations);
  for (const s of sessions) {
    if (s.id === excludeSessionId) continue;
    if (!s.rotations.some((r) => wanted.has(r))) continue;
    const roomId = effectiveRoomId(s);
    if (roomId) occupied.add(roomId);
  }
  return occupied;
}

export interface RoomClash {
  roomId: string;
  rotation: RotationSlot;
  sessionIds: string[];
}

/**
 * Every room/rotation pair that two or more sessions on the same day resolve to.
 *
 * These can legitimately exist: two clubs may share a default room (they rarely
 * both meet in the same block), and auto-scheduling puts every club on every new
 * Flex Day. The clash is surfaced for an admin to resolve rather than prevented.
 */
export function findRoomClashes(sessions: RoomSessionRef[]): RoomClash[] {
  const byKey = new Map<string, RoomClash>();
  for (const s of sessions) {
    const roomId = effectiveRoomId(s);
    if (!roomId) continue;
    // A session's rotations array should be distinct, but don't count a
    // duplicated entry as the session clashing with itself.
    for (const rotation of new Set(s.rotations)) {
      const key = `${roomId}:${rotation}`;
      const entry = byKey.get(key) ?? { roomId, rotation, sessionIds: [] };
      entry.sessionIds.push(s.id);
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()].filter((c) => c.sessionIds.length > 1);
}

