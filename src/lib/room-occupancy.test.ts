import { describe, it, expect } from "vitest";
import {
  effectiveRoomId,
  findRoomClashes,
  occupiedRoomIds,
  type RoomSessionRef,
} from "./room-occupancy";

const session = (
  id: string,
  rotations: RoomSessionRef["rotations"],
  defaultRoomId: string | null,
  roomOverrideId: string | null = null
): RoomSessionRef => ({
  id,
  rotations,
  roomOverrideId,
  club: { defaultRoomId },
});

const oneOff = (
  id: string,
  rotations: RoomSessionRef["rotations"],
  roomOverrideId: string
): RoomSessionRef => ({ id, rotations, roomOverrideId, club: null });

describe("effectiveRoomId", () => {
  it("prefers the per-day override over the club default", () => {
    expect(effectiveRoomId(session("a", ["FLEX_1"], "r1", "r2"))).toBe("r2");
  });

  it("falls back to the club default", () => {
    expect(effectiveRoomId(session("a", ["FLEX_1"], "r1"))).toBe("r1");
  });

  it("is null with neither", () => {
    expect(effectiveRoomId(session("a", ["FLEX_1"], null))).toBeNull();
  });

  it("uses a one-off's own room", () => {
    expect(effectiveRoomId(oneOff("o", ["FLEX_2"], "r9"))).toBe("r9");
  });
});

describe("occupiedRoomIds", () => {
  const day = [
    session("a", ["FLEX_1"], "r1"),
    session("b", ["FLEX_2", "FLEX_3"], "r2"),
    session("c", ["FLEX_1"], "r3", "r4"),
    oneOff("o", ["FLEX_3"], "r5"),
  ];

  it("only counts sessions in overlapping rotations", () => {
    expect([...occupiedRoomIds(day, ["FLEX_1"])].sort()).toEqual(["r1", "r4"]);
    expect([...occupiedRoomIds(day, ["FLEX_3"])].sort()).toEqual(["r2", "r5"]);
  });

  it("frees a club's default room when it is moved for the day", () => {
    expect(occupiedRoomIds(day, ["FLEX_1"]).has("r3")).toBe(false);
  });

  it("excludes the session being edited", () => {
    expect([...occupiedRoomIds(day, ["FLEX_1"], "a")]).toEqual(["r4"]);
  });

  it("is empty for no rotations", () => {
    expect(occupiedRoomIds(day, []).size).toBe(0);
  });

  it("does not count a club absent from the day", () => {
    // Club with default r1 had its session deleted — it simply isn't in the list.
    expect(occupiedRoomIds([session("b", ["FLEX_2"], "r2")], ["FLEX_1"]).has("r1")).toBe(false);
  });
});

describe("findRoomClashes", () => {
  it("finds two clubs sharing a default room in the same rotation", () => {
    const clashes = findRoomClashes([
      session("a", ["FLEX_1", "FLEX_2"], "r1"),
      session("b", ["FLEX_2"], "r1"),
      session("c", ["FLEX_1"], "r2"),
    ]);
    expect(clashes).toEqual([{ roomId: "r1", rotation: "FLEX_2", sessionIds: ["a", "b"] }]);
  });

  it("does not flag a shared room in different rotations", () => {
    expect(
      findRoomClashes([session("a", ["FLEX_1"], "r1"), session("b", ["FLEX_2"], "r1")])
    ).toEqual([]);
  });

  it("is resolved by moving one session for the day", () => {
    expect(
      findRoomClashes([session("a", ["FLEX_1"], "r1"), session("b", ["FLEX_1"], "r1", "r7")])
    ).toEqual([]);
  });

  it("ignores sessions with no room", () => {
    expect(
      findRoomClashes([session("a", ["FLEX_1"], null), session("b", ["FLEX_1"], null)])
    ).toEqual([]);
  });
});
