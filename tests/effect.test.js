// The animations effect, run outside KWin against stubs of the handful of
// globals KWin gives a scripted effect.
import { assertEquals } from "./assert.js";

const src = Deno.readTextFileSync(new URL("../package/contents/code/main.js", import.meta.url));

const EFFECT = {
    Translation: 1, Size: 2, Opacity: 3, CrossFadePrevious: 4, Clip: 5, Scale: 6,
    Left: 1 << 0, Top: 1 << 1, Right: 1 << 2, Bottom: 1 << 3,
    WindowAddedGrabRole: 10, WindowClosedGrabRole: 11,
    WindowForceBlurRole: 12, WindowForceBackgroundContrastRole: 13,
};
const CURVES = { OutCubic: 6, InOutQuad: 3, OutQuad: 2, OutExpo: 14, OutBack: 21, Linear: 0 };

function signal() {
    const handlers = [];
    return { connect(fn) { handlers.push(fn); }, emit(...args) { handlers.forEach((fn) => fn(...args)); } };
}

function makeWindow(caption, geometry, extra = {}) {
    const data = new Map();
    return {
        caption,
        geometry,
        expandedGeometry: geometry,
        visible: true, minimized: false, deleted: false,
        managed: true, normalWindow: true, move: false, resize: false,
        windowClass: "org.kde.konsole konsole", tag: "",
        hasDecoration: true, skipsCloseAnimation: false,
        popupWindow: false, lockScreen: false, outline: false,
        dock: false, desktopWindow: false, splash: false,
        toolbar: false, onScreenDisplay: false, appletPopup: false,
        data,
        setData(role, value) {
            if (value === null || value === undefined) data.delete(role);
            else data.set(role, value);
        },
        windowFrameGeometryChanged: signal(),
        windowMaximizedStateAboutToChange: signal(),
        windowMaximizedStateChanged: signal(),
        windowFullScreenChanged: signal(),
        windowStartUserMovedResized: signal(),
        windowFinishUserMovedResized: signal(),
        ...extra,
    };
}

// Loads the effect with the given settings; returns it plus the animations it
// starts. `speed` stands in for Plasma's global animation speed: KWin's
// animationTime() scales every duration by it (0 is "Instant").
function load(config = {}, loaded = [], speed = 1, { multiTrack = false } = {}) {
    const animations = [];
    const cancelled = [];
    const seeks = [];
    const self = {};
    const effects = {
        mouseChanged: signal(), windowAdded: signal(), windowClosed: signal(),
        windowDataChanged: signal(), stackingOrder: [],
        virtualScreenGeometry: { x: 0, y: 0, width: 1000, height: 900 },
        hasActiveFullScreenEffect: false,
        loaded: new Set(loaded),
        isEffectLoaded(name) { return this.loaded.has(name); },
    };
    const effect = {
        readConfig: (key, fallback) => (key in config ? config[key] : fallback),
        configChanged: signal(),
        animationEnded: signal(),
        grab(window, role, force = false) {
            const owner = window.data.get(role);
            if (owner === self) return true;
            if (owner !== undefined && !force) return false;
            window.setData(role, self);
            effects.windowDataChanged.emit(window, role);
            return true;
        },
        ungrab(window, role) {
            const owner = window.data.get(role);
            if (owner === undefined) return true;
            if (owner !== self) return false;
            window.setData(role, null);
            effects.windowDataChanged.emit(window, role);
            return true;
        },
        isGrabbed(window, role) {
            const owner = window.data.get(role);
            return owner !== undefined && owner !== self;
        },
    };
    let nextId = 1;
    const record = (spec) => {
        animations.push(spec);
        if (!multiTrack) return nextId++;
        return spec.animations.map(() => nextId++);
    };
    const instance = new Function(
        "effect", "effects", "animate", "cancel", "freezeInTime", "animationTime", "print", "Effect", "QEasingCurve",
        src.replace('"use strict";', "").replace(/new AnimatedTiling\(\);\s*$/, "") + "\nreturn new AnimatedTiling();",
    )(effect, effects, record, (id) => cancelled.push(id), (id, time) => { seeks.push([id, time]); return true; }, (ms) => Math.round(ms * speed), () => {}, EFFECT, CURVES);
    return { fx: instance, animations, effect, effects, cancelled, seeks };
}

const types = (spec) => spec.animations.map((a) => a.type);
const faded = (list) => list.filter((spec) => types(spec).includes(EFFECT.CrossFadePrevious)).length;

// A re-tile: the window moves and changes size, so it is neither a divider
// nudge nor a single edge growing.
function retile(fx, window, from, to) {
    window.geometry = to;
    window.expandedGeometry = to;
    fx.onFrameGeometryChanged(window, from);
}

const LEFT = { x: 0, y: 0, width: 500, height: 900 };
const RIGHT = { x: 500, y: 0, width: 500, height: 900 };
const TOP = { x: 0, y: 0, width: 1000, height: 450 };

Deno.test("one window changing tile cross-fades its contents", () => {
    const { fx, animations } = load();
    retile(fx, makeWindow("A", LEFT), TOP, LEFT);
    assertEquals(animations.length, 1);
    assertEquals(types(animations[0]).sort(), [EFFECT.Translation, EFFECT.Size, EFFECT.CrossFadePrevious].sort());
});

Deno.test("a whole layout re-tiling only cross-fades the first couple of windows", () => {
    // Cross-fading makes KWin render each window into an offscreen buffer;
    // a burst of those in one frame is what brought a driver down.
    const { fx, animations } = load();
    const windows = ["A", "B", "C", "D"].map((c) => makeWindow(c, LEFT));
    for (const w of windows) retile(fx, w, TOP, RIGHT);
    assertEquals(animations.length, 4, "every window still animates");
    assertEquals(faded(animations), 2, "but only two of them cross-fade");
    assertEquals(animations.every((a) => types(a).includes(EFFECT.Size)), true, "all of them resize");
});

Deno.test("a later batch may cross-fade again", () => {
    const { fx, animations } = load();
    for (const w of [makeWindow("A", LEFT), makeWindow("B", LEFT)]) retile(fx, w, TOP, RIGHT);
    assertEquals(faded(animations), 2);
    fx.fadeBatchStarted = 0;                      // as if a moment had passed
    retile(fx, makeWindow("C", LEFT), TOP, LEFT);
    assertEquals(faded(animations), 3, "the next batch starts its own count");
});

Deno.test("a top edge growing upwards carries the contents with it", () => {
    // Meta+Up on a bottom-left quarter: the left half, grown upwards. The
    // contents already sit at the top, so they slide up with the edge rather
    // than the empty bottom of the window being uncovered first.
    const { fx, animations } = load();
    const bottomLeft = { x: 0, y: 540, width: 960, height: 540 };
    retile(fx, makeWindow("A", bottomLeft), bottomLeft, { x: 0, y: 0, width: 960, height: 1080 });
    assertEquals(animations.length, 1);
    assertEquals(types(animations[0]), [EFFECT.Clip, EFFECT.Translation]);
    const move = animations[0].animations[1];
    assertEquals([move.from, move.to], [{ value1: 0, value2: 540 }, { value1: 0, value2: 0 }]);
    assertEquals(animations[0].animations[0].curve, move.curve, "edge and contents keep pace");
});

