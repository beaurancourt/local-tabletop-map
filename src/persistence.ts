import { readTextFile, writeTextFile, mkdir, exists } from '@tauri-apps/plugin-fs';
import { appDataDir, join } from '@tauri-apps/api/path';
import { AppState, SavedMapState, InitiativeEntity, InitiativeMode, DrawSteelState } from './types';
import { resolveCartographerSettings } from './mapSettings';

// Generate a hash from the map file path for unique save file naming
function hashPath(path: string): string {
  // Simple hash function for creating a unique filename from the path
  let hash = 0;
  for (let i = 0; i < path.length; i++) {
    const char = path.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  // Also include the filename for readability
  const filename = path.split('/').pop()?.replace(/\.[^/.]+$/, '') || 'map';
  const safeName = filename.replace(/[^a-zA-Z0-9-_]/g, '_').slice(0, 50);
  return `${safeName}_${Math.abs(hash).toString(16)}`;
}

// Get the save directory path
async function getSaveDir(): Promise<string> {
  const appData = await appDataDir();
  return await join(appData, 'maps');
}

// Generate the save file path for a map (stored in app data directory)
async function getSaveFilePath(mapFilePath: string): Promise<string> {
  const saveDir = await getSaveDir();
  const hash = hashPath(mapFilePath);
  return await join(saveDir, `${hash}.json`);
}

// Convert app state to saved state
function toSavedState(state: AppState): SavedMapState | null {
  if (!state.map.filePath) return null;

  return {
    filePath: state.map.filePath,
    imageWidth: state.map.imageWidth,
    imageHeight: state.map.imageHeight,
    gridSize: state.map.gridSize,
    gridNudgeDistance: state.map.gridNudgeDistance,
    gridVisible: state.map.gridVisible,
    gridColor: state.map.gridColor,
    gridOpacity: state.map.gridOpacity,
    gridOffsetX: state.map.gridOffsetX,
    gridOffsetY: state.map.gridOffsetY,
    fog: state.fog,
    drawings: state.drawings,
    blocks: state.blocks,
    textLabels: state.textLabels,
    tokens: state.tokens,
    view: state.view,
    playerViewOffset: state.playerViewOffset,
    calibration: state.calibration,
    savedAt: new Date().toISOString(),
  };
}

// Ensure the save directory exists
async function ensureSaveDir(): Promise<void> {
  const saveDir = await getSaveDir();
  if (!await exists(saveDir)) {
    await mkdir(saveDir, { recursive: true });
  }
}

// Save state to disk
export async function saveMapState(state: AppState): Promise<void> {
  const savedState = toSavedState(state);
  if (!savedState) {
    console.log('Cannot save: no filePath in state');
    return;
  }

  try {
    await ensureSaveDir();
    const saveFilePath = await getSaveFilePath(savedState.filePath);
    const json = JSON.stringify(savedState, null, 2);

    console.log('Attempting to save state to:', saveFilePath);

    await writeTextFile(saveFilePath, json);
    console.log('Successfully saved state to:', saveFilePath);
  } catch (err) {
    console.error('Failed to save state:', err);
    console.error('Error details:', JSON.stringify(err, Object.getOwnPropertyNames(err)));
  }
}

// Load saved state from disk
export async function loadMapState(mapFilePath: string): Promise<SavedMapState | null> {
  try {
    const saveFilePath = await getSaveFilePath(mapFilePath);
    console.log('Attempting to load state from:', saveFilePath);

    const json = await readTextFile(saveFilePath);
    const savedState = JSON.parse(json) as SavedMapState;
    console.log('Loaded saved state from:', saveFilePath);
    return savedState;
  } catch (err) {
    // File doesn't exist or couldn't be read - that's fine, just means no saved state
    console.log('No saved state found for:', mapFilePath);
    return null;
  }
}

// --- Initiative roster (global, not per-map) ---
// The initiative roster persists between sessions independent of which map is
// loaded, so it lives in its own file in the app data directory.

async function getInitiativeFilePath(): Promise<string> {
  const appData = await appDataDir();
  return await join(appData, 'initiative.json');
}

export interface SavedInitiativeState {
  mode: InitiativeMode;
  entities: InitiativeEntity[];
  drawSteel: DrawSteelState;
}

export async function saveInitiative(state: SavedInitiativeState): Promise<void> {
  try {
    await ensureSaveDir(); // also ensures the app data dir exists
    const filePath = await getInitiativeFilePath();
    await writeTextFile(filePath, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('Failed to save initiative:', err);
  }
}

// Returns null if there's no saved roster yet, so the caller can fall back
// to createDefaultState()'s initiative rather than guessing defaults here.
export async function loadInitiative(): Promise<SavedInitiativeState | null> {
  try {
    const filePath = await getInitiativeFilePath();
    const json = await readTextFile(filePath);
    const parsed = JSON.parse(json) as Partial<SavedInitiativeState>;
    return {
      mode: parsed.mode === 'draw-steel' ? 'draw-steel' : 'classic',
      entities: Array.isArray(parsed.entities) ? parsed.entities : [],
      drawSteel: parsed.drawSteel ?? { round: 1, groups: [] },
    };
  } catch (err) {
    // No saved roster yet.
    return null;
  }
}

/** Strict parser for a browser/desktop .json saved map. The image itself is
 * not stored in SavedMapState; only its dimensions and the local filePath are. */
export function parseSavedMapState(text: string): SavedMapState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('Not valid JSON (expected a saved map state)');
  }
  const saved = value as Partial<SavedMapState> | null;
  const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
  const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (
    !saved ||
    typeof saved.filePath !== 'string' ||
    !number(saved.imageWidth) || !number(saved.imageHeight) ||
    !number(saved.gridSize) || typeof saved.gridVisible !== 'boolean' ||
    (saved.gridNudgeDistance !== undefined &&
      (!number(saved.gridNudgeDistance) || saved.gridNudgeDistance <= 0)) ||
    typeof saved.gridColor !== 'string' || !number(saved.gridOpacity) ||
    !number(saved.gridOffsetX) || !number(saved.gridOffsetY) ||
    !object(saved.fog) || !Array.isArray((saved.fog as SavedMapState['fog']).cells) ||
    !Array.isArray(saved.drawings) || !object(saved.blocks) || !Array.isArray(saved.textLabels ?? []) ||
    !object(saved.view) || !object(saved.playerViewOffset) || !object(saved.calibration) ||
    (saved.tokens !== undefined && !Array.isArray(saved.tokens)) ||
    typeof saved.savedAt !== 'string'
  ) {
    throw new Error('Not a VTT saved map state (expected the .json exported with a map)');
  }
  return saved as SavedMapState;
}

