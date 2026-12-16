/**
 * useReducedMotion — reactive reduced-motion preference for React components.
 *
 * Returns `true` when animation should be suppressed, taking into account both
 * the OS/browser prefers-reduced-motion media query and the per-user override
 * stored in localStorage via setUserReducedMotionOverride (issue #1102).
 *
 * Usage:
 *   const reduced = useReducedMotion();
 *   <div style={{ transition: reduced ? 'none' : 'opacity 300ms' }} />
 *
 * To expose the user override toggle in a settings panel:
 *   const { reduced, override, setOverride } = useReducedMotion({ exposeOverride: true });
 *   // override: true | false | null  (null = follow OS)
 *   // setOverride(true | false | null) — persists to localStorage, re-renders
 */

import { useCallback, useEffect, useState } from "react";
import {
  getUserReducedMotionOverride,
  isReducedMotion,
  setUserReducedMotionOverride,
  subscribeToReducedMotion,
} from "../lib/a11yMotion.js";

/**
 * @param {{ exposeOverride?: boolean }} [options]
 * @returns {boolean | { reduced: boolean, override: boolean|null, setOverride: (v: boolean|null) => void }}
 */
export function useReducedMotion({ exposeOverride = false } = {}) {
  const [reduced, setReduced] = useState(() => isReducedMotion());
  const [override, setOverrideState] = useState(() => getUserReducedMotionOverride());

  // Subscribe to OS media-query changes.
  useEffect(() => {
    const unsubscribe = subscribeToReducedMotion((next) => {
      setReduced(next);
    });
    return unsubscribe;
  }, []);

  const setOverride = useCallback((value) => {
    setUserReducedMotionOverride(value);
    setOverrideState(value);
    // isReducedMotion() now reflects the new override.
    setReduced(isReducedMotion());
  }, []);

  if (!exposeOverride) return reduced;
  return { reduced, override, setOverride };
}
