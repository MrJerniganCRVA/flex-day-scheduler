import prisma from "@/lib/prisma";
import Link from "next/link";
import { ALL_ROTATIONS, ROTATION_LABELS } from "@/types";
import { resolveRoomName } from "@/lib/session-event";
import type { RotationSlot } from "@prisma/client";
import SessionAttendanceForm from "@/components/sessions/SessionAttendanceForm";
import RotationClashNotice from "@/components/sessions/RotationClashNotice";
import OutToggle from "@/components/sessions/OutToggle";
import StepBackUndo from "@/components/sessions/StepBackUndo";
import {
  SESSION_ABSENCES_INCLUDE,
  SESSION_COVERAGE_SELECT,
  findTeacherClashes,
  isTeacherAssigned,
  sessionPlacement,
  sessionRef,
} from "@/lib/coverage";
import { mySessionsFilter } from "@/lib/my-sessions";
import { sortByLastName } from "@/lib/student-name";

/**
 * One person's own Flex Day: the rotations they are expected in, the duty posts
 * they are on, and the rosters they have to take.
 *
 * Lived inline on the teacher dashboard until admins needed it too. An admin can
 * own a club and be assigned a duty post exactly like a teacher — the Coverage
 * page picks teachers with `role: { in: ["TEACHER","ADMIN"] }` — but the admin
 * dashboard only ever showed school-wide placement stats, so an admin on hallway
 * duty had to visit /teacher to find that out. Rather than a second, drifting
 * copy of the same three columns, both dashboards render this.
 */

const SESSION_INCLUDE = {
  roomOverride: { select: { name: true } },
  club: {
    select: {
      id: true,
      name: true,
      maxCapacity: true,
      ownerId: true,
      cosponsorId: true,
      defaultRoom: { select: { name: true } },
    },
  },
  rotationCoverage: { select: SESSION_COVERAGE_SELECT },
  ...SESSION_ABSENCES_INCLUDE,
  signups: {
    select: {
      id: true,
      attended: true,
      student: { select: { id: true, name: true } },
    },
    orderBy: { student: { name: "asc" } },
  },
  _count: { select: { signups: true } },
} as const;

async function loadFlexDay(userId: string, flexDayId?: string) {
  const where = mySessionsFilter(userId);

  if (flexDayId) {
    return prisma.flexDay.findUnique({
      where: { id: flexDayId },
      include: { clubSessions: { where, include: SESSION_INCLUDE } },
    });
  }

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  return prisma.flexDay.findFirst({
    where: { date: { gte: today }, isActive: true },
    orderBy: { date: "asc" },
    include: { clubSessions: { where, include: SESSION_INCLUDE } },
  });
}

type LoadedFlexDay = NonNullable<Awaited<ReturnType<typeof loadFlexDay>>>;
type MySession = LoadedFlexDay["clubSessions"][number];

