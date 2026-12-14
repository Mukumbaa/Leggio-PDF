# Leggio PDF

**Leggio PDF** is an offline-first, distraction-free sheet music reader, annotation tool, and concert setlist manager designed specifically for classical guitarists and performing musicians on **iPadOS** and **Desktop**.

Built as a zero-dependency-install Progressive Web App (PWA) with local IndexedDB storage, it keeps your entire sheet music library, fingerings, markings, and concert setlists available offline—with instant Bluetooth page-turner pedal support and lightweight cross-device synchronization.

---

## Key Features

### 1. Offline Library & Smart Organization
* **100% Offline Storage:** Imported PDFs are cached locally in the browser's IndexedDB so scores open instantaneously even without an internet connection.
* **Folder & Drag-and-Drop Organization:** Import entire folder trees (automatically preserving subfolder names as library folders), create custom folders, filter by favorites, or search by title and folder name.
* **In-App Score Renaming (`customTitle` protection):** Rename any score directly from its library card without touching your files on disk. Custom titles are protected during subsequent folder re-imports unless the underlying PDF file is explicitly renamed on disk.
* **SHA-256 Content Fingerprinting (`contentHash`):** Every imported PDF is fingerprinted using a SHA-256 hash of its binary content. You can move or rename PDF files on your iPad or PC without losing annotations, favorite pages, or setlist links.

### 2. Concert Setlists (Virtual Page Sequencing)
* **Zero File Duplication:** Build concert programs by combining specific page ranges from multiple PDF books into a single seamless performance flow.
* **Continuous Page Turning:** Turn pages smoothly across different pieces and scores during live performances, complete with per-piece titles and virtual page counters.

### 3. Stage-Ready Reader & Bluetooth Pedal Support
* **Stage Full Screen & Light/Dark Themes:** High-contrast monochrome UI engineered to minimize glare under stage lighting, with full iPadOS status-bar and safe-area support.
* **Bluetooth Page-Turner Pedals:** Native support for **PageFlip Butterfly / Dragonfly** and standard HID pedals (Arrow keys, PageUp/PageDown, Space, Enter) plus tap-zone page turning (left 22% / right 78%) and a built-in **Pedal Test** diagnostic modal.
* **Flexible Zoom & Page Memory:** Fit-to-page, fit-to-width, manual zoom controls, page slider, favorite page bookmarks, and automatic resume from the last viewed page.

### 4. Classical Guitar Annotations & PDF Export
* **Apple Pencil Only Mode:** Write and annotate with Apple Pencil while keeping finger gestures free for scrolling, zooming, and turning pages.
* **Drawing & Selection Tools:** Freehand pen, translucent highlighter, eraser, 3 stroke widths, 3 ink colors (black, red, green), plus a **Select & Move** tool with a floating toolbar to recolor, resize, duplicate, or delete existing markings.
* **Classical Guitar Stamps:**
  * **Right-hand fingers:** `p`, `i`, `m`, `a`
  * **Left-hand fingers & barré:** `1`, `2`, `3`, `4`, `0`, `C`
  * **Circled strings (1st–6th):** `①`, `②`, `③`, `④`, `⑤`, `⑥`
  * **Dynamics:** `pp`, `mf`, `f`, `ff`
* **Flattened PDF Export:** Export any score or full concert setlist as a standalone `.pdf` file with all vector strokes and circled string stamps embedded.

### 5. Lightweight Cross-Device Sync (`leggio-db.json`)
* **Tiny Sync Database:** Exports all annotations, stamps, favorite pages, custom titles, folder assignments, and setlists into a lightweight `leggio-db.json` file (typically a few kilobytes), keeping your binary PDFs separate in iCloud Drive, Finder, or local storage.
* **Desktop Auto-Sync & Full ZIP Backup:** Connect a local folder on desktop browsers for real-time automatic saving of `leggio-db.json`, or export a complete `.zip` archive containing both the database and all PDF files.

---

## Project Structure

