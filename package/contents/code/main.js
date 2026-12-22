/*
    Animated Tiling: windows slide and stretch to their new place instead of
    jumping there. Only the rendered window is animated, so apps never see
    the in-between sizes.

    SPDX-License-Identifier: GPL-3.0-or-later
*/

"use strict";

// Plasma's standard curve, also as a function (to work out where a window is
// part way through an animation).
const CURVE = QEasingCurve.OutCubic;
const ease = (t) => 1 - (1 - t) ** 3;

const inOutQuad = (t) => t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2;

const STYLE_CENTRE = 0;
const STYLE_EDGE_REVEAL = 1;
const STYLE_DISABLED = 2;

const DEFAULT_DURATION = 200;
const OPEN_CLOSE_SCALE = 0.6;
// Lets a tiling manager's initial placement land before geometry moves animate.
const OPEN_SETTLE_MS = 100;
const EXCLUDED_WINDOWS = {
    "krunner krunner": [],
    "ksmserver ksmserver": [],
    "ksmserver-logout-greeter ksmserver-logout-greeter": [],
    "ksplashqml ksplashqml": [],
    "spectacle org.kde.spectacle": ["region-editor"],
};

const pair = (value1, value2) => ({ value1, value2 });

const isHorizAnchor = (anchor) => anchor === Effect.Left || anchor === Effect.Right;
const clipPair = (horiz, amount) => (horiz ? pair(amount, 1) : pair(1, amount));
const revealClip = (anchor, fromAmount, toAmount) => ({
    type: Effect.Clip,
    from: clipPair(isHorizAnchor(anchor), fromAmount),
    to: clipPair(isHorizAnchor(anchor), toAmount),
    sourceAnchor: anchor,
    targetAnchor: anchor,
    curve: CURVE,
});
const rectsOverlap = (a, b) =>
    Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
    Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);
const edgeStrip = (from, to, edge) => (edge.axis === "x"
    ? { x: Math.min(edge.from, edge.to), y: Math.min(from.y, to.y), width: Math.abs(edge.to - edge.from), height: Math.max(from.height, to.height) }
    : { x: Math.min(from.x, to.x), y: Math.min(edge.from, edge.to), width: Math.max(from.width, to.width), height: Math.abs(edge.to - edge.from) });
const edgeAnchor = (edge) => (edge.axis === "x"
    ? (edge.end ? Effect.Right : Effect.Left)
    : (edge.end ? Effect.Bottom : Effect.Top));

const rect = (r) => ({ x: r.x, y: r.y, width: r.width, height: r.height });
// With fractional scaling KWin's geometry is in fractions of a pixel, and
// its rounding varies: anything within a pixel counts as the same.
const near = (a, b) => Math.abs(a - b) < 1;
const sameRect = (a, b) => near(a.x, b.x) && near(a.y, b.y) && near(a.width, b.width) && near(a.height, b.height);
const sameSize = (a, b) => a.width === b.width && a.height === b.height;

class AnimatedTiling {
    constructor() {
        // KWin sends modifier changes through mouseChanged, even with a stationary pointer.
        effects.mouseChanged.connect((pos, oldPos, buttons, oldButtons, modifiers) => {
            this.resizeKeys = !buttons && modifiers === 0x12000000; // Qt Meta + Shift
        });
        this.userResizing = null;
        this.userResizeEnded = 0;
        this.panelUntil = 0;
        this.fadeBatchStarted = 0;
        this.fadesInBatch = 0;
        this.activeReveals = new Set();
        this.recentShrink = null;
        effects.windowClosed.connect((window) => this.onWindowClosed(window));
        effects.windowAdded.connect((window) => this.onWindowAdded(window));
        effects.windowDataChanged.connect((window, role) => this.onWindowDataChanged(window, role));
        effect.configChanged.connect(() => this.loadConfig());
        effect.animationEnded.connect((window, id) => {
            if (window.hkAnimation) {
                // KWin can report 0 for each part of a group. Only accept that
                // signal after the current animation's deadline in case it is stale.
                const groupEnded = id === 0 && Date.now() >= window.hkVisual.end;
                if (groupEnded || id === window.hkAnimation) delete window.hkAnimation;
            }
            this.onLifecycleEnded(window, id);
        });
        effects.stackingOrder.forEach((window) => this.manage(window));
        this.loadConfig();
    }

