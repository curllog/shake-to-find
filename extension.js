// Shake to Find — enlarge the pointer when the mouse is shaken (macOS style).
//
// How it works:
//   1. Listen to mutter's cursor tracker for pointer motion (event-driven, no polling).
//   2. When a shake is detected, hide the real cursor and draw a copy of the
//      current cursor image on top of everything, scaled up around its hotspot.
//   3. When shaking stops, shrink the copy back to normal size, remove it,
//      and show the real cursor again.
//
// Safety rules that avoid the bugs other extensions have:
//   - The real cursor is hidden at most once and always shown again
//     (one flag guards both; disable() — which also runs on screen lock — restores it).
//   - GNOME 49+ uses inhibit/uninhibit_cursor_visibility(); older versions use
//     set_pointer_visible() and re-hide if mutter shows the cursor on motion.
//   - Wayland pointer focus is kept while hidden, so clicks keep working.
//   - Nothing happens in fullscreen apps (optional), while the screen magnifier
//     is on, or when an app has hidden its own cursor.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {CursorTheme} from './cursortheme.js';
import {ShakeDetector} from './detector.js';

const HOLD_MS = 350;    // stay big this long after the last shake
const RAMP_MS = 700;    // time to grow from half-size to full size while shaking
const GROW_MS = 120;
const SHRINK_MS = 300;

const now = () => GLib.get_monotonic_time() / 1000;