// Apply saved state to app state (keeping the new imageUrl)
export function applySavedState(
  currentState: AppState,
  savedState: SavedMapState,
  imageUrl: string | null,
  playerImageUrl: string | null = null
): AppState {
  return {
    ...currentState,
    map: {
      imageUrl,
      playerImageUrl,
      filePath: savedState.filePath,
      imageWidth: savedState.imageWidth,
      imageHeight: savedState.imageHeight,
      gridSize: savedState.gridSize,
      gridNudgeDistance: resolveCartographerSettings(null, savedState).gridNudgeDistance,
      gridVisible: savedState.gridVisible,
      gridColor: savedState.gridColor,
      gridOpacity: savedState.gridOpacity,
      gridOffsetX: savedState.gridOffsetX ?? 0,
      gridOffsetY: savedState.gridOffsetY ?? 0,
      // Re-derived from the `.hexm` file by the loader on each open; the
      // caller (DMView) overrides this after applying saved state.
      hexmap: null,
    },
    fog: savedState.fog,
    drawings: savedState.drawings,
    // Handle both new BlockState format and legacy array format
    blocks: savedState.blocks && 'cells' in savedState.blocks
      ? savedState.blocks
      : { cells: {} },
    textLabels: savedState.textLabels ?? [],
    tokens: (savedState.tokens ?? []).map((token) => ({
      ...token,
      tags: Array.isArray(token.tags) ? token.tags : [],
    })),
    laserPoints: [], // Laser is temporary, never persisted
    view: savedState.view,
    playerViewOffset: savedState.playerViewOffset,
    calibration: {
      pixelsPerInch: savedState.calibration.pixelsPerInch,
      savedPixelsPerInch: savedState.calibration.savedPixelsPerInch ?? savedState.calibration.pixelsPerInch,
    },
  };
}