    loadConfig() {
        // Durations follow Plasma's global animation speed; "Instant" is 0.
        const base = effect.readConfig("Duration", DEFAULT_DURATION);
        this.duration = animationTime(base);
        this.slideDuration = animationTime(Math.round(base * 0.9));
        this.repeatDuration = animationTime(Math.round(base * 0.6));
        this.openStyle = effect.readConfig("OpenStyle", STYLE_CENTRE);
        this.closeStyle = effect.readConfig("CloseStyle", STYLE_CENTRE);
        this.preserveVelocity = effect.readConfig("PreserveVelocity", true);
    }

    manage(window) {
        if (window.dock) this.notePanel();
        window.windowFrameGeometryChanged.connect((w, from) => this.onFrameGeometryChanged(w, from));
        window.windowMaximizedStateAboutToChange.connect(() => this.maximizeAboutToChange(window));
        window.windowMaximizedStateChanged.connect(() => this.maximizeChanged(window));
        // Fullscreen is left to KWin.
        window.windowFullScreenChanged.connect(() => { window.hkSuspendUntil = Date.now() + 500; });
        window.windowStartUserMovedResized.connect(() => { if (window.resize) this.userResizing = window; });
        window.windowFinishUserMovedResized.connect(() => {
            if (this.userResizing !== window) return;
            this.userResizing = null;
            this.userResizeEnded = Date.now();
        });
    }

    // After a panel changes, the work area and the tiles follow it shortly.
    notePanel() {
        this.panelUntil = Date.now() + 1200;
    }

    // ---- maximizing ------------------------------------------------------
    //
    // Plasma's Maximize effect animates maximizing and restoring while it is
    // on, so those are left to it. But it does not follow a move made while
    // it runs, and it gives up if the size changes again (comparing exactly,
    // so the rounding KWin sends under fractional scaling counts). This fills
    // in those cases.

    maximizeAboutToChange(window) {
        if (!window.visible || !effects.isEffectLoaded("maximize")) return;
        window.hkMaximize = { from: rect(window.geometry), started: false, until: Date.now() + 1000 };
    }

    maximizeChanged(window) {
        const m = window.hkMaximize;
        if (!m) return;
        m.started = true;
        m.until = Date.now() + animationTime(250);       // its duration
    }

    // "skip" if the Maximize effect has this change (or it was taken over),
    // "no fade" for a change animated here that cuts its fade short.
    maximizeRole(window, changedFrom) {
        const m = window.hkMaximize;
        if (!m) return "";
        if (Date.now() > m.until) {
            delete window.hkMaximize;
            return "";
        }
        const g = window.geometry;
        if (sameSize(g, changedFrom)) return m.resized ? "no fade" : "skip";   // a move: not followed
        if (sameSize(m.from, changedFrom)) {
            m.resized = true;                                                // the maximize itself
            return "skip";
        }
        if (!m.started) return "skip";
        delete window.hkMaximize;                                            // it gave up
        if (!sameRect(changedFrom, g)) return "no fade";
        // Only rounding: carry on from where the maximize started.
        this.run(window, this.duration, this.moveAndResize(m.from, g), m.from, g);
        return "skip";
    }

    // ---- animations ------------------------------------------------------

