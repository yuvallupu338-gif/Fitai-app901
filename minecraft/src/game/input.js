/*
 * input.js — keyboard, mouse, touch and gamepad, flattened into one small
 * state object that the player controller and the interaction loop read once
 * per frame.
 *
 * Four devices, one vocabulary. Everything downstream asks `down('KeyW')` or
 * `mineHeld()` and never learns whether a keyboard, a thumb or a trigger sent
 * it; that indirection is the only reason the phone build is the same game
 * rather than a second one. The on-screen buttons in index.html carry their
 * meaning in `data-key` / `data-mode` / `data-action`, so adding a control is
 * an edit to the markup, not to this file.
 *
 * Keys are read from `KeyboardEvent.code`, never `.key`. On a Hebrew layout
 * `.key` for the W key is 'ק', and a game that reads it stops responding to
 * WASD the moment the player switches layout — which, on a Hebrew page, is
 * most of the time.
 *
 * Mouse look goes through pointer lock, the only way to turn past the edge of
 * the window. Pointer lock also owns the Escape key while it is held: the
 * browser eats the keydown in some engines and passes it in others, so the
 * unlock event and the key are folded into a single Escape press here rather
 * than reaching the game as two and bouncing it straight back out of the pause
 * menu.
 */

/* ------------------------------------------------------------------ *
 * Tuning
 * ------------------------------------------------------------------ */

const BASE_SENSITIVITY = 1;          /* player.js owns radians-per-pixel      */
const DEAD_ZONE = 0.18;              /* stick slack, thumb and gamepad alike  */
const STICK_RADIUS = 52;             /* px of travel that means full tilt     */
const STICK_SIZE = 128;              /* matches #stick in game.css            */

const LONG_PRESS_MS = 260;           /* right-half hold that means "mine"     */
const TAP_SLOP = 14;                 /* px a tap may drift and stay a tap     */
const TWO_FINGER_MS = 300;           /* window for the inventory gesture      */
const TOUCH_LOOK = 2.0;              /* drag px -> mouse px                   */

const PAD_LOOK = 950;                /* px/s of look at full stick deflection */
const PAD_TRIGGER = 0.35;            /* analogue trigger press threshold      */

const WHEEL_LINE = 100;              /* px of wheel travel per hotbar step    */
const ESC_FOLD_MS = 350;             /* unlock and Escape inside this are one */

/* Codes the browser has its own plans for, which the game wants instead. */
const SWALLOW = new Set([
  'Space', 'Tab', 'F3', 'F1', 'F5',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5',
  'Digit6', 'Digit7', 'Digit8', 'Digit9',
]);

/* Gamepad button indices, in the standard mapping. */
const PAD = {
  A: 0, B: 1, X: 2, Y: 3,
  LB: 4, RB: 5, LT: 6, RT: 7,
  BACK: 8, START: 9,
  UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15,
};

/* A stick axis with its dead zone removed and the remainder rescaled, so the
 * usable range still reaches 1.0 instead of topping out at 0.82. */
function curve(v) {
  const m = Math.abs(v);
  if (m <= DEAD_ZONE) return 0;
  const s = (m - DEAD_ZONE) / (1 - DEAD_ZONE);
  return Math.sign(v) * s * s;
}

/* ------------------------------------------------------------------ *
 * Input
 * ------------------------------------------------------------------ */

