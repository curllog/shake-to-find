// SPDX-License-Identifier: GPL-2.0-or-later
// Pure-JS shake detector (no GNOME imports, so it can be tested with gjs or node).
//
// macOS-style idea: a shake moves the pointer a lot without getting anywhere.
// Over the last WINDOW_MS we compare
//   - path: how far the pointer actually travelled, and
//   - span: the size of the area it stayed in (diagonal of its bounding box).
// Ordinary movement has path ≈ span (ratio ~1). Shaking back and forth, in
// any direction or in circles, has path several times the span.
//
// push() returns a shake *intensity* from 0 to 1 (0 = not shaking), so the
// caller can make the pointer bigger the harder the user shakes.

// level: [min path/span ratio, min speed px/s]
const LEVELS = {
    1: [3.0, 2000],
    2: [2.7, 1700],
    3: [2.4, 1400],
    4: [2.1, 1150],
    5: [1.8, 900],
};

const WINDOW_MS = 450;    // look at the last 0.45 s of movement
const MIN_SPAN_PX = 40;   // ignore tiny vibrations, however fast
const MAX_JUMP_PX = 400;  // bigger single jumps are pointer warps, not shakes
const MAX_GAP_MS = 150;   // a pause this long ends the gesture
const MAX_SAMPLES = 4000; // safety cap for very high-rate mice

// Once shaking, keep it going with looser limits, so it doesn't flicker on
// and off at the top of each stroke.
const KEEP_RATIO = 0.7;
const KEEP_SPEED = 0.5;

// Speed (as a multiple of the level's min speed) that counts as full intensity.
const FULL_SPEED = 2.5;

export class ShakeDetector {
    constructor(level = 3) {
        this.setLevel(level);
        this.reset();
    }

    setLevel(level) {
        [this._minRatio, this._minSpeed] = LEVELS[level] ?? LEVELS[3];
    }

    reset() {
        this._samples = []; // {x, y, t, d}; d = distance from the previous sample
        this._path = 0;
        this._active = false;
        this._intensity = 0;
    }

    // Feed one pointer sample (t in milliseconds). Returns 0 when not shaking,
    // otherwise how hard the shake is, from just above 0 up to 1.
    push(x, y, t) {
        const samples = this._samples;
        const last = samples[samples.length - 1];
        if (!last) {
            samples.push({x, y, t, d: 0});
            return 0;
        }

        const dx = x - last.x;
        const dy = y - last.y;
        if (dx === 0 && dy === 0)
            return this._intensity;

        const d = Math.hypot(dx, dy);
        if (d > MAX_JUMP_PX || t - last.t > MAX_GAP_MS) {
            this.reset();
            this._samples.push({x, y, t, d: 0});
            return 0;
        }

        samples.push({x, y, t, d});
        this._path += d;

        // Drop samples that left the window. The first kept sample is the
        // last one at or before the cutoff, so the window is always covered.
        const cutoff = t - WINDOW_MS;
        while (samples.length > 2 && (samples[1].t <= cutoff || samples.length > MAX_SAMPLES)) {
            samples.shift();
            this._path -= samples[0].d;
            samples[0].d = 0;
        }

        this._intensity = this._measure();
        return this._intensity;
    }

    _measure() {
        const needRatio = this._minRatio * (this._active ? KEEP_RATIO : 1);
        const needSpeed = this._minSpeed * (this._active ? KEEP_SPEED : 1);

        // Average speed over the whole window. Cheap, so check it first.
        const speed = this._path * 1000 / WINDOW_MS;
        if (speed < needSpeed)
            return this._stop();

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const {x, y} of this._samples) {
            if (x < minX)
                minX = x;
            if (x > maxX)
                maxX = x;
            if (y < minY)
                minY = y;
            if (y > maxY)
                maxY = y;
        }
        const span = Math.hypot(maxX - minX, maxY - minY);
        if (span < MIN_SPAN_PX || this._path / span < needRatio)
            return this._stop();

        this._active = true;
        const effort = (speed / this._minSpeed - KEEP_SPEED) / (FULL_SPEED - KEEP_SPEED);
        return Math.min(1, Math.max(0.01, effort));
    }

    _stop() {
        this._active = false;
        return 0;
    }
}
