/**
 * Reduced-Motion Safety Manager (ISP-097 / WCAG 2.3.3, issue #1102).
 *
 * Disables non-essential animation, SMIL vector loops, and video autoplay
 * when the user has expressed a preference for reduced motion.
 *
 * Sources of truth (highest priority wins):
 *  1. User override persisted in localStorage (set via setUserReducedMotionOverride)
 *  2. OS / browser prefers-reduced-motion media query
 *
 * The override key is intentionally stored in plain localStorage — it is a
 * non-sensitive UI preference, so SecureStorage is unnecessary overhead.
 *
 * Boot usage (call once at app root, e.g. App.tsx):
 *   import { subscribeToReducedMotion } from './lib/a11yMotion'
 *   subscribeToReducedMotion((reduced) => document.documentElement.dataset.reducedMotion = reduced ? '1' : '0')
 *
 * Component usage: use the useReducedMotion hook (src/hooks/useReducedMotion.js)
 * which re-renders the component whenever the preference or override changes.
 */

/** localStorage key for the per-user motion override. */
export const REDUCED_MOTION_OVERRIDE_KEY = "hp_reduced_motion_override";

/**
 * Persist a user-level reduced-motion override.
 * Pass `true` to force-enable, `false` to force-disable, `null` to defer to OS.
 *
 * @param {boolean|null} value
 */
export function setUserReducedMotionOverride(value) {
  if (typeof localStorage === "undefined") return;
  if (value === null) {
    localStorage.removeItem(REDUCED_MOTION_OVERRIDE_KEY);
  } else {
    localStorage.setItem(REDUCED_MOTION_OVERRIDE_KEY, value ? "1" : "0");
  }
}

/**
 * Read the persisted user override.
 * Returns `true` (force-reduce), `false` (force-allow), or `null` (defer to OS).
 *
 * @returns {boolean|null}
 */
export function getUserReducedMotionOverride() {
  if (typeof localStorage === "undefined") return null;
  const raw = localStorage.getItem(REDUCED_MOTION_OVERRIDE_KEY);
  if (raw === "1") return true;
  if (raw === "0") return false;
  return null;
}

export function isPrefersReducedMotion() {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Resolved preference: user override wins over OS setting.
 * This is the single source of truth every component should read.
 *
 * @returns {boolean}
 */
export function isReducedMotion() {
  const override = getUserReducedMotionOverride();
  if (override !== null) return override;
  return isPrefersReducedMotion();
}

/**
 * Subscribe to reduced-motion changes from either source.
 * The callback fires immediately with the current value, then again on any
 * OS media-query change. Call the returned unsubscribe function to clean up.
 *
 * User-override changes are not reactive on their own — the calling code
 * (e.g. a settings toggle) should call `setUserReducedMotionOverride` and
 * then trigger a re-render (the useReducedMotion hook handles this automatically).
 *
 * @param {(reduced: boolean) => void} callback
 * @returns {() => void} unsubscribe
 */
export function subscribeToReducedMotion(callback) {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

  const listener = () => {
    callback(isReducedMotion());
  };

  if (mediaQuery.addEventListener) {
    mediaQuery.addEventListener("change", listener);
    return () => mediaQuery.removeEventListener("change", listener);
  } else if (mediaQuery.addListener) {
    // Safari < 14 fallback
    mediaQuery.addListener(listener);
    return () => mediaQuery.removeListener(listener);
  }

  return () => {};
}

/**
 * Returns static fallback properties if reduced motion is requested.
 */
export function getMotionConfig(animationDurationMs = 300) {
  const reduced = isReducedMotion();
  return {
    isReduced: reduced,
    durationMs: reduced ? 0 : animationDurationMs,
    autoplay: !reduced,
  };
}
