"use client";

import { useEffect, useState } from "react";

/**
 * Presence for overlay surfaces (dialogs, menus, banners).
 *
 * Returns:
 *   mounted — render the subtree (true from the moment `open` flips on,
 *             and kept true through the exit transition)
 *   shown   — drive `data-shown="true|false"` on the animated nodes; the
 *             panel/scrim classes in globals.css transition between the two
 *
 * Exit animations need the node to stay in the DOM while it animates out,
 * so closing sets shown=false and only unmounts `durationMs` later. The
 * entrance replays on every open because the node fully unmounts between
 * uses (no stale animation state). Re-opening mid-exit clears the unmount
 * timer in the effect cleanup, so grabbing a closing panel re-opens it in
 * place — interruptible, no flash.
 *
 * Everything is sequenced in effects on purpose. This hook used to use
 * React's render-phase "adjust state when props change" pattern; in this
 * app it was observed to stall with mounted stuck false while `open` was
 * true (effects ran, portal never attached). Two plain effects give a
 * guaranteed order instead:
 *
 *   open → true :  A mounts the node hidden, then B (which depends on
 *                  `mounted`) schedules one rAF to flip shown=true — the
 *                  frame is guaranteed to fire AFTER the node exists, so
 *                  the transition always has a "from" value.
 *   open → false:  A drops shown (exit starts on the still-mounted node)
 *                  and schedules the unmount for `durationMs` later.
 */
export function usePresence(open: boolean, durationMs = 300) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);

  // A: mount / exit sequencing for the `open` transition.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect -- presence sequencing is this effect's entire job; it runs per open transition, never in a loop */
    if (open) {
      setMounted(true); // no-op when still mounted mid-exit; mounts after a completed exit
      return;
    }
    setShown(false); // begin the exit; the timeout below unmounts

    const t = setTimeout(() => setMounted(false), durationMs);
    return () => clearTimeout(t);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [open, durationMs]);

  // B: the entrance frame. Depends on `mounted`, so it only runs once the
  // node is actually in the DOM — no racing the mount commit.
  useEffect(() => {
    if (!open || !mounted) return;
    // One frame at the "from" state so the transition has a value to

    // animate from (data-shown=true in the same frame as mount renders
    // nothing).
    const raf = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(raf);
  }, [open, mounted]);

  return { mounted, shown };
}