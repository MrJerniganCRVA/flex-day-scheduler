import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import prisma from "@/lib/prisma";
import { updateClubSchema } from "@/lib/validations";
import {
  findFutureDefaultRoomClashes,
  pinPastSessionsToRoom,
  reconcileFutureSessions,
} from "@/lib/scheduling";
import { SESSION_EVENTS_SELECT, resyncSessionEvents } from "@/lib/session-calendar";
import { isClubManager } from "@/lib/auth-helpers";
import { isBeforeSignupOpens } from "@/lib/flex-day-utils";
import type { Role, RotationSlot } from "@prisma/client";

async function checkClubAccess(clubId: string, userId: string, role: Role) {
  const club = await prisma.club.findUnique({ where: { id: clubId } });
  if (!club) return null;
  if (!isClubManager(club, userId, role)) return null;
  return club;
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ clubId: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { clubId } = await params;

  const club = await prisma.club.findUnique({
    where: { id: clubId },
    include: {
      owner: { select: { id: true, name: true, email: true } },
      clubSessions: {
        include: {
          flexDay: { select: { id: true, date: true, label: true } },
          _count: { select: { signups: true } },
        },
        orderBy: { flexDay: { date: "asc" } },
      },
    },
  });

  if (!club) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return NextResponse.json(club);
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ clubId: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { clubId } = await params;
  const club = await checkClubAccess(clubId, session.user.id, session.user.role);
  if (!club) {
    return NextResponse.json({ error: "Not found or forbidden" }, { status: 404 });
  }

  const body = await request.json();
  const parsed = updateClubSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  // Validate that club capacity doesn't exceed room capacity
  // Need to check both current and updated values
  const { defaultRoomId: newRoomId, maxCapacity: newMaxCapacity } = parsed.data;

  // Determine final values after update
  const finalRoomId = newRoomId !== undefined ? newRoomId : club.defaultRoomId;
  const finalMaxCapacity = newMaxCapacity !== undefined ? newMaxCapacity : club.maxCapacity;
  if (newRoomId !== undefined || newMaxCapacity !== undefined) {
    // If there's a room, validate capacity constraint
    if (finalRoomId && finalMaxCapacity) {
      const room = await prisma.room.findUnique({
        where: { id: finalRoomId },
        select: { capacity: true, name: true },
      });

      if (!room) {
        return NextResponse.json(
          { error: "Selected room not found" },
          { status: 404 }
        );
      }

      if (finalMaxCapacity > room.capacity) {
        return NextResponse.json(
          {
            error: `Club capacity (${finalMaxCapacity}) cannot exceed room capacity (${room.capacity} for ${room.name})`,
          },
          { status: 400 }
        );
      }
    }
  }

  // A room that is already another club's default room is no longer refused.
  // Clubs sharing a default only clash on a day both meet in the same block;
  // those days are reported in the response and flagged on the Flex Day.
  const roomChanged =
    newRoomId !== undefined && (newRoomId ?? null) !== club.defaultRoomId;

  // Only admin can reassign ownership; strip ownerId from non-admin updates.
  // `ownerId: null` from an admin is meaningful — it clears the owner, making the
  // club admin-managed with no permanent teacher — so this distinguishes an
  // explicit null from an absent key.
  // The limited signup window is an admin decision too.
  const {
    ownerId: newOwnerId,
    cosponsorId,
    limitedSignupWindow,
    ...updateData
  } = parsed.data;
  const limitedWindowProvided =
    session.user.role === "ADMIN" && limitedSignupWindow !== undefined;
  const ownerIdProvided =
    session.user.role === "ADMIN" && newOwnerId !== undefined;
  const finalOwnerId = ownerIdProvided ? newOwnerId : club.ownerId;

  const finalData: Parameters<typeof prisma.club.update>[0]["data"] = {
    ...updateData,
    ...(ownerIdProvided ? { ownerId: newOwnerId } : {}),
    ...(limitedWindowProvided ? { limitedSignupWindow } : {}),
  };

  // Any club manager can edit the cosponsor. Null it out if it matches the
  // resolved owner so a club never lists its own owner as its cosponsor too.
  if (cosponsorId !== undefined) {
    finalData.cosponsorId = cosponsorId && cosponsorId !== finalOwnerId ? cosponsorId : null;
  }

  const rotationsChanged =
    parsed.data.defaultRotations !== undefined &&
    !sameRotationSet(parsed.data.defaultRotations, club.defaultRotations);
  const linkedChanged =
    parsed.data.linkedRotations !== undefined &&
    parsed.data.linkedRotations !== club.linkedRotations;

  // A default-room change applies to the future only. Past sessions that were
  // following the old default are pinned to it first, so history keeps the room
  // it actually used; days moved individually keep their own room.
  if (roomChanged) {
    await pinPastSessionsToRoom({ clubId, oldDefaultRoomId: club.defaultRoomId });
  }

  const updated = await prisma.club.update({
    where: { id: clubId },
    data: finalData,
  });

  // Switching the limited window on would mean little if students kept the
  // seats they had already booked months ahead, so release every ordinary
  // signup on a Flex Day whose window has not opened yet. Required-member
  // signups stay: those are placements, not choices.
  let clearedSignups = 0;
  if (limitedWindowProvided && limitedSignupWindow && !club.limitedSignupWindow) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const futureSessions = await prisma.clubSession.findMany({
      where: { clubId, flexDay: { date: { gte: today } } },
      select: { id: true, flexDay: { select: { date: true } } },
    });
    const notYetOpenIds = futureSessions
      .filter((cs) => isBeforeSignupOpens(cs.flexDay.date))
      .map((cs) => cs.id);
    if (notYetOpenIds.length > 0) {
      const { count } = await prisma.signup.deleteMany({
        where: { clubSessionId: { in: notYetOpenIds }, forced: false },
      });
      clearedSignups = count;
    }
  }

  // Sessions used to be generated only when a club or a flex day was created, so
  // editing a club's rotations left every already-scheduled session untouched.
  // Propagate the change forward now.
  const reconcile =
    rotationsChanged || linkedChanged
      ? await reconcileFutureSessions({
          id: updated.id,
          defaultRotations: updated.defaultRotations,
          linkedRotations: updated.linkedRotations,
        })
      : null;

  // Upcoming sessions that follow the default have just moved room. Any that
  // already have invites (a finalized day) get their location updated.
  if (roomChanged) {
    await resyncDefaultRoomEvents({ clubId, clubName: updated.name, defaultRoomId: updated.defaultRoomId });
  }

  const roomClashes =
    updated.defaultRoomId && (roomChanged || rotationsChanged || linkedChanged)
      ? await findFutureDefaultRoomClashes(clubId)
      : [];

  return NextResponse.json({ ...updated, reconcile, clearedSignups, roomClashes });
}

