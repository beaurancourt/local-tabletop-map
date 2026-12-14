import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-fs', () => ({ readFile: vi.fn() }));

import { buildCartographerBundle, parseCartographerBundle } from './cartographer';

describe('cartographer bundle settings', () => {
  it('round-trips grid size, nudge distance, and default zoom', () => {
    const bundle = buildCartographerBundle('gm-view', 'player-view', {
      cellSize: 42,
      nudgeDistance: 3,
      defaultZoom: 1.25,
    });

    expect(parseCartographerBundle(JSON.stringify(bundle))).toEqual({
      format: 'cartographer-views',
      version: 1,
      grid: { cell_size: 42, nudge_distance: 3 },
      default_zoom: 1.25,
      gm: 'gm-view',
      player: 'player-view',
    });
  });

  it('continues to read bundles that only include the legacy fields', () => {
    const legacyBundle = {
      format: 'cartographer-views',
      version: 1,
      grid: { cell_size: 50 },
      gm: 'gm-view',
      player: 'player-view',
    };

    expect(parseCartographerBundle(JSON.stringify(legacyBundle))).toEqual(legacyBundle);
  });

  it('rejects invalid values for optional bundle settings', () => {
    const invalidZoom = {
      format: 'cartographer-views',
      version: 1,
      grid: { cell_size: 50, nudge_distance: 1 },
      default_zoom: 6,
      gm: 'gm-view',
      player: 'player-view',
    };

    expect(() => parseCartographerBundle(JSON.stringify(invalidZoom)))
      .toThrow(/default_zoom cannot exceed 5/);
  });
});