export default async function MyFlexDay({
  userId,
  flexDayId,
  newSessionHref,
  hideWhenEmpty = false,
  showDayHeader = true,
}: {
  userId: string;
  /**
   * Skip the "soonest active day" lookup and use this day instead. The admin
   * dashboard has already resolved it for its school-wide card, and passing it
   * down is what stops the two halves of that page describing different days.
   */
  flexDayId?: string;
  /** Where "+ Schedule a session for this day" points. Omitted hides the link. */
  newSessionHref?: string;
  /** Render nothing when there is no upcoming Flex Day, instead of an empty state. */
  hideWhenEmpty?: boolean;
  /**
   * Show the "Next Flex Day" eyebrow and the date. Off for a caller that has
   * already named the day directly above — the admin dashboard would otherwise
   * print the same date three times down one screen.
   */
  showDayHeader?: boolean;
}) {
  const nextFlexDay = await loadFlexDay(userId, flexDayId);

  if (!nextFlexDay) {
    return hideWhenEmpty ? null : (
      <div className="rounded-xl border border-dashed border-gray-300 dark:border-gray-600 p-10 text-center text-gray-400 dark:text-gray-500">
        No upcoming Flex Days scheduled yet.
      </div>
    );
  }

  // Duty posts this person is on for that day. Read-only here: someone who
  // doesn't know they're on hallway duty won't turn up, which defeats the point
  // of tracking it, but changing an assignment is an admin's job on the Coverage
  // page — a duty post has no equivalent of stepping back from a club.
  const myDuties = await prisma.dutyAssignment.findMany({
    where: { flexDayId: nextFlexDay.id, teacherId: userId },
    select: {
      rotation: true,
      dutyPost: { select: { name: true, location: true } },
    },
  });
  const dutyByRotation = new Map(myDuties.map((d) => [d.rotation, d.dutyPost]));

  const iAmAbsentFrom = (cs: MySession, slot: RotationSlot) =>
    cs.teacherAbsences.some((a) => a.teacherId === userId && a.rotation === slot);

  // Blocks this person is out for altogether — sick, in a meeting, off site. A
  // different record from stepping back from one club: it covers every
  // placement in the block, duty posts included.
  const myOutRotations = new Set(
    (
      await prisma.teacherFlexAbsence.findMany({
        where: { flexDayId: nextFlexDay.id, teacherId: userId },
        select: { rotation: true },
      })
    ).map((a) => a.rotation)
  );
  const outAllDay = ALL_ROTATIONS.every((r) => myOutRotations.has(r));

  // Someone expected by two sessions in the same rotation cannot attend both.
  //
  // Shares its implementation with the admin Coverage page, which grew the same
  // warning later. Two hand-rolled groupings would be two chances to disagree
  // about who is double-booked — the same argument the module header makes about
  // resolving coverage itself. Filtered to this person because the query above
  // is already scoped to sessions they are attached to.
  //
  // Absences are subtracted inside resolveSessionCoverage, so a session they
  // have already stepped back from still shows here (they can undo it) but stops
  // counting toward a clash.
  const sessionsById = new Map(nextFlexDay.clubSessions.map((cs) => [cs.id, cs]));
  const clashes = new Map<RotationSlot, MySession[]>();
  for (const clash of findTeacherClashes(
    nextFlexDay.clubSessions.map(sessionPlacement),
    ALL_ROTATIONS as RotationSlot[]
  )) {
    if (clash.teacherId !== userId) continue;
    clashes.set(
      clash.rotation,
      clash.placements
        .map((p) => sessionsById.get(p.id))
        .filter((cs): cs is MySession => cs !== undefined)
    );
  }

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const isToday = nextFlexDay.date.getTime() === today.getTime();

  // What this person actually has in each rotation.
  //
  // The query above returns every session they are *attached to*, which for a
  // linked session spans all its rotations — so a teacher brought in to cover
  // only the second block, or an owner an admin replaced for one block, used to
  // see the club in every column. Only rotations where they resolve as T1/T2 are
  // theirs. Of those, ones they stepped back from collapse to a one-line note
  // (with undo) rather than a full card and roster for a room they won't be in.
  // Person-level "out" is not subtracted here: that column stays dimmed with
  // its own undo in the header, as before.
  const bySlot = new Map(
    ALL_ROTATIONS.map((slot: RotationSlot) => {
      const mine = nextFlexDay.clubSessions.filter(
        (cs) =>
          cs.rotations.includes(slot) &&
          isTeacherAssigned(sessionRef(cs), cs.rotationCoverage, slot, userId)
      );
      return [
        slot,
        {
          active: mine.filter((cs) => !iAmAbsentFrom(cs, slot)),
          steppedBack: mine.filter((cs) => iAmAbsentFrom(cs, slot)),
        },
      ] as const;
    })
  );

  const hasSessions = [...bySlot.values()].some((b) => b.active.length > 0);
  const fullyBooked = ALL_ROTATIONS.every(
    (r) => (bySlot.get(r)?.active.length ?? 0) > 0
  );

  return (
    <section>
      {showDayHeader && (
        <p className="text-xs font-semibold uppercase tracking-wide text-indigo-500 dark:text-indigo-400 mb-2">
          {isToday ? "Today's Flex Day" : "Next Flex Day"}
        </p>
      )}

      <div className="rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/50 p-5">
        {/* Always rendered now: "I'm out today" belongs to anyone with a Flex
            Day, including someone whose only placement is a duty post. */}
        <div className="mb-4 flex items-start justify-between gap-3">
            <div>
              {showDayHeader && (
                <>
                  <h2 className="text-lg font-bold text-gray-900 dark:text-white mb-1">
                    {new Date(nextFlexDay.date).toLocaleDateString("en-US", {
                      weekday: "long",
                      month: "long",
                      day: "numeric",
                      year: "numeric",
                      timeZone: "UTC",
                    })}
                  </h2>
                  {nextFlexDay.label && (
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                      {nextFlexDay.label}
                    </p>
                  )}
                </>
              )}
            </div>

            {/* Paper, for the teacher who would rather not carry the roster on a
                phone around a room. A new tab: the print view has no app chrome
                and nothing to come back from. */}
            <div className="flex shrink-0 flex-wrap items-start justify-end gap-2">
            <OutToggle flexDayId={nextFlexDay.id} out={outAllDay} />
            {hasSessions && (
              <a
                href={`/rosters/${nextFlexDay.id}`}
                target="_blank"
                rel="noopener"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                title="Open a printable roster for each of your rotations — one page each"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  strokeWidth={1.5}
                  stroke="currentColor"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0 1 10.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0 .229 2.523a1.125 1.125 0 0 1-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0 0 21 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 0 0-1.913-.247M6.34 18H5.25A2.25 2.25 0 0 1 3 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 0 1 1.913-.247m10.5 0a48.536 48.536 0 0 0-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5Zm-3 0h.008v.008H15V10.5Z"
                  />
                </svg>
                Print Rosters
              </a>
            )}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          {ALL_ROTATIONS.map((slot: RotationSlot) => {
            const { active: sessions, steppedBack } = bySlot.get(slot)!;

            const outHere = myOutRotations.has(slot);

            return (
              <div
                key={slot}
                className="rounded-xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 overflow-hidden"
              >
                <div
                  className={`flex items-center justify-between gap-2 px-4 py-2.5 font-semibold text-sm ${
                    sessions.length > 0
                      ? "bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300"
                      : "bg-gray-50 dark:bg-gray-800 text-gray-400 dark:text-gray-500"
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    {ROTATION_LABELS[slot]}
                    {outHere && (
                      <span className="rounded-full border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        Out
                      </span>
                    )}
                  </span>
                  <OutToggle
                    flexDayId={nextFlexDay.id}
                    rotations={[slot]}
                    out={outHere}
                    variant="link"
                  />
                </div>

                {/* Still listed while out, dimmed: they can see what is being
                    covered for them, and undo it from the header above. */}
                <div className={outHere ? "opacity-60" : undefined}>

                  {dutyByRotation.has(slot) && (
                    <div className="px-4 pt-3">
                      <div className="rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/40 px-3 py-2">
                        <p className="text-xs font-semibold text-indigo-800 dark:text-indigo-200">
                          On duty: {dutyByRotation.get(slot)!.name}
                        </p>
                        {dutyByRotation.get(slot)!.location && (
                          <p className="mt-0.5 text-[11px] text-indigo-700 dark:text-indigo-300">
                            {dutyByRotation.get(slot)!.location}
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {clashes.has(slot) && (
                    <div className="px-4 pt-3">
                      <RotationClashNotice
                        rotation={slot}
                        rotationLabel={ROTATION_LABELS[slot]}
                        options={clashes.get(slot)!.map((cs) => ({
                          sessionId: cs.id,
                          name: cs.club?.name ?? cs.title ?? "Session",
                          absent: iAmAbsentFrom(cs, slot),
                        }))}
                      />
                    </div>
                  )}

                  <div className="divide-y divide-gray-100 dark:divide-gray-700/50">
                    {sessions.length === 0 && steppedBack.length === 0 ? (
                      <p className="px-4 py-4 text-sm text-gray-400 dark:text-gray-500 italic">
                        Not scheduled
                      </p>
                    ) : (
                      <>
                      {sessions.map((cs) => {
                        return (
                          <div key={cs.id} className="px-4 py-4">
                            <div className="flex items-start justify-between gap-2 mb-1">
                              <div className="font-medium text-gray-900 dark:text-white text-sm">
                                {cs.club?.name ?? cs.title ?? "Session"}
                              </div>
                              <span className="shrink-0 text-xs font-medium text-gray-500 dark:text-gray-400 tabular-nums">
                                {cs._count.signups}/{cs.capacityOverride ?? cs.club?.maxCapacity ?? 0}
                              </span>
                            </div>

                            {/* Where to be. A duty post's location is shown
                                directly above this; a club's room was not,
                                which left the teacher running a club worse
                                informed than the one covering a hallway. */}
                            {resolveRoomName(cs) && (
                              <div className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                                {resolveRoomName(cs)}
                              </div>
                            )}

                            {/* capacity bar */}
                            <div className="h-1.5 rounded-full bg-gray-100 dark:bg-gray-700 overflow-hidden mb-3">
                              <div
                                className="h-full rounded-full bg-indigo-400 dark:bg-indigo-500 transition-all"
                                style={{
                                  width: `${Math.min(
                                    100,
                                    Math.round(
                                      (cs._count.signups /
                                        (cs.capacityOverride ?? cs.club?.maxCapacity ?? 1)) *
                                        100
                                    )
                                  )}%`,
                                }}
                              />
                            </div>

                            {cs.signups.length > 0 ? (
                              isToday ? (
                                <SessionAttendanceForm
                                  sessionId={cs.id}
                                  signups={cs.signups}
                                />
                              ) : (
                                <details>
                                  <summary className="cursor-pointer text-xs text-indigo-600 dark:text-indigo-400 hover:underline">
                                    Roster ({cs.signups.length})
                                  </summary>
                                  <ul className="mt-2 space-y-0.5">
                                    {/* Same roster order as the attendance list
                                        it becomes on the day, so the teacher is
                                        not handed two different orderings of the
                                        same names. */}
                                    {sortByLastName(
                                      cs.signups,
                                      (s) => s.student.name
                                    ).map((s) => (
                                      <li
                                        key={s.id}
                                        className="text-sm text-gray-600 dark:text-gray-300"
                                      >
                                        {s.student.name}
                                      </li>
                                    ))}
                                  </ul>
                                </details>
                              )
                            ) : (
                              <p className="text-xs text-gray-400 dark:text-gray-500 italic">
                                No signups yet
                              </p>
                            )}
                          </div>
                        );
                      })}
                      {steppedBack.map((cs) => (
                        <StepBackUndo
                          key={cs.id}
                          sessionId={cs.id}
                          rotation={slot}
                          name={cs.club?.name ?? cs.title ?? "Session"}
                        />
                      ))}
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {newSessionHref && !fullyBooked && (
          <div className="mt-4 pt-3 border-t border-indigo-200 dark:border-indigo-800">
            <Link
              href={newSessionHref}
              className="text-sm font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              + Schedule a session for this day →
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
