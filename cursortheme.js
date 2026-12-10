// SPDX-License-Identifier: GPL-2.0-or-later
// Load sharp, large cursor images straight from the Xcursor theme files.
//
// Why: mutter only gives us the cursor at its normal size (e.g. 24 px).
// Stretching that 4x looks blurry. Most cursor themes also contain the same
// cursor drawn at bigger sizes (Yaru/Adwaita go up to 96 px), so we load one
// of those instead.
//
// Mutter doesn't tell us the *name* of the cursor that is showing, so we find
// it by matching: the theme cursor whose normal-size image has the same width,
// height and hotspot as the one on screen. If that's not a safe match we
// return null and the caller keeps the old (stretched) image.
//
// Animated cursors (like the "wait" spinner) come back as a list of frames
// that the caller plays itself.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const XCURSOR_MAGIC = 0x72756358; // "Xcur", little-endian
const IMAGE_TYPE = 0xfffd0002;
const MAX_TOC = 4096;
const MAX_SIDE = 1024;
const MAX_FRAMES = 240;
const DEFAULT_DELAY_MS = 50;

// Standard cursor names (CSS / cursor-shape protocol), most common first.
const SHAPES = [
    'default', 'text', 'pointer',
    'help', 'context-menu', 'progress', 'wait', 'cell', 'crosshair',
    'vertical-text', 'alias', 'copy', 'move', 'no-drop', 'not-allowed',
    'grab', 'grabbing', 'all-scroll', 'col-resize', 'row-resize',
    'n-resize', 'e-resize', 's-resize', 'w-resize',
    'ne-resize', 'nw-resize', 'se-resize', 'sw-resize',
    'ew-resize', 'ns-resize', 'nesw-resize', 'nwse-resize',
    'zoom-in', 'zoom-out',
];

// When several different cursors share the same size and hotspot, we only
// guess if the most likely one is one of these everyday cursors.
const SAFE_GUESS = new Set(['default', 'text', 'pointer']);

export class CursorTheme {
    constructor() {
        this._fileIndex = new Map(); // path -> index or null
        this._paths = new Map();     // "theme|shape" -> path or null
        this._lookups = new Map();   // lookup key -> image or null
    }

    clear() {
        this._fileIndex.clear();
        this._paths.clear();
        this._lookups.clear();
    }

    // Returns a bigger copy of the cursor that is showing, or null:
    //   {key, width, height, xhot, yhot, frames: [{pixels, delay}, ...]}
    // A still cursor has one frame. `wantPx` is the pixel size we'd like.
    // `animating` says whether the cursor on screen is seen changing frames;
    // it picks the animated cursor among look-alikes (e.g. "wait" vs
    // "crosshair", which share size and hotspot in Yaru).
    // Pixels are premultiplied ARGB32 little-endian (Cogl BGRA_8888_PRE).
    findLarge(themeName, curW, curH, hotX, hotY, wantPx, animating = false) {
        const key = `${themeName}|${curW}x${curH}|${hotX},${hotY}|${wantPx}|${animating ? 'anim' : 'still'}`;
        if (this._lookups.has(key))
            return this._lookups.get(key);

        let result = null;
        try {
            result = this._find(themeName, curW, curH, hotX, hotY, wantPx, animating);
            if (result)
                result.key = key;
        } catch (e) {
            console.debug(`shake-to-find: cursor theme lookup failed: ${e}`);
            result = null;
        }
        this._lookups.set(key, result);
        return result;
    }

