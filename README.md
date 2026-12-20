<p align="center">
  <img src="./icons/icon.svg" alt="Leggio PDF icon" width="84" height="84" />
</p>

<h1 align="center">Leggio PDF</h1>

<p align="center">
  A minimal, offline-first sheet music reader and annotator built for musicians.<br />
  Designed for iPadOS, tablets, and desktop browsers — zero build step, zero clutter, stage ready.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/PWA-Offline--First-0A0A0A?style=flat-square" alt="PWA Offline-First" />
  <img src="https://img.shields.io/badge/Storage-IndexedDB-525252?style=flat-square" alt="IndexedDB" />
  <img src="https://img.shields.io/badge/Sync-GitHub%20Gist%20(Optional)-525252?style=flat-square" alt="Optional GitHub Gist Sync" />
  <img src="https://img.shields.io/badge/Stack-Vanilla%20ES%20Modules-525252?style=flat-square" alt="Vanilla ES Modules" />
</p>

---

## Preview

<table>
  <thead>
    <tr>
      <th align="center">Library &amp; Setlists</th>
      <th align="center">Reader (½P Adjustable Split)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="./docs/screenshots/library.png" alt="Library" width="420">
      </td>
      <td align="center">
        <img src="./docs/screenshots/reader-half-page.png" alt="Half-Page Reader" width="420">
      </td>
    </tr>
    <tr>
      <th align="center">Annotations &amp; Barré Tool</th>
      <th align="center">Export PDF &amp; Crop Editor</th>
    </tr>
    <tr>
      <td align="center">
        <img src="./docs/screenshots/annotations.png" alt="Annotations" width="420">
      </td>
      <td align="center">
        <img src="./docs/screenshots/export-pdf.png" alt="Export PDF" width="420">
      </td>
    </tr>
  </tbody>
</table>
---

## Features

### Stage-Ready Sheet Music Reader
- **Flexible Page Layouts (`1P` / `2P` / `2P*` / `½P` / `½P*`):**
  - **Single Page (`1P`)** and **Two-Page Spread (`2P`)** with automatic odd/even alignment (`1–2`, `3–4`, `5–6`…).
  - **Cover Offset (`2P*`):** Long-press `2P` to display page `1` solo as a cover, pairing the remaining pages as `2–3`, `4–5`, `6–7`… (saved per score and synced).
  - **Adjustable Half-Page Turn (`½P` / `½P*`):** Enable per page (tap) or across the whole score (long-press). In split view (`p.N½`), the upper section previews the next page while you finish the current page below. Drag the `⇅` divider handle between staves to set a **custom cut position per page** (`15%`–`85%` with magnetic snap at `50%`). The handle automatically locks in **Stage Mode** to prevent accidental touches during performance.
- **Auto-Crop, Manual Crop & 90° Page Rotation:**
  - Tap `Crop` to toggle saved framing on/off; **long-press `Crop`** to open the interactive per-page editor (`Crop*`).
  - Straighten sideways or upside-down scans with **Rotate 90°** (`0°` / `90°` / `180°` / `270°`), plus **Copy Prev** and **Apply to All**. Rotation follows the `Crop` toggle — when `Crop` is off, the original uncropped and unrotated page is displayed.
  - Annotations stay accurately aligned across cropped and uncropped views using normalized coordinates.
- **Visual Quick Jump Popover:** Tap the score title or `Page X / Y` in the header to open a fast jump popover featuring a direct page-number input, starred favorites bar, clickable **Setlist pieces**, and a lazy-loaded thumbnail grid (`NOW` badge highlights visible pages). On iPadOS, the virtual keyboard stays hidden until you tap the number input.
- **Eye Comfort & Speed:** Light/Dark theme, 3-level **Warm Paper** filter to reduce glare under stage lights, Fit-Page / Fit-Width / Pinch Zoom (`40%`–`400%`), layout-aware render cache, neighbor preloading, and distraction-free **Stage Full Screen**.

### Concert Setlists & Virtual Page Stream
- **Multi-Score Excerpt Builder:** Combine full scores or custom page ranges (`From`–`To`) from multiple PDFs into one continuous performance sequence with custom piece titles.
- **Visual Thumbnail Picker & Zoom Inspection:** Pick ranges visually with lazy-loaded page thumbnails, starred bookmark chips, and a full-page zoom preview (`Set From` / `Set To`).
- **In-Place Editing & Duplication:** Edit any piece already inside a setlist (`✎`) without deleting or reordering it, duplicate existing setlists in one tap to build concert variants, or jump straight from the reader with `+ Setlist`.