export class Input {
  constructor(canvas, settings) {
    this.canvas = canvas;
    this.settings = settings || {};
    this.doc = (canvas && canvas.ownerDocument) || (typeof document !== 'undefined' ? document : null);

    /* Held keys, and the keys that went down since the last endFrame(). */
    this.keys = new Set();
    this.just = new Set();

    /* Raw pixel deltas. player.js reads `mouse.dx/dy` and applies its own
     * sensitivity; consumeMouseDelta() is the same accumulator scaled. Both
     * drain it, so nothing is ever counted twice. */
    this.mouse = { dx: 0, dy: 0, x: 0, y: 0 };
    this.hold = { mine: false, place: false };
    this.click = { mine: false, place: false, pick: false };

    /* Analogue movement, the one thing with no key behind it. */
    this.moveX = 0;
    this.moveZ = 0;

    this.wheelAccum = 0;
    this.wheelSteps = 0;

    this.pointerLocked = false;
    this.lockDenied = false;
    this.bound = false;

    this.touch = hasTouch();
    this.gamepadIndex = -1;

    this._intentionalExit = false;
    this._escAt = -1e9;
    this._lastPoll = 0;
    this._padPrev = [];
    this._padTriggers = { mine: false, place: false };
    this._padHeld = new Set();
    this._padMoving = false;
    this._tapped = [];

    /* Touch bookkeeping. */
    this._stickEl = null;
    this._knobEl = null;
    this._stick = null;          /* { id, ox, oy, x, y }                    */
    this._look = null;           /* { id, px, py, sx, sy, t0, moved, held } */
    this._recentTouch = 0;
    this._pendingTwo = 0;
    this._buttons = [];          /* { el, key, mode, action, onDown, onUp } */

    this._bindHandlers();
  }

  /* ---------------------------------------------------------------- *
   * Binding
   *
   * Pausing has to genuinely stop input, not merely be ignored downstream:
   * a listener left attached keeps filling `keys` while a menu is open, and
   * the player resumes mid-stride in whatever direction they were walking
   * when they hit Escape.
   * ---------------------------------------------------------------- */

  bind() {
    if (this.bound || !this.doc) return;
    this.bound = true;
    const d = this.doc;
    const w = d.defaultView || window;
    const c = this.canvas;

    w.addEventListener('keydown', this._onKeyDown);
    w.addEventListener('keyup', this._onKeyUp);
    w.addEventListener('blur', this._onBlur);
    d.addEventListener('mousemove', this._onMouseMove);
    d.addEventListener('pointerlockchange', this._onLockChange);
    d.addEventListener('pointerlockerror', this._onLockError);
    w.addEventListener('mouseup', this._onMouseUp);

    if (c) {
      c.addEventListener('mousedown', this._onMouseDown);
      c.addEventListener('contextmenu', this._onContextMenu);
      c.addEventListener('wheel', this._onWheel, { passive: false });
      c.addEventListener('click', this._onClick);
      c.addEventListener('touchstart', this._onTouchStart, { passive: false });
      c.addEventListener('touchmove', this._onTouchMove, { passive: false });
      c.addEventListener('touchend', this._onTouchEnd, { passive: false });
      c.addEventListener('touchcancel', this._onTouchEnd, { passive: false });
    }

    this._bindTouchButtons();
    this._lastPoll = now();
  }

  unbind() {
    if (!this.bound || !this.doc) return;
    this.bound = false;
    const d = this.doc;
    const w = d.defaultView || window;
    const c = this.canvas;

    w.removeEventListener('keydown', this._onKeyDown);
    w.removeEventListener('keyup', this._onKeyUp);
    w.removeEventListener('blur', this._onBlur);
    d.removeEventListener('mousemove', this._onMouseMove);
    d.removeEventListener('pointerlockchange', this._onLockChange);
    d.removeEventListener('pointerlockerror', this._onLockError);
    w.removeEventListener('mouseup', this._onMouseUp);

    if (c) {
      c.removeEventListener('mousedown', this._onMouseDown);
      c.removeEventListener('contextmenu', this._onContextMenu);
      c.removeEventListener('wheel', this._onWheel);
      c.removeEventListener('click', this._onClick);
      c.removeEventListener('touchstart', this._onTouchStart);
      c.removeEventListener('touchmove', this._onTouchMove);
      c.removeEventListener('touchend', this._onTouchEnd);
      c.removeEventListener('touchcancel', this._onTouchEnd);
    }

    this._unbindTouchButtons();
    this.clearAll();
  }

  /* ---------------------------------------------------------------- *
   * Pointer lock
   * ---------------------------------------------------------------- */