    isDesktopUi(window) {
        if ((window.windowClass === "plasmashell plasmashell" ||
             window.windowClass === "plasmashell org.kde.plasmashell") &&
            !window.hasDecoration) {
            return true;
        }
        const blockedTags = EXCLUDED_WINDOWS[window.windowClass];
        if (blockedTags && (blockedTags.length === 0 || blockedTags.includes(window.tag))) {
            return true;
        }
        return !!(
            window.popupWindow || window.menu || window.dropdownMenu ||
            window.popupMenu || window.comboBox || window.tooltip ||
            window.notification || window.criticalNotification ||
            window.onScreenDisplay || window.appletPopup || window.dndIcon ||
            window.dock || window.desktopWindow || window.splash ||
            window.toolbar || window.lockScreen || window.outline ||
            window.specialWindow
        );
    }

    shouldAnimate(window) {
        return window.visible && !window.minimized && !window.deleted &&
            !window.move && !window.resize &&                                // following the pointer
            !(Date.now() < window.hkSuspendUntil) &&
            window.managed && !this.isDesktopUi(window) &&
            (window.normalWindow || window.dialog || window.utility);
    }

    // ---- opening and closing ---------------------------------------------

    isOpenCloseWindow(window, closing = false) {
        const style = closing ? this.closeStyle : this.openStyle;
        if (this.duration <= 0 || style === STYLE_DISABLED || effects.hasActiveFullScreenEffect) return false;
        if (!window.visible || window.minimized || (closing && window.skipsCloseAnimation)) return false;
        if (!window.managed || this.isDesktopUi(window)) return false;
        return !!(window.hasDecoration || window.normalWindow || window.dialog);
    }

    revealAnchor(window) {
        const screen = window.screen?.geometry || effects.virtualScreenGeometry;
        const g = window.geometry;
        if (!screen || !g) return Effect.Right;
        const horizBias = (g.x - screen.x) - ((screen.x + screen.width) - (g.x + g.width));
        const vertBias = (g.y - screen.y) - ((screen.y + screen.height) - (g.y + g.height));
        if (Math.abs(horizBias) >= Math.abs(vertBias)) {
            return horizBias >= 0 ? Effect.Right : Effect.Left;
        }
        return vertBias >= 0 ? Effect.Bottom : Effect.Top;
    }

    startLifecycle(window, kind, style, fromAmount, fromOpacity, placed = false, anchor = null) {
        const role = kind === "open" ? Effect.WindowAddedGrabRole : Effect.WindowClosedGrabRole;
        if (!effect.grab(window, role)) return false;
        const opening = kind === "open";
        const reveal = style === STYLE_EDGE_REVEAL;
        const toAmount = opening ? 1 : (reveal ? 0 : OPEN_CLOSE_SCALE);
        const toOpacity = opening ? 1 : 0;
        const opacityCurve = opening ? QEasingCurve.Linear : CURVE;
        const chosenAnchor = reveal ? (anchor ?? this.revealAnchor(window)) : null;
        const primary = reveal
            ? revealClip(chosenAnchor, fromAmount, toAmount)
            : { type: Effect.Scale, from: fromAmount, to: toAmount, curve: CURVE };
        window.setData(Effect.WindowForceBlurRole, true);
        window.setData(Effect.WindowForceBackgroundContrastRole, true);
        const handle = animate({
            window,
            duration: this.duration,
            keepAlive: !opening,
            animations: [
                primary,
                { type: Effect.Opacity, from: fromOpacity, to: toOpacity, curve: opacityCurve },
            ],
        });
        const start = Date.now();
        const remaining = Array.isArray(handle) ? handle.slice() : [handle];
        window.hkLifecycle = {
            kind, style, role, anchor: chosenAnchor, anchorSynced: false,
            handle, remaining, start, end: start + this.duration,
            fromAmount, toAmount, fromOpacity, toOpacity, placed,
        };
        if (reveal) this.activeReveals.add(window);
        else this.activeReveals.delete(window);
        return true;
    }

    clearLifecycle(window, cancelAnim = false, ungrab = true) {
        const life = window.hkLifecycle;
        if (!life) return;
        this.activeReveals.delete(window);
        if (cancelAnim) cancel(life.handle);
        delete window.hkLifecycle;
        window.setData(Effect.WindowForceBlurRole, null);
        window.setData(Effect.WindowForceBackgroundContrastRole, null);
        if (ungrab) effect.ungrab(window, life.role);
    }