### Interactive Jump Pins & Pedal Auto-Jumps
- **Repeats & Codas:** Place clickable jump badges (`D.S.`, `D.C.`, `To ⊕`, `⊕ Coda`, `Fine`, `Rip.`, or custom text) with quick-pick chips from starred sections.
- **Setlist-Aware Resolution:** Jump pins store the real page number of the source PDF and automatically map to the matching virtual page inside active setlists.
- **Conditional Pedal Triggers (`↷ Jump`):** Optionally trigger jumps with the forward pedal on leaving a page. Configure start pass (`1st`, `2nd`, `3rd`, or custom), repeat count (`1x`, `2x`, `3x`, custom, or `∞`), and half-page split behavior (*if visible in top half* vs *after full page*). Includes a one-tap `↶ Back to p.X` return pill, live stage hint, pass counter reset, and undo via the previous pedal.

### Bluetooth Pedal Engine
- **Broad Compatibility:** Supports AirTurn, PageFlip (Butterfly/Dragonfly), Donner, and standard keyboard-profile pedals (`Arrow` keys, `PageUp`/`PageDown`, `Space`, `Enter`, `E`/`Q`, and iOS `UIKeyInput`).
- **iPadOS Keyboard Suppression:** Dedicated focus-trap input keeps Bluetooth pedals responsive on iPadOS Safari/PWA without popping up the on-screen keyboard.
- **Built-In Signal Tester:** Real-time diagnostic modal to inspect pedal events and detect Mouse/Scroll mode mismatches.

### Sheet Music Annotations & Apple Pencil Isolation
- **Apple Pencil Isolation:** Switch between `Pencil Only` (stylus writes, fingers pan/zoom/turn pages) and `Pencil + Touch`.
- **Temporary `Hide Notes` Toggle:** Instantly hide all ink, stamps, text, barrés, and visual jump badges from the annotation palette. Never persisted — always resets to visible when reopening a score or setlist, blocks accidental drawing with a warning toast, and keeps pedal auto-jumps active.
- **Unified `Barré` Tool:** Choose **Full (`C`)** or **Half (`½C`)**, frets `I`–`XII` (or `−`/`+` up to `XXIV`), and an optional continuous bracket line with downward end hook (`───┐`), with live preview. Resize text (`A−`/`A+`) and stretch line length via handle or `L−`/`L+`.
- **Complete Musical Toolkit:** Freehand Pen, Highlighter, axis-snapping Straight Line, Crescendo/Diminuendo Hairpins (draggable length & aperture handles), **editable** Free Text Notes (with quick cues: `⑥ = D`, `Capo II`, `Capo III`, `attacca`, `tacet`, `loco`, `8va`), Jump Pins, Eraser (with pointer capture), 3 ink colors, 3 stroke widths, 22 guitar/music stamps (`p i m a`, `1–4`, `0`, `harm.`, `①`–`⑥`, `pp–ff`, `rit.`), Select/Move/Resize/Recolor/Duplicate/Delete, Undo, and Clear Page.

### Flexible PDF Export
- **Custom File Name:** Editable `.pdf` filename pre-filled with the active score, setlist, or piece name (preserving accented characters).
- **Page Scope:** Export `All`, `Current Page`, `Current Piece` (in setlists), or a custom **`Range`** using the same lazy thumbnail picker and zoom inspection overlay.
- **Content Options:** Independently toggle **annotations**, **Jump badges**, and **saved page Crop & Rotation** (vector output via `pdf-lib`, supporting rotated PDF pages).
- **Download & Native Share/Print:** Direct file download on desktop, plus native iPadOS/mobile **Share / Print** (`navigator.share` with clean PDF-only attachment — no extra text or `blob:` links in Mail).

### Local-First Library, Sync & Backups
- **Virtual Folders & Filters:** PDFs are stored locally inside IndexedDB as virtual library items independent of disk folder moves. Organize with drag-and-drop folders, full search (title, filename, folder, bookmark labels), **Favorites**, **Uncategorized**, and a local-only **Recent** view (last 15 directly opened scores).
- **Content Fingerprinting:** SHA-256 hashing (`contentHash`) keeps annotations, bookmarks, and setlists linked when re-importing PDFs without overwriting newer metadata on unchanged files.
- **Private GitHub Gist Auto-Sync:** Optional offline-first cloud sync for metadata, annotations, folders, and setlists using Last-Write-Wins timestamps and deletion tombstones (ensuring deleted annotations, barrés, jumps, `½P` flags, folders, and setlists never reappear on sync).
- **Portable Backups:** One-click lightweight `leggio-db.json` export/import (with desktop folder auto-sync and iPadOS *Save to Files*) plus full `.zip` archives including binary PDFs organized by folder.
- **Zero-Hassle PWA Updates:** Full offline Service Worker caching with automatic update reload when in the Library (deferred safely while reading a score).