Deno.test("a bottom edge growing downwards only uncovers", () => {
    const { fx, animations } = load();
    const topLeft = { x: 0, y: 0, width: 960, height: 540 };
    retile(fx, makeWindow("A", topLeft), topLeft, { x: 0, y: 0, width: 960, height: 1080 });
    assertEquals(types(animations[0]), [EFFECT.Clip], "the contents stay where they are");
});

// With fractional scaling (1.25 here: a 1536x914.4 work area), as KWin
// reported it for Meta+Up on a bottom-left quarter.
const FRACTIONAL_BOTTOM_LEFT = { x: 0, y: 457, width: 768, height: 456.79999999999995 };
const FRACTIONAL_LEFT = { x: 0, y: 0, width: 768, height: 914.4000000000001 };

Deno.test("with fractional scaling, a bottom corner going up still slides its edge", () => {
    // The bottom edge is at 913.8 before and 914.4 after: the same edge.
    const { fx, animations } = load();
    retile(fx, makeWindow("A", FRACTIONAL_BOTTOM_LEFT), FRACTIONAL_BOTTOM_LEFT, FRACTIONAL_LEFT);
    assertEquals(animations.length, 1);
    assertEquals(types(animations[0]), [EFFECT.Clip, EFFECT.Translation]);
});

Deno.test("rounding a moment later leaves the animation running", () => {
    // 15-25ms after the re-tile, KWin settles the height from 914.4000000000001
    // to 914.4. That must not cancel the animation or start another.
    const { fx, animations, cancelled } = load();
    const a = makeWindow("A", FRACTIONAL_BOTTOM_LEFT);
    retile(fx, a, FRACTIONAL_BOTTOM_LEFT, FRACTIONAL_LEFT);
    retile(fx, a, FRACTIONAL_LEFT, { x: 0, y: 0, width: 768, height: 914.4 });
    assertEquals(animations.length, 1, "no second animation");
    assertEquals(cancelled.length, 0, "the first one is not cancelled");
});

Deno.test("fractional rounding of the far edge keeps a divider resize symmetric", () => {
    const { fx, animations } = load();
    const before = { x: 0, y: 522.4, width: 945, height: 502 };
    const after = { ...before, y: 547, height: 477 };
    retile(fx, makeWindow("A", before), before, after);
    assertEquals(animations.map(types), [[EFFECT.Translation, EFFECT.Size]]);
});

Deno.test("a quarter tile widening to a half leaves the window beside it alone", () => {
    // Meta+Right on a top-left quarter: Plasma makes it the top half and
    // never touches the top-right window, which must not be clipped away.
    const { fx, animations, effects } = load();
    const quarter = { x: 0, y: 0, width: 500, height: 450 };
    const a = makeWindow("A", quarter);
    const b = makeWindow("B", { x: 500, y: 0, width: 500, height: 450 });
    effects.stackingOrder.push(a, b);
    retile(fx, a, quarter, { x: 0, y: 0, width: 1000, height: 450 });
    assertEquals(animations.map((spec) => spec.window.caption), ["A"], "only the widened window animates");
    assertEquals(types(animations[0]), [EFFECT.Clip]);
});

// ---- panels and split re-tiles ----------------------------------------------

const PANEL_OLD = { x: 0, y: 1018, width: 1920, height: 62 };
const PANEL_NEW = { x: 0, y: 984, width: 1920, height: 96 };

function panelChange(fx) {
    const panel = makeWindow("", PANEL_NEW, { dock: true, normalWindow: false });
    fx.onFrameGeometryChanged(panel, PANEL_OLD);
}

const durationOf = (spec) => spec.duration;

// Reconstruct both edges from the centre translation and size sent to KWin.
function displayedEdges(spec, axis = "x", t = 0) {
    const [move, size] = spec.animations;
    const { x, y, width, height } = spec.window.geometry;
    const target = axis === "x" ? x + width / 2 : y + height / 2;
    const key = axis === "x" ? "value1" : "value2";
    const interpolate = ({ from, to }) => to[key] + (from[key] - to[key]) * (1 - t) ** 3;
    const center = target + interpolate(move);
    const half = interpolate(size) / 2;
    return [center - half, center + half];
}

for (const axis of ["x", "y"]) {
    Deno.test(`divider moves on ${axis} preserve the gap and outside edges`, () => {
        const tile = (start, end) => axis === "x"
            ? { ...LEFT, x: start, width: end - start }
            : { ...TOP, y: start, height: end - start };
        const split = 610.4, gap = 18, end = 1536;
        for (const delta of [-46.4, 46.4]) {
            const { fx, animations } = load({}, [], 0.5);
            const first = tile(0, split);
            const second = tile(split + gap, end);
            retile(fx, makeWindow("A", first), first, tile(0, split + delta));
            retile(fx, makeWindow("B", second), second, tile(split + delta + gap, end));
            assertEquals(animations.map(durationOf), [100, 100]);
            for (const spec of animations) {
                assertEquals(types(spec), [EFFECT.Translation, EFFECT.Size]);
                assertEquals(spec.animations.map((a) => a.curve), [CURVES.OutCubic, CURVES.OutCubic]);
            }
            const [a, b] = animations;
            for (let frame = 0; frame <= 24; ++frame) {
                const t = frame / 24;
                const [start, near] = displayedEdges(a, axis, t);
                const [far, finish] = displayedEdges(b, axis, t);
                const expected = split + delta * (1 - (1 - t) ** 3);
                assertEquals(Math.abs(near - expected) < 1e-8, true, "divider position");
                assertEquals(Math.abs(far - near - gap) < 1e-8, true, "tile gap");
                assertEquals(Math.abs(start) + Math.abs(finish - end) < 1e-8, true, "outside edges");
            }
        }
    });
}

Deno.test("reversing a divider starts both tiles at their displayed edges", () => withClock((advance) => {
    const { fx, animations } = load();
    const a = makeWindow("A", LEFT);
    const b = makeWindow("B", RIGHT);
    const wider = { ...LEFT, width: 540 };
    const narrower = { ...RIGHT, x: 540, width: 460 };
    retile(fx, a, LEFT, wider);
    retile(fx, b, RIGHT, narrower);
    advance(animations[0].duration / 2);
    retile(fx, b, narrower, RIGHT);
    retile(fx, a, wider, LEFT);
    assertEquals(animations.length, 4);
    assertEquals(displayedEdges(animations[2]), [535, 1000]);
    assertEquals(displayedEdges(animations[3]), [0, 535]);
}));

