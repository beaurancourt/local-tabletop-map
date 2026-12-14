import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { readFile } from '@tauri-apps/plugin-fs';
import { MapCanvas } from '../components/MapCanvas';
import { Toolbar } from '../components/Toolbar';
import { GridSettings } from '../components/GridSettings';
import { CalibrationSettings } from '../components/CalibrationSettings';
import { InitiativeTracker } from '../components/InitiativeTracker';
import { BundleCreator } from '../components/BundleCreator';
import { TokenPanel } from '../components/TokenPanel';
import { AppState, ToolState, PlayerViewport, FogState, BlockState, Drawing, TextLabel, InitiativeMode, Token } from '../types';
import { createDefaultState, createDefaultToolState, initializeFog, syncState, onViewportSync, onStateRequest } from '../store';
import { saveMapState, loadMapState, applySavedState, saveInitiative, loadInitiative } from '../persistence';
import { createEntities, rerollAll, createDrawSteelGroup, createDrawSteelCharacter, startNewRound } from '../initiative';
import { makeToken } from '../tokens';
import { recordTokenChange } from '../tokenHistory';
import { loadCartographerBundle, bundleSrcToObjectUrl } from '../cartographer';
import { DEFAULT_MAP_SETTINGS, resolveCartographerSettings } from '../mapSettings';
import { loadHexMapFile, buildHexMapMeta, renderHexMapSvg, buildHexLookup, describeHex, type HexMapMeta, type HexCellData } from '../hexmap';
import {
  HistoryManager,
  createFogChangeOperation,
  createDrawingAddOperation,
  createDrawingsClearOperation,
  createFogResetOperation,
  createFogClearOperation,
  createBlockChangeOperation,
  createTextLabelChangeOperation,
} from '../history';

// Matches the CalibrationSettings number input's min/max — those HTML
// attributes only affect the spinner arrows, not typed or keyboard-driven
// changes, so the actual clamp has to happen here too. Without it, pixels-
// per-inch (and the player viewport size derived from it) can run away to
// extreme values that push playerViewOffset far outside the map.
const MIN_PIXELS_PER_INCH = 4;
const MAX_PIXELS_PER_INCH = 500;
const clampPixelsPerInch = (ppi: number) =>
  Math.min(MAX_PIXELS_PER_INCH, Math.max(MIN_PIXELS_PER_INCH, ppi));

