"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

/**
 * One muted line on a teacher's own Flex Day for a session they are still
 * assigned to in this rotation but have stepped back from — the owner of a club
 * who is running a different one this flex.
 *
 * Replaces the full, dimmed card that used to stand there. A card with a roster
 * read as "you are in this room", which is exactly what the teacher is not, but
 * removing it outright would leave no way to change their mind from the
 * dashboard: once a double-booking is resolved, the clash notice disappears.
 */
export default function StepBackUndo({
  sessionId,
  rotation,
  name,
}: {
  sessionId: string;
  rotation: string;
  name: string;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function undo() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/club-sessions/${sessionId}/absence`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ absent: false, rotations: [rotation] }),
      });
      if (!res.ok) {
        setError("Could not undo that. Please try again.");
        return;
      }
      startTransition(() => router.refresh());
    } catch {
      setError("Could not undo that. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const working = busy || isPending;

  return (
    <div className="px-4 py-2.5 text-xs text-gray-500 dark:text-gray-400">
      <span>
        Not attending <span className="font-medium">{name}</span> this flex
      </span>
      <span aria-hidden="true"> · </span>
      <button
        type="button"
        onClick={undo}
        disabled={working}
        className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-50"
      >
        {working ? "Undoing…" : "Undo"}
      </button>
      {error && (
        <p role="alert" className="mt-1 text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