  requestLock() {
    const c = this.canvas;
    if (!c || !c.requestPointerLock || this.pointerLocked) return;
    /* Chrome rejects a request that is not inside a user gesture and reports
     * it as an unhandled rejection; the click handler will get it instead. */
    try {
      const p = c.requestPointerLock();
      if (p && typeof p.catch === 'function') p.catch(() => { this.lockDenied = true; });
    } catch (_) {
      this.lockDenied = true;
    }
  }

  exitLock() {
    if (!this.doc || !this.doc.pointerLockElement) return;
    this._intentionalExit = true;
    this.doc.exitPointerLock();
  }

  /* ---------------------------------------------------------------- *
   * Queries
   *
   * `down`/`hit` are the names player.js probes for; `pressed`/`justPressed`
   * are the same two under the names the rest of the codebase uses.
   * ---------------------------------------------------------------- */

  down(...codes) { return codes.some((c) => this.keys.has(c)); }
  hit(...codes) { return codes.some((c) => this.just.has(c)); }
  pressed(code) { return this.keys.has(code); }
  justPressed(code) { return this.just.has(code); }

  /* Edge read that also spends it, so two callers cannot both open a menu. */
  consume(code) {
    if (!this.just.has(code)) return false;
    this.just.delete(code);
    return true;
  }

  mineHeld() { return this.hold.mine; }
  placeHeld() { return this.hold.place; }
  mineJust() { return this.click.mine; }
  placeJust() { return this.click.place; }
  pickJust() { return this.click.pick; }

  consumePlace() { const v = this.click.place; this.click.place = false; return v; }
  consumePick() { const v = this.click.pick; this.click.pick = false; return v; }

  /* Whole hotbar steps since the last call; the remainder is kept so a
   * high-resolution trackpad still eventually moves a slot. */
  consumeWheel() {
    const s = this.wheelSteps;
    this.wheelSteps = 0;
    return s;
  }

  /* Look delta with sensitivity and Y inversion already applied, zeroed on
   * read. Exactly one reader per frame — a second one gets nothing, which is
   * the intended way to notice you have two. */
  consumeMouseDelta() {
    const s = (this.settings.sensitivity || 1) * BASE_SENSITIVITY;
    const out = {
      dx: this.mouse.dx * s,
      dy: this.mouse.dy * s * (this.settings.invertY ? -1 : 1),
    };
    this.mouse.dx = 0;
    this.mouse.dy = 0;
    return out;
  }

  /* ---------------------------------------------------------------- *
   * Synthetic keys
   *
   * The touch buttons and the gamepad press the same keys the keyboard does.
   * Nothing downstream is allowed to tell the difference.
   * ---------------------------------------------------------------- */

  press(code) {
    if (!this.keys.has(code)) this.just.add(code);
    this.keys.add(code);
  }

  release(code) { this.keys.delete(code); }

  tap(code) {
    this.just.add(code);
    /* Held for the remainder of the frame as well, so a reader that asks
     * `down` rather than `hit` still sees a tap happen. Released again at the
     * frame boundary. */
    this.keys.add(code);
    this._tapped.push(code);
  }

  toggleKey(code) {
    const on = !this.keys.has(code);
    if (on) this.press(code); else this.release(code);
    return on;
  }

  clearAll() {
    this.keys.clear();
    this.just.clear();
    this.hold.mine = false;
    this.hold.place = false;
    this.click.mine = false;
    this.click.place = false;
    this.click.pick = false;
    this.mouse.dx = 0;
    this.mouse.dy = 0;
    this.moveX = 0;
    this.moveZ = 0;
    this.wheelAccum = 0;
    this.wheelSteps = 0;
    this._stick = null;
    this._look = null;
    this._tapped.length = 0;
    this._padHeld.clear();
    this._padMoving = false;
    this._padTriggers.mine = false;
    this._padTriggers.place = false;
    this._showStick(false);
    for (const b of this._buttons) if (b.el) b.el.classList.remove('on');
  }

  /* ---------------------------------------------------------------- *
   * The frame boundary
   *
   * Edge state rolls over here. The gamepad is polled afterwards on purpose:
   * its presses land in the freshly cleared `just` set and are read on the
   * next frame, which costs one frame of latency and saves a poll that would
   * otherwise have to happen at a point in the loop this module does not own.
   * ---------------------------------------------------------------- */