    _find(themeName, curW, curH, hotX, hotY, wantPx, animating) {
        // Every theme cursor whose normal-size image looks like the one on screen.
        const matches = [];
        const seen = new Set();
        for (const shape of SHAPES) {
            const path = this._findFile(themeName, shape);
            if (!path)
                continue;
            const index = this._index(path);
            if (!index)
                continue;
            const base = index.entries.find(e =>
                e.width === curW && e.height === curH &&
                e.xhot === hotX && e.yhot === hotY);
            if (!base)
                continue;
            if (!seen.has(index.id)) {
                seen.add(index.id);
                matches.push({shape, path, index, base});
            }
        }

        let pool = matches;
        if (matches.length > 1) {
            // Look-alikes: whether the cursor is animating tells them apart.
            pool = matches.filter(m => (m.base.frames > 1) === animating);
            // Several still look-alikes: only guess an everyday cursor.
            if (pool.length > 1 && !SAFE_GUESS.has(pool[0].shape))
                return null;
        }
        if (pool.length === 0)
            return null;

        const {path, index, base} = pool[0];
        const isAnimated = base.frames > 1;

        // Smallest image that is at least as big as we need, else the biggest.
        // Animated cursors need the same animation at the bigger size.
        const bigger = index.entries
            .filter(e => e.width > curW && (e.frames > 1) === isAnimated)
            .sort((a, b) => a.width - b.width);
        if (bigger.length === 0)
            return null;
        const chosen = bigger.find(e => e.width >= wantPx) ?? bigger[bigger.length - 1];

        const frames = readFrames(path, chosen);
        if (!frames)
            return null;

        return {
            width: chosen.width,
            height: chosen.height,
            xhot: chosen.xhot,
            yhot: chosen.yhot,
            frames,
        };
    }

    // Find the file for one cursor, following the theme's "Inherits=" chain,
    // then the "default" and Adwaita themes.
    _findFile(themeName, shape) {
        const key = `${themeName}|${shape}`;
        if (this._paths.has(key))
            return this._paths.get(key);

        const visited = new Set();
        let path = findInTheme(themeName, shape, visited);
        for (const fallback of ['default', 'Adwaita']) {
            if (!path)
                path = findInTheme(fallback, shape, visited);
        }
        this._paths.set(key, path);
        return path;
    }

    // Read only the small headers of a cursor file: which sizes it has,
    // their hotspots, and how many animation frames.
    _index(path) {
        if (this._fileIndex.has(path))
            return this._fileIndex.get(path);

        let index = null;
        try {
            index = readIndex(path);
        } catch (e) {
            index = null;
        }
        this._fileIndex.set(path, index);
        return index;
    }
}

// ---- theme lookup -----------------------------------------------------------

function iconBaseDirs() {
    const home = GLib.get_home_dir();
    const xcursorPath = GLib.getenv('XCURSOR_PATH');
    if (xcursorPath) {
        return xcursorPath.split(':').filter(Boolean)
            .map(p => p.startsWith('~') ? home + p.slice(1) : p);
    }
    return [
        GLib.build_filenamev([GLib.get_user_data_dir(), 'icons']),
        GLib.build_filenamev([home, '.icons']),
        ...GLib.get_system_data_dirs().map(d => GLib.build_filenamev([d, 'icons'])),
        '/usr/share/pixmaps',
    ];
}

function findInTheme(themeName, shape, visited) {
    if (!themeName || visited.has(themeName))
        return null;
    visited.add(themeName);

    const themeDirs = iconBaseDirs()
        .map(base => GLib.build_filenamev([base, themeName]))
        .filter(dir => GLib.file_test(dir, GLib.FileTest.IS_DIR));

    for (const dir of themeDirs) {
        const file = GLib.build_filenamev([dir, 'cursors', shape]);
        if (GLib.file_test(file, GLib.FileTest.EXISTS))
            return file;
    }

    for (const dir of themeDirs) {
        for (const parent of readInherits(dir)) {
            const found = findInTheme(parent, shape, visited);
            if (found)
                return found;
        }
    }
    return null;
}

function readInherits(themeDir) {
    const parents = [];
    for (const name of ['cursor.theme', 'index.theme']) {
        const keyFile = new GLib.KeyFile();
        try {
            keyFile.load_from_file(GLib.build_filenamev([themeDir, name]), GLib.KeyFileFlags.NONE);
            const value = keyFile.get_string('Icon Theme', 'Inherits');
            parents.push(...value.split(/[,;]/).map(s => s.trim()).filter(Boolean));
        } catch (e) {
            // file missing or no Inherits key
        }
    }
    return parents;
}

