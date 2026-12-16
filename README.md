# Leggio PDF

**Leggio PDF** is an offline-first Progressive Web App (PWA) designed for musicians to organize, annotate, and perform PDF sheet music on iPadOS, tablets, and desktop browsers. Built around zero-latency page turns, Apple Pencil isolation, Bluetooth page-turner pedals, and virtual concert setlists, it stores your entire library and annotations locally in IndexedDB with optional cloud and archive backups[cite: 22, 23, 24, 25, 26].

---

## Core Features

### 1. Stage-Ready Sheet Music Reader
* **Flexible Page Layouts (`1P` / `2P` / `½P`):** Switch seamlessly between single-page view (`1P`), two-page spread (`2P`), and **Half-Page Turn (`½P`)**. In half-page mode (configurable per page or across an entire score via long-press `½P*`), the upper half of the screen previews the top half of the upcoming page while you finish reading the bottom half of the current page (`p.2 ↑ · p.1 ↓`), separated by a visual divider.
* **Smart Auto-Crop & Per-Page Manual Crop Editor:** Toggle automatic whitespace trimming (`Crop`) with a single tap, or long-press `Crop` to open an interactive per-page crop editor (`Crop*`). All annotations use crop-aware normalized coordinates, keeping markings aligned whether cropping is toggled on or off.
* **Warm Paper Eye-Comfort Filter:** Cycle through four background warmth levels (`Warm` OFF, Level 1 Light, Level 2 Medium, Level 3 Strong) to reduce screen glare under stage lighting or in dim rehearsal rooms.
* **Fast Zoom & Neighbor Preloading:** Supports Fit-to-Page, Fit-to-Width, and custom zoom (`40%`–`400%` in `25%` increments, with a `100%` reset that preserves your focal center). Adjacent pages are pre-rendered into an in-memory layout-aware cache for instant page turns.
* **Distraction-Free Stage Mode & Fullscreen:** Hide toolbars and browser chrome during live performance[cite: 22, 24].

### 2. Concert Setlists & Virtual Page Stream
* **Multi-Score Excerpt Builder:** Combine full scores or specific page ranges (`From` – `To`) from multiple PDF books into a single concert setlist, with optional custom piece titles per entry[cite: 19, 20].
* **Visual PDF Page Thumbnail Picker:** Browse page thumbnails directly inside the setlist editor, see starred bookmarks (`★`) at a glance, tap start/end pages to define ranges, or open a full-page zoom preview overlay (`Set From` / `Set To`) to verify page numbers before adding[cite: 19].
* **Continuous Concert Playback (`Save & Start Concert`):** Flattens all selected pieces and page ranges into a single virtual page sequence so you can turn pages continuously from piece to piece without returning to the library[cite: 19, 24].
* **Quick Add from Reader (`+ Setlist`):** Add the currently open score and page directly into a new or existing setlist while reading[cite: 19, 24].

### 3. Interactive Jump Pins & Pedal-Triggered Repeats
* **Visual Navigation Markers:** Place customizable jump buttons (`D.S.`, `D.C.`, `Coda`, `Segno`, or custom text) anywhere on a page, with one-tap quick-pick chips populated from your starred bookmarks[cite: 22].
* **Setlist-Aware Page Resolution:** Jump pins store the real PDF page number of the source score and automatically resolve to the corresponding virtual page inside an active concert setlist—even when an excerpt from a larger book is placed in the middle of a multi-piece program[cite: 22].
* **One-Tap Return Pill:** Triggering any jump displays a temporary floating `↶ Back to p.X` badge so you can immediately return to your origin page if needed[cite: 22].
* **Conditional Pedal Auto-Jumps (`↷ Jump`):** Optionally arm any jump pin to trigger automatically when pressing the forward pedal to leave a page. Configure the exact pass on which the jump activates (`#1`, `#2`, etc.) and how many times it repeats (`1`, `2+`, or unlimited `∞`). A live stage indicator shows when a pedal jump is armed, and pressing the backward pedal undoes the jump and restores the pass counter[cite: 22, 23, 24].

### 4. Bluetooth Page-Turner Pedal Engine
* **Wide Hardware Compatibility:** Supports standard Bluetooth page-turner pedals (AirTurn, PageFlip, Donner, etc.) mapped to Arrow keys, `PageUp`/`PageDown`, `Space`, `Enter`, `E`/`Q`, and iOS `UIKeyInput` events[cite: 25].
* **iPadOS Virtual Keyboard Suppression:** Uses a dedicated focus-trap input strategy so Bluetooth pedals turn pages reliably on iPadOS Safari without summoning the on-screen keyboard[cite: 25].
* **Built-In Pedal Signal Tester:** Includes a diagnostic modal that inspects incoming pedal events in real time and warns if a pedal is set to Mouse Right-Click or Scroll Wheel mode instead of a keyboard profile[cite: 25].

