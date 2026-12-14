# VTT - Virtual Tabletop

A lightweight virtual tabletop application for running tabletop RPGs on a TV. Features a DM view for controlling the map and a separate player view designed for display on a TV or second monitor.

## LAN play

The browser client and the Node server let phones/laptops on the LAN join the
table, move their own tokens and change their own HP. The server lives on `pop`
as `http://pop.local:8092`; see [docs/network.md](docs/network.md) for identity,
authority, deployment, the GM key and the HTTPS/PWA option. The desktop Tauri DM
remains the full offline application.

Each browser player also has their own view of the map: drag to pan, wheel or
pinch to zoom, double-tap (or **Fit**) to fit the whole map, and **GM view** to
jump to the GM's framing. The viewport is local to that browser and is never
sent to the server or to the other players. See
`screenshots/network-player-pan-zoom.png`.

## Screenshots

### GM View
![GM View](screenshots/gm-view.jpg)

The GM view shows the full map with semi-transparent fog of war, grid overlay, and a green dashed rectangle indicating what players can see. The toolbar provides quick access to fog tools, drawing controls, and settings.

### Player View
![Player View](screenshots/player-view.jpg)

The player view is a clean, distraction-free window designed for display on a TV. It shows only the revealed portions of the map with solid fog of war hiding unexplored areas.

## Features

### DM View
- **Map Loading**: Load any image file (or a hex map / combined GM+player bundle) as your battle map
- **Grid Overlay**: Configurable grid with adjustable size, nudge distance, color, opacity, and offset
- **Fog of War**: Reveal and hide areas of the map with adjustable brush sizes
- **Drawing Tools**: Annotate the map with freehand drawings
- **Block Tool**: Paint solid colored grid cells (walls, hazards, zones) — dimmed on the DM view, solid for players
- **Text Tool**: Drop movable text labels on the map (GM-only; not shown to players)
- **Laser Pointer**: Temporarily highlight areas (visible to players in real-time)
- **Tokens**: Place combatants on the map with names, current/max HP, stable ids, an owner field, WoW-style green/yellow/red health bars and free-text tags with condition suggestions. Press a token on the map to select it and open its editor, whatever tool is active; drag it onto another cell to move it. The `K` token tool still places a new token when you click empty map, and an empty-map drag pans instead.
- **Undo / Redo**: `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z` or `Ctrl/Cmd+Y`, plus the toolbar buttons. Token add, remove, drag, HP/name/owner/colour edits and tag changes are undoable; a drag and a typed field edit are each one step. The same 100-step history covers drawings, fog and text labels. In the browser GM, undo is sent through the shared table state so every player follows it.
- **Initiative Tracker**: Roll and order combatants; a persistent party roster carries across sessions, and the order can be shown to players
- **Pan & Zoom**: Navigate large maps easily
- **Player Viewport Indicator**: See exactly what players can see (green dashed rectangle)

### Player View
- **Clean Interface**: No UI elements - just the map, fog, drawings, and blocks
- **Real-time Sync**: Reflects DM's fog reveals, drawings, blocks, laser pointer, and initiative order
- **Instant Load**: Renders the current map as soon as the window opens, centered on the map

### Persistence
- Map state (fog, drawings, blocks, text labels, tokens, grid settings including the nudge distance, DM view, and calibration) is automatically saved
- Reopen a map and pick up exactly where you left off

Tokens are documented in [docs/tokens.md](docs/tokens.md), with a TV-scale screenshot at `screenshots/tokens-tv.png`.

### Combined GM / Player Maps (`.json`)

Some maps have two versions: one for the GM (with secret notes, traps, labels) and a clean one for players. A **cartographer "both views" bundle** packs both into a single `.json` file. Load it with **Load Map** and the DM view shows the GM image while the player window shows the player image.

The bundle is JSON:

```jsonc
{
  "format": "cartographer-views",
  "version": 1,
  "grid": {
    "cell_size": 50,            // px per grid cell — aligns the VTT grid
    "nudge_distance": 1         // px moved by each Shift+IJKL nudge
  },
  "default_zoom": 1,            // DM view scale; 1 is native size
  "gm": "data:image/png;base64,...",     // GM image (data URL or raw SVG)
  "player": "data:image/png;base64,..."  // player image (data URL or raw SVG)
}
```

The grid nudge distance and default zoom are optional, so existing bundles containing only `format`, `version`, `grid.cell_size`, `gm`, and `player` still load. For each setting, an explicit bundle value takes precedence over that map's saved state; if both omit it, the app uses the defaults (50 px grid, 1 px nudge, and 1× zoom). Older per-map saves without a saved nudge distance remain valid and use the 1 px default. `default_zoom` controls the DM map view; the player view continues to use its saved calibration.

**Making one from two images:** click **Make Bundle** in the toolbar, pick a GM image and a player image, configure the grid cell size, grid nudge distance, and default zoom, and save. The resulting `.json` loads like any other map — no external tools needed, any two images will do.