// ---- Xcursor file reading ---------------------------------------------------

function readIndex(path) {
    const file = Gio.File.new_for_path(path);
    const stream = file.read(null);
    try {
        const header = readAt(stream, 0, 16);
        if (!header)
            return null;
        const hv = view(header);
        if (hv.getUint32(0, true) !== XCURSOR_MAGIC)
            return null;
        const headerSize = hv.getUint32(4, true);
        const ntoc = hv.getUint32(12, true);
        if (ntoc === 0 || ntoc > MAX_TOC)
            return null;

        const toc = readAt(stream, headerSize, ntoc * 12);
        if (!toc)
            return null;
        const tv = view(toc);

        // nominal size -> positions of its frames (one for a still cursor)
        const groups = new Map();
        for (let i = 0; i < ntoc; i++) {
            const type = tv.getUint32(i * 12, true);
            const size = tv.getUint32(i * 12 + 4, true);
            const pos = tv.getUint32(i * 12 + 8, true);
            if (type !== IMAGE_TYPE)
                continue;
            const positions = groups.get(size);
            if (positions)
                positions.push(pos);
            else
                groups.set(size, [pos]);
        }

        const entries = [];
        for (const positions of groups.values()) {
            const pos = positions[0];
            const chunk = readAt(stream, pos, 36);
            if (!chunk)
                continue;
            const cv = view(chunk);
            const entry = {
                pos,
                positions,
                frames: positions.length,
                headerSize: cv.getUint32(0, true),
                width: cv.getUint32(16, true),
                height: cv.getUint32(20, true),
                xhot: cv.getUint32(24, true),
                yhot: cv.getUint32(28, true),
            };
            if (cv.getUint32(4, true) !== IMAGE_TYPE || entry.headerSize < 36 ||
                entry.width === 0 || entry.height === 0 ||
                entry.width > MAX_SIDE || entry.height > MAX_SIDE)
                continue;
            entries.push(entry);
        }

        let id = path;
        try {
            id = file.query_info('id::file', Gio.FileQueryInfoFlags.NONE, null)
                .get_attribute_string('id::file') || path;
        } catch (e) {
            // keep the path as id
        }
        return {id, entries};
    } finally {
        stream.close(null);
    }
}

// Read every frame of one size: [{pixels, delay}, ...]. All frames must have
// the size of the first one, or we give up (null).
function readFrames(path, entry) {
    const stream = Gio.File.new_for_path(path).read(null);
    try {
        const frames = [];
        for (const pos of entry.positions.slice(0, MAX_FRAMES)) {
            const chunk = readAt(stream, pos, 36);
            if (!chunk)
                return null;
            const cv = view(chunk);
            const headerSize = cv.getUint32(0, true);
            if (cv.getUint32(4, true) !== IMAGE_TYPE || headerSize < 36 ||
                cv.getUint32(16, true) !== entry.width ||
                cv.getUint32(20, true) !== entry.height)
                return null;
            const pixels = readAt(stream, pos + headerSize, entry.width * entry.height * 4);
            if (!pixels)
                return null;
            frames.push({pixels, delay: cv.getUint32(32, true) || DEFAULT_DELAY_MS});
        }
        return frames.length ? frames : null;
    } finally {
        stream.close(null);
    }
}

function readAt(stream, offset, length) {
    stream.seek(offset, GLib.SeekType.SET, null);
    const out = new Uint8Array(length);
    let got = 0;
    while (got < length) {
        const chunk = stream.read_bytes(length - got, null).toArray();
        if (chunk.length === 0)
            break;
        out.set(chunk, got);
        got += chunk.length;
    }
    return got === length ? out : null;
}

function view(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
