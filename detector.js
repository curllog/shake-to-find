// SPDX-License-Identifier: GPL-2.0-or-later
// Pure-JS shake detector (no GNOME imports, so it can be unit-tested with node).
//
// A "shake" = the pointer reverses direction several times, quickly, on the
// same axis. Tiny jitters don't count: each stroke must travel at least
// `minStroke` px before a reversal is counted.

// level: [reversals needed, min stroke px, min average speed px/s]
const LEVELS = {
    1: [5, 60, 2200],
    2: [4, 50, 1800],
    3: [3, 40, 1400],
    4: [3, 30, 1100],
    5: [2, 25, 900],
};

const WINDOW_MS = 600;   // look at the last 0.6 s of movement
const MAX_JUMP_PX = 400; // bigger single jumps are pointer warps, not shakes
const MAX_GAP_MS = 150;  // a pause this long ends the gesture

export class ShakeDetector {
    constructor(level = 3) {
        this.setLevel(level);
        this.reset();
    }

    setLevel(level) {
        [this._minReversals, this._minStroke, this._minSpeed] = LEVELS[level] ?? LEVELS[3];
    }

    reset() {
        this._last = null;
        this._axes = [newAxis(), newAxis()];
        this._moves = []; // [time, distance]
        this._path = 0;
    }

    // Feed one pointer sample. Returns true while the pointer is being shaken.
    push(x, y, t) {
        const last = this._last;
        if (!last) {
            this._last = {x, y, t};
            return false;
        }

        const dx = x - last.x;
        const dy = y - last.y;
        if (dx === 0 && dy === 0)
            return false;

        const dist = Math.hypot(dx, dy);
        if (dist > MAX_JUMP_PX || t - last.t > MAX_GAP_MS) {
            this.reset();
            this._last = {x, y, t};
            return false;
        }
        this._last = {x, y, t};

        this._moves.push([t, dist]);
        this._path += dist;
        stepAxis(this._axes[0], dx, t, this._minStroke);
        stepAxis(this._axes[1], dy, t, this._minStroke);

        const cutoff = t - WINDOW_MS;
        while (this._moves.length && this._moves[0][0] < cutoff)
            this._path -= this._moves.shift()[1];
        for (const axis of this._axes) {
            while (axis.reversals.length && axis.reversals[0] < cutoff)
                axis.reversals.shift();
        }

        const reversals = Math.max(this._axes[0].reversals.length, this._axes[1].reversals.length);
        const speed = this._path * 1000 / WINDOW_MS;
        return reversals >= this._minReversals && speed >= this._minSpeed;
    }
}

function newAxis() {
    return {dir: 0, stroke: 0, reversals: []};
}

function stepAxis(axis, d, t, minStroke) {
    if (d === 0)
        return;
    const dir = Math.sign(d);
    if (dir === axis.dir) {
        axis.stroke += Math.abs(d);
        return;
    }
    if (axis.dir !== 0 && axis.stroke >= minStroke)
        axis.reversals.push(t);
    axis.dir = dir;
    axis.stroke = Math.abs(d);
}
