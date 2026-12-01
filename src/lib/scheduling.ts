import prisma from "@/lib/prisma";
import { enrollRequiredMembers } from "@/lib/required-members-io";
import type { RotationSlot } from "@prisma/client";
import {
  desiredSessionShapes,
  planReconcile,
  type ReconcileReport,
  type ReconcileSkip,
} from "@/lib/reconcile";
import { findMissingFlexDays, type MissingFlexDay } from "@/lib/missing-sessions";
import { findRoomClashes, occupiedRoomIds } from "@/lib/room-occupancy";

export {
  desiredSessionShapes,
  planReconcile,
  type ReconcileReport,
  type ReconcileSkip,
};

/**
 * Room ids occupied by another ClubSession on the given flex day whose
 * rotations overlap the given ones. Each session's occupied room resolves
 * to its roomOverrideId if set, else its club's defaultRoomId (one-off
 * sessions always carry a roomOverrideId and have no club). See
 * src/lib/room-occupancy.ts for the logic itself.
 */
export async function getOccupiedRoomIds(params: {
  flexDayId: string;
  rotations: RotationSlot[];
  excludeSessionId?: string;
}): Promise<Set<string>> {
  const { flexDayId, rotations, excludeSessionId } = params;
  if (rotations.length === 0) return new Set();

  const sessions = await prisma.clubSession.findMany({
    where: { flexDayId, rotations: { hasSome: rotations } },
    select: {
      id: true,
      rotations: true,
      roomOverrideId: true,
      club: { select: { defaultRoomId: true } },
    },
  });

  return occupiedRoomIds(sessions, rotations, excludeSessionId);
}

/**
 * Other clubs that use each room as their default room during an overlapping
 * default rotation, keyed by room id. Day-agnostic — used when picking a club's
 * recurring default room, before any specific flex day exists.
 *
 * Informational only. Two clubs may share a default room: one of them often
 * does not meet on a given day (its teacher deletes that session) or runs in a
 * different block. Where both do land in the same room and rotation, the clash
 * is flagged on that Flex Day for an admin to resolve (findRoomClashes).
 */
export async function getDefaultRoomSharers(params: {
  rotations: RotationSlot[];
  excludeClubId?: string;
}): Promise<Map<string, string[]>> {
  const { rotations, excludeClubId } = params;
  const sharers = new Map<string, string[]>();
  if (rotations.length === 0) return sharers;

  const clubs = await prisma.club.findMany({
    where: {
      ...(excludeClubId ? { id: { not: excludeClubId } } : {}),
      defaultRoomId: { not: null },
      defaultRotations: { hasSome: rotations },
    },
    select: { name: true, defaultRoomId: true },
    orderBy: { name: "asc" },
  });

  for (const c of clubs) {
    const list = sharers.get(c.defaultRoomId!) ?? [];
    list.push(c.name);
    sharers.set(c.defaultRoomId!, list);
  }
  return sharers;
}

export interface DefaultRoomClash {
  flexDayId: string;
  date: Date;
  rotation: RotationSlot;
  otherSessionNames: string[];
}

/**
 * Apply a change of a club's default room so that it only affects the future.
 *
 * A session with no override reads its room live from the club's default, so
 * without this a default change silently rewrote every past session's room as
 * well. Past sessions (flex days before today) with no override are pinned to the
 * old default here, before the club row changes. Future sessions with no override
 * then follow the new default; sessions an admin moved for one day keep their
 * override.
 *
 * Call before updating Club.defaultRoomId. Returns how many sessions were pinned.
 */
export async function pinPastSessionsToRoom(params: {
  clubId: string;
  oldDefaultRoomId: string | null;
}): Promise<number> {
  const { clubId, oldDefaultRoomId } = params;
  if (!oldDefaultRoomId) return 0;
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const { count } = await prisma.clubSession.updateMany({
    where: {
      clubId,
      roomOverrideId: null,
      flexDay: { date: { lt: today } },
    },
    data: { roomOverrideId: oldDefaultRoomId },
  });
  return count;
}

/**
 * After a club's default room changed: the future flex days on which one of the
 * club's default-following sessions now shares a room and rotation with another
 * session, so the admin can be told which days need a fix.
 */
export async function findFutureDefaultRoomClashes(clubId: string): Promise<DefaultRoomClash[]> {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  const flexDays = await prisma.flexDay.findMany({
    where: {
      date: { gte: today },
      isActive: true,
      clubSessions: { some: { clubId, roomOverrideId: null } },
    },
    select: {
      id: true,
      date: true,
      clubSessions: {
        select: {
          id: true,
          title: true,
          clubId: true,
          rotations: true,
          roomOverrideId: true,
          club: { select: { name: true, defaultRoomId: true } },
        },
      },
    },
    orderBy: { date: "asc" },
  });

  const result: DefaultRoomClash[] = [];
  for (const fd of flexDays) {
    const mine = new Set(
      fd.clubSessions
        .filter((s) => s.clubId === clubId && s.roomOverrideId === null)
        .map((s) => s.id)
    );
    for (const clash of findRoomClashes(fd.clubSessions)) {
      if (!clash.sessionIds.some((id) => mine.has(id))) continue;
      const otherSessionNames = fd.clubSessions
        .filter((s) => clash.sessionIds.includes(s.id) && s.clubId !== clubId)
        .map((s) => s.title ?? s.club?.name ?? "Session");
      result.push({
        flexDayId: fd.id,
        date: fd.date,
        rotation: clash.rotation,
        otherSessionNames,
      });
    }
  }
  return result;
}