Deno.test("swapping equal tiles remains a pure translation", () => {
    const { fx, animations } = load();
    retile(fx, makeWindow("A", LEFT), LEFT, RIGHT);
    retile(fx, makeWindow("B", RIGHT), RIGHT, LEFT);
    assertEquals(animations.map(types), [[EFFECT.Translation], [EFFECT.Translation]]);
    assertEquals(animations.map(durationOf), [200, 200]);
    assertEquals(animations.map((s) => s.animations[0].from.value1), [-500, 500]);
});

Deno.test("after a panel change, the windows glide together, quickly and without a fade", () => {
    const { fx, animations } = load({}, [], 15);
    panelChange(fx);
    // A only shrinks (top kept).
    retile(fx, makeWindow("A", LEFT), { x: 10, y: 10, width: 945, height: 1014 }, { x: 10, y: 10, width: 945, height: 980 });
    // C moves up and shrinks.
    retile(fx, makeWindow("C", LEFT), { x: 965, y: 522, width: 945, height: 502 }, { x: 965, y: 505, width: 945, height: 485 });
    assertEquals(animations.length, 2, "both animate");
    assertEquals(faded(animations), 0, "neither cross-fades");
    assertEquals(animations.every((a) => durationOf(a) < 200), true, "and both are short: " + animations.map(durationOf));
    assertEquals(types(animations[0]).sort(), [EFFECT.Translation, EFFECT.Size].sort());
});

Deno.test("a re-tile that arrives in two parts animates from where the window was", () => withClock(() => {
    // KWin first moves the window at its old size, then the re-tile lands.
    const { fx, animations } = load();
    const c = makeWindow("C", LEFT);
    const was = { x: 965, y: 522, width: 945, height: 502 };
    const between = { x: 965, y: 498, width: 945, height: 502 };
    const final = { x: 965, y: 505, width: 945, height: 485 };
    retile(fx, c, was, between);
    retile(fx, c, between, final);
    const last = animations[animations.length - 1];
    const size = last.animations.find((a) => a.type === EFFECT.Size);
    assertEquals([size.from.value1, size.from.value2], [945, 502], "from the old size");
    const move = last.animations.find((a) => a.type === EFFECT.Translation);
    // Centre to centre: old centre y 773, new centre y 747.5.
    assertEquals(move.from.value2, 25.5, "and from the old place, not the in-between one");
}));

Deno.test("a staged resize continues from the displayed move despite rounding", () => withClock((advance) => {
    const { fx, animations, cancelled } = load();
    const a = makeWindow("A", LEFT);
    const rounded = { ...RIGHT, x: 500.4 };
    retile(fx, a, LEFT, RIGHT);
    advance(20);
    retile(fx, a, RIGHT, rounded);
    assertEquals(cancelled, [], "rounding alone keeps the move running");
    advance(80);
    retile(fx, a, rounded, TOP);
    assertEquals(cancelled, [1]);
    assertEquals(animations.map(types), [[EFFECT.Translation], [EFFECT.Translation, EFFECT.Size]]);
    assertEquals(displayedEdges(animations[1]), [437.5, 937.5]);
}));

Deno.test("a completed move is not replayed by a second geometry update", () => withClock((advance) => {
    const { fx, animations, effect } = load({}, [], 0.5);
    const a = makeWindow("A", LEFT);
    retile(fx, a, LEFT, RIGHT);
    advance(animations[0].duration + 10);
    effect.animationEnded.emit(a, a.hkAnimation);
    retile(fx, a, RIGHT, TOP);
    assertEquals(displayedEdges(animations[1]), [500, 1000]);
}));

// Runs `fn` with the clock stopped at 1000ms; `fn` is given a way to move it on.
function withClock(fn) {
    const real = Date.now;
    let now = 1000;
    Date.now = () => now;
    try {
        fn((ms) => { now += ms; });
    } finally {
        Date.now = real;
    }
}

Deno.test("a half moved across and quickly back animates back from where it is", () => {
    // Meta+Right on the left half, then Meta+Left half way through.
    withClock((advance) => {
        const { fx, animations, cancelled } = load();
        const a = makeWindow("A", LEFT);
        retile(fx, a, LEFT, RIGHT);
        advance(100);                               // half of 200ms: 87.5% there (ease out cubic)
        retile(fx, a, RIGHT, LEFT);
        assertEquals(animations.length, 2, "the way back animates too");
        assertEquals(cancelled, [1], "the original move is cancelled exactly once");
        const back = animations[1].animations.find((x) => x.type === EFFECT.Translation);
        assertEquals(back.from.value1, 437.5, "from where it was drawn, 437.5px across");
    });
});

Deno.test("a new target at the displayed position stops the previous move", () => withClock((advance) => {
    const { fx, animations, cancelled } = load();
    const a = makeWindow("A", LEFT);
    retile(fx, a, LEFT, RIGHT);
    advance(100); // Halfway through OutCubic, the left edge is at 437.5.
    retile(fx, a, RIGHT, { ...LEFT, x: 437.9 });
    assertEquals(cancelled, [1]);
    assertEquals(animations.length, 1, "no replacement for a sub-pixel difference");
}));

Deno.test("interrupting an edge slide moves on from where the window is drawn", () => {
    // Top-right corner, Meta+Left (the top half: the left edge slides out),
    // then Meta+Right part way through (back to the corner).
    withClock((advance) => {
        const { fx, animations } = load();
        const corner = { x: 500, y: 0, width: 500, height: 450 };
        const a = makeWindow("A", corner);
        retile(fx, a, corner, TOP);
        assertEquals(types(animations[0]), [EFFECT.Clip, EFFECT.Translation]);
        advance(90);                                // half of 180ms
        retile(fx, a, TOP, corner);
        assertEquals(animations.length, 2);
        assertEquals(types(animations[1]).includes(EFFECT.Clip), false, "no slide: a plain move and resize");
        const size = animations[1].animations.find((x) => x.type === EFFECT.Size);
        assertEquals(size.from.value1, 937.5, "from the width it had reached");
    });
});

Deno.test("a resize that interrupts an animation does not cross-fade", () => {
    // Meta+Down twice, quickly: the top-left quarter grows to the left half,
    // and before that has finished it shrinks to the bottom-left quarter.
    // A cross-fade started then would have no earlier picture to fade from.
    const { fx, animations } = load();
    const a = makeWindow("A", TOP);
    const topLeft = { x: 0, y: 0, width: 960, height: 540 };
    const left = { x: 0, y: 0, width: 960, height: 1080 };
    retile(fx, a, topLeft, left);
    retile(fx, a, left, { x: 0, y: 540, width: 960, height: 540 });
    assertEquals(animations.length, 2, "both still animate");
    assertEquals(faded(animations), 0);
});

