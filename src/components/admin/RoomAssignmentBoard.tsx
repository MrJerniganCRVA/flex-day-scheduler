"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { RotationSlot } from "@prisma/client";
import { ALL_ROTATIONS, ROTATION_LABELS } from "@/types";
import {
  effectiveRoomId,
  findRoomClashes,
  occupiedRoomIds,
  type RoomSessionRef,
} from "@/lib/room-occupancy";

export interface BoardRoom {
  id: string;
  name: string;
  capacity: number;
  isActive: boolean;
}

export interface BoardSession extends RoomSessionRef {
  name: string;
  /** Seats for this day: the session's capacity override, else the club's. */
  seats: number | null;
  /** The club's default room name, for the "use club default" option. */
  defaultRoomName: string | null;
}

/**
 * One Flex Day's rooms at a glance, with a way to move any session to another
 * room for that day only.
 *
 * A move sets the session's per-day room (roomOverrideId); the club's default
 * room, and therefore every other day, is untouched. "Club default" clears the
 * override again.
 */
export default function RoomAssignmentBoard({
  sessions,
  rooms,
  isFinalized,
}: {
  sessions: BoardSession[];
  rooms: BoardRoom[];
  isFinalized: boolean;
}) {
  const router = useRouter();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [choice, setChoice] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const roomById = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);
  const clashes = useMemo(() => findRoomClashes(sessions), [sessions]);
  const clashKeys = useMemo(
    () => new Set(clashes.map((c) => `${c.roomId}:${c.rotation}`)),
    [clashes]
  );

  // Active rooms, plus any inactive room a session still sits in.
  const usedRoomIds = new Set(
    sessions.map(effectiveRoomId).filter((id): id is string => id !== null)
  );
  const gridRooms = rooms.filter((r) => r.isActive || usedRoomIds.has(r.id));
  const unroomed = sessions.filter((s) => effectiveRoomId(s) === null);

  const sessionsIn = (roomId: string, rotation: RotationSlot) =>
    sessions.filter(
      (s) => effectiveRoomId(s) === roomId && s.rotations.includes(rotation)
    );

  const selected = sessions.find((s) => s.id === selectedId) ?? null;

  function select(session: BoardSession) {
    setSelectedId(session.id);
    setChoice(session.roomOverrideId ?? "");
    setError(null);
  }

  // Rooms the selected session could move to: free in all of its rotations
  // (ignoring itself), active, and big enough for its seats.
  const options = useMemo(() => {
    if (!selected) return [];
    const taken = occupiedRoomIds(sessions, selected.rotations, selected.id);
    return rooms
      .filter((r) => r.isActive || r.id === selected.roomOverrideId)
      .map((r) => {
        const inUse = taken.has(r.id);
        const tooSmall = selected.seats !== null && r.capacity < selected.seats;
        return { room: r, inUse, tooSmall };
      });
  }, [selected, sessions, rooms]);

  const defaultTaken =
    selected?.club?.defaultRoomId != null &&
    occupiedRoomIds(sessions, selected.rotations, selected.id).has(
      selected.club.defaultRoomId
    );

  async function save() {
    if (!selected) return;
    // Picking the club's own default room is the same as "use club default":
    // store no override, so the session keeps following the club.
    const roomOverrideId =
      choice === "" || choice === selected.club?.defaultRoomId ? null : choice;
    if (roomOverrideId === selected.roomOverrideId) {
      setSelectedId(null);
      return;
    }
    setSaving(true);
    setError(null);
    const res = await fetch(`/api/club-sessions/${selected.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomOverrideId }),
    });
    setSaving(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(data.error ?? "Could not change the room.");
      return;
    }
    setSelectedId(null);
    router.refresh();
  }

  const chip = (s: BoardSession, clash: boolean) => {
    const moved =
      s.club !== null &&
      s.roomOverrideId !== null &&
      s.roomOverrideId !== s.club.defaultRoomId;
    const isSelected = s.id === selectedId;
    return (
      <button
        key={s.id}
        type="button"
        onClick={() => select(s)}
        aria-pressed={isSelected}
        className={`block w-full text-left rounded-md border px-2 py-1 text-xs transition-colors ${
          isSelected
            ? "border-indigo-600 bg-indigo-50 text-indigo-900 dark:border-indigo-400 dark:bg-indigo-950/60 dark:text-indigo-100"
            : clash
              ? "border-red-400 bg-red-50 text-red-900 hover:bg-red-100 dark:border-red-600 dark:bg-red-950/50 dark:text-red-100 dark:hover:bg-red-950"
              : "border-gray-200 bg-white text-gray-900 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700"
        }`}
      >
        <span className="font-medium">{s.name}</span>
        {moved && (
          <span className="ml-1 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
            · moved for today
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600 dark:text-gray-300">
        Select a session to move it to another room for this day only. The club&apos;s
        default room and every other Flex Day stay as they are.
        {isFinalized && " Invites already sent are updated with the new room."}
      </p>

      {clashes.length > 0 && (
        <div
          role="status"
          className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-700 dark:bg-red-950/40 dark:text-red-200"
        >
          {clashes.length} room clash{clashes.length === 1 ? "" : "es"}: two or more
          sessions are in the same room during the same rotation. Move one of each
          pair, shown in red below.
        </div>
      )}

      {selected && (
        <div className="rounded-xl border border-indigo-300 bg-indigo-50 p-4 dark:border-indigo-700 dark:bg-indigo-950/40">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Move {selected.name}
          </h2>
          <p className="mt-0.5 text-xs text-gray-600 dark:text-gray-300">
            {selected.rotations.map((r) => ROTATION_LABELS[r]).join(", ")}
            {selected.seats !== null && ` · ${selected.seats} seats`}
            {" · now in "}
            {(() => {
              const id = effectiveRoomId(selected);
              return id ? (roomById.get(id)?.name ?? "unknown room") : "no room";
            })()}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <label htmlFor="room-board-select" className="sr-only">
              Room for this day
            </label>
            <select
              id="room-board-select"
              value={choice}
              onChange={(e) => setChoice(e.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
            >
              {selected.club ? (
                <option value="" disabled={defaultTaken && selected.roomOverrideId !== null}>
                  Club default
                  {selected.defaultRoomName ? ` (${selected.defaultRoomName})` : " (none set)"}
                  {defaultTaken ? " — in use" : ""}
                </option>
              ) : (
                <option value="" disabled>
                  Choose a room
                </option>
              )}
              {options
                .filter(({ room }) => room.id !== selected.club?.defaultRoomId)
                .map(({ room, inUse, tooSmall }) => (
                  <option
                    key={room.id}
                    value={room.id}
                    disabled={
                      room.id !== selected.roomOverrideId && (inUse || tooSmall)
                    }
                  >
                    {room.name} (holds {room.capacity})
                    {inUse ? " — in use" : tooSmall ? " — too small" : ""}
                  </option>
                ))}
            </select>
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
            >
              Cancel
            </button>
          </div>
          {error && (
            <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">
              {error}
            </p>
          )}
        </div>
      )}

      {unroomed.length > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-700 dark:bg-amber-950/40">
          <h2 className="text-sm font-semibold text-amber-900 dark:text-amber-100">
            Needs a room ({unroomed.length})
          </h2>
          <div className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {unroomed.map((s) => chip(s, false))}
          </div>
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900">
        <table className="w-full min-w-[640px] text-sm">
          <caption className="sr-only">Room assignments by rotation</caption>
          <thead className="bg-gray-50 text-xs font-semibold uppercase tracking-wide text-gray-600 dark:bg-gray-800 dark:text-gray-300">
            <tr>
              <th scope="col" className="px-4 py-2 text-left">Room</th>
              {ALL_ROTATIONS.map((r) => (
                <th key={r} scope="col" className="px-4 py-2 text-left">
                  {ROTATION_LABELS[r]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-700/50">
            {gridRooms.map((room) => (
              <tr key={room.id}>
                <th
                  scope="row"
                  className="px-4 py-2 text-left align-top font-medium text-gray-900 dark:text-white"
                >
                  {room.name}
                  <span className="block text-xs font-normal text-gray-600 dark:text-gray-400">
                    holds {room.capacity}
                    {!room.isActive && " · inactive"}
                  </span>
                </th>
                {ALL_ROTATIONS.map((rotation) => {
                  const here = sessionsIn(room.id, rotation);
                  const clash = clashKeys.has(`${room.id}:${rotation}`);
                  return (
                    <td key={rotation} className="px-4 py-2 align-top">
                      {here.length === 0 ? (
                        <span className="text-xs text-gray-500 dark:text-gray-400">Free</span>
                      ) : (
                        <div className="space-y-1">
                          {clash && (
                            <span className="inline-block rounded-full border border-red-300 bg-red-100 px-2 py-0.5 text-[10px] font-semibold text-red-800 dark:border-red-700 dark:bg-red-950/60 dark:text-red-200">
                              Clash
                            </span>
                          )}
                          {here.map((s) => chip(s, clash))}
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