    lifecycleVisual(window, now = Date.now()) {
        const life = window.hkLifecycle;
        if (!life) return null;
        const t = Math.max(0, Math.min(1, (now - life.start) / (life.end - life.start)));
        const amountP = ease(t);
        const opacityP = life.kind === "open" ? t : ease(t);
        return {
            amount: life.fromAmount + (life.toAmount - life.fromAmount) * amountP,
            opacity: life.fromOpacity + (life.toOpacity - life.fromOpacity) * opacityP,
        };
    }

    syncEdgeReveals(neighbour, changedFrom, to, now) {
        if (this.activeReveals.size === 0) return;
        const settle = Math.min(OPEN_SETTLE_MS, this.duration);
        const grew = this.grownEdge(changedFrom, to);
        const shrunk = grew ? null : this.grownEdge(to, changedFrom);
        const edge = grew || shrunk;
        if (!edge) return;
        const strip = edgeStrip(changedFrom, to, edge);
        const anchor = edgeAnchor(edge);
        if (shrunk) this.recentShrink = { strip, anchor, time: now };
        for (const target of this.activeReveals) {
            const life = target.hkLifecycle;
            if (!life || life.style !== STYLE_EDGE_REVEAL || now - life.start > settle) {
                this.activeReveals.delete(target);
                continue;
            }
            if (target === neighbour || life.anchorSynced) continue;
            if ((life.kind === "open" && !shrunk) || (life.kind === "close" && !grew)) continue;
            if (!rectsOverlap(strip, target.geometry)) continue;
            life.anchorSynced = true;
            if (life.anchor === anchor && (life.kind === "close" || now === life.start)) continue;
            if (life.kind === "close") {
                // Keep the opacity track running so KWin preserves deletedRef on the closed window.
                const [clipId, opacityId] = life.handle;
                const visual = this.lifecycleVisual(target, now);
                const remaining = Math.max(1, life.end - now);
                const newHandle = animate({
                    window: target,
                    duration: remaining,
                    keepAlive: false,
                    animations: [revealClip(anchor, visual.amount, 0)],
                });
                const newClipId = Array.isArray(newHandle) ? newHandle[0] : newHandle;
                cancel(clipId);
                life.anchor = anchor;
                life.handle = [newClipId, opacityId];
                const idx = life.remaining.indexOf(clipId);
                if (idx >= 0) life.remaining[idx] = newClipId;
                continue;
            }
            cancel(life.handle);
            if (!this.startLifecycle(target, life.kind, STYLE_EDGE_REVEAL, 0, 0, life.placed, anchor)) {
                this.clearLifecycle(target, false, false);
            } else {
                target.hkLifecycle.anchorSynced = true;
            }
        }
    }

    onWindowAdded(window) {
        this.manage(window);
        if (!this.isOpenCloseWindow(window, false)) return;
        const fromAmount = this.openStyle === STYLE_EDGE_REVEAL ? 0 : OPEN_CLOSE_SCALE;
        this.startLifecycle(window, "open", this.openStyle, fromAmount, 0, false);
    }

    onWindowClosed(window) {
        if (window.dock) this.notePanel();
        const prev = window.hkLifecycle?.kind === "open" ? window.hkLifecycle : null;
        const opening = prev ? this.lifecycleVisual(window) : null;
        if (window.hkLifecycle) this.clearLifecycle(window, true, true);
        if (!this.isOpenCloseWindow(window, true)) return;
        this.snap(window);
        const style = this.closeStyle;
        const sameStyle = prev && prev.style === style;
        const fromAmount = sameStyle ? opening.amount : 1;
        const fromOpacity = opening ? opening.opacity : 1;
        if (fromOpacity <= 0) return;
        const anchor = sameStyle ? prev.anchor : null;
        this.startLifecycle(window, "close", style, fromAmount, fromOpacity, true, anchor);
    }

