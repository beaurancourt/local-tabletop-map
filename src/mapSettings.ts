import type { SavedMapState } from './types';
import type { CartographerBundle } from './cartographer';

export interface MapSettings {
  gridSize: number;
  gridNudgeDistance: number;
  defaultZoom: number;
}

type MapSettingsOverrides = Partial<MapSettings>;

export const DEFAULT_MAP_SETTINGS: Readonly<MapSettings> = {
  gridSize: 50,
  gridNudgeDistance: 1,
  defaultZoom: 1,
};

export const MAX_MAP_ZOOM = 5;

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function resolveSetting(
  bundleValue: unknown,
  savedValue: unknown,
  defaultValue: number,
): number {
  if (isPositiveFiniteNumber(bundleValue)) return bundleValue;
  if (isPositiveFiniteNumber(savedValue)) return savedValue;
  return defaultValue;
}

// Bundle-specific values override the map's SavedMapState. Older bundles and
// saves omit some settings, so each missing value falls back independently.
export function resolveCartographerSettings(
  bundle: CartographerBundle | null,
  savedState: Pick<SavedMapState, 'gridSize' | 'gridNudgeDistance' | 'view'> | null,
): MapSettings {
  const bundleSettings: MapSettingsOverrides | null = bundle
    ? {
        gridSize: bundle.grid?.cell_size,
        gridNudgeDistance: bundle.grid?.nudge_distance,
        defaultZoom: bundle.default_zoom,
      }
    : null;

  return {
    gridSize: resolveSetting(
      bundleSettings?.gridSize,
      savedState?.gridSize,
      DEFAULT_MAP_SETTINGS.gridSize,
    ),
    gridNudgeDistance: resolveSetting(
      bundleSettings?.gridNudgeDistance,
      savedState?.gridNudgeDistance,
      DEFAULT_MAP_SETTINGS.gridNudgeDistance,
    ),
    defaultZoom: resolveSetting(
      bundleSettings?.defaultZoom,
      savedState?.view?.scale,
      DEFAULT_MAP_SETTINGS.defaultZoom,
    ),
  };
}
