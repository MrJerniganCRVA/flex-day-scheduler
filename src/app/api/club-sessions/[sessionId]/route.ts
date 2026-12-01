import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import prisma from "@/lib/prisma";
import { updateClubSessionPerDaySchema } from "@/lib/validations";
import {
  SESSION_EVENTS_SELECT,
  resyncSessionEvents,
  withdrawEvents,
} from "@/lib/session-calendar";
import { resolveRoomName } from "@/lib/session-event";
import { getOccupiedRoomIds } from "@/lib/scheduling";
import { isClubManager } from "@/lib/auth-helpers";
import type { Role } from "@prisma/client";

async function resolveOwnerAndSession(sessionId: string, userId: string, userRole: Role) {
  const clubSession = await prisma.clubSession.findUnique({
    where: { id: sessionId },
    include: {
      club: {
        select: {
          name: true,
          maxCapacity: true,
          ownerId: true,
          defaultRoom: { select: { id: true, name: true, capacity: true } },
          cosponsorId: true,
        },
      },
      flexDay: { select: { date: true } },
      sessionEvents: { select: SESSION_EVENTS_SELECT },
    },
  });
  if (!clubSession) return { error: "Session not found", status: 404, clubSession: null };

  const isOneOffOwner = clubSession.oneOffOwnerId === userId;
  const canManageClub = clubSession.club
    ? isClubManager(clubSession.club, userId, userRole)
    : userRole === "ADMIN";

  if (!canManageClub && !isOneOffOwner) {
    return { error: "Forbidden", status: 403, clubSession: null };
  }

  return { error: null, status: 200, clubSession };
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { sessionId } = await params;

  const { error, status, clubSession } = await resolveOwnerAndSession(
    sessionId,
    session.user.id,
    session.user.role
  );
  if (error || !clubSession) {
    return NextResponse.json({ error }, { status });
  }

  const body = await request.json();
  const parsed = updateClubSessionPerDaySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  if (parsed.data.roomOverrideId) {
    const room = await prisma.room.findUnique({
      where: { id: parsed.data.roomOverrideId },
      select: { id: true, name: true, capacity: true },
    });
    if (!room) {
      return NextResponse.json({ error: "Room not found" }, { status: 404 });
    }
    // Same rule as the club-scoped session route: the room must hold the
    // session's seats. Checked against the capacity after this edit, so lowering
    // the day's capacity and moving in one request works.
    const seats =
      "capacityOverride" in parsed.data
        ? (parsed.data.capacityOverride ?? clubSession.club?.maxCapacity ?? null)
        : (clubSession.capacityOverride ?? clubSession.club?.maxCapacity ?? null);
    if (seats !== null && room.capacity < seats) {
      return NextResponse.json(
        {
          error: `${room.name} holds ${room.capacity}, but this session has ${seats} seats. Lower the session's capacity for this day (Edit) before moving it here.`,
        },
        { status: 400 }
      );
    }
  }

  // Prevent double-booking a room during an overlapping rotation on this flex day
  const finalRoomId =
    "roomOverrideId" in parsed.data
      ? (parsed.data.roomOverrideId ?? clubSession.club?.defaultRoom?.id ?? null)
      : (clubSession.roomOverrideId ?? clubSession.club?.defaultRoom?.id ?? null);
  const finalRotations = parsed.data.rotations ?? clubSession.rotations;
  if (finalRoomId) {
    const occupiedRoomIds = await getOccupiedRoomIds({
      flexDayId: clubSession.flexDayId,
      rotations: finalRotations,
      excludeSessionId: sessionId,
    });
    if (occupiedRoomIds.has(finalRoomId)) {
      return NextResponse.json(
        {
          error: "Selected room is already in use during one of these rotations on this flex day",
        },
        { status: 409 }
      );
    }
  }

  // Validate capacityOverride does not exceed the applicable room's capacity
  if ("capacityOverride" in parsed.data && parsed.data.capacityOverride != null) {
    // Resolve which room applies: new override from body > existing session override > club default room
    const effectiveRoomId =
      "roomOverrideId" in parsed.data
        ? (parsed.data.roomOverrideId ?? null)
        : (clubSession.roomOverrideId ?? null);

    let roomCapacity: number | null = null;
    if (effectiveRoomId) {
      const room = await prisma.room.findUnique({
        where: { id: effectiveRoomId },
        select: { capacity: true },
      });
      roomCapacity = room?.capacity ?? null;
    } else if (clubSession.club?.defaultRoom) {
      roomCapacity = clubSession.club.defaultRoom.capacity;
    }

    if (roomCapacity !== null && parsed.data.capacityOverride > roomCapacity) {
      return NextResponse.json(
        {
          error: `Capacity override (${parsed.data.capacityOverride}) exceeds room capacity (${roomCapacity})`,
        },
        { status: 400 }
      );
    }
  }

  const updateData: Record<string, unknown> = {};
  if (parsed.data.rotations !== undefined) updateData.rotations = parsed.data.rotations;
  if ("roomOverrideId" in parsed.data) updateData.roomOverrideId = parsed.data.roomOverrideId ?? null;
  if ("capacityOverride" in parsed.data) updateData.capacityOverride = parsed.data.capacityOverride ?? null;

  const updated = await prisma.clubSession.update({
    where: { id: sessionId },
    data: updateData,
    select: {
      id: true,
      rotations: true,
      roomOverrideId: true,
      capacityOverride: true,
      roomOverride: { select: { name: true } },
    },
  });

  // Invites already sent (a finalized day) carry the room as their location, so
  // a room or rotation change has to reach them too.
  const roomChanged =
    "roomOverrideId" in parsed.data &&
    (parsed.data.roomOverrideId ?? null) !== clubSession.roomOverrideId;
  const rotationsChanged = parsed.data.rotations !== undefined;
  if ((roomChanged || rotationsChanged) && clubSession.sessionEvents.length > 0) {
    void resyncSessionEvents({
      events: clubSession.sessionEvents,
      rotations: updated.rotations,
      name: clubSession.title ?? clubSession.club?.name ?? "Session",
      roomName: resolveRoomName({
        roomOverride: updated.roomOverride,
        club: clubSession.club ? { defaultRoom: clubSession.club.defaultRoom } : null,
      }),
      flexDayDate: clubSession.flexDay.date,
      context: `Edited session ${sessionId}`,
    });
  }

  return NextResponse.json(updated);
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { sessionId } = await params;

  const { error, status, clubSession } = await resolveOwnerAndSession(
    sessionId,
    session.user.id,
    session.user.role
  );
  if (error || !clubSession) {
    return NextResponse.json({ error }, { status });
  }

  // Read the events before deleting: the rows cascade away with the session, and
  // after that there is no record of what to cancel. A session linked across
  // rotations has one per block, each on its covering teacher's calendar.
  const eventsToCancel = clubSession.sessionEvents;

  await prisma.clubSession.delete({ where: { id: sessionId } });

  void withdrawEvents(eventsToCancel, `Deleted session ${sessionId}`);

  return new NextResponse(null, { status: 204 });
}
