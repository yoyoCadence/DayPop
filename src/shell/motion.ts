/**
 * Scroll behaviour that respects 減少動態效果 — DP-168.
 *
 * CSS media queries cover the stylesheets; a scroll started from script has to
 * ask for itself. A person who turned motion down gets the jump to the
 * position instead of the glide there.
 */
export function smoothScrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

/** Whether 減少動態效果 is on; false where the engine cannot say. */
export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    // No matchMedia (an old engine, or a test environment): keep the motion.
    return false;
  }
}
