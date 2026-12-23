/**
 * Tells how current a picture is. A frozen picture looks just like a live one, and
 * mistaking one for the other can be dangerous on a boat.
 */

export type Freshness = 'waiting' | 'live' | 'delayed' | 'lost';

/** Until this age, pictures are practically live. */
const LIVE_AGE_MS = 3000;
const DELAYED_AFTER_MS = 2500;
const LOST_AFTER_MS = 10000;

function formatAge(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;
}

/**
 * @param imageAt when the picture was taken, or null when there is none yet
 * @param interval milliseconds between pictures when all is well
 */
export function getFreshness(imageAt: number | null, interval: number, now = Date.now()): { freshness: Freshness; label: string } {
  if (imageAt === null) {
    return { freshness: 'waiting', label: 'Waiting' };
  }
  const age = now - imageAt;
  const tolerance = interval * 2;
  if (age >= LOST_AFTER_MS + tolerance) {
    return { freshness: 'lost', label: `No picture for ${formatAge(age)}` };
  }
  return {
    // With long intervals between pictures, an old one is nothing to worry about.
    freshness: age < DELAYED_AFTER_MS + tolerance ? 'live' : 'delayed',
    label: age < LIVE_AGE_MS ? 'Live' : `${formatAge(age)} old`
  };
}