/**
 * Create the ClubSession row(s) for a club auto-scheduled onto one flex day.
 * Linked clubs get a single session spanning all default rotations (shared
 * roster); unlinked clubs get one independent session per rotation. Never
 * touches Google Calendar — event creation is deferred to finalize.
 *
 * The club's required members are enrolled into whatever this creates. That
 * belongs here rather than in the two callers (POST /api/flex-days and
 * POST /api/clubs) because a required member who is only enrolled on some of the
 * paths that make sessions is worse than one who is never enrolled at all — the
 * roster looks right until the one day it doesn't.
 */
export async function createAutoScheduledSessions(
  club: {
    id: string;
    defaultRotations: RotationSlot[];
    linkedRotations: boolean;
  },
  flexDayId: string
) {
  const sessions = club.linkedRotations
    ? [
        await prisma.clubSession.create({
          data: {
            flexDayId,
            clubId: club.id,
            rotations: club.defaultRotations,
          },
        }),
      ]
    : await Promise.all(
        club.defaultRotations.map((rotation) =>
          prisma.clubSession.create({
            data: {
              flexDayId,
              clubId: club.id,
              rotations: [rotation],
            },
          })
        )
      );

  await enrollRequiredMembers({
    clubId: club.id,
    sessionIds: sessions.map((s) => s.id),
  });

  return sessions;
}

/**
 * Bring a club's sessions on all future flex days into line with its current
 * default rotations.
 *
 * Sessions were previously only ever generated at creation time — when a flex day
 * was added, or when a club was created. Editing a club's rotations afterwards
 * changed the Club row and nothing else, so a club whose sessions already existed
 * stayed frozen in its original shape forever. This is the missing third entry
 * point.
 *
 * Past flex days are never touched: their sessions are history.
 */
export async function reconcileFutureSessions(club: {
  id: string;
  defaultRotations: RotationSlot[];
  linkedRotations: boolean;
}): Promise<ReconcileReport> {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  const flexDays = await prisma.flexDay.findMany({
    where: { date: { gte: today }, isActive: true },
    select: {
      id: true,
      date: true,
      isFinalized: true,
      clubSessions: {
        where: { clubId: club.id },
        select: {
          id: true,
          rotations: true,
          _count: { select: { signups: true, sessionEvents: true } },
        },
      },
    },
    orderBy: { date: "asc" },
  });

  const desired = desiredSessionShapes(club);

  const report: ReconcileReport = {
    created: 0,
    deleted: 0,
    flexDaysTouched: 0,
    skipped: [],
  };

  for (const flexDay of flexDays) {
    const { toCreate, toDelete, skipped } = planReconcile({
      existing: flexDay.clubSessions,
      desired,
      flexDayFinalized: flexDay.isFinalized,
      flexDayDate: flexDay.date,
    });

    report.skipped.push(...skipped);
    if (toCreate.length === 0 && toDelete.length === 0) continue;

    // One transaction per flex day: a failure part-way through leaves earlier
    // days correct rather than rolling back the whole sweep.
    const createdIds = await prisma.$transaction(async (tx) => {
      if (toDelete.length > 0) {
        await tx.clubSession.deleteMany({ where: { id: { in: toDelete } } });
      }
      const ids: string[] = [];
      for (const rotations of toCreate) {
        const created = await tx.clubSession.create({
          data: { flexDayId: flexDay.id, clubId: club.id, rotations },
        });
        ids.push(created.id);
      }
      return ids;
    });

    // Reshaping a club's rotations makes new sessions, and a required member
    // belongs in those too — otherwise editing a club silently drops its
    // mandatory roster for every day it touches.
    if (createdIds.length > 0) {
      await enrollRequiredMembers({ clubId: club.id, sessionIds: createdIds });
    }

    report.created += toCreate.length;
    report.deleted += toDelete.length;
    report.flexDaysTouched += 1;
  }

  return report;
}

/**
 * Upcoming, unfinalized Flex Days on which this club is missing one of its
 * default rotations, for the club page's "add a session back" panel. See
 * findMissingFlexDays.
 */
export async function loadMissingFlexDays(club: {
  id: string;
  defaultRotations: RotationSlot[];
}): Promise<MissingFlexDay[]> {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  const flexDays = await prisma.flexDay.findMany({
    where: { date: { gte: today }, isActive: true },
    select: {
      id: true,
      date: true,
      label: true,
      isFinalized: true,
      clubSessions: {
        where: { clubId: club.id },
        select: { rotations: true },
      },
    },
    orderBy: { date: "asc" },
  });

  return findMissingFlexDays({
    defaultRotations: club.defaultRotations,
    flexDays: flexDays.map((fd) => ({ ...fd, sessions: fd.clubSessions })),
  });
}
