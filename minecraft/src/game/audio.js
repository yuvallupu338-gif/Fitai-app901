/*
 * audio.js — every sound in the game, synthesised.
 *
 * Nothing is fetched. A footstep is a filtered noise burst with an envelope, a
 * creeper hiss is the same burst with a longer one, and the explosion that
 * follows is that hiss plus a very low sine that drops an octave. Sound made
 * this way is a few hundred lines instead of a few megabytes, and it survives
 * being opened from a file:// URL, which a game made of fetched samples does
 * not.
 *
 * The one rule the whole file obeys: audio must never throw into the game
 * loop. A browser that refuses to start an AudioContext, a suspended context,
 * a device with no output — all of them end up as a silent game, never as a
 * stopped renderer. Every public method is wrapped for that reason.
 */

const MATERIALS = {
  stone: { f: 1900, q: 1.4, decay: 0.09, tone: 0, gain: 0.5 },
  wood: { f: 900, q: 3.5, decay: 0.13, tone: 220, gain: 0.55 },
  gravel: { f: 1400, q: 1.0, decay: 0.14, tone: 0, gain: 0.6 },
  grass: { f: 2600, q: 0.8, decay: 0.11, tone: 0, gain: 0.34 },
  sand: { f: 700, q: 0.7, decay: 0.13, tone: 0, gain: 0.4 },
  glass: { f: 4200, q: 6, decay: 0.16, tone: 1800, gain: 0.4 },
  cloth: { f: 1100, q: 0.6, decay: 0.09, tone: 0, gain: 0.22 },
  snow: { f: 3400, q: 0.7, decay: 0.1, tone: 0, gain: 0.26 },
  liquid: { f: 600, q: 1.2, decay: 0.18, tone: 0, gain: 0.45 },
};

