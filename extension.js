// SPDX-License-Identifier: GPL-2.0-or-later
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
//   - Uses mutter's inhibit/uninhibit_cursor_visibility() (GNOME 49+), which
//     is counted and survives pointer motion.
//   - Wayland pointer focus is kept while hidden, so clicks keep working.
//   - Nothing happens in fullscreen apps (optional), while the screen magnifier
//     is on, or when an app has hidden its own cursor.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {CursorTheme} from './cursortheme.js';
import {ShakeDetector} from './detector.js';

// Size follows effort, like macOS: a harder shake, or a longer one, makes the
// pointer bigger; it starts shrinking almost as soon as the shaking stops.
const START_FRACTION = 0.4; // a shake starts at 40% of the way to max size
const RAMP_MS = 1200;       // shaking this long reaches max size even if gentle
const HOLD_MS = 150;        // pause before shrinking after the last shake
const GROW_MS = 120;
const SHRINK_MS = 300;

const now = () => GLib.get_monotonic_time() / 1000;

export default class ShakeToFindExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._tracker = global.backend.get_cursor_tracker();
        this._seat = this._findSeat();

        this._detector = new ShakeDetector();
        this._cursorTheme = new CursorTheme();
        this._sharpContents = new Map(); // lookup key -> {contents, delays}
        this._readSettings();

        this._actor = null;
        this._shrinkCheckId = 0;
        this._frameTimerId = 0;
        this._spriteKey = null;     // which sharp image the actor shows
        this._lastTexture = null;   // for telling animated cursors apart
        this._spriteGeometry = null;
        this._frameChanges = [];
        this._animating = false;
        this._hidden = false;
        this._unfocusInhibited = false;
        this._shrinking = false;
        this._targetScale = 1;
        this._shakeStart = 0;
        this._lastShake = 0;
        this._hot = [0, 0];

        this._settingsId = this._settings.connect('changed', () => this._readSettings());
        this._motionId = this._tracker.connect('position-invalidated', () => this._onPointer());
        this._cursorId = this._tracker.connect('cursor-changed', () => {
            this._noteSprite();
            this._updateSprite();
        });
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
        this._lastTexture = null;
    }

    // Find the Clutter seat (used to keep Wayland pointer focus while hidden).
    // Returns null if it can't be found; the extension still runs, it just
    // skips the focus-keeping step.
    _findSeat() {
        try {
            return global.stage.context.get_backend().get_default_seat() ?? null;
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

        // Cheap check on every motion event: by the time a shake is
        // detected (~0.3 s of movement) we know if the cursor is animated.
        if (this._noteSprite() && this._actor)
            this._updateSprite();

        const intensity = this._detector.push(x, y, t);
        if (intensity > 0)
            this._onShake(t, intensity);
    }

    _onShake(t, intensity) {
        if (!this._actor) {
            if (!this._canMagnify() || !this._startMagnify())
                return;
        }
        if (t - this._lastShake > HOLD_MS)
            this._shakeStart = t; // new shake gesture
        this._lastShake = t;
        this._grow(t, intensity);
        this._scheduleShrinkCheck(HOLD_MS);
    }

    // Shrink back once there has been no shake for HOLD_MS. One timer at a
    // time; if shaking continued, it re-arms itself for the remaining time.
    _scheduleShrinkCheck(delayMs) {
        if (this._shrinkCheckId)
            return;
        this._shrinkCheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._shrinkCheckId = 0;
            if (!this._actor || this._shrinking)
                return GLib.SOURCE_REMOVE;
            const idle = now() - this._lastShake;
            if (idle >= HOLD_MS)
                this._shrink();
            else
                this._scheduleShrinkCheck(Math.max(1, Math.ceil(HOLD_MS - idle)));
            return GLib.SOURCE_REMOVE;
        });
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

        // The copy follows the pointer through the same motion events that
        // feed the detector (_onPointer), so no per-frame work is needed.
        this._shrinking = false;
        this._targetScale = 1;
        return true;
    }

    _grow(t, intensity) {
        // Effort = how hard the shake is right now, or how long it has lasted,
        // whichever is more.
        const sustained = (t - this._shakeStart) / RAMP_MS;
        const effort = Math.min(1, Math.max(intensity, sustained));
        const progress = START_FRACTION + (1 - START_FRACTION) * effort;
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

        if (this._shrinkCheckId) {
            GLib.source_remove(this._shrinkCheckId);
            this._shrinkCheckId = 0;
        }
        this._stopFrames();
        this._spriteKey = null;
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
            // Already showing this image (or playing this animation)?
            // Then nothing to do; this keeps our own animation running when
            // mutter reports each of its frames.
            if (sharp.key === this._spriteKey)
                return true;
            this._spriteKey = sharp.key;
            this._playFrames(sharp.contents, sharp.delays);
            // The big image's own hotspot, converted to on-screen size.
            this._hot = [sharp.xhot * width / sharp.width, sharp.yhot * height / sharp.height];
        } else {
            // Stretched copy of mutter's own image; animated cursors keep
            // animating because mutter reports each new frame.
            this._stopFrames();
            this._spriteKey = null;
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
                Meta.prefs_get_cursor_theme(), texW, texH, hotX, hotY, wantPx, this._animating);
            if (!image)
                return null;

            let cached = this._sharpContents.get(image.key);
            if (!cached) {
                cached = {
                    contents: image.frames.map(f => makeImageContent(f.pixels, image.width, image.height)),
                    delays: image.frames.map(f => f.delay),
                };
                this._sharpContents.set(image.key, cached);
            }
            return {
                key: image.key,
                contents: cached.contents,
                delays: cached.delays,
                width: image.width,
                height: image.height,
                xhot: image.xhot,
                yhot: image.yhot,
            };
        } catch (e) {
            console.debug(`shake-to-find: sharp cursor unavailable: ${e}`);
            return null;
        }
    }

    // Show one image, or play the frames of an animated cursor in a loop.
    _playFrames(contents, delays) {
        this._stopFrames();
        let index = 0;
        this._actor.set_content(contents[0]);
        if (contents.length < 2)
            return;

        const next = () => {
            this._frameTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delays[index], () => {
                this._frameTimerId = 0;
                if (!this._actor)
                    return GLib.SOURCE_REMOVE;
                index = (index + 1) % contents.length;
                this._actor.set_content(contents[index]);
                next();
                return GLib.SOURCE_REMOVE;
            });
        };
        next();
    }

    _stopFrames() {
        if (this._frameTimerId) {
            GLib.source_remove(this._frameTimerId);
            this._frameTimerId = 0;
        }
    }

    // Watch the cursor image to learn whether it is animated: an animated
    // cursor keeps swapping images while its size and hotspot stay the same.
    // Returns true when that answer changes.
    _noteSprite() {
        const texture = this._tracker.get_sprite();
        if (!texture || texture === this._lastTexture)
            return false;
        this._lastTexture = texture;

        const [hotX, hotY] = this._tracker.get_hot();
        const geometry = `${texture.get_width()}x${texture.get_height()}|${hotX},${hotY}`;
        if (geometry !== this._spriteGeometry) {
            // A different cursor: start over.
            this._spriteGeometry = geometry;
            this._frameChanges = [];
            const was = this._animating;
            this._animating = false;
            return was;
        }
        if (this._animating)
            return false; // stays animated until the cursor changes

        const t = now();
        this._frameChanges.push(t);
        while (this._frameChanges.length && t - this._frameChanges[0] > 500)
            this._frameChanges.shift();
        if (this._frameChanges.length >= 3) {
            this._animating = true;
            return true;
        }
        return false;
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

        this._tracker.inhibit_cursor_visibility();
    }

    _showRealCursor() {
        if (!this._hidden)
            return;
        this._hidden = false;

        this._tracker.uninhibit_cursor_visibility();

        if (this._unfocusInhibited) {
            this._seat.uninhibit_unfocus();
            this._unfocusInhibited = false;
        }
    }
}

// Turn raw cursor pixels into something an actor can show.
function makeImageContent(pixels, width, height) {
    const content = St.ImageContent.new_with_preferred_size(width, height);
    const coglContext = global.stage.context.get_backend().get_cogl_context();
    content.set_bytes(coglContext, new GLib.Bytes(pixels),
        Cogl.PixelFormat.BGRA_8888_PRE, width, height, width * 4);
    return content;
}
