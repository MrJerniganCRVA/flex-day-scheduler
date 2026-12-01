import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import prisma from "@/lib/prisma";
import { getDefaultRoomSharers, getOccupiedRoomIds } from "@/lib/scheduling";
import type { RotationSlot } from "@prisma/client";

const VALID_ROTATIONS = new Set<string>(["FLEX_1", "FLEX_2", "FLEX_3"]);

/**
 * GET /api/rooms?rotations=FLEX_1&rotations=FLEX_2&flexDayId=<id>&excludeClubId=<id>&excludeSessionId=<id>
 *
 * Returns active rooms available for the given rotation(s):
 * - flexDayId given: excludes rooms occupied by another ClubSession on that
 *   same day whose rotations overlap (session-level, precise availability).
 * - rotations given without flexDayId: returns every active room, each with
 *   `sharedWith` — the names of other clubs using it as their default room in
 *   an overlapping rotation (used while picking a club's default room). Shared
 *   defaults are allowed; a real same-day clash is flagged on the Flex Day.
 * - neither given: returns all active rooms unfiltered.
 *
 * excludeClubId/excludeSessionId let the club/session being edited keep
 * seeing its own currently-assigned room in the list.
 * Accessible to TEACHER and ADMIN.
 */
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user || session.user.role === "STUDENT") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { searchParams } = new URL(req.url);
  const excludeClubId = searchParams.get("excludeClubId") ?? undefined;
  const excludeSessionId = searchParams.get("excludeSessionId") ?? undefined;
  const flexDayId = searchParams.get("flexDayId") ?? undefined;
  const rotations = searchParams
    .getAll("rotations")
    .filter((r): r is RotationSlot => VALID_ROTATIONS.has(r));

  const rooms = await prisma.room.findMany({
    where: { isActive: true },
    select: { id: true, name: true, capacity: true },
    orderBy: { name: "asc" },
  });

  if (flexDayId && rotations.length > 0) {
    const occupied = await getOccupiedRoomIds({
      flexDayId,
      rotations,
      excludeSessionId,
    });
    return NextResponse.json(rooms.filter((r) => !occupied.has(r.id)));
  }

  if (rotations.length > 0) {
    // Default-room picking: nothing is hidden. A room another club already uses
    // as its default is still offered, labelled with who shares it — the two
    // clubs only actually clash on a day both meet in the same block, and that
    // is flagged on the Flex Day itself.
    const sharers = await getDefaultRoomSharers({ rotations, excludeClubId });
    return NextResponse.json(
      rooms.map((r) => ({ ...r, sharedWith: sharers.get(r.id) ?? [] }))
    );
  }

  return NextResponse.json(rooms);
}