    onWindowDataChanged(window, role) {
        const life = window.hkLifecycle;
        if (!life || life.role !== role) return;
        if (effect.isGrabbed(window, role)) this.clearLifecycle(window, true, false);
    }

    onLifecycleEnded(window, id) {
        const life = window.hkLifecycle;
        if (!life) return;
        if (id === 0 && Date.now() >= life.end) return this.clearLifecycle(window, false, true);
        const idx = life.remaining.indexOf(id);
        if (idx < 0) return;
        life.remaining.splice(idx, 1);
        if (life.remaining.length === 0) this.clearLifecycle(window, false, true);
    }

    // Somewhere on the desktop (not parked out of sight by a scrolling layout).
    onScreen(g) {
        const s = effects.virtualScreenGeometry;
        return !s || (g.x < s.x + s.width && s.x < g.x + g.width && g.y < s.y + s.height && s.y < g.y + g.height);
    }

    // A small divider adjustment keeps the outer edges fixed.
    isSplitNudge(o, n) {
        return (near(o.x, n.x) || near(o.x + o.width, n.x + n.width)) &&
            (near(o.y, n.y) || near(o.y + o.height, n.y + n.height)) &&
            Math.abs(n.width - o.width) < 0.4 * Math.max(1, o.width) &&
            Math.abs(n.height - o.height) < 0.4 * Math.max(1, o.height);
    }

    // Cross-fading draws the window offscreen, and a whole layout of those at
    // once can bring a driver down: at most two per batch.
    allowCrossFade() {
        const now = Date.now();
        if (now - this.fadeBatchStarted > 100) {
            this.fadeBatchStarted = now;
            this.fadesInBatch = 0;
        }
        return ++this.fadesInBatch <= 2;
    }

    snap(window) {
        if (window.hkAnimation) cancel(window.hkAnimation);
        delete window.hkAnimation;
    }

    // One animation per window; `from` and `to` are where it is drawn.
    run(window, duration, animations, from, to) {
        this.snap(window);
        window.hkAnimation = animate({ window, duration, animations });
        const start = Date.now();
        window.hkVisual = { from: rect(from), to: rect(to), start, end: start + duration };
    }

    // Whether KWin is still animating the window. Its animations start on the
    // next frame, so they end a little after our clock says; animationEnded
    // tells us when, and the margin covers a KWin that never says.
    animating(window) {
        const v = window.hkVisual;
        return !!window.hkAnimation && !!v && Date.now() < v.end + 250;
    }

    // Where the window is drawn part way through its animation, if it is.
    visualRect(window, now = Date.now()) {
        const v = window.hkVisual;
        if (!window.hkAnimation || !v) return null;
        if (now >= v.end) return null;
        const t = (now - v.start) / (v.end - v.start);
        const p = v.quad ? inOutQuad(t) : ease(t);
        const mix = (k) => v.from[k] + (v.to[k] - v.from[k]) * p;
        return { x: mix("x"), y: mix("y"), width: mix("width"), height: mix("height") };
    }