Deno.test("once an animation has finished, the next resize cross-fades again", () => {
    const { fx, animations, effect } = load();
    const a = makeWindow("A", TOP);
    retile(fx, a, LEFT, TOP);
    a.hkVisual.end = Date.now() - 1;             // the first one has finished
    effect.animationEnded.emit(a, a.hkAnimation);
    fx.fadeBatchStarted = 0;                     // and its batch is long gone
    retile(fx, a, TOP, RIGHT);
    assertEquals(faded(animations), 2);
});

Deno.test("a completion without a usable ID releases the cross-fade guard", () => withClock((advance) => {
    const { fx, animations, effect } = load();
    const a = makeWindow("A", LEFT);
    retile(fx, a, LEFT, TOP);
    advance(animations[0].duration + 15);
    effect.animationEnded.emit(a, 0);
    retile(fx, a, TOP, RIGHT);
    assertEquals(faded(animations), 2);
}));

Deno.test("a late completion cannot clear a replacement animation", () => withClock((advance) => {
    const { fx, animations, effect } = load();
    const a = makeWindow("A", LEFT);
    retile(fx, a, LEFT, RIGHT);
    advance(100);
    retile(fx, a, RIGHT, LEFT);
    advance(100);
    effect.animationEnded.emit(a, 0);
    retile(fx, a, LEFT, TOP);
    assertEquals(faded(animations), 0);
    assertEquals(displayedEdges(animations[2]), [54.6875, 554.6875]);
}));

Deno.test("a resize in an animation's last frames, before KWin ends it, does not cross-fade", () => {
    // KWin starts an animation on the next frame, so it ends a little after
    // our clock says: a cross-fade started then makes the window flash.
    const { fx, animations } = load();
    const a = makeWindow("A", TOP);
    retile(fx, a, LEFT, TOP);
    a.hkVisual.end = Date.now() - 1;             // done by our clock, not yet by KWin's
    fx.fadeBatchStarted = 0;
    retile(fx, a, TOP, RIGHT);
    assertEquals(animations.length, 2);
    assertEquals(faded(animations), 1, "only the first");
});

Deno.test("if KWin never says an animation ended, cross-fading comes back soon after", () => {
    const { fx, animations } = load();
    const a = makeWindow("A", TOP);
    retile(fx, a, LEFT, TOP);
    a.hkVisual.end = Date.now() - 1000;
    fx.fadeBatchStarted = 0;
    retile(fx, a, TOP, RIGHT);
    assertEquals(faded(animations), 2);
});

Deno.test("Plasma's global animation speed sets every duration", () => {
    const { fx, animations } = load({}, [], 2);
    retile(fx, makeWindow("A", TOP), LEFT, TOP);
    const quarter = { x: 0, y: 0, width: 500, height: 450 };
    retile(fx, makeWindow("B", quarter), quarter, { x: 0, y: 0, width: 1000, height: 450 });
    assertEquals(animations.map(durationOf), [400, 360], "a move and an edge slide, both twice as long");
});

Deno.test("with Plasma's animation speed at Instant, nothing animates", () => {
    const { fx, animations } = load({}, [], 0);
    retile(fx, makeWindow("A", TOP), LEFT, TOP);
    const quarter = { x: 0, y: 0, width: 500, height: 450 };
    retile(fx, makeWindow("B", quarter), quarter, { x: 0, y: 0, width: 1000, height: 450 });
    assertEquals(animations.length, 0);
});

// Plasma's Maximize effect on, as KWin reports a maximized window being
// tiled with Meta+Down under fractional scaling.
const MAXIMIZED = { x: 0, y: 0, width: 1536, height: 914.4 };
const BOTTOM_HALF = { x: 0, y: 457, width: 1536, height: 456.79999999999995 };
const BOTTOM_HALF_ROUNDED = { x: 0, y: 457, width: 1536, height: 456.8 };

function maximizedThenTiled(fx, a) {
    fx.manage(a);
    a.windowMaximizedStateAboutToChange.emit(a);
    a.windowMaximizedStateChanged.emit(a);
    retile(fx, a, MAXIMIZED, BOTTOM_HALF);
}

Deno.test("with Plasma's Maximize effect on, maximizing is left to it", () => {
    const { fx, animations } = load({}, ["maximize"]);
    maximizedThenTiled(fx, makeWindow("A", MAXIMIZED));
    assertEquals(animations.length, 0);
});

Deno.test("when rounding cuts Plasma's Maximize effect short, this takes over from the start", () => {
    const { fx, animations } = load({}, ["maximize"]);
    const a = makeWindow("A", MAXIMIZED);
    maximizedThenTiled(fx, a);
    retile(fx, a, BOTTOM_HALF, BOTTOM_HALF_ROUNDED);
    assertEquals(animations.length, 1);
    const size = animations[0].animations.find((x) => x.type === EFFECT.Size);
    assertEquals([size.from.value1, size.from.value2], [1536, 914.4], "from the maximized size");
    assertEquals(faded(animations), 0, "no fade: the Maximize effect's was cut short");
});

Deno.test("a quick second press while Plasma's Maximize effect runs is animated", () => {
    const { fx, animations } = load({}, ["maximize"]);
    const a = makeWindow("A", MAXIMIZED);
    maximizedThenTiled(fx, a);
    retile(fx, a, BOTTOM_HALF, { x: 0, y: 0, width: 768, height: 914.4 });   // Meta+Left straight after
    assertEquals(animations.length, 1);
    const size = animations[0].animations.find((x) => x.type === EFFECT.Size);
    assertEquals([size.from.value1, size.from.value2], [1536, 456.79999999999995], "from the half it had reached");
    assertEquals(faded(animations), 0);
});

Deno.test("a quick move at the same size while Plasma's Maximize effect runs is animated", () => {
    // Maximized, Meta+Left, then Meta+Right straight away: the Maximize
    // effect is still shrinking the window, and does not follow the move.
    const { fx, animations } = load({}, ["maximize"]);
    const a = makeWindow("A", MAXIMIZED);
    fx.manage(a);
    a.windowMaximizedStateAboutToChange.emit(a);
    a.windowMaximizedStateChanged.emit(a);
    const left = { x: 0, y: 0, width: 768, height: 914.4 };
    retile(fx, a, MAXIMIZED, left);
    assertEquals(animations.length, 0, "the restore is the Maximize effect's");
    retile(fx, a, left, { x: 768, y: 0, width: 768, height: 914.4 });
    assertEquals(animations.length, 1, "the move is ours");
    assertEquals(types(animations[0]), [EFFECT.Translation]);
});

Deno.test("a move before the maximize itself is left to Plasma's Maximize effect", () => {
    const { fx, animations } = load({}, ["maximize"]);
    const a = makeWindow("A", LEFT);
    fx.manage(a);
    a.windowMaximizedStateAboutToChange.emit(a);
    retile(fx, a, LEFT, RIGHT);
    assertEquals(animations.length, 0);
});