### 5. Sheet Music Annotations & Apple Pencil Support
* **Apple Pencil Isolation (`Pencil Only` / `Pencil + Touch`):** Detects stylus input (`pointerType === 'pen'` and iOS `touchType === 'stylus'`) so your Apple Pencil writes smoothly while fingers continue to scroll, pan, and pinch-zoom[cite: 26].
* **Comprehensive Markup Toolkit:**
  * **Freehand Pen & Highlighter** with adjustable stroke sizes and ink colors.
  * **Straight Lines** with automatic horizontal/vertical axis snapping.
  * **Dynamic Hairpins (`cresc.` / `dim.`)** with interactive drag handles to adjust length and aperture spread.
  * **Text Notes** and **Musical Stamps**, including dynamics, articulations, fingerings, and circled guitar/string numbers (`①`–`⑥`).
* **Object Selection & Per-Pane History:** Tap any annotation with the Select tool to move, recolor, resize, duplicate, or delete it via a floating action bar, backed by independent Undo/Redo stacks per page pane[cite: 26].
* **Annotated PDF Export:** Export scores with all drawings, stamps, and WinAnsi-normalized symbols flattened into a shareable PDF[cite: 23, 26].

### 6. Library Organization, Cloud Sync & Offline Backups
* **Folders & Labeled Bookmarks:** Organize scores into folders, star key rehearsal/performance pages with custom labels, and automatically resume from your last read page[cite: 24].
* **Private GitHub Gist Auto-Sync:** Connect a GitHub Personal Access Token (`gist` scope) and an optional Gist ID (auto-created if left blank) to sync annotations, bookmarks, folders, and setlists automatically whenever online while continuing to save locally offline[cite: 21].
* **iPadOS Folder JSON Backup (`leggio-db.json`):** Export a lightweight metadata and annotation database directly to your iCloud Drive or *On My iPad* score folder; re-importing your PDFs automatically re-links all notes, favorites, and setlists[cite: 21].
* **Full Archive Export & Restore (`.zip`):** Package your entire database along with all binary PDF files into a portable `.zip` archive for complete backup or device migration[cite: 21].

---

## Architecture & Project Structure

Leggio PDF is built with zero build-step overhead using native **ES Modules**, **HTML5 Canvas**, **Tailwind CSS**, **IndexedDB**, and a **Service Worker** for full offline availability.

```text
├── index.html                  # App shell, library/reader views, and modal dialogs
├── sw.js                       # Service Worker for offline asset caching
└── js/
    ├── state.js                # Centralized reactive application state & crop coordinate transforms
    ├── db.js                   # IndexedDB wrapper (scores, binary PDFs, annotations, folders, setlists)
    ├── ui.js                   # Modal management, toast notifications, iOS status bar helpers
    ├── backup.js               # GitHub Gist cloud sync, leggio-db.json export/import, ZIP archives
    ├── setlists.js             # Concert setlist editor, visual page thumbnail picker & zoom preview
    ├── pedal.js                # Bluetooth pedal listener, iOS focus trap & signal diagnostic tester
    ├── reader.js               # Core reader orchestration, page turns, zoom, warm paper & stage hints
    ├── reader/
    │   ├── pdf-cache.js        # PDF.js document loader, layout-aware render cache & neighbor preloader
    │   ├── bookmarks.js        # Starred page bookmarks & labeled quick-jump popover
    │   ├── gestures.js         # Touch/tap zones, pinch-zoom & stage mode transitions
    │   └── crop-editor.js      # Interactive per-page manual margin crop editor
    ├── annotations.js          # Drawing canvas events, stylus isolation, selection bar & undo/redo
    └── annotations/
        ├── geometry.js         # Hit-testing, bounding boxes, hairpin metrics & jump pass state
        ├── canvas.js           # Dual-pane / split-half canvas rendering & debounced DB persistence
        ├── jump-pins.js        # Jump pin hit buttons, setlist target resolution & return badge
        ├── text-modal.js       # Text note placement modal
        └── export-pdf.js       # PDF export with flattened vector/text annotations
```

---

## Getting Started

Because Leggio PDF uses native ES Modules (`type="module"`) and a Service Worker, it must be served over HTTP/HTTPS rather than opened via `file://`.

1. **Clone or download the repository:**
   ```bash
   git clone https://github.com/your-username/leggio.git
   cd leggio
   ```

2. **Start any local static server:**
   ```bash
   # Using Python
   python3 -m http.server 8080

   # Or using Node.js
   npx serve -l 8080
   ```

3. **Open in your browser:**
   Navigate to `http://localhost:8080` (or access your local network IP from your iPad over HTTPS/localhost) and choose **Add to Home Screen** on iPadOS Safari to install Leggio PDF as a standalone fullscreen PWA.

---

## Keyboard & Pedal Controls

| Action | Keys / Pedal Signals |
| :--- | :--- |
| **Next Page / Half-Page / Armed Jump** | `ArrowRight`, `ArrowDown`, `PageDown`, `Space`, `Enter`, `E` |
| **Previous Page / Undo Last Pedal Jump** | `ArrowLeft`, `ArrowUp`, `PageUp`, `Backspace`, `Q` |
| **Exit Stage Mode** | `Escape`[cite: 24, 25] |