  endFrame() {
    this.just.clear();
    this.click.mine = false;
    this.click.place = false;
    this.click.pick = false;
    this.mouse.dx = 0;
    this.mouse.dy = 0;

    if (this._tapped && this._tapped.length) {
      for (const c of this._tapped) this.keys.delete(c);
      this._tapped.length = 0;
    }

    this._pollGamepad();
  }

  /* ---------------------------------------------------------------- *
   * Handlers
   *
   * All arrow properties: they are added and removed by identity, and a
   * method reference would be a different function object every time.
   * ---------------------------------------------------------------- */

  _bindHandlers() {
    this._onKeyDown = (e) => {
      if (e.repeat) { if (SWALLOW.has(e.code)) e.preventDefault(); return; }
      const code = e.code;

      if (code === 'Escape') {
        /* The browser's own exit-on-Esc already produced one Escape through
         * the unlock path (or is about to); fold the pair into one. */
        const t = now();
        if (t - this._escAt < ESC_FOLD_MS) { this._escAt = t; return; }
        this._escAt = t;
        this.just.add('Escape');
        return;
      }

      if (!this.keys.has(code)) this.just.add(code);
      this.keys.add(code);
      if (SWALLOW.has(code)) e.preventDefault();
    };

    this._onKeyUp = (e) => { this.keys.delete(e.code); };

    /*
     * Alt-tabbing while walking is the classic way to come back to a player
     * jogging into a wall forever: the keyup lands on the other window and
     * this one never hears it. Losing focus drops everything held.
     */
    this._onBlur = () => { this.clearAll(); };

    this._onMouseMove = (e) => {
      this.mouse.x = e.clientX;
      this.mouse.y = e.clientY;
      if (!this.pointerLocked) return;
      this.mouse.dx += e.movementX || 0;
      this.mouse.dy += e.movementY || 0;
    };

    this._onLockChange = () => {
      const wasLocked = this.pointerLocked;
      this.pointerLocked = !!this.doc && this.doc.pointerLockElement === this.canvas;
      if (this.pointerLocked) {
        this.lockDenied = false;
        this._intentionalExit = false;
        return;
      }
      if (!wasLocked) return;
      /* Lock lost. If the game asked for that, it already knows; if the user
       * pressed Escape, this is the only notice some browsers give. */
      if (this._intentionalExit) { this._intentionalExit = false; return; }
      const t = now();
      if (t - this._escAt >= ESC_FOLD_MS) this.just.add('Escape');
      this._escAt = t;
      /* Mouse buttons held at the moment of the unlock will never see their
       * mouseup, so they are released here instead of mining forever. */
      this.hold.mine = false;
      this.hold.place = false;
    };

    this._onLockError = () => {
      this.lockDenied = true;
      this.pointerLocked = false;
    };

    this._onMouseDown = (e) => {
      if (e.button === 0) { this.hold.mine = true; this.click.mine = true; }
      else if (e.button === 2) { this.hold.place = true; this.click.place = true; }
      else if (e.button === 1) { this.click.pick = true; e.preventDefault(); }
    };

    this._onMouseUp = (e) => {
      if (e.button === 0) this.hold.mine = false;
      else if (e.button === 2) this.hold.place = false;
    };

    /* Right-click is "place", so the context menu can never be allowed. */
    this._onContextMenu = (e) => { e.preventDefault(); };

    this._onWheel = (e) => {
      e.preventDefault();
      const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      this.wheelAccum += px;
      while (this.wheelAccum >= WHEEL_LINE) { this.wheelAccum -= WHEEL_LINE; this.wheelSteps += 1; }
      while (this.wheelAccum <= -WHEEL_LINE) { this.wheelAccum += WHEEL_LINE; this.wheelSteps -= 1; }
    };

    /* Clicking the view is the gesture that buys a pointer lock. A touch
     * device sends a synthetic click after every tap, and taking the lock
     * there would put a phone into mouse mode for the rest of the session. */
    this._onClick = () => {
      if (this.touch && now() - this._recentTouch < 800) return;
      if (!this.pointerLocked) this.requestLock();
    };

    this._bindTouchHandlers();
  }