Deno.test("once Plasma's Maximize effect has finished, the next re-tile is ours again", () => {
    const { fx, animations } = load({}, ["maximize"]);
    const a = makeWindow("A", MAXIMIZED);
    maximizedThenTiled(fx, a);
    a.hkMaximize.until = Date.now() - 1;            // its animation is over
    retile(fx, a, BOTTOM_HALF, { x: 0, y: 0, width: 768, height: 914.4 });
    assertEquals(animations.length, 1);
});

Deno.test("with Plasma's Maximize effect off, a maximized window tiling animates", () => {
    // Maximized, then Meta+Down: the window leaves the maximized state.
    const { fx, animations } = load();
    const a = makeWindow("A", LEFT);
    fx.manage(a);
    a.windowMaximizedStateAboutToChange.emit(a);
    retile(fx, a, { x: 0, y: 0, width: 1536, height: 914.4 }, { x: 0, y: 457, width: 1536, height: 456.79999999999995 });
    assertEquals(animations.length, 1);
});

Deno.test("with Plasma's Maximize effect off, a window partly off screen animates to maximized", () => {
    const { fx, animations } = load();
    const a = makeWindow("A", LEFT);
    fx.manage(a);
    a.windowMaximizedStateAboutToChange.emit(a);
    retile(fx, a, { x: -400, y: 300, width: 900, height: 600 }, { x: 0, y: 0, width: 1536, height: 914.4 });
    assertEquals(animations.length, 1);
    assertEquals(types(animations[0]).includes(EFFECT.Translation), true);
});

Deno.test("fullscreen transitions remain KWin's responsibility", () => {
    const { fx, animations } = load();
    const a = makeWindow("A", LEFT);
    fx.manage(a);
    a.windowFullScreenChanged.emit(a);
    retile(fx, a, LEFT, MAXIMIZED);
    assertEquals(animations.length, 0);
});

const metaShift = 0x12000000;

Deno.test("keyboard repeats seek both tracks and reverse from the displayed width", () => withClock((advance) => {
    const { fx, effects, animations, seeks } = load({}, [], 0.5);
    effects.mouseChanged.emit(null, null, 0, 0, metaShift);
    const w = makeWindow("A", LEFT);
    const nudge = (width) => retile(fx, w, w.geometry, { ...LEFT, width });
    nudge(540);
    advance(40);
    nudge(580);
    const [first, repeat] = animations;
    assertEquals(first.animations[0].curve, CURVES.OutCubic);
    assertEquals(repeat.animations.map((a) => [a.curve, a.frozenTime]), [[CURVES.InOutQuad, 11], [CURVES.InOutQuad, 11]]);
    assertEquals(repeat.duration, 71);
    assertEquals(seeks, [[2, -1]]);
    assertEquals(Math.abs(fx.visualRect(w).width - 531.36) < 1e-8, true);
    advance(40);
    const width = fx.visualRect(w).width;
    nudge(540);
    assertEquals(animations[2].animations[0].curve, CURVES.OutCubic);
    assertEquals(fx.visualRect(w).width, width);
    advance(20);
    assertEquals(fx.visualRect(w).width < width, true);
    nudge(500);
    assertEquals(animations[3].animations[0].curve, CURVES.InOutQuad);
}));

Deno.test("vertical repeats follow Plasma speed and leave the shared gap fixed", () => withClock((advance) => {
    for (const speed of [0, 0.5, 1, 2]) {
        const { fx, effects, animations } = load({}, [], speed);
        effects.mouseChanged.emit(null, null, 0, 0, metaShift);
        const top = makeWindow("A", TOP);
        const bottom = makeWindow("B", { ...TOP, y: 460 });
        for (const delta of [30, 60, 90]) {
            retile(fx, top, top.geometry, { ...TOP, height: 450 + delta });
            retile(fx, bottom, bottom.geometry, { ...TOP, y: 460 + delta, height: 450 - delta });
            if (!speed) continue;
            if (delta > 30) {
                for (const spec of animations.slice(-2)) {
                    assertEquals(spec.duration - spec.animations[0].frozenTime, 120 * speed);
                }
            }
            for (let i = 0; i < 8; ++i) {
                const gap = fx.visualRect(bottom).y - fx.visualRect(top).height;
                assertEquals(Math.abs(gap - 10) < 1e-8, true);
                advance(10 * speed);
            }
        }
        assertEquals(animations.length, speed ? 6 : 0);
    }
}));

Deno.test("other inputs and unrelated geometry changes keep OutCubic", () => withClock((advance) => {
    for (const [buttons, mods, x, width] of [
        [0, 0, 0, 580], [1, metaShift, 0, 580], [0, metaShift, -40, 580],
        [0, metaShift, 0, 630], [0, metaShift, 500, 540],
    ]) {
        const { fx, effects, animations, seeks } = load();
        const w = makeWindow("A", LEFT);
        effects.mouseChanged.emit(null, null, 0, 0, metaShift);
        retile(fx, w, LEFT, { ...LEFT, width: 540 });
        advance(40);
        effects.mouseChanged.emit(null, null, buttons, 0, mods);
        retile(fx, w, w.geometry, { ...LEFT, x, width });
        assertEquals(animations[1].animations[0].curve, CURVES.OutCubic);
        assertEquals(seeks, []);
    }
}));

// ---- coordinated window open and close --------------------------------------

const FULL = { x: 0, y: 0, width: 1000, height: 900 };
const SPAWN = { x: 200, y: 150, width: 600, height: 400 };
const OTHER_EFFECT = {};

function openSpecs(list) {
    return list.filter((s) => types(s).includes(EFFECT.Scale));
}

Deno.test("opening a tiled window grabs the open role and overlaps with the shrinking neighbour", () => withClock(() => {
    const { fx, effects, animations } = load({}, [], 0.5, { multiTrack: true });
    const a = makeWindow("A", FULL);
    fx.manage(a);
    const b = makeWindow("B", SPAWN);
    effects.windowAdded.emit(b);
    retile(fx, a, FULL, LEFT);
    retile(fx, b, SPAWN, RIGHT);

    assertEquals(animations.length, 2, "initial spawn move on B does not start a slide/cross-fade");
    const [openB, shrinkA] = animations;
    assertEquals(openB.window, b);
    assertEquals(openB.keepAlive, false);
    assertEquals(openB.duration, 100);
    assertEquals(openB.animations, [
        { type: EFFECT.Scale, from: 0.6, to: 1, curve: CURVES.OutCubic },
        { type: EFFECT.Opacity, from: 0, to: 1, curve: CURVES.Linear },
    ]);
    assertEquals(shrinkA.window, a);
    assertEquals(shrinkA.duration, 100);
    assertEquals(b.data.has(EFFECT.WindowAddedGrabRole), true);
    assertEquals(b.data.get(EFFECT.WindowForceBlurRole), true);
    assertEquals(b.data.get(EFFECT.WindowForceBackgroundContrastRole), true);
}));

