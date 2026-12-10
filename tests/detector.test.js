// SPDX-License-Identifier: GPL-2.0-or-later
// Tests for detector.js with simulated mouse movement. No GNOME needed:
//   gjs -m tests/detector.test.js
//   node tests/detector.test.js

import {ShakeDetector} from '../detector.js';

// Move the pointer along pos(seconds) -> [x, y] at `hz` samples per second.
// Returns when it first counted as a shake (ms) and the strongest intensity.
function simulate(pos, {seconds = 1, hz = 125, level = 3, detector = new ShakeDetector(level), start = 0} = {}) {
    let firstShakeMs = null;
    let maxIntensity = 0;
    let lastIntensity = 0;
    const steps = Math.round(seconds * hz);
    for (let i = 0; i <= steps; i++) {
        const t = i / hz;
        const [x, y] = pos(t);
        lastIntensity = detector.push(x, y, start + t * 1000);
        if (lastIntensity > 0 && firstShakeMs === null)
            firstShakeMs = Math.round(t * 1000);
        maxIntensity = Math.max(maxIntensity, lastIntensity);
    }
    return {firstShakeMs, maxIntensity, lastIntensity, detector};
}

const shake = (amp, hz, [dirX, dirY] = [1, 0]) => t => {
    const s = amp * Math.sin(2 * Math.PI * hz * t);
    return [500 + s * dirX, 500 + s * dirY];
};

let failures = 0;
function check(name, ok, info) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(info)}`);
    if (!ok)
        failures++;
}
const fmt = r => ({firstShakeMs: r.firstShakeMs, maxIntensity: +r.maxIntensity.toFixed(2)});

// ---- should count as a shake ------------------------------------------------

let r = simulate(shake(300, 4));
check('strong side-to-side shake triggers quickly', r.firstShakeMs !== null && r.firstShakeMs <= 500, fmt(r));
check('strong shake has high intensity', r.maxIntensity >= 0.6, fmt(r));

r = simulate(shake(300, 4, [0, 1]));
check('up-and-down shake triggers', r.firstShakeMs !== null, fmt(r));

r = simulate(shake(250, 4, [0.7, 0.7]));
check('diagonal shake triggers', r.firstShakeMs !== null, fmt(r));

for (const hz of [60, 1000]) {
    r = simulate(shake(300, 4), {hz});
    check(`strong shake triggers with a ${hz} Hz mouse`, r.firstShakeMs !== null, fmt(r));
}

const gentle = simulate(shake(150, 3.5));
const strong = simulate(shake(350, 5));
check('harder shake gives higher intensity', strong.maxIntensity > gentle.maxIntensity,
    {gentle: fmt(gentle), strong: fmt(strong)});

// ---- should NOT count as a shake ---------------------------------------------

r = simulate(shake(40, 2), {seconds: 2});
check('slow small wiggle is ignored', r.firstShakeMs === null, fmt(r));

r = simulate(t => [100 + Math.min(t, 0.3) / 0.3 * 1500, 400], {seconds: 0.6});
check('long fast straight move is ignored', r.firstShakeMs === null, fmt(r));

r = simulate(t => {
    // Fast move to a target, overshoot, small correction back.
    if (t < 0.25)
        return [100 + t / 0.25 * 860, 300];
    if (t < 0.35)
        return [960 - (t - 0.25) / 0.1 * 60, 300];
    return [900, 300];
}, {seconds: 0.6});
check('move with overshoot correction is ignored', r.firstShakeMs === null, fmt(r));

r = simulate(shake(15, 40), {seconds: 1, hz: 1000});
check('tiny fast vibration is ignored', r.firstShakeMs === null, fmt(r));

// ---- sensitivity levels -------------------------------------------------------

const medium = shake(120, 3);
const l1 = simulate(medium, {level: 1});
const l5 = simulate(medium, {level: 5});
check('medium shake: level 5 triggers, level 1 does not',
    l5.firstShakeMs !== null && l1.firstShakeMs === null, {level1: fmt(l1), level5: fmt(l5)});

// ---- ending a shake -----------------------------------------------------------

r = simulate(shake(300, 4));
let end = r.detector;
let after = simulate(t => [500 + t * 400, 500], {seconds: 0.4, detector: end, start: 1008});
check('slow move after a shake ends it', after.lastIntensity === 0, {lastIntensity: after.lastIntensity});

r = simulate(shake(300, 4), {seconds: 0.8});
end = r.detector;
const jump = end.push(2500, 500, 808);
check('a big pointer jump (warp) resets detection', jump === 0, {afterJump: jump});

// ---- info only ------------------------------------------------------------------

r = simulate(t => [500 + 120 * Math.cos(6 * Math.PI * t), 500 + 120 * Math.sin(6 * Math.PI * t)]);
console.log(`INFO  fast small circles: ${JSON.stringify(fmt(r))}`);

console.log(failures ? `\n${failures} test(s) failed` : '\nall tests passed');
if (failures)
    throw new Error(`${failures} test(s) failed`);