export function DMView() {
  const [state, setState] = useState<AppState>(createDefaultState);
  const [toolState, setToolState] = useState<ToolState>(createDefaultToolState);
  const [windowSize, setWindowSize] = useState({ width: 800, height: 600 });
  const [showSettings, setShowSettings] = useState(false);
  // Selecting a token on the map opens the existing inspector in the settings
  // sidebar; double-click also focuses the name field.
  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(null);
  const [tokenFocus, setTokenFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [showBundleCreator, setShowBundleCreator] = useState(false);
  const [playerViewport, setPlayerViewport] = useState<PlayerViewport | null>(null);
  // `.hexm` hover tooltip: per-hex data (not synced — DM-only) + hovered hex.
  const [hexLookup, setHexLookup] = useState<Record<string, HexCellData> | null>(null);
  const [hoveredHex, setHoveredHex] = useState<{ col: number; row: number } | null>(null);

  // Grid calibration binary search state
  const [gridCalibration, setGridCalibration] = useState<{
    active: boolean;
    low: number;
    high: number;
    originalGridSize: number; // To restore on cancel
  } | null>(null);

  // History manager for undo/redo (command pattern)
  const historyManager = useMemo(() => new HistoryManager(), []);
  const [, forceUpdate] = useState(0); // To trigger re-render after undo/redo
  const [loadError, setLoadError] = useState<string | null>(null);

  // Track fog state before operation starts (for computing diff)
  const fogBeforeOperation = useRef<FogState | null>(null);

  // Track blocks state before operation starts (for undo)
  const blocksBeforeOperation = useRef<BlockState | null>(null);

  // Track latest fog state to avoid stale closures
  const latestFogRef = useRef(state.fog);
  latestFogRef.current = state.fog;

  // Track latest blocks state to avoid stale closures
  const latestBlocksRef = useRef(state.blocks);
  latestBlocksRef.current = state.blocks;

  // Track held keys for continuous panning with diagonal support
  const keysHeld = useRef<Set<string>>(new Set());

  // Ref for clear drawings handler (for keyboard shortcut)
  const handleClearDrawingsRef = useRef<() => void>(() => {});

  // Undo function
  const undo = useCallback(() => {
    const newState = historyManager.undo(state);
    if (newState) {
      setState(newState);
      setSelectedTokenId(prev => newState.tokens.some(token => token.id === prev) ? prev : null);
      forceUpdate(n => n + 1);
    }
  }, [state, historyManager]);

  // Redo function
  const redo = useCallback(() => {
    const newState = historyManager.redo(state);
    if (newState) {
      setState(newState);
      setSelectedTokenId(prev => newState.tokens.some(token => token.id === prev) ? prev : null);
      forceUpdate(n => n + 1);
    }
  }, [state, historyManager]);

  // Keyboard handler for undo/redo
  useEffect(() => {
    const handleUndoRedo = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      // Leave native text undo alone while a field has focus.
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      if (e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          redo();
        } else {
          undo();
        }
      }
      if (e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      }
    };

    window.addEventListener('keydown', handleUndoRedo);
    return () => window.removeEventListener('keydown', handleUndoRedo);
  }, [undo, redo]);

  // Handle window resize
  useEffect(() => {
    const updateSize = () => {
      setWindowSize({
        width: window.innerWidth,
        height: window.innerHeight - 60, // Account for toolbar
      });
    };

    updateSize();
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, []);

  // Sync state to player window
  useEffect(() => {
    syncState(state);
  }, [state]);

  // Respond to a player window's request to (re)broadcast state, so a freshly
  // opened player renders immediately. Uses a ref for latest state since the
  // listener is registered once.
  const latestStateRef = useRef(state);
  latestStateRef.current = state;
  useEffect(() => {
    const unlisten = onStateRequest(() => {
      syncState(latestStateRef.current);
    });
    return unlisten;
  }, []);

  // Set when a fresh (un-positioned) map is loaded: the next player viewport
  // sync re-centers the player view precisely, now that its size is known.
  const pendingCenterRef = useRef(false);

  // Set on every map load (fresh or restored-from-save): the next player
  // viewport sync should NOT run the resize-adjust logic below, since a map
  // switch often changes the reported viewport size (different calibration/
  // image dimensions) even though the window itself didn't resize. Without
  // this, that sync would recenter using the outgoing map's offset and
  // clobber the playerViewOffset we just restored for the incoming map.
  const skipNextViewportAdjustRef = useRef(false);

  // Auto-save state when it changes (debounced)
  const saveTimeoutRef = useRef<number | null>(null);
  useEffect(() => {
    // Only save if we have a map loaded
    if (!state.map.filePath) return;

    // Debounce saves to avoid excessive disk writes
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }

    saveTimeoutRef.current = window.setTimeout(() => {
      saveMapState(state);
    }, 1000); // Save 1 second after last change

    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
    };
  }, [state]);

  // Load the persistent initiative roster on startup (global, not per-map).
  const initiativeLoadedRef = useRef(false);
  useEffect(() => {
    loadInitiative().then((saved) => {
      initiativeLoadedRef.current = true;
      if (saved) {
        setState(prev => ({ ...prev, initiative: { ...prev.initiative, ...saved } }));
      }
    });
  }, []);

  // Persist the initiative roster when it changes (debounced).
  const initiativeSaveTimeoutRef = useRef<number | null>(null);
  useEffect(() => {
    if (!initiativeLoadedRef.current) return; // Don't overwrite the roster before the initial load finishes
    if (initiativeSaveTimeoutRef.current) clearTimeout(initiativeSaveTimeoutRef.current);
    initiativeSaveTimeoutRef.current = window.setTimeout(() => {
      saveInitiative({
        mode: state.initiative.mode,
        entities: state.initiative.entities,
        drawSteel: state.initiative.drawSteel,
      });
    }, 1000);
    return () => {
      if (initiativeSaveTimeoutRef.current) clearTimeout(initiativeSaveTimeoutRef.current);
    };
  }, [state.initiative.mode, state.initiative.entities, state.initiative.drawSteel]);

  // Track previous viewport dimensions to detect resize
  const prevViewportRef = useRef<PlayerViewport | null>(null);

  // Listen for player viewport updates
  useEffect(() => {
    const unlisten = onViewportSync((viewport) => {
      const prev = prevViewportRef.current;

      // A fresh map was just loaded: now that we know the player's actual
      // viewport size, center the view on the map (top-left = map center minus
      // half the viewport). Takes priority over the resize-adjust below.
      if (pendingCenterRef.current) {
        pendingCenterRef.current = false;
        const { imageWidth, imageHeight } = latestStateRef.current.map;
        const newOffsetX = imageWidth / 2 - viewport.width / 2;
        const newOffsetY = imageHeight / 2 - viewport.height / 2;
        setState(prevState => ({
          ...prevState,
          playerViewOffset: { x: newOffsetX, y: newOffsetY },
        }));
        setPlayerViewport({ ...viewport, x: newOffsetX, y: newOffsetY });
        prevViewportRef.current = viewport;
        return;
      }

      // A map was just loaded (fresh-centered case handled above, restored-
      // from-save case lands here): the current playerViewOffset is already
      // correct, so accept the reported viewport as-is instead of adjusting.
      if (skipNextViewportAdjustRef.current) {
        skipNextViewportAdjustRef.current = false;
        const { x, y } = latestStateRef.current.playerViewOffset;
        setPlayerViewport({ ...viewport, x, y });
        prevViewportRef.current = viewport;
        return;
      }

      // If viewport dimensions changed (resize), adjust offset to keep center fixed
      if (prev && (prev.width !== viewport.width || prev.height !== viewport.height)) {
        // Calculate the center point with old dimensions
        const oldCenterX = prev.x + prev.width / 2;
        const oldCenterY = prev.y + prev.height / 2;

        // Adjust offset to keep center at the same point
        const newOffsetX = oldCenterX - viewport.width / 2;
        const newOffsetY = oldCenterY - viewport.height / 2;

        setState(prevState => ({
          ...prevState,
          playerViewOffset: { x: newOffsetX, y: newOffsetY },
        }));

        // Update viewport with adjusted position
        setPlayerViewport({
          ...viewport,
          x: newOffsetX,
          y: newOffsetY,
        });
      } else {
        setPlayerViewport(viewport);
      }

      prevViewportRef.current = viewport;
    });
    return unlisten;
  }, []);

  // Track shift key state for determining pan target
  const shiftHeld = useRef(false);

  // Keyboard handler for various shortcuts and tracking held keys for panning
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore shortcuts while typing in a form field (e.g. the initiative
      // tracker's name/dice inputs, its mode select, or the settings sidebar).
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }

      // Track shift state
      if (e.key === 'Shift') {
        shiftHeld.current = true;
      }

      // Track WASD for continuous panning
      const key = e.key.toLowerCase();
      if (['w', 'a', 's', 'd'].includes(key)) {
        e.preventDefault();
        keysHeld.current.add(key);
        return;
      }

      // Tool keybinds (only when not holding modifier keys)
      if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        switch (key) {
          case 'e': // p(e)n - draw tool
            e.preventDefault();
            setToolState(prev => ({ ...prev, activeTool: 'draw' }));
            return;
          case 'r': // lase(r)
            e.preventDefault();
            setToolState(prev => ({ ...prev, activeTool: 'laser' }));
            return;
          case 'f': // (f)og hide
            e.preventDefault();
            setToolState(prev => ({ ...prev, activeTool: 'fogHide' }));
            return;
          case 'c': // (c)lear - reveal fog
            e.preventDefault();
            setToolState(prev => ({ ...prev, activeTool: 'fogReveal' }));
            return;
          case 'b': // (b)lock
            e.preventDefault();
            setToolState(prev => ({ ...prev, activeTool: 'block' }));
            return;
          case 't': // (t)ext
            e.preventDefault();
            setToolState(prev => ({ ...prev, activeTool: 'text' }));
            return;
          case 'k': // to(k)en
            e.preventDefault();
            setToolState(prev => ({ ...prev, activeTool: 'token' }));
            return;
          case 'p': // (p)an — back to pan/select (also opens hex links on .hexm maps)
            e.preventDefault();
            setToolState(prev => ({ ...prev, activeTool: 'pan' }));
            return;
          case 'i': // (i)nitiative tracker show/hide
            e.preventDefault();
            setState(prev => ({ ...prev, initiative: { ...prev.initiative, visible: !prev.initiative.visible } }));
            return;
        }
      }

      // Grid calibration mode controls (no shift required when active)
      if (gridCalibration?.active) {
        if (e.key === '[') {
          e.preventDefault();
          const newHigh = state.map.gridSize;
          const newSize = (gridCalibration.low + newHigh) / 2;
          if (newHigh > gridCalibration.low + 0.001) {
            setGridCalibration({ ...gridCalibration, high: newHigh });
            // Only update gridSize for visual preview, don't reinitialize fog
            setState(prev => ({ ...prev, map: { ...prev.map, gridSize: newSize } }));
          }
          return;
        }
        if (e.key === ']') {
          e.preventDefault();
          const newLow = state.map.gridSize;
          const newSize = (newLow + gridCalibration.high) / 2;
          if (newLow < gridCalibration.high - 0.001) {
            setGridCalibration({ ...gridCalibration, low: newLow });
            // Only update gridSize for visual preview, don't reinitialize fog
            setState(prev => ({ ...prev, map: { ...prev.map, gridSize: newSize } }));
          }
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          // Confirm: reinitialize fog with the final grid size
          setState(prev => {
            const fog = prev.map.imageWidth > 0
              ? initializeFog(prev.map.imageWidth, prev.map.imageHeight, prev.map.gridSize)
              : prev.fog;
            return { ...prev, fog };
          });
          setGridCalibration(null);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          // Cancel: restore original grid size (fog stays as-is since we didn't change it)
          setState(prev => ({ ...prev, map: { ...prev.map, gridSize: gridCalibration.originalGridSize } }));
          setGridCalibration(null);
          return;
        }
      }

      // Viewport size adjustment (no shift required) - only when not in calibration mode
      if (!gridCalibration?.active) {
        if (e.key === '-') {
          e.preventDefault();
          setState(prev => ({
            ...prev,
            calibration: {
              ...prev.calibration,
              pixelsPerInch: clampPixelsPerInch(prev.calibration.pixelsPerInch + 5),
            },
          }));
          return;
        }
        if (e.key === '=') {
          e.preventDefault();
          setState(prev => ({
            ...prev,
            calibration: {
              ...prev.calibration,
              pixelsPerInch: clampPixelsPerInch(prev.calibration.pixelsPerInch - 5),
            },
          }));
          return;
        }
      }

      if (!e.shiftKey) return;

      // Shift+R to reset viewport to saved calibration
      if (key === 'r') {
        e.preventDefault();
        setState(prev => ({
          ...prev,
          calibration: {
            ...prev.calibration,
            pixelsPerInch: prev.calibration.savedPixelsPerInch,
          },
        }));
        return;
      }

      // Shift+G to start grid calibration
      if (key === 'g') {
        e.preventDefault();
        if (gridCalibration?.active) {
          setGridCalibration(null);
        } else {
          setGridCalibration({
            active: true,
            low: 10,
            high: 500,
            originalGridSize: state.map.gridSize,
          });
        }
        return;
      }

      // Shift+IJKL nudges by this map's configured pixel distance.
      switch (key) {
        case 'i':
          e.preventDefault();
          setState(prev => ({
            ...prev,
            map: { ...prev.map, gridOffsetY: prev.map.gridOffsetY - prev.map.gridNudgeDistance },
          }));
          break;
        case 'k':
          e.preventDefault();
          setState(prev => ({
            ...prev,
            map: { ...prev.map, gridOffsetY: prev.map.gridOffsetY + prev.map.gridNudgeDistance },
          }));
          break;
        case 'j':
          e.preventDefault();
          setState(prev => ({
            ...prev,
            map: { ...prev.map, gridOffsetX: prev.map.gridOffsetX - prev.map.gridNudgeDistance },
          }));
          break;
        case 'l':
          e.preventDefault();
          setState(prev => ({
            ...prev,
            map: { ...prev.map, gridOffsetX: prev.map.gridOffsetX + prev.map.gridNudgeDistance },
          }));
          break;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') {
        shiftHeld.current = false;
      }
      const key = e.key.toLowerCase();
      if (['w', 'a', 's', 'd'].includes(key)) {
        keysHeld.current.delete(key);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [state.map.gridSize, gridCalibration]);

  // Continuous panning with WASD (supports diagonal movement)
  // WASD = pan DM view, Shift+WASD = move player viewport
  useEffect(() => {
    const panSpeed = 10; // pixels per frame
    const playerMoveSpeed = state.map.gridSize / 4; // map units per frame

    const interval = setInterval(() => {
      const keys = keysHeld.current;
      if (keys.size === 0) return;

      let dx = 0;
      let dy = 0;
      if (keys.has('w')) dy -= 1;
      if (keys.has('s')) dy += 1;
      if (keys.has('a')) dx -= 1;
      if (keys.has('d')) dx += 1;

      if (dx === 0 && dy === 0) return;

      // Normalize diagonal movement
      if (dx !== 0 && dy !== 0) {
        const diag = Math.SQRT1_2;
        dx *= diag;
        dy *= diag;
      }

      if (shiftHeld.current) {
        // Move player viewport
        setState(prev => ({
          ...prev,
          playerViewOffset: {
            x: prev.playerViewOffset.x + dx * playerMoveSpeed,
            y: prev.playerViewOffset.y + dy * playerMoveSpeed,
          },
        }));
      } else {
        // Pan DM view
        setState(prev => ({
          ...prev,
          view: {
            ...prev.view,
            offsetX: prev.view.offsetX - dx * panSpeed,
            offsetY: prev.view.offsetY - dy * panSpeed,
          },
        }));
      }
    }, 16); // ~60fps

    return () => clearInterval(interval);
  }, [state.map.gridSize]);

  // Load map image
  const handleLoadMap = useCallback(async () => {
    try {
      const selected = await open({
        multiple: false,
        filters: [
          { name: 'Maps', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'json', 'hexm'] },
          { name: 'Hex map', extensions: ['hexm'] },
          { name: 'Cartographer bundle', extensions: ['json'] },
          { name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'] },
        ],
      });
      if (!selected) return;
      setLoadError(null);

      // Flush any pending debounced autosave for the outgoing map before we
      // switch away — otherwise its cleanup discards the save and the last
      // view/fog/drawing changes made just before switching are lost.
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
        await saveMapState(latestStateRef.current);
      }

      const lower = selected.toLowerCase();

      // A `.hexm` file is hex-map metadata: we render it to an SVG (color-
      // coded by terrain) for the visual, and keep the geometry + per-hex
      // links so clicking a hex opens its key (e.g. in Obsidian). The DM SVG
      // shows hex labels; the player SVG hides them.
      const isHexm = lower.endsWith('.hexm');

      // A cartographer "both views" bundle (`.json`) carries a GM and a
      // player image. Load both: the DM sees the GM image, the player window
      // sees the player image. Anything else is a plain image map.
      const bundle = lower.endsWith('.json')
        ? await loadCartographerBundle(selected)
        : null;

      let imageUrl: string;
      let playerImageUrl: string | null;
      let gridSizeOverride: number | null = null;
      let hexmapMeta: HexMapMeta | null = null;
      setHoveredHex(null);
      if (isHexm) {
        const hexFile = await loadHexMapFile(selected);
        hexmapMeta = buildHexMapMeta(hexFile);
        imageUrl = bundleSrcToObjectUrl(renderHexMapSvg(hexFile, { showLabels: true }));
        playerImageUrl = bundleSrcToObjectUrl(renderHexMapSvg(hexFile, { showLabels: false }));
        // Hex maps don't use the square grid; size fog cells to the hex and
        // hide the grid overlay (set below when building state).
        gridSizeOverride = hexmapMeta.hexRadius;
        // Per-hex data for the hover tooltip (DM-only; not synced to player).
        setHexLookup(buildHexLookup(hexFile));
      } else if (bundle) {
        setHexLookup(null);
        imageUrl = bundleSrcToObjectUrl(bundle.gm);
        playerImageUrl = bundleSrcToObjectUrl(bundle.player);
      } else {
        const fileData = await readFile(selected);
        imageUrl = URL.createObjectURL(new Blob([fileData]));
        playerImageUrl = null;
        setHexLookup(null);
      }

      // Check for saved state
      const savedState = await loadMapState(selected);
      const resolvedBundleSettings = bundle
        ? resolveCartographerSettings(bundle, savedState)
        : null;

      // Get image dimensions (works for raster and SVG data URLs alike)
      const img = new Image();
      img.onload = () => {
        let newState: AppState;
        if (savedState) {
          // Restore saved state, re-attaching freshly generated image URLs.
          // The saved playerViewOffset is already correct — suppress the
          // resize-adjust logic for the next viewport sync so it isn't
          // clobbered by a spurious "resize" (really just a map switch).
          skipNextViewportAdjustRef.current = true;
          newState = applySavedState(state, savedState, imageUrl, playerImageUrl);
          if (resolvedBundleSettings) {
            const gridSizeChanged = newState.map.gridSize !== resolvedBundleSettings.gridSize;
            newState = {
              ...newState,
              map: {
                ...newState.map,
                gridSize: resolvedBundleSettings.gridSize,
                gridNudgeDistance: resolvedBundleSettings.gridNudgeDistance,
              },
              // Grid-size changes reset fog just like the Grid Settings
              // control, so the restored cells still align to the active grid.
              fog: gridSizeChanged
                ? initializeFog(img.width, img.height, resolvedBundleSettings.gridSize)
                : newState.fog,
              view: { ...newState.view, scale: resolvedBundleSettings.defaultZoom },
            };
          }
        } else {
          // Initialize fresh state
          const gridSize = resolvedBundleSettings?.gridSize ?? gridSizeOverride ?? state.map.gridSize;
          const gridNudgeDistance = resolvedBundleSettings?.gridNudgeDistance
            ?? DEFAULT_MAP_SETTINGS.gridNudgeDistance;
          const defaultZoom = resolvedBundleSettings?.defaultZoom ?? DEFAULT_MAP_SETTINGS.defaultZoom;
          const fog = initializeFog(img.width, img.height, gridSize);
          // Center the player view on the map. playerViewOffset is the
          // viewport's top-left in map coords, so we offset by half the
          // viewport. The player's viewport size may not be known yet (window
          // not open / not synced) — center with what we have now, and flag a
          // pending re-center so the next viewport sync lands it precisely.
          const viewW = playerViewport?.width ?? 0;
          const viewH = playerViewport?.height ?? 0;
          pendingCenterRef.current = true;
          newState = {
            ...state,
            map: {
              ...state.map,
              imageUrl,
              playerImageUrl,
              filePath: selected,
              imageWidth: img.width,
              imageHeight: img.height,
              gridSize,
              gridNudgeDistance,
              gridOffsetX: 0,
              gridOffsetY: 0,
            },
            fog,
            drawings: [],
            laserPoints: [],
            view: { scale: defaultZoom, offsetX: 0, offsetY: 0 },
            playerViewOffset: { x: img.width / 2 - viewW / 2, y: img.height / 2 - viewH / 2 },
          };
        }
        // Attach the interactive hex metadata (re-derived from the `.hexm`
        // on every load, so it survives the saved-state path too) and hide
        // the square grid, which is meaningless over hexes.
        if (hexmapMeta) {
          newState = {
            ...newState,
            map: { ...newState.map, hexmap: hexmapMeta, gridVisible: false },
          };
        }
        setState(newState);
        // Clear history when loading a new map
        historyManager.clear();
      };
      img.onerror = () => {
        const msg = `Failed to decode the ${bundle ? 'GM' : 'map'} image`;
        console.error(msg, selected);
        setLoadError(msg);
      };
      img.src = imageUrl;
    } catch (err) {
      console.error('Failed to load map:', err);
      setLoadError(`Failed to load map: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [state, playerViewport]);

  // Open player window
  const handleOpenPlayerWindow = useCallback(async () => {
    try {
      await invoke('open_player_window');
    } catch (err) {
      console.error('Failed to open player window:', err);
    }
  }, []);

  // Tool handlers
  const handleBrushSizeChange = (size: number) => {
    setToolState(prev => ({ ...prev, brushSize: size }));
  };

  const handleDrawColorChange = (color: string) => {
    setToolState(prev => ({ ...prev, drawColor: color }));
  };

  const handleLaserColorChange = (color: string) => {
    setToolState(prev => ({ ...prev, laserColor: color }));
  };

  const handleBlockColorChange = (color: string) => {
    setToolState(prev => ({ ...prev, blockColor: color }));
  };

  const handleTextColorChange = (color: string) => {
    setToolState(prev => ({ ...prev, textColor: color }));
  };

  const handleTextBgColorChange = (color: string) => {
    setToolState(prev => ({ ...prev, textBgColor: color }));
  };

  // Text label add/edit/remove — record for undo/redo. State is already
  // updated by MapCanvas; this only pushes the history operation.
  const handleTextLabelCommit = useCallback((id: string, before: TextLabel | null, after: TextLabel | null) => {
    const operation = createTextLabelChangeOperation(id, before, after);
    historyManager.push(operation);
    forceUpdate(n => n + 1);
  }, [historyManager]);

  // Token handlers. A drag fires one onTokenMove; field edits commit once on
  // blur/Enter (see TokenPanel); add/remove/tag edits are discrete steps.
  const recordTokenStep = useCallback((before: Token | null, after: Token | null) => {
    if (recordTokenChange(historyManager, before, after)) forceUpdate(n => n + 1);
  }, [historyManager]);

  const handleTokenPlace = useCallback((gridX: number, gridY: number) => {
    const token = makeToken(`Token ${state.tokens.length + 1}`, gridX, gridY);
    setState(prev => ({ ...prev, tokens: [...prev.tokens, token] }));
    recordTokenStep(null, token);
  }, [state.tokens.length, recordTokenStep]);

  const handleTokenMove = useCallback((id: string, gridX: number, gridY: number) => {
    const before = state.tokens.find(token => token.id === id);
    if (!before) return;
    if (before.gridX === gridX && before.gridY === gridY) return;
    const after = { ...before, gridX, gridY };
    setState(prev => ({
      ...prev,
      tokens: prev.tokens.map(token => token.id === id ? after : token),
    }));
    recordTokenStep(before, after);
  }, [state.tokens, recordTokenStep]);

  const handleTokenChange = useCallback((id: string, patch: Partial<Token>) => {
    setState(prev => ({
      ...prev,
      tokens: prev.tokens.map(token => token.id === id ? { ...token, ...patch } : token),
    }));
  }, []);

  const handleTokenCommit = useCallback((before: Token, after: Token) => {
    recordTokenStep(before, after);
  }, [recordTokenStep]);

  const handleTokenRemove = useCallback((id: string) => {
    const before = state.tokens.find(token => token.id === id) ?? null;
    setState(prev => ({ ...prev, tokens: prev.tokens.filter(token => token.id !== id) }));
    setSelectedTokenId(prev => prev === id ? null : prev);
    if (before) recordTokenStep(before, null);
  }, [state.tokens, recordTokenStep]);

  const handleTokenSelect = useCallback((id: string) => {
    setSelectedTokenId(id);
    setShowSettings(true);
  }, []);

  const handleTokenOpen = useCallback((id: string) => {
    setSelectedTokenId(id);
    setShowSettings(true);
    setTokenFocus(prev => ({ id, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const handlePlaceToken = useCallback(() => {
    setToolState(prev => ({ ...prev, activeTool: 'token' }));
  }, []);

  // State handlers
  const handleStateChange = (newState: AppState) => {
    // Update fog ref immediately (before async React render) for undo/redo tracking
    latestFogRef.current = newState.fog;
    setState(newState);
  };

  // Fog operation callbacks
  const handleFogOperationStart = useCallback(() => {
    // Capture fog state before operation for computing diff
    fogBeforeOperation.current = JSON.parse(JSON.stringify(state.fog));
  }, [state.fog]);

  const handleFogOperationEnd = useCallback(() => {
    if (!fogBeforeOperation.current) return;

    // Compute which cells changed (use ref to get latest fog state)
    const changes: Array<{ row: number; col: number; wasRevealed: boolean }> = [];
    const before = fogBeforeOperation.current;
    const after = latestFogRef.current;

    for (let row = 0; row < Math.min(before.rows, after.rows); row++) {
      for (let col = 0; col < Math.min(before.cols, after.cols); col++) {
        if (before.cells[row][col] !== after.cells[row][col]) {
          changes.push({
            row,
            col,
            wasRevealed: !before.cells[row][col], // wasRevealed = was NOT fogged
          });
        }
      }
    }

    if (changes.length > 0) {
      const operation = createFogChangeOperation(changes);
      historyManager.push(operation);
      forceUpdate(n => n + 1);
    }

    fogBeforeOperation.current = null;
  }, [historyManager]);

  // Drawing added callback
  const handleDrawingAdded = useCallback((drawing: Drawing) => {
    const operation = createDrawingAddOperation(drawing);
    historyManager.push(operation);
    forceUpdate(n => n + 1);
  }, [historyManager]);

  // Block operation callbacks (like fog)
  const handleBlockOperationStart = useCallback(() => {
    // Capture blocks state before operation for undo
    blocksBeforeOperation.current = { cells: { ...state.blocks.cells } };
  }, [state.blocks]);

  const handleBlockOperationEnd = useCallback(() => {
    if (!blocksBeforeOperation.current) return;

    // Only create operation if blocks actually changed
    const before = blocksBeforeOperation.current;
    const after = latestBlocksRef.current;
    const beforeKeys = Object.keys(before.cells);
    const afterKeys = Object.keys(after.cells);

    const hasChanges = beforeKeys.length !== afterKeys.length ||
      afterKeys.some(key => before.cells[key] !== after.cells[key]);

    if (hasChanges) {
      const operation = createBlockChangeOperation(before, after);
      historyManager.push(operation);
      forceUpdate(n => n + 1);
    }

    blocksBeforeOperation.current = null;
  }, [historyManager]);

  const handleClearDrawings = () => {
    if (state.drawings.length === 0) return;
    const operation = createDrawingsClearOperation([...state.drawings]);
    historyManager.push(operation);
    setState(prev => ({ ...prev, drawings: [] }));
    forceUpdate(n => n + 1);
  };
  handleClearDrawingsRef.current = handleClearDrawings;

  const handleResetFog = () => {
    if (state.map.imageWidth > 0) {
      const newFog = initializeFog(state.map.imageWidth, state.map.imageHeight, state.map.gridSize);
      const operation = createFogResetOperation(state.fog, newFog);
      historyManager.push(operation);
      setState(prev => ({ ...prev, fog: newFog }));
      forceUpdate(n => n + 1);
    }
  };

  const handleClearFog = () => {
    const operation = createFogClearOperation(state.fog);
    historyManager.push(operation);
    setState(prev => ({
      ...prev,
      fog: {
        ...prev.fog,
        cells: prev.fog.cells.map(row => row.map(() => false)),
      },
    }));
    forceUpdate(n => n + 1);
  };

  // Grid settings handlers
  const handleGridSizeChange = (size: number) => {
    // Guard against invalid values
    if (!size || size < 1 || !Number.isFinite(size)) return;

    setState(prev => {
      const fog = prev.map.imageWidth > 0
        ? initializeFog(prev.map.imageWidth, prev.map.imageHeight, size)
        : prev.fog;
      return {
        ...prev,
        map: { ...prev.map, gridSize: size },
        fog,
      };
    });
  };

  const handleGridVisibleChange = (visible: boolean) => {
    setState(prev => ({ ...prev, map: { ...prev.map, gridVisible: visible } }));
  };

  const handleGridColorChange = (color: string) => {
    setState(prev => ({ ...prev, map: { ...prev.map, gridColor: color } }));
  };

  const handleGridOpacityChange = (opacity: number) => {
    setState(prev => ({ ...prev, map: { ...prev.map, gridOpacity: opacity } }));
  };

  // Calibration handlers
  const handlePixelsPerInchChange = (ppi: number) => {
    setState(prev => ({ ...prev, calibration: { ...prev.calibration, pixelsPerInch: clampPixelsPerInch(ppi) } }));
  };

  const handleSaveCalibration = () => {
    setState(prev => ({
      ...prev,
      calibration: {
        ...prev.calibration,
        savedPixelsPerInch: prev.calibration.pixelsPerInch,
      },
    }));
  };

  const handleResetCalibration = () => {
    setState(prev => ({
      ...prev,
      calibration: {
        ...prev.calibration,
        pixelsPerInch: prev.calibration.savedPixelsPerInch,
      },
    }));
  };

  // Initiative tracker handlers
  const handleInitiativeAdd = (name: string, count: number, dice: string, isPc: boolean) => {
    const created = createEntities(name, count, dice, isPc);
    setState(prev => ({
      ...prev,
      initiative: { ...prev.initiative, entities: [...prev.initiative.entities, ...created] },
    }));
  };

  const handleInitiativeRemove = (id: string) => {
    setState(prev => ({
      ...prev,
      initiative: { ...prev.initiative, entities: prev.initiative.entities.filter(e => e.id !== id) },
    }));
  };

  const handleInitiativeReroll = () => {
    setState(prev => ({
      ...prev,
      initiative: { ...prev.initiative, entities: rerollAll(prev.initiative.entities) },
    }));
  };

  // Clear removes NPCs but keeps player characters (the recurring party).
  const handleInitiativeClear = () => {
    setState(prev => ({
      ...prev,
      initiative: { ...prev.initiative, entities: prev.initiative.entities.filter(e => e.isPc) },
    }));
  };

  const handleInitiativeModeChange = (mode: InitiativeMode) => {
    setState(prev => ({ ...prev, initiative: { ...prev.initiative, mode } }));
  };

  // Draw Steel mode handlers
  const handleDrawSteelAddGroup = (name: string, isPc: boolean) => {
    const group = createDrawSteelGroup(name, isPc);
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: { ...prev.initiative.drawSteel, groups: [...prev.initiative.drawSteel.groups, group] },
      },
    }));
  };

  const handleDrawSteelRemoveGroup = (groupId: string) => {
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: {
          ...prev.initiative.drawSteel,
          groups: prev.initiative.drawSteel.groups.filter(g => g.id !== groupId),
        },
      },
    }));
  };

  const handleDrawSteelAddMember = (groupId: string, name: string) => {
    const member = createDrawSteelCharacter(name);
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: {
          ...prev.initiative.drawSteel,
          groups: prev.initiative.drawSteel.groups.map(g =>
            g.id === groupId ? { ...g, members: [...g.members, member] } : g
          ),
        },
      },
    }));
  };

  // Removing a defeated character can leave its group empty — an empty
  // group serves no purpose, so it's dropped along with the member.
  const handleDrawSteelRemoveMember = (groupId: string, memberId: string) => {
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: {
          ...prev.initiative.drawSteel,
          groups: prev.initiative.drawSteel.groups
            .map(g => g.id === groupId ? { ...g, members: g.members.filter(m => m.id !== memberId) } : g)
            .filter(g => g.id !== groupId || g.members.length > 0),
        },
      },
    }));
  };

  const handleDrawSteelToggleActivated = (groupId: string) => {
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: {
          ...prev.initiative.drawSteel,
          groups: prev.initiative.drawSteel.groups.map(g =>
            g.id === groupId ? { ...g, activated: !g.activated } : g
          ),
        },
      },
    }));
  };

  const handleDrawSteelToggleTriggeredAction = (groupId: string, memberId: string) => {
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: {
          ...prev.initiative.drawSteel,
          groups: prev.initiative.drawSteel.groups.map(g =>
            g.id !== groupId ? g : {
              ...g,
              members: g.members.map(m =>
                m.id === memberId ? { ...m, usedTriggeredAction: !m.usedTriggeredAction } : m
              ),
            }
          ),
        },
      },
    }));
  };

  const handleDrawSteelNewRound = () => {
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: {
          round: prev.initiative.drawSteel.round + 1,
          groups: startNewRound(prev.initiative.drawSteel.groups),
        },
      },
    }));
  };

  // Reset the round count back to 1 without touching the roster — for when
  // the round counter has drifted (e.g. test rounds while setting up) but
  // the groups themselves are still right where they should be.
  const handleDrawSteelResetRound = () => {
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: { ...prev.initiative.drawSteel, round: 1 },
      },
    }));
  };

  // Clear removes monster groups but keeps hero groups (the recurring
  // party), and resets the round — mirrors classic mode's Clear.
  const handleDrawSteelClear = () => {
    setState(prev => ({
      ...prev,
      initiative: {
        ...prev.initiative,
        drawSteel: {
          round: 1,
          groups: startNewRound(prev.initiative.drawSteel.groups.filter(g => g.isPc)),
        },
      },
    }));
  };

  return (
    <div className="dm-view">
      {loadError && (
        <div
          style={{
            position: 'absolute', top: 8, left: '50%', transform: 'translateX(-50%)',
            zIndex: 1000, background: 'var(--ember)', color: '#fff', padding: '8px 14px',
            borderRadius: 6, fontSize: 13, boxShadow: '0 2px 8px rgba(0,0,0,0.4)',
          }}
          onClick={() => setLoadError(null)}
          title="Click to dismiss"
        >
          {loadError}
        </div>
      )}

      {/* Grid Calibration Mode Indicator */}
      {gridCalibration?.active && (
        <div className="calibration-indicator">
          <strong>Grid Calibration Mode</strong>
          <div>Current: {state.map.gridSize.toFixed(3)}px | Range: [{gridCalibration.low.toFixed(3)}, {gridCalibration.high.toFixed(3)}]</div>
          <div>[ = too big | ] = too small | Enter = perfect | Esc = cancel</div>
        </div>
      )}

      {/* Terrain legend removed — terrain type + travel rate now live in the hex hover tooltip. */}

      {/* Hex hover tooltip — wilderness-travel data for the hovered hex */}
      {hexLookup && hoveredHex && (() => {
        const info = describeHex(hoveredHex.col, hoveredHex.row, hexLookup[`${hoveredHex.col},${hoveredHex.row}`]);
        const rows: Array<[string, string]> = [
          ['Terrain', info.terrainLabel],
          ['Travel speed', info.speed],
          ['Get-lost (Nav)', info.navigation],
          ['Encounter dist.', info.encounterDistance],
          ['Evasion (≤6)', info.evasion],
          ['Forage food', info.forageFood],
          ['Forage water', info.forageWater],
          ['Territory', info.territory],
          ['Resting', info.encounterFreq],
        ];
        return (
          <div
            style={{
              position: 'absolute', top: 12, right: 12, zIndex: 1000,
              background: 'rgba(20,17,13,0.94)', color: '#eee', padding: '10px 12px',
              borderRadius: 6, fontSize: 12, boxShadow: '0 2px 8px rgba(0,0,0,0.4)',
              maxWidth: 280, pointerEvents: 'none',
            }}
          >
            <div style={{ fontWeight: 'bold', marginBottom: 5 }}>
              Hex {info.coord}{info.name ? ` — ${info.name}` : ''}
            </div>
            <table style={{ borderCollapse: 'collapse' }}>
              <tbody>
                {rows.map(([k, v]) => (
                  <tr key={k}>
                    <td style={{ opacity: 0.6, paddingRight: 10, verticalAlign: 'top', whiteSpace: 'nowrap' }}>{k}</td>
                    <td>{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div style={{ marginTop: 6, fontSize: 11, opacity: 0.65, lineHeight: 1.35 }}>
              Travel 1 enc/hex · Search 1 enc/hr<br />
              +4 Survival (forage) · +4 Pathfinder/Navigation (lost) · roads &amp; rivers: no lost roll
            </div>
            {info.note && <div style={{ marginTop: 6, fontStyle: 'italic', opacity: 0.85 }}>{info.note}</div>}
            {info.isPoi && <div style={{ marginTop: 4, fontSize: 11, opacity: 0.7 }}>Pan-click to open its key →</div>}
          </div>
        );
      })()}

      <Toolbar
        toolState={toolState}
        onBrushSizeChange={handleBrushSizeChange}
        onDrawColorChange={handleDrawColorChange}
        onLaserColorChange={handleLaserColorChange}
        onBlockColorChange={handleBlockColorChange}
        onTextColorChange={handleTextColorChange}
        onTextBgColorChange={handleTextBgColorChange}
        onLoadMap={handleLoadMap}
        onOpenPlayerWindow={handleOpenPlayerWindow}
        onMakeBundle={() => setShowBundleCreator(true)}
        onClearDrawings={handleClearDrawings}
        onResetFog={handleResetFog}
        onClearFog={handleClearFog}
        canUndo={historyManager.canUndo()}
        canRedo={historyManager.canRedo()}
        undoCount={historyManager.getUndoCount()}
        redoCount={historyManager.getRedoCount()}
        onUndo={undo}
        onRedo={redo}
        showSettings={showSettings}
        onToggleSettings={() => setShowSettings(!showSettings)}
      />

      <InitiativeTracker
        initiative={state.initiative}
        editable={true}
        onModeChange={handleInitiativeModeChange}
        onAdd={handleInitiativeAdd}
        onRemove={handleInitiativeRemove}
        onReroll={handleInitiativeReroll}
        onClear={handleInitiativeClear}
        onDrawSteelAddGroup={handleDrawSteelAddGroup}
        onDrawSteelRemoveGroup={handleDrawSteelRemoveGroup}
        onDrawSteelAddMember={handleDrawSteelAddMember}
        onDrawSteelRemoveMember={handleDrawSteelRemoveMember}
        onDrawSteelToggleActivated={handleDrawSteelToggleActivated}
        onDrawSteelToggleTriggeredAction={handleDrawSteelToggleTriggeredAction}
        onDrawSteelNewRound={handleDrawSteelNewRound}
        onDrawSteelResetRound={handleDrawSteelResetRound}
        onDrawSteelClear={handleDrawSteelClear}
      />

      <div className="main-content">
        <div className="canvas-container">
          <MapCanvas
            state={state}
            toolState={toolState}
            isPlayerView={false}
            onStateChange={handleStateChange}
            onFogOperationStart={handleFogOperationStart}
            onFogOperationEnd={handleFogOperationEnd}
            onDrawingAdded={handleDrawingAdded}
            onBlockOperationStart={handleBlockOperationStart}
            onBlockOperationEnd={handleBlockOperationEnd}
            onTextLabelCommit={handleTextLabelCommit}
            onTokenPlace={handleTokenPlace}
            onTokenMove={handleTokenMove}
            selectedTokenId={selectedTokenId}
            onTokenSelect={handleTokenSelect}
            onTokenOpen={handleTokenOpen}
            width={showSettings ? windowSize.width - 300 : windowSize.width}
            height={windowSize.height}
            playerViewport={playerViewport}
            onHexHover={setHoveredHex}
          />
        </div>

        {showSettings && (
          <div className="settings-sidebar">
            <GridSettings
              map={state.map}
              onGridSizeChange={handleGridSizeChange}
              onGridVisibleChange={handleGridVisibleChange}
              onGridColorChange={handleGridColorChange}
              onGridOpacityChange={handleGridOpacityChange}
            />
            <CalibrationSettings
              calibration={state.calibration}
              map={state.map}
              onPixelsPerInchChange={handlePixelsPerInchChange}
              onSaveCalibration={handleSaveCalibration}
              onResetCalibration={handleResetCalibration}
            />
            <TokenPanel
              tokens={state.tokens}
              onPlace={handlePlaceToken}
              onChange={handleTokenChange}
              onRemove={handleTokenRemove}
              onCommit={handleTokenCommit}
              selectedId={selectedTokenId}
              onSelect={setSelectedTokenId}
              focusToken={tokenFocus}
            />
          </div>
        )}
      </div>

      {showBundleCreator && (
        <BundleCreator
          defaultCellSize={state.map.gridSize}
          defaultGridNudgeDistance={state.map.gridNudgeDistance}
          defaultZoom={state.view.scale}
          onClose={() => setShowBundleCreator(false)}
        />
      )}
    </div>
  );
}