Deno.test("delayed initial tiling restarts the open animation in sync with the neighbour", () => withClock((advance) => {
    const { fx, effects, animations, cancelled } = load({}, [], 1, { multiTrack: true });
    const a = makeWindow("A", FULL);
    fx.manage(a);
    const b = makeWindow("B", SPAWN);
    effects.windowAdded.emit(b);
    advance(20);
    retile(fx, a, FULL, LEFT);
    retile(fx, b, SPAWN, RIGHT);

    assertEquals(cancelled, [[1, 2]]);
    assertEquals(openSpecs(animations).length, 2);
    assertEquals(b.hkLifecycle.start, 1020);
    assertEquals(a.hkVisual.start, 1020);
    assertEquals(b.data.has(EFFECT.WindowAddedGrabRole), true);
    // A subsequent move after initial placement animates normally without cancelling open.
    advance(30);
    retile(fx, b, RIGHT, LEFT);
    assertEquals(types(animations[animations.length - 1]), [EFFECT.Translation]);
    assertEquals(b.hkLifecycle.kind, "open");
}));

Deno.test("closing a tiled window cancels geometry moves and shrinks while the neighbour expands", () => withClock(() => {
    const { fx, effects, animations, cancelled } = load({}, [], 0.5, { multiTrack: true });
    const a = makeWindow("A", LEFT);
    const b = makeWindow("B", RIGHT);
    fx.manage(a);
    fx.manage(b);
    retile(fx, b, RIGHT, { x: 520, y: 0, width: 480, height: 900 });
    b.deleted = true;
    effects.windowClosed.emit(b);
    retile(fx, a, LEFT, FULL);

    assertEquals(cancelled.length, 1, "pending move on B is cancelled");
    const closeB = animations[1];
    assertEquals(closeB.window, b);
    assertEquals(closeB.keepAlive, true);
    assertEquals(closeB.duration, 100);
    assertEquals(closeB.animations, [
        { type: EFFECT.Scale, from: 1, to: 0.6, curve: CURVES.OutCubic },
        { type: EFFECT.Opacity, from: 1, to: 0, curve: CURVES.OutCubic },
    ]);
    assertEquals(b.data.has(EFFECT.WindowClosedGrabRole), true);
    assertEquals(animations[2].window, a);
}));

Deno.test("closing a window mid-open continues from its current scale and opacity", () => withClock((advance) => {
    const { fx, effects, animations, cancelled } = load({}, [], 1, { multiTrack: true });
    const b = makeWindow("B", RIGHT);
    effects.windowAdded.emit(b);
    advance(100); // t = 0.5: OutCubic = 0.875, Linear = 0.5
    b.deleted = true;
    effects.windowClosed.emit(b);

    assertEquals(cancelled, [[1, 2]]);
    const closeB = animations[1];
    assertEquals(closeB.animations[0].from, 0.95);
    assertEquals(closeB.animations[1].from, 0.5);
    assertEquals(closeB.animations[0].to, 0.6);
    assertEquals(closeB.animations[1].to, 0);
    assertEquals(b.data.has(EFFECT.WindowAddedGrabRole), false);
    assertEquals(b.data.has(EFFECT.WindowClosedGrabRole), true);
}));

Deno.test("closing an opening window on the same tick skips an invisible close animation", () => withClock(() => {
    const { fx, effects, animations, cancelled } = load({}, [], 1, { multiTrack: true });
    const b = makeWindow("B", RIGHT);
    effects.windowAdded.emit(b);
    b.deleted = true;
    effects.windowClosed.emit(b);

    assertEquals(cancelled, [[1, 2]]);
    assertEquals(animations.length, 1);
    assertEquals(b.data.has(EFFECT.WindowAddedGrabRole), false);
    assertEquals(b.data.has(EFFECT.WindowClosedGrabRole), false);
}));

Deno.test("third window opening and closing uses unanchored Scale centered on its own tile", () => withClock(() => {
    const { fx, effects, animations } = load({}, [], 1, { multiTrack: true });
    const a = makeWindow("A", LEFT);
    const b = makeWindow("B", RIGHT);
    fx.manage(a);
    fx.manage(b);
    const topRight = { x: 500, y: 0, width: 500, height: 450 };
    const bottomRight = { x: 500, y: 450, width: 500, height: 450 };
    const c = makeWindow("C", SPAWN);
    effects.windowAdded.emit(c);
    retile(fx, b, RIGHT, topRight);
    retile(fx, c, SPAWN, bottomRight);
    const openScale = animations[0].animations[0];
    assertEquals(openScale.sourceAnchor, undefined);
    assertEquals(openScale.targetAnchor, undefined);
    assertEquals(animations.map((s) => s.window.caption), ["C", "B"]);
}));

Deno.test("lifecycle animation cleans up forced roles and grab only after all tracks finish", () => withClock((advance) => {
    const { fx, effect, effects } = load({}, [], 1, { multiTrack: true });
    const b = makeWindow("B", RIGHT);
    effects.windowAdded.emit(b);
    const [scaleId, opacityId] = b.hkLifecycle.remaining.slice();
    effect.animationEnded.emit(b, scaleId);
    assertEquals(b.data.get(EFFECT.WindowForceBlurRole), true);
    assertEquals(b.data.has(EFFECT.WindowAddedGrabRole), true);
    effect.animationEnded.emit(b, opacityId);
    assertEquals(b.hkLifecycle, undefined);
    assertEquals(b.data.has(EFFECT.WindowForceBlurRole), false);
    assertEquals(b.data.has(EFFECT.WindowForceBackgroundContrastRole), false);
    assertEquals(b.data.has(EFFECT.WindowAddedGrabRole), false);

    // Late id=0 before deadline does not clear a replacement close animation.
    b.deleted = true;
    effects.windowClosed.emit(b);
    advance(50);
    effect.animationEnded.emit(b, 0);
    assertEquals(b.hkLifecycle.kind, "close");
    advance(160);
    effect.animationEnded.emit(b, 0);
    assertEquals(b.hkLifecycle, undefined);
    assertEquals(b.data.has(EFFECT.WindowClosedGrabRole), false);
}));

Deno.test("external grab cancels our open or close animation without ungrabbing the other effect", () => withClock(() => {
    const { fx, effects, cancelled } = load({}, [], 1, { multiTrack: true });
    const b = makeWindow("B", RIGHT);
    effects.windowAdded.emit(b);
    b.setData(EFFECT.WindowAddedGrabRole, OTHER_EFFECT);
    effects.windowDataChanged.emit(b, EFFECT.WindowAddedGrabRole);
    assertEquals(cancelled, [[1, 2]]);
    assertEquals(b.hkLifecycle, undefined);
    assertEquals(b.data.get(EFFECT.WindowAddedGrabRole), OTHER_EFFECT);
    assertEquals(b.data.has(EFFECT.WindowForceBlurRole), false);

    // Already grabbed before close: do not animate or overwrite owner.
    const c = makeWindow("C", LEFT);
    c.setData(EFFECT.WindowClosedGrabRole, OTHER_EFFECT);
    c.deleted = true;
    effects.windowClosed.emit(c);
    assertEquals(c.hkLifecycle, undefined);
    assertEquals(c.data.get(EFFECT.WindowClosedGrabRole), OTHER_EFFECT);
}));