  /* ---------------------------------------------------------------- *
   * Touch: the floating stick and the look half
   *
   * Left half of the glass is movement, right half is look. The stick has no
   * fixed home — it appears under the thumb wherever it lands, because a
   * fixed one means looking down at the screen to find it, and the whole
   * point of a thumb control is not having to.
   *
   * On the right, a short tap places and a long press mines. That asymmetry
   * is what makes the game playable at all without a mouse: the two verbs
   * differ by how long you hold, which is the only free axis a single finger
   * on a look surface has left.
   * ---------------------------------------------------------------- */

  _bindTouchHandlers() {
    const half = () => {
      const w = this.doc && this.doc.defaultView ? this.doc.defaultView.innerWidth : 0;
      return w / 2;
    };

    this._onTouchStart = (e) => {
      this._recentTouch = now();
      let started = 0;
      for (const t of e.changedTouches) {
        started++;
        if (t.clientX < half()) {
          if (this._stick) continue;
          this._stick = { id: t.identifier, ox: t.clientX, oy: t.clientY, x: 0, y: 0 };
          this._placeStick(t.clientX, t.clientY);
          this._showStick(true);
        } else {
          if (this._look) continue;
          this._look = {
            id: t.identifier,
            px: t.clientX, py: t.clientY,
            sx: t.clientX, sy: t.clientY,
            t0: now(), moved: false, mining: false,
          };
        }
      }
      /* Two fingers arriving together anywhere is the inventory gesture. */
      if (started > 0 && this._activeTouches() >= 2) this._pendingTwo = now();
      e.preventDefault();
    };

    this._onTouchMove = (e) => {
      for (const t of e.changedTouches) {
        const s = this._stick;
        if (s && s.id === t.identifier) {
          const dx = (t.clientX - s.ox) / STICK_RADIUS;
          const dy = (t.clientY - s.oy) / STICK_RADIUS;
          const mag = Math.hypot(dx, dy);
          const k = mag > 1 ? 1 / mag : 1;
          s.x = dx * k;
          s.y = dy * k;
          this._moveKnob(s.x * STICK_RADIUS, s.y * STICK_RADIUS);
          this.moveX = curve(s.x);
          this.moveZ = -curve(s.y);
          continue;
        }
        const l = this._look;
        if (l && l.id === t.identifier) {
          this.mouse.dx += (t.clientX - l.px) * TOUCH_LOOK;
          this.mouse.dy += (t.clientY - l.py) * TOUCH_LOOK;
          l.px = t.clientX;
          l.py = t.clientY;
          if (Math.hypot(t.clientX - l.sx, t.clientY - l.sy) > TAP_SLOP) l.moved = true;
        }
      }
      this._updateLookHold();
      e.preventDefault();
    };

    this._onTouchEnd = (e) => {
      for (const t of e.changedTouches) {
        const s = this._stick;
        if (s && s.id === t.identifier) {
          this._stick = null;
          this.moveX = 0;
          this.moveZ = 0;
          this._showStick(false);
          this._moveKnob(0, 0);
          continue;
        }
        const l = this._look;
        if (l && l.id === t.identifier) {
          const dur = now() - l.t0;
          if (l.mining) {
            this.hold.mine = false;
          } else if (!l.moved && dur < LONG_PRESS_MS) {
            /* A tap that never became a hold is a placement. */
            this.click.place = true;
          }
          this._look = null;
        }
      }
      /* Both fingers gone soon after a second one landed, none of them having
       * turned into a drag: that is the two-finger tap. */
      if (this._pendingTwo && this._activeTouches() === 0) {
        if (now() - this._pendingTwo < TWO_FINGER_MS) this.tap('KeyE');
        this._pendingTwo = 0;
      }
      e.preventDefault();
    };
  }

  _activeTouches() {
    return (this._stick ? 1 : 0) + (this._look ? 1 : 0);
  }

