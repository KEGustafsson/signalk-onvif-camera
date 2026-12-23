import type { Preset } from './types';

const MAX_FEATURED = 6;

/** Whether a name is one that cameras give to positions nobody has named. */
function isGenericName({ name, token }: Preset): boolean {
  return name === token || /^(preset|position)?[\s_-]*\d+$/i.test(name.trim());
}

/**
 * Separates the positions worth showing all the time from the rest. Many cameras
 * list hundreds of unused positions named "Preset 1", "Preset 2" and so on.
 */
export function splitPresets(presets: Preset[]): { featured: Preset[]; others: Preset[] } {
  const named = presets.filter((preset) => !isGenericName(preset));
  const featured = (named.length > 0 || presets.length > MAX_FEATURED ? named : presets).slice(0, MAX_FEATURED);
  return { featured, others: presets.filter((preset) => !featured.includes(preset)) };
}