    // A repeat on the same divider can carry its speed into the next step.
    // First presses and changes of direction start with the usual OutCubic.
    resizeDivider(window, from, to, changedFrom, axis, now) {
        const v = window.hkVisual;
        const step = to[axis] - changedFrom[axis];
        const pos = axis === "width" ? "x" : "y";
        const fixedStart = near(changedFrom[pos], to[pos]);
        const remaining = to[axis] - from[axis];
        // Allow both ends of a keyboard step to round to a different pixel.
        const repeat = window.hkAnimation && now < v.end && v.axis === axis &&
            v.fixedStart === fixedStart && Math.abs(v.step - step) < 2;
        if (!repeat || (v.to[axis] - v.from[axis]) * step <= 0 || remaining * step <= 0) {
            this.run(window, this.duration, this.moveAndResize(from, to), from, to);
        } else {
            const t = (now - v.start) / (v.end - v.start);
            const slope = v.quad ? 4 * Math.min(t, 1 - t) : 3 * (1 - t) ** 2;
            const speed = (v.to[axis] - v.from[axis]) * slope / (v.end - v.start);
            const duration = this.repeatDuration;

            // Seek into InOutQuad to match the incoming slope. Extrapolate
            // the start so the first rendered position stays unchanged.
            const m = Math.max(0, Math.min(2, speed * duration / remaining));
            const offset = Math.round(duration * m / (Math.hypot(m - 2, m) + 2 - m));
            const total = duration + offset;
            const p = inOutQuad(offset / total);
            const start = {};
            for (const k of ["x", "y", "width", "height"]) {
                start[k] = (from[k] - p * to[k]) / (1 - p);
            }
            const animations = this.moveAndResize(start, to);
            for (const a of animations) {
                a.curve = QEasingCurve.InOutQuad;
                a.frozenTime = offset;
            }
            this.run(window, total, animations, start, to);
            // Resume both tracks immediately, before KWin paints the next frame.
            if (!freezeInTime(window.hkAnimation, -1)) {
                return this.run(window, this.duration, this.moveAndResize(from, to), from, to);
            }
            window.hkVisual.start -= offset;
            window.hkVisual.end -= offset;
            window.hkVisual.quad = true;
        }
        window.hkVisual.axis = axis;
        window.hkVisual.step = step;
        window.hkVisual.fixedStart = fixedStart;
    }

    // Centre to centre, as KWin's maximize effect does, to go with the size.
    moveAndResize(from, to) {
        const animations = [{
            type: Effect.Translation,
            from: pair(from.x - to.x + (from.width - to.width) / 2, from.y - to.y + (from.height - to.height) / 2),
            to: pair(0, 0),
            curve: CURVE,
        }];
        if (!sameSize(from, to)) {
            animations.push({ type: Effect.Size, from: pair(from.width, from.height), to: pair(to.width, to.height), curve: CURVE });
        }
        return animations;
    }

    // The one edge that moved outwards, if that is all that changed.
    grownEdge(o, n) {
        if (near(o.y, n.y) && near(o.height, n.height)) {
            if (near(o.x, n.x) && n.width > o.width) return { axis: "x", end: true, from: o.x + o.width, to: n.x + n.width };
            if (near(o.x + o.width, n.x + n.width) && n.x < o.x) return { axis: "x", end: false, from: o.x, to: n.x };
        }
        if (near(o.x, n.x) && near(o.width, n.width)) {
            if (near(o.y, n.y) && n.height > o.height) return { axis: "y", end: true, from: o.y + o.height, to: n.y + n.height };
            if (near(o.y + o.height, n.y + n.height) && n.y < o.y) return { axis: "y", end: false, from: o.y, to: n.y };
        }
        return null;
    }

    // A grown edge slides open: the window is clipped as the edge travels,
    // so its contents are never stretched. When the top or left edge grows,
    // the contents move with it too, as they stay put when the far edge does.
    slide(window, from, edge) {
        const ex = window.expandedGeometry;            // KWin clips a share of this
        const x = edge.axis === "x";
        const start = x ? ex.x : ex.y;
        const size = Math.max(1, x ? ex.width : ex.height);
        const share = (e) => Math.max(0, Math.min(1, edge.end ? (e - start) / size : (start + size - e) / size));
        const clip = (e) => (x ? pair(share(e), 1) : pair(1, share(e)));
        const anchor = x ? (edge.end ? Effect.Left : Effect.Right) : (edge.end ? Effect.Top : Effect.Bottom);
        const animations = [{ type: Effect.Clip, from: clip(edge.from), to: clip(edge.to), sourceAnchor: anchor, targetAnchor: anchor, curve: CURVE }];
        if (!edge.end) {
            const shift = edge.from - edge.to;
            animations.push({ type: Effect.Translation, from: x ? pair(shift, 0) : pair(0, shift), to: pair(0, 0), curve: CURVE });
        }
        this.run(window, this.slideDuration, animations, from, window.geometry);
    }