/**
 * Update the calendar invites of this club's upcoming sessions that follow its
 * default room, after the default changed. Sessions moved for the day keep their
 * own room, and their invites are already right.
 */
async function resyncDefaultRoomEvents(params: {
  clubId: string;
  clubName: string;
  defaultRoomId: string | null;
}) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  const [room, sessions] = await Promise.all([
    params.defaultRoomId
      ? prisma.room.findUnique({ where: { id: params.defaultRoomId }, select: { name: true } })
      : null,
    prisma.clubSession.findMany({
      where: {
        clubId: params.clubId,
        roomOverrideId: null,
        flexDay: { date: { gte: today } },
        sessionEvents: { some: {} },
      },
      select: {
        id: true,
        rotations: true,
        flexDay: { select: { date: true } },
        sessionEvents: { select: SESSION_EVENTS_SELECT },
      },
    }),
  ]);

  for (const s of sessions) {
    void resyncSessionEvents({
      events: s.sessionEvents,
      rotations: s.rotations,
      name: params.clubName,
      roomName: room?.name ?? null,
      flexDayDate: s.flexDay.date,
      context: `Default room change for club ${params.clubId}, session ${s.id}`,
    });
  }
}

/** Order-insensitive rotation-set comparison. */
function sameRotationSet(a: RotationSlot[], b: RotationSlot[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((r, i) => r === sb[i]);
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ clubId: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { clubId } = await params;
  const club = await checkClubAccess(clubId, session.user.id, session.user.role);
  if (!club) {
    return NextResponse.json({ error: "Not found or forbidden" }, { status: 404 });
  }

  // Deleting the club cascades its sessions away, and each session's events are
  // withdrawn by the session delete path. There is no club-owned calendar left to
  // remove — invites live on the covering teachers' own calendars.
  await prisma.club.delete({ where: { id: clubId } });

  return new NextResponse(null, { status: 204 });
}
