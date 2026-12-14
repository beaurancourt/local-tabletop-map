import { describe, expect, it } from 'vitest';
import type { CartographerBundle } from './cartographer';
import type { SavedMapState } from './types';
import { resolveCartographerSettings } from './mapSettings';

const oldBundle: CartographerBundle = {
  format: 'cartographer-views',
  version: 1,
  grid: { cell_size: 50 },
  gm: 'gm-view',
  player: 'player-view',
};

function savedSettings(
  overrides: Partial<Pick<SavedMapState, 'gridSize' | 'gridNudgeDistance' | 'view'>> = {},
) {
  return {
    gridSize: 42,
    view: { scale: 1.5, offsetX: 0, offsetY: 0 },
    ...overrides,
  };
}

describe('resolveCartographerSettings', () => {
  it('uses saved per-map values when legacy bundles omit them, then defaults', () => {
    expect(
      resolveCartographerSettings(oldBundle, savedSettings()),
    ).toEqual({
      gridSize: 50,
      gridNudgeDistance: 1,
      defaultZoom: 1.5,
    });
  });

  it('uses an explicit bundle value before the saved per-map value', () => {
    expect(
      resolveCartographerSettings(
        {
          ...oldBundle,
          grid: { cell_size: 50, nudge_distance: 2 },
          default_zoom: 1.25,
        },
        savedSettings({
          gridNudgeDistance: 4,
          view: { scale: 0.75, offsetX: 0, offsetY: 0 },
        }),
      ),
    ).toEqual({
      gridSize: 50,
      gridNudgeDistance: 2,
      defaultZoom: 1.25,
    });
  });

  it('falls back to the saved grid nudge distance when the bundle omits it', () => {
    expect(
      resolveCartographerSettings(
        { ...oldBundle, grid: { cell_size: 42 } },
        savedSettings({
          gridNudgeDistance: 4,
          view: { scale: 0.75, offsetX: 0, offsetY: 0 },
        }),
      ),
    ).toEqual({
      gridSize: 42,
      gridNudgeDistance: 4,
      defaultZoom: 0.75,
    });
  });

  it('falls back to the saved grid size when the bundle omits it', () => {
    expect(
      resolveCartographerSettings(
        { ...oldBundle, grid: {} },
        savedSettings({ view: { scale: 0.75, offsetX: 0, offsetY: 0 } }),
      ),
    ).toEqual({
      gridSize: 42,
      gridNudgeDistance: 1,
      defaultZoom: 0.75,
    });
  });

  it('uses existing defaults when neither the bundle nor saved map has a value', () => {
    expect(resolveCartographerSettings(null, null)).toEqual({
      gridSize: 50,
      gridNudgeDistance: 1,
      defaultZoom: 1,
    });
  });
});