    onFrameGeometryChanged(window, changedFrom) {
        if (window.dock) return this.notePanel();
        if (this.duration <= 0 || !this.shouldAnimate(window)) return;
        const maximize = this.maximizeRole(window, changedFrom);
        const to = window.geometry;
        if (maximize === "skip" || sameRect(changedFrom, to)) return;      // sub-pixel rounding: carry on
        if (this.userResizing || Date.now() - this.userResizeEnded < 150) return this.snap(window);

        const now = Date.now();
        const life = window.hkLifecycle;
        if (life?.kind === "open" && !life.placed) {
            life.placed = true;
            const settle = Math.min(OPEN_SETTLE_MS, this.duration);
            if (now - life.start <= settle) {
                this.snap(window);
                const reveal = life.style === STYLE_EDGE_REVEAL;
                const match = reveal && this.recentShrink &&
                    now - this.recentShrink.time <= settle &&
                    rectsOverlap(this.recentShrink.strip, to);
                const anchor = reveal
                    ? (life.anchorSynced ? life.anchor : (match ? this.recentShrink.anchor : this.revealAnchor(window)))
                    : null;
                if (now > life.start || (reveal && anchor !== life.anchor)) {
                    cancel(life.handle);
                    const fromAmount = reveal ? 0 : OPEN_CLOSE_SCALE;
                    if (!this.startLifecycle(window, "open", life.style, fromAmount, 0, true, anchor)) {
                        this.clearLifecycle(window, false, false);
                    } else if (match || life.anchorSynced) {
                        window.hkLifecycle.anchorSynced = true;
                    }
                }
                return;
            }
        }
        this.syncEdgeReveals(window, changedFrom, to, now);

        // Ignore rounding of an unchanged target above. A new target at the
        // displayed position must stop the previous animation instead.
        const visual = this.visualRect(window, now);
        if (visual && sameRect(visual, to)) return this.snap(window);
        const interrupting = this.animating(window);
        const from = visual || changedFrom;
        if (!this.onScreen(from) || !this.onScreen(to)) return this.snap(window);
        if (now < this.panelUntil) {
            // Re-tiles after a panel change glide together, quickly, unfaded.
            const dist = Math.max(...["x", "y", "width", "height"].map((k) => Math.abs(to[k] - from[k])));
            return this.run(window, Math.min(this.duration, Math.max(60, Math.round(3 * dist))), this.moveAndResize(from, to), from, to);
        }
        if (this.preserveVelocity && this.resizeKeys && this.repeatDuration > 0 && window.normalWindow && !maximize &&
            this.isSplitNudge(changedFrom, to)) {
            const width = !near(changedFrom.width, to.width);
            const height = !near(changedFrom.height, to.height);
            const axis = width ? "width" : "height";
            if (width !== height && (!visual || window.hkVisual.axis === axis)) {
                return this.resizeDivider(window, from, to, changedFrom, axis, now);
            }
        }
        if (!visual) {
            // A growing tile also matches grownEdge. Handle the split first
            // so both neighbours resize together without a clip or cross-fade.
            if (this.isSplitNudge(from, to)) {
                return this.run(window, this.duration, this.moveAndResize(from, to), from, to);
            }
            const edge = this.slideDuration > 0 && this.grownEdge(from, to);
            if (edge) return this.slide(window, from, edge);
        }
        const resized = !near(from.width, to.width) || !near(from.height, to.height);
        const animations = this.moveAndResize(from, to);
        // Fade old contents into new ones, so a growing window is not just
        // stretched. Not when interrupting, even in an animation's last frames:
        // KWin has no picture to fade from for that first frame, and the
        // window would vanish for it.
        if (resized && !interrupting && maximize !== "no fade" && this.allowCrossFade()) {
            animations.push({ type: Effect.CrossFadePrevious, from: 0, to: 1, curve: CURVE });
        }
        this.run(window, this.duration, animations, from, to);
    }
}

new AnimatedTiling();