export class GameAudio {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.volume = 0.7;
    this.noise = null;
    this.master = null;
    this.lastStep = 0;
    this.pickupChain = 0;
    this.pickupAt = 0;
    this.ambientAt = 0;
    this.failed = false;
  }

  /* Browsers will not start an AudioContext without a gesture, so the context
   * is created on the first one and every call before that is a no-op. */
  resumeOnGesture(el) {
    const start = () => {
      this.ensure();
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    };
    for (const ev of ['pointerdown', 'keydown', 'touchstart']) {
      el.addEventListener(ev, start, { passive: true });
    }
  }

  ensure() {
    if (this.ctx || this.failed) return this.ctx;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { this.failed = true; return null; }
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : this.volume;
      this.master.connect(this.ctx.destination);

      /* One second of white noise, reused by everything that needs a hiss. */
      const n = this.ctx.sampleRate;
      const buf = this.ctx.createBuffer(1, n, n);
      const d = buf.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
      this.noise = buf;
    } catch {
      this.failed = true;
    }
    return this.ctx;
  }

  setMuted(b) {
    this.muted = !!b;
    if (this.master) this.master.gain.value = b ? 0 : this.volume;
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master && !this.muted) this.master.gain.value = this.volume;
  }

  /* ---------------------------------------------------------------- *
   * Primitives
   * ---------------------------------------------------------------- */

  /* A burst of filtered noise. Nine tenths of the game is this function. */
  burst(opts) {
    const ctx = this.ensure();
    if (!ctx || this.muted) return;
    const t = ctx.currentTime + (opts.delay || 0);
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    src.playbackRate.value = opts.rate || 1;

    const filt = ctx.createBiquadFilter();
    filt.type = opts.type || 'bandpass';
    filt.frequency.setValueAtTime(opts.f || 1200, t);
    if (opts.f2) filt.frequency.exponentialRampToValueAtTime(Math.max(30, opts.f2), t + (opts.decay || 0.1));
    filt.Q.value = opts.q === undefined ? 1 : opts.q;

    const g = ctx.createGain();
    const peak = (opts.gain === undefined ? 0.4 : opts.gain) * this.volume;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + (opts.attack || 0.006));
    g.gain.exponentialRampToValueAtTime(0.0001, t + (opts.decay || 0.1));

    src.connect(filt).connect(g);
    this.route(g, opts);
    src.start(t);
    src.stop(t + (opts.decay || 0.1) + 0.05);
  }

  /* A pitched note, for chimes, hurt sounds and mob calls. */
  tone(opts) {
    const ctx = this.ensure();
    if (!ctx || this.muted) return;
    const t = ctx.currentTime + (opts.delay || 0);
    const o = ctx.createOscillator();
    o.type = opts.wave || 'sine';
    o.frequency.setValueAtTime(opts.f || 440, t);
    if (opts.f2) o.frequency.exponentialRampToValueAtTime(Math.max(20, opts.f2), t + (opts.decay || 0.2));

    const g = ctx.createGain();
    const peak = (opts.gain === undefined ? 0.25 : opts.gain) * this.volume;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + (opts.attack || 0.01));
    g.gain.exponentialRampToValueAtTime(0.0001, t + (opts.decay || 0.2));

    let node = o;
    if (opts.lp) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = opts.lp;
      node = o.connect(f);
    }
    node.connect(g);
    this.route(g, opts);
    o.start(t);
    o.stop(t + (opts.decay || 0.2) + 0.05);
  }

  /* Positioned sounds go through a panner; everything else straight to the
   * master. Creating a panner per one-shot is cheap and avoids having to keep
   * a pool alive for entities that come and go. */
  route(node, opts) {
    const ctx = this.ctx;
    if (opts.pos && this.listener) {
      const p = ctx.createPanner();
      p.panningModel = 'HRTF';
      p.distanceModel = 'inverse';
      p.refDistance = 4;
      p.maxDistance = 48;
      p.rolloffFactor = 1.4;
      if (p.positionX) {
        p.positionX.value = opts.pos[0];
        p.positionY.value = opts.pos[1];
        p.positionZ.value = opts.pos[2];
      } else p.setPosition(opts.pos[0], opts.pos[1], opts.pos[2]);
      node.connect(p).connect(this.master);
      return;
    }
    node.connect(this.master);
  }

  setListener(pos, forward) {
    const ctx = this.ensure();
    if (!ctx) return;
    this.listener = true;
    const l = ctx.listener;
    try {
      if (l.positionX) {
        l.positionX.value = pos.x; l.positionY.value = pos.y; l.positionZ.value = pos.z;
        l.forwardX.value = forward[0]; l.forwardY.value = forward[1]; l.forwardZ.value = forward[2];
        l.upX.value = 0; l.upY.value = 1; l.upZ.value = 0;
      } else {
        l.setPosition(pos.x, pos.y, pos.z);
        l.setOrientation(forward[0], forward[1], forward[2], 0, 1, 0);
      }
    } catch { /* older implementations disagree about which of these exist */ }
  }

  /* ---------------------------------------------------------------- *
   * The sounds
   * ---------------------------------------------------------------- */

  footstep(material, wet) {
    const m = MATERIALS[material] || MATERIALS.stone;
    const now = performance.now();
    if (now - this.lastStep < 120) return;
    this.lastStep = now;
    /* ±8% per step, or a walk cycle machine-guns. */
    const r = 0.92 + Math.random() * 0.16;
    this.burst({ f: m.f * r, q: m.q, decay: m.decay, gain: m.gain * 0.34, rate: r });
    if (m.tone) this.tone({ f: m.tone * r, decay: m.decay * 0.7, gain: 0.05, wave: 'triangle' });
    if (wet) this.burst({ f: 900, q: 1.2, decay: 0.12, gain: 0.16, type: 'lowpass' });
  }

  dig(material) {
    const m = MATERIALS[material] || MATERIALS.stone;
    this.burst({ f: m.f * (0.85 + Math.random() * 0.3), q: m.q, decay: m.decay * 0.8, gain: m.gain * 0.28 });
  }

  break(material) {
    const m = MATERIALS[material] || MATERIALS.stone;
    this.burst({ f: m.f * 1.15, f2: m.f * 0.5, q: m.q * 0.8, decay: m.decay * 2.6, gain: m.gain * 0.7 });
    if (material === 'glass') {
      for (let i = 0; i < 4; i++) {
        this.tone({ f: 2400 + Math.random() * 2600, decay: 0.16, gain: 0.07, delay: i * 0.03, wave: 'triangle' });
      }
    }
  }

  place(material) {
    const m = MATERIALS[material] || MATERIALS.stone;
    this.burst({ f: m.f * 0.8, q: m.q, decay: m.decay * 1.2, gain: m.gain * 0.5 });
  }

  hurt() {
    this.tone({ f: 320, f2: 150, decay: 0.28, gain: 0.3, wave: 'square', lp: 1100 });
  }

  die() {
    this.tone({ f: 280, f2: 70, decay: 0.9, gain: 0.34, wave: 'square', lp: 900 });
  }

  eat() {
    for (let i = 0; i < 3; i++) {
      this.burst({ f: 700 + Math.random() * 400, q: 0.7, decay: 0.09, gain: 0.2, delay: i * 0.17, type: 'lowpass' });
    }
  }

  /* Rapid pickups pitch up, which is the original's trick for making a floor
   * covered in cobblestone feel satisfying rather than repetitive. */
  pickup() {
    const now = performance.now();
    if (now - this.pickupAt < 400) this.pickupChain = Math.min(8, this.pickupChain + 1);
    else this.pickupChain = 0;
    this.pickupAt = now;
    const f = 620 * Math.pow(1.06, this.pickupChain);
    this.tone({ f, decay: 0.08, gain: 0.11, wave: 'triangle' });
    this.tone({ f: f * 1.5, decay: 0.1, gain: 0.07, delay: 0.05, wave: 'triangle' });
  }

  levelUp() {
    for (const [i, f] of [523, 659, 784, 1047].entries()) {
      this.tone({ f, decay: 0.4, gain: 0.14, delay: i * 0.09, wave: 'triangle' });
    }
  }

  jump() { this.burst({ f: 1500, q: 0.8, decay: 0.05, gain: 0.1 }); }

  land(material, force) {
    const m = MATERIALS[material] || MATERIALS.stone;
    this.burst({ f: m.f * 0.6, q: m.q, decay: 0.16, gain: Math.min(0.7, m.gain * (0.4 + force)) });
  }

  splash() { this.burst({ f: 1200, f2: 400, q: 0.8, decay: 0.4, gain: 0.35 }); }

  mob(kind, pos) {
    const o = pos ? { pos: [pos.x, pos.y, pos.z] } : {};
    switch (kind) {
      case 'zombie':
        this.tone({ ...o, f: 110 + Math.random() * 30, f2: 70, decay: 0.8, gain: 0.22, wave: 'sawtooth', lp: 520 });
        break;
      case 'skeleton':
        for (let i = 0; i < 5; i++) {
          this.burst({ ...o, f: 2200 + Math.random() * 1400, q: 8, decay: 0.05, gain: 0.14, delay: i * 0.055 });
        }
        break;
      case 'creeper':
        this.burst({ ...o, f: 4200, f2: 6500, q: 0.6, decay: 1.4, gain: 0.3, attack: 0.5 });
        break;
      case 'explode':
        this.burst({ ...o, f: 900, f2: 60, q: 0.4, decay: 1.1, gain: 0.9, type: 'lowpass' });
        this.tone({ ...o, f: 90, f2: 24, decay: 1.3, gain: 0.5, wave: 'sine' });
        break;
      case 'spider':
        for (let i = 0; i < 6; i++) {
          this.tone({ ...o, f: 1500 + Math.random() * 900, decay: 0.03, gain: 0.07, delay: i * 0.04, wave: 'square' });
        }
        break;
      case 'cow':
        this.tone({ ...o, f: 180, f2: 120, decay: 0.9, gain: 0.24, wave: 'sawtooth', lp: 700 });
        break;
      case 'pig':
        this.tone({ ...o, f: 420, f2: 260, decay: 0.28, gain: 0.2, wave: 'square', lp: 1400 });
        break;
      case 'sheep':
        this.tone({ ...o, f: 520, f2: 380, decay: 0.6, gain: 0.2, wave: 'sawtooth', lp: 1600 });
        break;
      case 'chicken':
        this.tone({ ...o, f: 900, f2: 1400, decay: 0.12, gain: 0.16, wave: 'square', lp: 2600 });
        break;
      default:
        break;
    }
  }

  /*
   * The cave ambience. Rare, quiet, and only underground in the dark — which
   * is the entire effect. A drone that plays anywhere is a soundtrack; one
   * that only plays when you are somewhere you should not be is a warning.
   */
  ambient(env, world, pos) {
    const ctx = this.ensure();
    if (!ctx || this.muted || !world || !pos) return;
    const now = performance.now();
    if (now < this.ambientAt) return;
    this.ambientAt = now + 4000 + Math.random() * 9000;

    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    const l = world.getLight(x, y + 1, z);
    const underground = l.sky < 6 && y < 56;

    if (underground && Math.random() < 0.35) {
      const f = 70 + Math.random() * 120;
      this.tone({ f, f2: f * 0.94, decay: 5 + Math.random() * 4, gain: 0.05, attack: 1.6, wave: 'sine', lp: 400 });
      if (Math.random() < 0.3) {
        this.tone({ f: f * 1.5, decay: 4, gain: 0.03, attack: 2, wave: 'sine', lp: 500, delay: 1.2 });
      }
      return;
    }
    if (env && env.rain > 0.3 && Math.random() < 0.6) {
      this.burst({ f: 3000, q: 0.35, decay: 2.4, gain: 0.05 * env.rain, attack: 0.9 });
      this.ambientAt = now + 1800;
      return;
    }
    if (!underground && y > 84 && Math.random() < 0.4) {
      this.burst({ f: 500, q: 0.3, decay: 4, gain: 0.035, attack: 1.6, type: 'lowpass' });
    }
  }

  suspend() { if (this.ctx && this.ctx.state === 'running') this.ctx.suspend().catch(() => {}); }
  resume() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {}); }
}

/* Every public method wrapped, once, here rather than a try/catch in each: a
 * broken speaker must never be able to stop the renderer. */
for (const k of Object.getOwnPropertyNames(GameAudio.prototype)) {
  if (k === 'constructor') continue;
  const fn = GameAudio.prototype[k];
  if (typeof fn !== 'function') continue;
  GameAudio.prototype[k] = function guarded(...args) {
    try { return fn.apply(this, args); } catch { return undefined; }
  };
}