export default class ShakeToFindExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._tracker = global.backend.get_cursor_tracker();
        this._seat = this._findSeat();
        this._useInhibitApi = typeof this._tracker.inhibit_cursor_visibility === 'function';

        this._detector = new ShakeDetector();
        this._cursorTheme = new CursorTheme();
        this._sharpContents = new Map(); // lookup key -> St.ImageContent
        this._readSettings();

        this._actor = null;
        this._timeline = null;
        this._hidden = false;
        this._unfocusInhibited = false;
        this._visibilityId = 0;
        this._rehideId = 0;
        this._shrinking = false;
        this._targetScale = 1;
        this._shakeStart = 0;
        this._lastShake = 0;
        this._hot = [0, 0];

        this._settingsId = this._settings.connect('changed', () => this._readSettings());
        this._motionId = this._tracker.connect('position-invalidated', () => this._onPointer());
        this._cursorId = this._tracker.connect('cursor-changed', () => this._updateSprite());
    }

    disable() {
        // Runs on disable, logout and screen lock: restore everything.
        this._stopMagnify();

        this._tracker.disconnect(this._motionId);
        this._tracker.disconnect(this._cursorId);
        this._settings.disconnect(this._settingsId);

        this._tracker = null;
        this._seat = null;
        this._settings = null;
        this._detector = null;
        this._cursorTheme = null;
        this._sharpContents = null;
    }

    // Find the Clutter seat (used to keep Wayland pointer focus while hidden).
    // Newer mutter removed Clutter.get_default_backend(), so try the stage's
    // context first, then the old global function. Returns null if neither works;
    // the extension still runs, it just skips the focus-keeping step.
    _findSeat() {
        let backend = null;
        try {
            backend = global.stage?.context?.get_backend?.() ?? null;
        } catch (e) {
            backend = null;
        }
        if (!backend && typeof Clutter.get_default_backend === 'function') {
            try {
                backend = Clutter.get_default_backend();
            } catch (e) {
                backend = null;
            }
        }
        try {
            return backend?.get_default_seat?.() ?? null;
        } catch (e) {
            return null;
        }
    }

    _readSettings() {
        this._maxScale = this._settings.get_double('max-scale');
        this._skipFullscreen = this._settings.get_boolean('skip-fullscreen');
        this._detector.setLevel(this._settings.get_int('sensitivity'));
    }

    // ---- pointer input ------------------------------------------------------

    _onPointer() {
        const [x, y] = global.get_pointer();
        const t = now();

        if (this._actor)
            this._placeActor(x, y);

        if (this._detector.push(x, y, t))
            this._onShake(t);
    }

    _onShake(t) {
        if (!this._actor) {
            if (!this._canMagnify() || !this._startMagnify())
                return;
        }
        if (t - this._lastShake > HOLD_MS)
            this._shakeStart = t; // new shake gesture
        this._lastShake = t;
        this._grow(t);
    }

    _canMagnify() {
        if (Main.magnifier?.isActive?.())
            return false;
        if (this._tracker.get_sprite() === null)
            return false; // the app under the pointer hid the cursor
        if (this._skipFullscreen) {
            const monitor = global.display.get_current_monitor();
            if (monitor >= 0 && global.display.get_monitor_in_fullscreen(monitor))
                return false;
        }
        return true;
    }

    // ---- magnified cursor ---------------------------------------------------

    _startMagnify() {
        this._actor = new Clutter.Actor({reactive: false});
        // TRILINEAR for shrinking (the sharp image is drawn smaller than its
        // real size when the cursor is only a little enlarged), LINEAR for growing.
        this._actor.set_content_scaling_filters(
            Clutter.ScalingFilter.TRILINEAR, Clutter.ScalingFilter.LINEAR);

        if (!this._updateSprite()) {
            this._actor.destroy();
            this._actor = null;
            return false;
        }

        Main.uiGroup.add_child(this._actor);
        Main.uiGroup.set_child_above_sibling(this._actor, null);
        const [x, y] = global.get_pointer();
        this._placeActor(x, y);

        this._hideRealCursor();

        // Runs once per screen frame while magnified: follows the pointer
        // smoothly and decides when to shrink back. Stops with the actor.
        this._timeline = new Clutter.Timeline({actor: this._actor, duration: 1000, repeat_count: -1});
        this._timeline.connect('new-frame', () => this._onFrame());
        this._timeline.start();

        this._shrinking = false;
        this._targetScale = 1;
        return true;
    }

    _onFrame() {
        this._onPointer();
        if (this._actor && !this._shrinking && now() - this._lastShake > HOLD_MS)
            this._shrink();
    }

    _grow(t) {
        const progress = Math.min(1, 0.5 + 0.5 * (t - this._shakeStart) / RAMP_MS);
        const target = 1 + (this._maxScale - 1) * progress;

        // Only start a new animation when the size changes noticeably,
        // instead of on every single motion event.
        const changed = Math.abs(target - this._targetScale) >= 0.1 ||
            (target === this._maxScale && this._targetScale !== this._maxScale);
        if (!this._shrinking && !changed)
            return;

        this._shrinking = false;
        this._targetScale = target;
        this._actor.ease({
            scale_x: target,
            scale_y: target,
            duration: GROW_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _shrink() {
        this._shrinking = true;
        this._targetScale = 1;
        this._actor.ease({
            scale_x: 1,
            scale_y: 1,
            duration: SHRINK_MS,
            mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            onComplete: () => {
                if (this._shrinking)
                    this._stopMagnify();
            },
        });
    }

    _stopMagnify() {
        // Show the real cursor first so there's never a frame with no cursor.
        this._showRealCursor();

        if (this._timeline) {
            this._timeline.stop();
            this._timeline = null;
        }
        if (this._actor) {
            this._actor.remove_all_transitions();
            this._actor.destroy();
            this._actor = null;
        }
        this._shrinking = false;
        this._targetScale = 1;
        this._detector?.reset();
    }

    // Put the current cursor image (theme, shape and scale) into our actor.
    // Prefer a sharp, big version from the cursor theme; if there isn't a safe
    // one, use mutter's normal-size image stretched (blurry, but always right).
    _updateSprite() {
        if (!this._actor)
            return false;

        const texture = this._tracker.get_sprite();
        if (!texture)
            return false; // keep the last image rather than blinking out

        const scale = this._tracker.get_scale?.() ?? 1;
        const [hotX, hotY] = this._tracker.get_hot();
        const texW = texture.get_width();
        const texH = texture.get_height();
        const width = texW * scale;
        const height = texH * scale;
        if (width <= 0 || height <= 0)
            return false;

        const sharp = this._sharpSprite(texW, texH, hotX, hotY);
        if (sharp) {
            this._actor.set_content(sharp.content);
            // The big image's own hotspot, converted to on-screen size.
            this._hot = [sharp.xhot * width / sharp.width, sharp.yhot * height / sharp.height];
        } else {
            this._actor.set_content(Clutter.TextureContent.new_from_texture(texture, null));
            this._hot = [hotX * scale, hotY * scale];
        }
        this._actor.set_size(width, height);
        // Scale around the hotspot, so the tip of the arrow stays under the pointer.
        this._actor.set_pivot_point(this._hot[0] / width, this._hot[1] / height);
        return true;
    }

    // A big, sharp copy of the cursor that is showing, or null.
    _sharpSprite(texW, texH, hotX, hotY) {
        try {
            const wantPx = Math.ceil(Math.max(texW, texH) * this._maxScale);
            const image = this._cursorTheme.findLarge(
                this._cursorThemeName(), texW, texH, hotX, hotY, wantPx);
            if (!image)
                return null;

            let content = this._sharpContents.get(image.key);
            if (!content) {
                content = makeImageContent(image);
                this._sharpContents.set(image.key, content);
            }
            return {content, width: image.width, height: image.height, xhot: image.xhot, yhot: image.yhot};
        } catch (e) {
            console.debug(`shake-to-find: sharp cursor unavailable: ${e}`);
            return null;
        }
    }

    _cursorThemeName() {
        if (typeof Meta.prefs_get_cursor_theme === 'function')
            return Meta.prefs_get_cursor_theme();
        this._interfaceSettings ??= new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        return this._interfaceSettings.get_string('cursor-theme');
    }

    _placeActor(x, y) {
        this._actor.set_position(x - this._hot[0], y - this._hot[1]);
    }

    // ---- real cursor visibility (always paired) -----------------------------

    _hideRealCursor() {
        if (this._hidden)
            return;
        this._hidden = true;

        // Keep Wayland pointer focus so apps still get clicks and hover.
        if (typeof this._seat?.inhibit_unfocus === 'function') {
            this._seat.inhibit_unfocus();
            this._unfocusInhibited = true;
        }

        if (this._useInhibitApi) {
            // GNOME 49+: counted inhibit, survives pointer motion.
            this._tracker.inhibit_cursor_visibility();
        } else {
            // GNOME 45-48: mutter re-shows the cursor on motion, so hide it again.
            // Deferred to idle to avoid re-entering set_pointer_visible().
            this._tracker.set_pointer_visible(false);
            this._visibilityId = this._tracker.connect('visibility-changed', () => {
                if (!this._hidden || this._rehideId || !this._tracker.get_pointer_visible())
                    return;
                this._rehideId = GLib.idle_add(GLib.PRIORITY_HIGH, () => {
                    this._rehideId = 0;
                    if (this._hidden)
                        this._tracker.set_pointer_visible(false);
                    return GLib.SOURCE_REMOVE;
                });
            });
        }
    }

    _showRealCursor() {
        if (!this._hidden)
            return;
        this._hidden = false;

        if (this._useInhibitApi) {
            this._tracker.uninhibit_cursor_visibility();
        } else {
            if (this._rehideId) {
                GLib.source_remove(this._rehideId);
                this._rehideId = 0;
            }
            if (this._visibilityId) {
                this._tracker.disconnect(this._visibilityId);
                this._visibilityId = 0;
            }
            this._tracker.set_pointer_visible(true);
        }

        if (this._unfocusInhibited) {
            this._seat.uninhibit_unfocus();
            this._unfocusInhibited = false;
        }
    }
}

// Turn raw cursor pixels into something an actor can show.
function makeImageContent(image) {
    const content = St.ImageContent.new_with_preferred_size(image.width, image.height);
    // GNOME 48+ wants the Cogl context as the first argument; 45-47 don't.
    const contextArg = [];
    const backend = global.stage?.context?.get_backend?.();
    if (content.set_bytes.length === 6 && backend?.get_cogl_context)
        contextArg.push(backend.get_cogl_context());
    content.set_bytes(...contextArg, new GLib.Bytes(image.pixels),
        Cogl.PixelFormat.BGRA_8888_PRE, image.width, image.height, image.width * 4);
    return content;
}