  /* A held finger on the look half becomes the mine button once it has been
   * still for long enough to prove it is not a drag. */
  _updateLookHold() {
    const l = this._look;
    if (!l || l.mining) return;
    if (now() - l.t0 < LONG_PRESS_MS) return;
    l.mining = true;
    this.hold.mine = true;
    this.click.mine = true;
  }

  _placeStick(x, y) {
    const el = this._stickElement();
    if (!el) return;
    /* CSS parks the stick at the bottom-left; overriding `bottom` is what
     * lets it float to the thumb. Set through the CSSOM, which the page CSP
     * allows, and never as a style attribute, which it would not. */
    el.style.left = Math.round(x - STICK_SIZE / 2) + 'px';
    el.style.top = Math.round(y - STICK_SIZE / 2) + 'px';
    el.style.bottom = 'auto';
    this._moveKnob(0, 0);
  }

  _moveKnob(dx, dy) {
    const el = this._stickElement();
    const knob = this._knobEl || (el ? el.querySelector('i') : null);
    if (knob) {
      this._knobEl = knob;
      knob.style.transform = 'translate(' + Math.round(dx) + 'px,' + Math.round(dy) + 'px)';
    }
  }

  _showStick(on) {
    const el = this._stickElement();
    if (el) el.classList.toggle('on', !!on);
  }

  _stickElement() {
    if (this._stickEl) return this._stickEl;
    if (!this.doc) return null;
    this._stickEl = this.doc.getElementById('stick');
    return this._stickEl;
  }

  /* ---------------------------------------------------------------- *
   * Touch: the buttons in index.html
   *
   * The markup is the configuration. `data-key` names the key to synthesise,
   * `data-mode` says how (tap once, hold while pressed, or latch), and
   * `data-action` covers the two verbs that are mouse buttons rather than
   * keys. A button with neither is the pause control.
   * ---------------------------------------------------------------- */

