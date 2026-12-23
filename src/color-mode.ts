/**
 * Day and night colors. Night colors are dim and red, which preserves the eyes'
 * adaptation to the dark.
 */

export type ColorMode = 'day' | 'night';
export type ColorModeSetting = ColorMode | 'auto';

/** @param environmentMode Signal K's environment.mode, which the crew or a plugin sets */
export function getAutomaticMode(environmentMode: string | null): ColorMode {
  return environmentMode === 'night' ? 'night' : 'day';
}

export function getColorMode(setting: ColorModeSetting, environmentMode: string | null): ColorMode {
  return setting === 'auto' ? getAutomaticMode(environmentMode) : setting;
}

/**
 * Switches to the other mode. Choosing what is automatic anyway returns to
 * following Signal K, so that a manual choice does not outlive the night.
 */
export function toggleColorMode(setting: ColorModeSetting, environmentMode: string | null): ColorModeSetting {
  const next = getColorMode(setting, environmentMode) === 'night' ? 'day' : 'night';
  return next === getAutomaticMode(environmentMode) ? 'auto' : next;
}