### Hex Maps (`.hexm`)
Load a `.hexm` file (via **Load Map**) to render a **hex map color-coded by terrain**. The map is generated from the file's metadata (not an image); with the **pan tool**, hovering a hex shows a pointer and **clicking it opens that hex's key** — typically an `obsidian://` link to the matching note (so a hex on the map jumps straight to its write-up in Obsidian).

`.hexm` is JSON:

```jsonc
{
  "format": "vtt-hexmap",
  "version": 1,
  "title": "The Verge",
  "orientation": "flat",        // or "pointy"
  "hexRadius": 34,               // px, center -> vertex
  "cols": 49, "rows": 31,
  "terrains": { "lawful": "#6f9350", "waste": "#6d6962", "water": "#37618f" },
  "defaultTerrain": "unsettled",
  "obsidian": { "vault": "my-vault", "file": "HEXKEY" }, // default click target
  "hexes": [
    { "col": 25, "row": 16, "terrain": "neutral", "label": "32",
      "name": "The Drowned Fort", "link": "13-dungeons/32-drowned-fort" }
    // ...plain terrain hexes need only col/row/terrain
  ]
}
```

- **Coordinates** are 1-based `col`/`row` (matching `CC.RR` hex notation).
- **`link`** may be a full URL (e.g. `obsidian://...`, `https://...`) or a vault-relative note path (optionally `path#heading` — the heading is honored by Obsidian's Advanced URI plugin). A bare path becomes `obsidian://open?vault=<obsidian.vault>&file=<path>`.
- Hexes **without** a `link` fall back to `obsidian.file` (the hex-key doc) on click; hexes with neither stay non-interactive.
- The square grid overlay is hidden automatically for hex maps.

(Implemented in `src/hexmap.ts`; rendered through the same image pipeline as other maps, with the interactive hex layer in `MapCanvas.tsx`.)

## Installation

### Download
Download the latest release for your platform from the [Releases](https://github.com/yourusername/vtt/releases) page:
- **macOS**: `.dmg` installer (available for both Apple Silicon and Intel)
- **Windows**: `.msi` or `.exe` installer

### Build from Source

Prerequisites:
- Node.js 20+
- Rust (stable)

```bash
# Clone the repository
git clone https://github.com/yourusername/vtt.git
cd vtt

# Install dependencies
npm install

# Run in development mode
npm run tauri dev

# Build for production
npm run tauri build
```

## Usage

### Getting Started

1. **Open DM View**: Launch the application
2. **Load a Map**: Click "Load Map" and select an image file
3. **Configure Grid**: Adjust grid size to match your map's grid
4. **Open Player View**: Click "Open Player View" to launch the player window
5. **Position Player View**: Drag the player window to your TV/second monitor

### Keyboard Shortcuts

#### Tools
| Key | Action |
|-----|--------|
| `C` | Fog reveal (clear) |
| `F` | Fog hide |
| `E` | Draw tool (pen) |
| `R` | Laser pointer |
| `B` | Block tool |
| `T` | Text label tool |
| `P` | Pan / select (also opens hex links on `.hexm` maps) |
| `I` | Toggle initiative tracker |

#### Navigation
| Key | Action |
|-----|--------|
| `WASD` | Pan DM view |
| `Shift+WASD` | Move player viewport |
| `Scroll wheel` | Zoom DM view |

#### Calibration
| Key | Action |
|-----|--------|
| `-` / `=` | Adjust player view scale (PPI) |
| `Shift+R` | Reset calibration to saved value |

#### Grid
| Key | Action |
|-----|--------|
| `Shift+G` | Start grid calibration mode |
| `Shift+IJKL` | Nudge grid offset (map-specific distance, default 1px) |

*In grid calibration mode:*
| Key | Action |
|-----|--------|
| `[` | Grid too big (shrink) |
| `]` | Grid too small (grow) |
| `Enter` | Confirm grid size |
| `Escape` | Cancel |

#### History
| Key | Action |
|-----|--------|
| `Ctrl/Cmd+Z` | Undo |
| `Ctrl/Cmd+Shift+Z` | Redo |
| `Ctrl/Cmd+Y` | Redo |

### Tools

- **Fog Reveal**: Click/drag to reveal hidden areas to players
- **Fog Hide**: Click/drag to hide areas from players
- **Draw**: Freehand drawing that persists on the map
- **Block**: Click/drag to paint solid colored grid cells; dimmed on the DM view, solid for players
- **Text**: Click to place a text label, drag to move it (GM-only)
- **Laser**: Temporary pointer that disappears when you release

## Development

```bash
# Start development server
npm run tauri dev

# Type check
npx tsc --noEmit

# Build production app
npm run tauri build
```

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite
- **Canvas**: Konva / react-konva
- **Desktop**: Tauri 2.0
- **Persistence**: Tauri FS plugin (saves to app data directory)

## License

MIT