Deno.test("open/close respects non-app windows, skipsCloseAnimation, fullscreen effects, and Instant speed", () => withClock(() => {
    const { fx, effects, animations } = load({}, [], 1, { multiTrack: true });
    const skipped = [
        makeWindow("popup", SPAWN, { popupWindow: true }),
        makeWindow("dock", SPAWN, { dock: true, normalWindow: false, hasDecoration: false }),
        makeWindow("osd", SPAWN, { onScreenDisplay: true }),
        makeWindow("splash", SPAWN, { splash: true }),
        makeWindow("unmanaged", SPAWN, { managed: false }),
        makeWindow("plasma", SPAWN, { windowClass: "plasmashell org.kde.plasmashell", hasDecoration: false }),
        makeWindow("logout", SPAWN, { windowClass: "ksmserver-logout-greeter ksmserver-logout-greeter" }),
        makeWindow("region", SPAWN, { windowClass: "spectacle org.kde.spectacle", tag: "region-editor" }),
        makeWindow("hidden", SPAWN, { visible: false }),
    ];
    for (const w of skipped) effects.windowAdded.emit(w);
    const noClose = makeWindow("noClose", SPAWN, { skipsCloseAnimation: true, deleted: true });
    effects.windowClosed.emit(noClose);
    effects.hasActiveFullScreenEffect = true;
    effects.windowAdded.emit(makeWindow("fs", SPAWN));
    assertEquals(animations.length, 0);

    const instant = load({}, [], 0, { multiTrack: true });
    const w = makeWindow("instant", SPAWN);
    instant.effects.windowAdded.emit(w);
    assertEquals(instant.animations.length, 0);
    assertEquals(w.data.has(EFFECT.WindowAddedGrabRole), false);
}));

Deno.test("existing windows in stackingOrder do not play open animations on load", () => {
    const existing = makeWindow("A", FULL);
    const effects = {
        mouseChanged: signal(), windowAdded: signal(), windowClosed: signal(),
        windowDataChanged: signal(), stackingOrder: [existing],
        hasActiveFullScreenEffect: false,
        isEffectLoaded: () => false,
    };
    const recorded = [];
    new Function(
        "effect", "effects", "animate", "cancel", "freezeInTime", "animationTime", "print", "Effect", "QEasingCurve",
        src.replace('"use strict";', "").replace(/new AnimatedTiling\(\);\s*$/, "") + "\nreturn new AnimatedTiling();",
    )(
        { readConfig: (_, d) => d, configChanged: signal(), animationEnded: signal(), grab: () => true, ungrab: () => true, isGrabbed: () => false },
        effects, (s) => { recorded.push(s); return [1, 2]; }, () => {}, () => true, (ms) => ms, () => {}, EFFECT, CURVES,
    );
    assertEquals(recorded.length, 0);
});

Deno.test("disabling open or close skips animating and grabbing without blocking the other", () => withClock(() => {
    const { effects, animations } = load({ OpenStyle: 2, CloseStyle: 0 }, [], 1, { multiTrack: true });
    const w = makeWindow("A", RIGHT);
    effects.windowAdded.emit(w);
    assertEquals(animations.length, 0);
    assertEquals(w.data.has(EFFECT.WindowAddedGrabRole), false);

    w.deleted = true;
    effects.windowClosed.emit(w);
    assertEquals(animations.length, 1);
    assertEquals(w.data.has(EFFECT.WindowClosedGrabRole), true);

    const closeOff = load({ OpenStyle: 0, CloseStyle: 2 }, [], 1, { multiTrack: true });
    const b = makeWindow("B", RIGHT);
    closeOff.effects.windowAdded.emit(b);
    assertEquals(closeOff.animations.length, 1);
    b.deleted = true;
    closeOff.effects.windowClosed.emit(b);
    assertEquals(closeOff.animations.length, 1);
    assertEquals(b.data.has(EFFECT.WindowAddedGrabRole), false);
    assertEquals(b.data.has(EFFECT.WindowClosedGrabRole), false);
}));

Deno.test("config changes take effect live without restarting", () => withClock((advance) => {
    const config = { OpenStyle: 0, CloseStyle: 0, PreserveVelocity: false };
    const { fx, effect, effects, animations, seeks } = load(config, [], 1, { multiTrack: true });
    effects.mouseChanged.emit(null, null, 0, 0, metaShift);
    const w = makeWindow("A", LEFT);
    retile(fx, w, LEFT, { ...LEFT, width: 540 });
    advance(40);
    retile(fx, w, w.geometry, { ...LEFT, width: 580 });
    assertEquals(animations[1].animations[0].curve, CURVES.OutCubic);
    assertEquals(seeks, []);

    config.PreserveVelocity = true;
    config.OpenStyle = 2;
    effect.configChanged.emit();
    const b = makeWindow("B", RIGHT);
    effects.windowAdded.emit(b);
    assertEquals(animations.length, 2);
    advance(250);
    retile(fx, w, w.geometry, { ...LEFT, width: 620 });
    assertEquals(animations[2].animations[0].curve, CURVES.OutCubic);
    advance(40);
    retile(fx, w, w.geometry, { ...LEFT, width: 660 });
    assertEquals(animations[3].animations[0].curve, CURVES.InOutQuad);
    assertEquals(seeks.length, 1);
}));

// ---- edge reveal ------------------------------------------------------------

Deno.test("edge reveal opening tracks the shrinking neighbour edge in both orderings", () => withClock((advance) => {
    // Ordering 1: new window placed before neighbour shrinks.
    const one = load({ OpenStyle: 1, CloseStyle: 1 }, [], 1, { multiTrack: true });
    const a = makeWindow("A", FULL);
    one.fx.manage(a);
    const b = makeWindow("B", SPAWN);
    one.effects.windowAdded.emit(b);
    advance(15);
    retile(one.fx, b, SPAWN, RIGHT);
    retile(one.fx, a, FULL, LEFT);
    const openB = one.animations[one.animations.length - 2];
    assertEquals(openB.window, b);
    assertEquals(openB.animations, [
        { type: EFFECT.Clip, from: { value1: 0, value2: 1 }, to: { value1: 1, value2: 1 }, sourceAnchor: EFFECT.Right, targetAnchor: EFFECT.Right, curve: CURVES.OutCubic },
        { type: EFFECT.Opacity, from: 0, to: 1, curve: CURVES.Linear },
    ]);
    assertEquals(b.hkLifecycle.start, a.hkVisual.start);

    // Ordering 2: 3-window dwindle where neighbour shrinks upward BEFORE new window lands.
    const two = load({ OpenStyle: 1, CloseStyle: 1 }, [], 1, { multiTrack: true });
    const rightHalf = { x: 500, y: 0, width: 500, height: 900 };
    const topRight = { x: 500, y: 0, width: 500, height: 450 };
    const bottomRight = { x: 500, y: 450, width: 500, height: 450 };
    const r = makeWindow("R", rightHalf);
    two.fx.manage(r);
    const c = makeWindow("C", SPAWN);
    two.effects.windowAdded.emit(c);
    advance(10);
    retile(two.fx, r, rightHalf, topRight);
    retile(two.fx, c, SPAWN, bottomRight);
    const openC = two.animations[two.animations.length - 2];
    assertEquals(openC.window, c);
    assertEquals(openC.animations[0], {
        type: EFFECT.Clip, from: { value1: 1, value2: 0 }, to: { value1: 1, value2: 1 },
        sourceAnchor: EFFECT.Bottom, targetAnchor: EFFECT.Bottom, curve: CURVES.OutCubic,
    });
    assertEquals(c.hkLifecycle.start, r.hkVisual.start);
}));