  _bindTouchButtons() {
    if (!this.doc || this._buttons.length) return;
    const root = this.doc.getElementById('touch');
    if (!root) return;

    for (const el of root.querySelectorAll('.tbtn')) {
      const key = el.getAttribute('data-key');
      const action = el.getAttribute('data-action');
      const mode = el.getAttribute('data-mode') || (action ? 'hold' : 'tap');
      const b = { el, key, action, mode, onDown: null, onUp: null };

      b.onDown = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._recentTouch = now();
        if (action === 'mine') { this.hold.mine = true; this.click.mine = true; el.classList.add('on'); return; }
        if (action === 'place') { this.hold.place = true; this.click.place = true; el.classList.add('on'); return; }
        if (!key) { this.tap('Escape'); return; }
        if (mode === 'toggle') { el.classList.toggle('on', this.toggleKey(key)); return; }
        if (mode === 'hold') { this.press(key); el.classList.add('on'); return; }
        this.tap(key);
        el.classList.add('on');
      };

      b.onUp = (ev) => {
        ev.preventDefault();
        if (action === 'mine') { this.hold.mine = false; el.classList.remove('on'); return; }
        if (action === 'place') { this.hold.place = false; el.classList.remove('on'); return; }
        if (!key || mode === 'toggle') return;
        if (mode === 'hold') this.release(key);
        el.classList.remove('on');
      };

      el.addEventListener('pointerdown', b.onDown);
      el.addEventListener('pointerup', b.onUp);
      el.addEventListener('pointercancel', b.onUp);
      el.addEventListener('pointerleave', b.onUp);
      el.addEventListener('contextmenu', this._onContextMenu);
      this._buttons.push(b);
    }
  }

  _unbindTouchButtons() {
    for (const b of this._buttons) {
      if (!b.el) continue;
      b.el.removeEventListener('pointerdown', b.onDown);
      b.el.removeEventListener('pointerup', b.onUp);
      b.el.removeEventListener('pointercancel', b.onUp);
      b.el.removeEventListener('pointerleave', b.onUp);
      b.el.removeEventListener('contextmenu', this._onContextMenu);
    }
    this._buttons.length = 0;
  }

  /* ---------------------------------------------------------------- *
   * Gamepad
   *
   * Polled rather than evented, because that is the only interface the API
   * offers. Sticks feed the same analogue axes the touch stick does, the
   * triggers are the two mouse buttons, and the d-pad is the scroll wheel —
   * so a controller needs no special case anywhere else in the game.
   * ---------------------------------------------------------------- */

  _pollGamepad() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (!this.bound || !nav || typeof nav.getGamepads !== 'function') return;

    const t = now();
    const dt = Math.min(0.1, Math.max(0, (t - this._lastPoll) / 1000));
    this._lastPoll = t;

    let pad = null;
    const pads = nav.getGamepads();
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      if (p && p.connected) { pad = p; this.gamepadIndex = i; break; }
    }
    if (!pad) { this.gamepadIndex = -1; return; }

    const ax = pad.axes || [];
    const lx = curve(ax[0] || 0);
    const ly = curve(ax[1] || 0);
    /* A thumb on the glass wins over a resting stick, and the pad only zeroes
     * the axes it was itself driving — otherwise an idle controller plugged
     * into a desk would cancel the touch stick every frame. */
    if (!this._stick) {
      if (lx !== 0 || ly !== 0) {
        this.moveX = lx;
        this.moveZ = -ly;
        this._padMoving = true;
      } else if (this._padMoving) {
        this.moveX = 0;
        this.moveZ = 0;
        this._padMoving = false;
      }
    }

    const rx = curve(ax[2] || 0);
    const ry = curve(ax[3] || 0);
    if (rx !== 0 || ry !== 0) {
      this.mouse.dx += rx * PAD_LOOK * dt;
      this.mouse.dy += ry * PAD_LOOK * dt;
    }

    const btn = (i) => {
      const b = pad.buttons && pad.buttons[i];
      if (!b) return 0;
      return typeof b === 'number' ? b : (b.value || (b.pressed ? 1 : 0));
    };
    const wasDown = (i) => !!this._padPrev[i];
    const edge = (i) => btn(i) > 0.5 && !wasDown(i);

    /* Triggers hold, and also report their first frame, exactly as a mouse
     * button does. Only the pad's own state is written back, so releasing a
     * trigger never cancels a mouse button someone is holding down. */
    const lt = btn(PAD.LT) > PAD_TRIGGER;
    const rt = btn(PAD.RT) > PAD_TRIGGER;
    if (lt && !this._padTriggers.mine) this.click.mine = true;
    if (rt && !this._padTriggers.place) this.click.place = true;
    if (lt !== this._padTriggers.mine) this.hold.mine = lt;
    if (rt !== this._padTriggers.place) this.hold.place = rt;
    this._padTriggers.mine = lt;
    this._padTriggers.place = rt;

    this._padKey('Space', btn(PAD.A) > 0.5);
    this._padKey('ShiftLeft', btn(PAD.B) > 0.5);
    this._padKey('ControlLeft', btn(PAD.LB) > 0.5);

    if (edge(PAD.X)) this.just.add('KeyE');
    if (edge(PAD.Y)) this.just.add('KeyF');
    if (edge(PAD.START) || edge(PAD.BACK)) this.just.add('Escape');
    if (edge(PAD.UP) || edge(PAD.LEFT)) this.wheelSteps -= 1;
    if (edge(PAD.DOWN) || edge(PAD.RIGHT)) this.wheelSteps += 1;

    const count = (pad.buttons && pad.buttons.length) || 0;
    for (let i = 0; i < count; i++) this._padPrev[i] = btn(i) > 0.5;
  }

  /* A pad button that stands in for a key only writes the key when its own
   * state changes. An idle controller must not be able to release a key the
   * keyboard is holding down. */
  _padKey(code, on) {
    const was = this._padHeld.has(code);
    if (on === was) return;
    if (on) { this._padHeld.add(code); this.press(code); }
    else { this._padHeld.delete(code); this.release(code); }
  }
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function now() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

function hasTouch() {
  if (typeof window === 'undefined') return false;
  if ('ontouchstart' in window) return true;
  return typeof navigator !== 'undefined' && (navigator.maxTouchPoints || 0) > 0;
}