---

## Project Structure

Built with zero build steps using native **ES Modules**, **HTML5 Canvas**, **Tailwind CSS**, **IndexedDB**, **PDF.js**, **pdf-lib**, **JSZip**, and a **Service Worker**.

```text
├── index.html                    # App shell, library/reader views, palette & modals
├── manifest.webmanifest          # PWA manifest (standalone installation)
├── sw.js                         # Offline caching Service Worker
├── icons/
│   ├── icon.svg                  # Vector app icon
│   ├── icon-192.png              # PWA / Apple touch icon
│   └── icon-512.png              # High-res PWA icon
├── css/
│   ├── style.css                 # Monochrome theme tokens, layout & status bar strip
│   └── reader.css                # Reader stage, spread layout, warm paper & crop editor
└── js/
    ├── app.js                    # Bootstrap, SW registration & safe auto-reload updates
    ├── state.js                  # Shared state, crop, rotation & half-page split helpers
    ├── db.js                     # IndexedDB wrapper (folders, scores, annotations, setlists)
    ├── ui.js                     # Theme, modals, toasts, dirty badge & iOS strip helpers
    ├── backup.js                 # GitHub Gist LWW sync (tombstones), JSON & ZIP backups
    ├── pedal.js                  # Bluetooth pedal listener, iOS focus trap & signal tester
    ├── setlists.js               # Setlist editor, duplicate, piece edit & thumbnail picker
    ├── library.js                # Library refresh, folder CRUD & import triggers
    ├── library/
    │   ├── importer.js           # SHA-256 fingerprinting, folder import, dedup & DB sync
    │   └── renderer.js           # Library UI, Recent/Favorites filters & drag-and-drop
    ├── reader.js                 # Reader core, 2P/2P*, adjustable ½P & Quick Jump popover
    ├── reader/
    │   ├── pdf-cache.js          # PDF.js loader, crop/rotation cache & neighbor preloader
    │   ├── bookmarks.js          # Starred pages & labeled bookmark quick-jump popover
    │   ├── gestures.js           # Tap zones, swipe turns, pinch-zoom & Stage Mode
    │   └── crop-editor.js        # Per-page manual margin crop & 90° rotation editor
    ├── annotations.js            # Stylus isolation, Hide Notes, selection bar & undo
    └── annotations/
        ├── geometry.js           # Hit-testing, bounds, hairpins, barré metrics & jump state
        ├── canvas.js             # Dual-pane / split-half rendering & tombstone persistence
        ├── jump-pins.js          # Jump pin buttons, setlist resolution & return badge
        ├── text-modal.js         # Free text note placement & edit modal
        ├── barre-modal.js        # Unified C / ½C barré modal with live preview
        └── export-pdf.js         # Rotation/crop-aware PDF export, range thumbs & Share
```

---

## Getting Started

Because Leggio PDF uses native ES Modules (`type="module"`) and a Service Worker, serve it over HTTP/HTTPS rather than opening `index.html` via `file://`.

### Run Locally
```bash
git clone https://github.com/your-username/leggio.git
cd leggio

# Using Python
python3 -m http.server 8080

# Or using Node.js
npx serve -l 8080
```

Then open `http://localhost:8080` in your browser.

### Host on GitHub Pages (Recommended for iPadOS)
1. Fork or push this repository to GitHub.
2. Open **Settings → Pages** and deploy from the root of your default branch.
3. Open the published HTTPS URL in **Safari on iPadOS** and select **Share → Add to Home Screen** to install Leggio PDF as an offline-capable fullscreen app.

---

## Keyboard & Pedal Controls

| Action | Keys / Pedal Signals |
| :--- | :--- |
| **Next Page / Half-Page / Armed Jump** | `ArrowRight`, `ArrowDown`, `PageDown`, `Space`, `Enter`, `E` |
| **Previous Page / Undo Last Pedal Jump** | `ArrowLeft`, `ArrowUp`, `PageUp`, `Backspace`, `Q` |
| **Exit Stage Mode** | `Escape` |

---

## Privacy & Data

Leggio PDF has **no backend server and no tracking**. All PDFs, annotations, folders, and setlists live locally in your browser's IndexedDB. Cloud sync via GitHub Gist is strictly optional and communicates directly with `https://api.github.com` using your personal token (stored only in your browser's `localStorage`).