Deno.test("edge reveal closing aligns with the expanding neighbour edge", () => withClock((advance) => {
    const { fx, effects, animations, cancelled } = load({ OpenStyle: 1, CloseStyle: 1 }, [], 1, { multiTrack: true });
    const topRight = { x: 500, y: 0, width: 500, height: 450 };
    const bottomRight = { x: 500, y: 450, width: 500, height: 450 };
    const r = makeWindow("R", topRight);
    const c = makeWindow("C", bottomRight);
    fx.manage(r);
    fx.manage(c);
    c.deleted = true;
    effects.windowClosed.emit(c);
    assertEquals(animations[0].animations[0].sourceAnchor, EFFECT.Right, "initial screen-edge guess");
    advance(10);
    retile(fx, r, topRight, { x: 500, y: 0, width: 500, height: 900 });
    assertEquals(cancelled, [1], "only the clip track is cancelled so the opacity track retains deletedRef");
    const synced = animations[1];
    assertEquals(synced.window, c);
    assertEquals(synced.keepAlive, false);
    assertEquals(synced.duration, 190);
    assertEquals(synced.animations.length, 1);
    assertEquals(synced.animations[0].sourceAnchor, EFFECT.Bottom);
    assertEquals(synced.animations[0].to, { value1: 1, value2: 0 });
    assertEquals(synced.animations[0].from.value2 < 1, true, "continues from current clip ratio");
    assertEquals(c.hkLifecycle.handle, [3, 2]);
    assertEquals(c.hkLifecycle.remaining, [3, 2]);
    assertEquals(animations[2].window, r);
}));

Deno.test("mixed edge reveal and centre styles reverse cleanly mid-open", () => withClock((advance) => {
    // Edge Reveal open -> Centre Shrink close.
    const a = load({ OpenStyle: 1, CloseStyle: 0 }, [], 1, { multiTrack: true });
    const w1 = makeWindow("W1", RIGHT);
    a.effects.windowAdded.emit(w1);
    advance(100);
    w1.deleted = true;
    a.effects.windowClosed.emit(w1);
    assertEquals(a.animations[1].animations[0], { type: EFFECT.Scale, from: 1, to: 0.6, curve: CURVES.OutCubic });
    assertEquals(a.animations[1].animations[1], { type: EFFECT.Opacity, from: 0.5, to: 0, curve: CURVES.OutCubic });

    // Edge Reveal open -> Edge Reveal close preserves anchor and clip progress.
    const b = load({ OpenStyle: 1, CloseStyle: 1 }, [], 1, { multiTrack: true });
    const w2 = makeWindow("W2", LEFT);
    b.effects.windowAdded.emit(w2);
    advance(100);
    w2.deleted = true;
    b.effects.windowClosed.emit(w2);
    assertEquals(b.animations[1].animations[0], {
        type: EFFECT.Clip, from: { value1: 0.875, value2: 1 }, to: { value1: 0, value2: 1 },
        sourceAnchor: EFFECT.Left, targetAnchor: EFFECT.Left, curve: CURVES.OutCubic,
    });
    assertEquals(b.animations[1].animations[1], { type: EFFECT.Opacity, from: 0.5, to: 0, curve: CURVES.OutCubic });
    assertEquals(b.fx.activeReveals.has(w2), true);
    b.effect.animationEnded.emit(w2, 0);
    advance(250);
    b.effect.animationEnded.emit(w2, 0);
    assertEquals(b.fx.activeReveals.size, 0);
}));

Deno.test("configured Duration scales open, close, slide, and repeat durations with Plasma speed", () => {
    const config = { Duration: 300 };
    const { fx, effect, effects, animations } = load(config, [], 0.5, { multiTrack: true });
    assertEquals(fx.duration, 150);
    assertEquals(fx.slideDuration, 135);
    assertEquals(fx.repeatDuration, 90);
    effects.windowAdded.emit(makeWindow("A", RIGHT));
    assertEquals(animations[0].duration, 150);

    config.Duration = 200;
    effect.configChanged.emit();
    assertEquals(fx.duration, 100);
    assertEquals(fx.slideDuration, 90);
    assertEquals(fx.repeatDuration, 60);
});

Deno.test("krunner and desktop UI windows are excluded from open, close, and resize animations", () => withClock(() => {
    const { fx, effects, animations } = load({}, [], 1, { multiTrack: true });
    const excluded = [
        makeWindow("krunner", SPAWN, { windowClass: "krunner krunner" }),
        makeWindow("notif", SPAWN, { notification: true }),
        makeWindow("critNotif", SPAWN, { criticalNotification: true }),
        makeWindow("menu", SPAWN, { menu: true }),
        makeWindow("ddMenu", SPAWN, { dropdownMenu: true }),
        makeWindow("popMenu", SPAWN, { popupMenu: true }),
        makeWindow("combo", SPAWN, { comboBox: true }),
        makeWindow("tooltip", SPAWN, { tooltip: true }),
        makeWindow("dnd", SPAWN, { dndIcon: true }),
        makeWindow("special", SPAWN, { specialWindow: true }),
        makeWindow("applet", SPAWN, { appletPopup: true }),
        makeWindow("plasmaNotif", SPAWN, { windowClass: "plasmashell org.kde.plasmashell", hasDecoration: false }),
        makeWindow("plasmaDecoratedNotif", SPAWN, { windowClass: "plasmashell org.kde.plasmashell", hasDecoration: true, notification: true }),
    ];
    for (const w of excluded) {
        effects.windowAdded.emit(w);
        retile(fx, w, SPAWN, RIGHT);
        w.deleted = true;
        effects.windowClosed.emit(w);
    }
    assertEquals(animations.length, 0);

    // Ordinary floating dialogs and decorated plasmashell settings dialogs still animate.
    const appDialog = makeWindow("settings", SPAWN, { windowClass: "plasmashell org.kde.plasmashell", hasDecoration: true, normalWindow: false, dialog: true });
    effects.windowAdded.emit(appDialog);
    assertEquals(animations.length, 1);
}));