```text
├── index.html               # Main UI layout (Library, Reader, Modals, Progress Overlay)
├── manifest.webmanifest     # PWA manifest for iPadOS "Add to Home Screen" & offline use
├── sw.js                    # Service Worker for offline asset caching
├── css/
│   └── style.css            # Light/Dark monochrome theme variables & responsive layout
└── js/
    ├── app.js               # Application bootstrap & theme initialization
    ├── state.js             # Global state, platform detection & shared helpers
    ├── db.js                # IndexedDB wrapper (scores, folders, annotations, setlists)
    ├── library.js           # Library UI, folder import, SHA-256 matching & renaming
    ├── reader.js            # PDF.js rendering, caching, zoom & virtual setlist playback
    ├── annotations.js       # Canvas drawing, Apple Pencil handling, stamps & PDF-Lib export
    ├── setlists.js          # Setlist creation, editing & ordering
    ├── pedal.js             # Bluetooth pedal keyboard/tap listeners & test modal
    ├── backup.js            # SHA-256 fingerprinting, leggio-db.json sync & ZIP backup
    └── ui.js                # Modals, toasts & unsaved-changes indicator
```

---

## Recommended File Management & Sync Workflows

Leggio PDF treats your physical folder on iPad/PC as the **master archive for PDF files**, while `leggio-db.json` acts as the **portable database** carrying your annotations, custom titles, and setlists across devices.

| Action | Where to Perform It | Follow-Up Step |
| :--- | :--- | :--- |
| **Rename a score** | **Pencil icon** on the score card in-app (or rename the `.pdf` on disk) | Save `leggio-db.json` (if renamed on disk, run **Import Folder** first) |
| **Move to another folder** | Device file manager (Files / Finder / Explorer) | Run **Import Folder** on your root sheet music folder & save `leggio-db.json` |
| **Edit PDF pages externally** | External PDF editor (**keep the exact same filename**) | Re-import via **Load PDF** or **Import Folder** (matches via filename fallback) |
| **Delete a score** | Device file manager **and** **Trash icon** in-app | Save updated `leggio-db.json` |

### 1. Renaming a Score
* **Option A — In-App Rename (Recommended):**
  1. Click the **pencil icon** on the score card in the library and enter the new title.
  2. Save `leggio-db.json` (automatic on PC with Auto-Sync; via **Backup → Save leggio-db.json to Folder** on iPad).
  3. All annotations, bookmarks, and setlists remain linked. Even if you later re-import a folder where the `.pdf` still has its old filename, your custom in-app title is preserved.
* **Option B — Renaming the `.pdf` File on Disk:**
  1. Rename the `.pdf` file in Files / Finder / Explorer without modifying its pages.
  2. Click **Import Folder** (or **Load PDF**) in Leggio PDF. The **SHA-256 fingerprint** automatically recognizes the identical PDF content, updates the title and filename in your library, and preserves all markings and setlists.
  3. Save `leggio-db.json`.

### 2. Moving Scores Between Folders on Disk
1. Move (and optionally rename) the `.pdf` file into its new subfolder inside your main sheet music directory.
2. Open Leggio PDF and click **Import Folder**, selecting your main root directory.
3. The app updates the score's folder assignment in the library without duplicating the entry or losing any annotations.
4. Save `leggio-db.json`.

### 3. Modifying PDF Pages in an External Editor
If you crop margins, insert pages, or merge PDFs externally, the file's binary bytes change and its **SHA-256 fingerprint** will no longer match:
1. Save the edited PDF **overwriting the original file with the exact same filename**.
2. Re-import it using **Load PDF** or **Import Folder**. Leggio PDF will fall back to filename/path matching and re-attach your existing annotations.

### 4. Daily Sync Routine (iPad ↔ PC)
1. **Start of session:** If you edited notes or setlists on another device, click **Import Folder** and select your main sheet music folder (containing both your PDFs and `leggio-db.json`). New PDFs, moved files, annotations, custom titles, and setlists are imported and reconciled in one pass.
2. **End of session:**
   * **On PC:** If you connected your folder via **Backup → Connect Local Folder (Auto-Sync)**, `leggio-db.json` is already saved automatically on every edit.
   * **On iPad:** When the red dot appears on **Backup**, tap **Backup → Save leggio-db.json to Folder** and overwrite `leggio-db.json` inside your sheet music folder.

---

## Installation & Usage

1. Serve the repository over HTTPS or localhost (required for Service Worker and Web Crypto SHA-256 support), e.g.:
   ```bash
   npx serve .
   ```
2. **On iPadOS:** Open the URL in Safari, tap **Share → Add to Home Screen**, and launch **Leggio PDF** as a full-screen standalone app.
3. Click **Import Folder** (or **Load PDF**) to load your sheet music archive.