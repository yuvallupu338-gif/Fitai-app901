/*
 * renderer.js — Minecraft's geometry, a modern renderer's light.
 *
 * The brief was "the same game, better graphics", and that phrase has a
 * precise meaning here. Every block is still a cube with a 16x16-derived
 * texture on it and every colour still comes from Minecraft's own palette; what
 * changes is what happens to the light between the sun and the eye. Vanilla
 * multiplies a texel by a light level and calls it done. This does:
 *
 *   shadow      three cascaded depth maps fitted to slices of the view
 *               frustum, so the sun casts real geometry-aware shadows
 *   scene       an HDR pass with two attachments — colour, and normal plus
 *               linear depth for the effects that need to know the shape of
 *               what was drawn
 *   water       refraction sampled from a copy of the scene behind it, a
 *               screen-space reflection over the top, and depth-based
 *               absorption, which is most of why water stops looking like
 *               blue glass
 *   ssao        contact shadows in the corners the cascades are too coarse for
 *   bloom       a proper mip chain, so a torch has a halo and glowstone glows
 *   godrays     because a sunbeam through a cave mouth is the single most
 *               recognisable image a shader pack produces
 *   composite   exposure, ACES, grain, vignette, then FXAA
 *
 * The one rule that keeps it honest: sky light from the vertex data gates the
 * sun. A cave at noon is dark not because a shadow map says so — it is far too
 * coarse for that — but because the mesher already knows no sky reaches those
 * faces. The shadow map only has to handle what the sky light cannot see, which
 * is the outdoors, which is exactly what it is good at.
 *
 * Uniform names, texture units and the pass order are all pinned in
 * CONTRACTS.md section 15. Every uniform write here goes through a helper that
 * skips a location the shader did not declare, so a shader that legitimately
 * has no use for uRain does not have to pretend it does.
 */

import {
  createContext, createProgram, createArrayTexture, createTexture2D,
  createTarget, destroyTarget, createDepthTarget, destroyDepthTarget,
  createFullscreenVAO, createChunkVAO, createDynamicVAO, destroyVAO,
} from '../core/gl.js';
import * as S from './shaders.js';
import { bakeAtlasStep, TEX_SIZE, TEXTURE_KEYS, texLayer } from './textures.js';
import { SECTION_H, SECTIONS, WORLD_HEIGHT, SEA_LEVEL } from '../world/chunk.js';
import {
  mat4, identity, perspective, ortho, multiply, invert, lookAt, viewFromEuler,
  frustumFromMatrix, aabbInFrustum, DEG,
} from '../core/math.js';

const CASCADES = 3;
const SHADOW_SIZES = [0, 1024, 1536, 2048];   /* indexed by the shadows setting */

/* Texture units, fixed by the contract so a shader can hard-code them. */
const U_ALBEDO = 0, U_NORMAL = 1, U_MER = 2, U_SHADOW = 3, U_REFRACT = 4,
  U_SCENE = 5, U_NORMDEPTH = 6, U_SSAO = 7, U_BLOOM = 8, U_NOISE = 9;

export class Renderer {
  constructor(canvas, quality = {}) {
    const ctx = createContext(canvas);
    if (!ctx) throw new Error('WebGL2 is required and this browser did not provide it.');
    this.canvas = canvas;
    this.gl = ctx.gl;
    this.caps = ctx.caps;

    this.quality = Object.assign({
      renderScale: 1, viewDistance: 8, fov: 70,
      shadows: 2, ssao: true, bloom: true, ssr: true, godrays: true, clouds: true,
    }, quality);

    const gl = this.gl;
    this.programs = {};
    this.compile();

    this.fsVAO = createFullscreenVAO(gl);
    this.targets = {};
    this.width = 0;
    this.height = 0;

    this.atlas = null;
    this.albedoTex = null;
    this.normalTex = null;
    this.merTex = null;
    this.noiseTex = null;
    this.itemSprites = null;

    /* Matrices, allocated once. A renderer that allocates a Float32Array per
     * frame hands the collector 60 of them a second for no reason. */
    this.proj = mat4();
    this.view = mat4();
    this.viewProj = mat4();
    this.invViewProj = mat4();
    this.model = mat4();
    this.planes = new Float32Array(24);
    this.shadowMats = new Float32Array(16 * CASCADES);
    this.cascadeSplits = new Float32Array(4);
    this.tmpA = mat4();
    this.tmpB = mat4();
    this.sunDir = new Float32Array(3);
    this.camPos = new Float32Array(3);

    this.shadow = null;
    this.shadowSize = 0;

    this.drawList = [];
    this.waterList = [];
    this.stats = { chunks: 0, sections: 0, tris: 0, draws: 0, ms: 0 };
    this.frames = 0;
    this.time = 0;
    this._capture = false;
    this.lastCapture = null;

    this.outline = null;
    this.entityVAO = null;

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.frontFace(gl.CCW);
    gl.disable(gl.BLEND);
  }

  /* ---------------------------------------------------------------- *
   * Programs
   * ---------------------------------------------------------------- */

  compile() {
    const gl = this.gl;
    const P = (name, vs, fs) => {
      if (!vs || !fs) return null;
      try {
        return createProgram(gl, vs, fs, name);
      } catch (err) {
        /* One broken shader should cost its own effect, not the whole game.
         * The message carries the numbered source, so the console still says
         * exactly which line the driver objected to. */
        console.error(err);
        return null;
      }
    };
    const p = this.programs;
    p.chunk = P('chunk', S.CHUNK_VERT, S.CHUNK_FRAG);
    p.water = P('water', S.WATER_VERT, S.WATER_FRAG);
    p.shadow = P('shadow', S.SHADOW_VERT, S.SHADOW_FRAG);
    p.sky = P('sky', S.SKY_VERT, S.SKY_FRAG);
    p.cloud = P('cloud', S.CLOUD_VERT, S.CLOUD_FRAG);
    p.entity = P('entity', S.ENTITY_VERT, S.ENTITY_FRAG);
    p.particle = P('particle', S.PARTICLE_VERT, S.PARTICLE_FRAG);
    p.outline = P('outline', S.OUTLINE_VERT, S.OUTLINE_FRAG);
    p.ssao = P('ssao', S.POST_VERT, S.SSAO_FRAG);
    p.ssaoBlur = P('ssaoBlur', S.POST_VERT, S.SSAO_BLUR_FRAG);
    p.bright = P('bright', S.POST_VERT, S.BRIGHT_FRAG);
    p.blur = P('blur', S.POST_VERT, S.BLUR_FRAG);
    p.bloomUp = P('bloomUp', S.POST_VERT, S.BLOOM_UP_FRAG);
    p.godray = P('godray', S.POST_VERT, S.GODRAY_FRAG);
    p.composite = P('composite', S.POST_VERT, S.COMPOSITE_FRAG);
    p.fxaa = P('fxaa', S.POST_VERT, S.FXAA_FRAG);
  }

  /* Uniform helpers that no-op on a location the program does not have. */
  u1f(p, n, v) { const l = p.u[n]; if (l) this.gl.uniform1f(l, v); }
  u1i(p, n, v) { const l = p.u[n]; if (l) this.gl.uniform1i(l, v); }
  u2f(p, n, a, b) { const l = p.u[n]; if (l) this.gl.uniform2f(l, a, b); }
  u3f(p, n, a, b, c) { const l = p.u[n]; if (l) this.gl.uniform3f(l, a, b, c); }
  u3v(p, n, v) { const l = p.u[n]; if (l) this.gl.uniform3f(l, v[0], v[1], v[2]); }
  u4f(p, n, a, b, c, d) { const l = p.u[n]; if (l) this.gl.uniform4f(l, a, b, c, d); }
  umat(p, n, m) { const l = p.u[n]; if (l) this.gl.uniformMatrix4fv(l, false, m); }
  ufv(p, n, v) { const l = p.u[n]; if (l) this.gl.uniform1fv(l, v); }
  use(p) { this.gl.useProgram(p.prog); return p; }

  bindTex(unit, target, tex) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, tex);
  }

  setQuality(q) {
    const shadowsChanged = q.shadows !== this.quality.shadows;
    Object.assign(this.quality, q);
    if (shadowsChanged) this.buildShadow();
    this.resize();
  }

  /* ---------------------------------------------------------------- *
   * The atlas
   * ---------------------------------------------------------------- */

  /*
   * Baking 140-odd 64x64 materials with three maps each is a few hundred
   * milliseconds of pure arithmetic. Done in one go it looks like a hang, so
   * the bake is a generator and this yields to the event loop between
   * textures — the loading bar then actually moves, which is the difference
   * between "loading" and "frozen".
   */
  async setAtlas(onProgress) {
    const gl = this.gl;
    const step = bakeAtlasStep(TEX_SIZE);
    let result = null;
    let last = performance.now();
    for (;;) {
      const r = step.next();
      if (r.done) { result = r.value; break; }
      const v = r.value || {};
      if (onProgress) onProgress(v.progress || 0, v.key || '');
      if (performance.now() - last > 12) {
        await new Promise((res) => setTimeout(res, 0));
        last = performance.now();
      }
    }
    this.atlas = result;
    const layers = result.layers;

    if (this.albedoTex) gl.deleteTexture(this.albedoTex);
    if (this.normalTex) gl.deleteTexture(this.normalTex);
    if (this.merTex) gl.deleteTexture(this.merTex);

    this.albedoTex = createArrayTexture(gl, this.caps, TEX_SIZE, layers, result.albedo, {});
    /* Normal and MER are data, not colour: no sRGB, and linear magnification
     * so a per-pixel normal does not step in 4x4 blocks the way the albedo
     * deliberately does. */
    this.normalTex = createArrayTexture(gl, this.caps, TEX_SIZE, layers, result.normal,
      { mag: gl.LINEAR });
    this.merTex = createArrayTexture(gl, this.caps, TEX_SIZE, layers, result.mer,
      { mag: gl.LINEAR });

    if (!this.noiseTex) this.noiseTex = this.makeNoise(256);
    if (!this.shadow) this.buildShadow();
    if (onProgress) onProgress(1, '');
    return this.atlas;
  }

  /* A tileable blue-ish value noise for the clouds, the water and the grain.
   * Four channels at four frequencies, so one lookup gives a shader an octave
   * stack for free. */
  makeNoise(size) {
    const px = new Uint8Array(size * size * 4);
    const h = (x, y, s) => {
      let n = Math.imul(x & 1023, 0x27d4eb2d) ^ Math.imul(y & 1023, 0x165667b1) ^ s;
      n = Math.imul(n ^ (n >>> 15), 0x85ebca6b);
      n ^= n >>> 13;
      return (n >>> 0) / 4294967296;
    };
    const smooth = (x, y, f, s) => {
      const fx = x * f, fy = y * f;
      const x0 = Math.floor(fx), y0 = Math.floor(fy);
      const tx = fx - x0, ty = fy - y0;
      const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
      const m = size * f;
      const wrap = (v) => ((v % m) + m) % m;
      const a = h(wrap(x0), wrap(y0), s), b = h(wrap(x0 + 1), wrap(y0), s);
      const c = h(wrap(x0), wrap(y0 + 1), s), d = h(wrap(x0 + 1), wrap(y0 + 1), s);
      return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
    };
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        px[i] = smooth(x, y, 1 / 32, 1) * 255;
        px[i + 1] = smooth(x, y, 1 / 16, 2) * 255;
        px[i + 2] = smooth(x, y, 1 / 8, 3) * 255;
        px[i + 3] = smooth(x, y, 1 / 4, 4) * 255;
      }
    }
    return createTexture2D(this.gl, size, size, px, { wrap: this.gl.REPEAT });
  }

  buildShadow() {
    const gl = this.gl;
    const size = SHADOW_SIZES[Math.max(0, Math.min(3, this.quality.shadows | 0))];
    if (this.shadow && this.shadowSize === size) return;
    if (this.shadow) { destroyDepthTarget(gl, this.shadow); this.shadow = null; }
    this.shadowSize = size;
    if (!size) return;
    try {
      this.shadow = createDepthTarget(gl, size, CASCADES);
    } catch (err) {
      console.error(err);
      this.shadow = null;
    }
  }

  /* ---------------------------------------------------------------- *
   * Targets
   * ---------------------------------------------------------------- */

  resize() {
    const gl = this.gl;
    const w = Math.max(2, this.canvas.width);
    const h = Math.max(2, this.canvas.height);
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;

    for (const k of Object.keys(this.targets)) destroyTarget(gl, this.targets[k]);
    this.targets = {};
    const t = this.targets;
    const half = { w: Math.max(1, w >> 1), h: Math.max(1, h >> 1) };

    t.scene = createTarget(gl, this.caps, w, h, { attachments: 2, float: true, depthTexture: true });
    t.refract = createTarget(gl, this.caps, half.w, half.h, { float: true });
    t.ssao = createTarget(gl, this.caps, half.w, half.h, { float: false });
    t.ssaoBlur = createTarget(gl, this.caps, half.w, half.h, { float: false });
    t.godray = createTarget(gl, this.caps, half.w, half.h, { float: true });
    t.ldr = createTarget(gl, this.caps, w, h, { float: false });

    t.bloom = [];
    let bw = half.w, bh = half.h;
    for (let i = 0; i < 5; i++) {
      t.bloom.push(createTarget(gl, this.caps, Math.max(1, bw), Math.max(1, bh), { float: true }));
      bw >>= 1; bh >>= 1;
      if (bw < 2 || bh < 2) break;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  bindTarget(t, clear, r = 0, g = 0, b = 0, a = 1) {
    const gl = this.gl;
    if (t) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      gl.viewport(0, 0, t.width, t.height);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
    }
    if (clear) {
      gl.clearColor(r, g, b, a);
      gl.clear(gl.COLOR_BUFFER_BIT | (t && t.depthTex ? gl.DEPTH_BUFFER_BIT : 0));
    }
  }

  fullscreen() {
    const gl = this.gl;
    gl.bindVertexArray(this.fsVAO.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  /* ---------------------------------------------------------------- *
   * Section meshes
   * ---------------------------------------------------------------- */

  uploadSection(chunk, sy, mesh) {
    const gl = this.gl;
    const slot = chunk.meshes[sy];
    if (slot) {
      if (slot.opaque) destroyVAO(gl, slot.opaque);
      if (slot.cutout) destroyVAO(gl, slot.cutout);
      if (slot.water) destroyVAO(gl, slot.water);
    }
    if (!mesh) { chunk.meshes[sy] = null; return; }

    const make = (b) => (b && b.count ? createChunkVAO(gl, b.vertices, b.indices, b.count) : null);
    chunk.meshes[sy] = {
      opaque: make(mesh.opaque),
      cutout: make(mesh.cutout),
      water: make(mesh.water),
      /* The section's own origin, so the vertex shader can keep positions in
       * 16-bit and still place them anywhere in a 30-million-block world. */
      ox: chunk.cx * 16, oy: sy * SECTION_H, oz: chunk.cz * 16,
    };
  }

  dropSection(chunk, sy) { this.uploadSection(chunk, sy, null); }

  drainRetired(world) {
    const gl = this.gl;
    const r = world.retired;
    while (r.length) {
      const m = r.pop();
      if (!m) continue;
      if (m.opaque) destroyVAO(gl, m.opaque);
      if (m.cutout) destroyVAO(gl, m.cutout);
      if (m.water) destroyVAO(gl, m.water);
    }
  }

  /* ---------------------------------------------------------------- *
   * Visibility
   * ---------------------------------------------------------------- */

  gather(world, camX, camY, camZ) {
    const list = this.drawList;
    const water = this.waterList;
    list.length = 0;
    water.length = 0;
    const far = this.quality.viewDistance * 16 + 24;
    const far2 = far * far;
    let chunks = 0;

    for (const c of world.chunks.values()) {
      const dx = (c.cx * 16 + 8) - camX;
      const dz = (c.cz * 16 + 8) - camZ;
      if (dx * dx + dz * dz > far2) continue;
      let any = false;
      for (let s = 0; s < SECTIONS; s++) {
        const m = c.meshes[s];
        if (!m) continue;
        const y0 = s * SECTION_H;
        if (!aabbInFrustum(this.planes, m.ox, y0, m.oz, m.ox + 16, y0 + SECTION_H, m.oz + 16)) continue;
        const dy = (y0 + 8) - camY;
        m.dist = dx * dx + dy * dy + dz * dz;
        list.push(m);
        if (m.water) water.push(m);
        any = true;
      }
      if (any) chunks++;
    }
    /* Opaque front-to-back so the depth test rejects the most fragments;
     * water back-to-front so the blend is right. */
    list.sort((a, b) => a.dist - b.dist);
    water.sort((a, b) => b.dist - a.dist);
    this.stats.chunks = chunks;
    this.stats.sections = list.length;
    return list;
  }

  drawSections(prog, key, list) {
    const gl = this.gl;
    let tris = 0, draws = 0;
    const loc = prog.u.uSectionOrigin;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      const v = m[key];
      if (!v || !v.count) continue;
      if (loc) gl.uniform3f(loc, m.ox, m.oy, m.oz);
      gl.bindVertexArray(v.vao);
      gl.drawElements(gl.TRIANGLES, v.count, v.type, 0);
      tris += v.count / 3;
      draws++;
    }
    gl.bindVertexArray(null);
    this.stats.tris += tris;
    this.stats.draws += draws;
  }

  /* ---------------------------------------------------------------- *
   * Shadow cascades
   *
   * Each cascade is an orthographic box fitted around a slice of the view
   * frustum, sized by the slice's bounding sphere so it does not change size
   * as the camera turns, and snapped to whole shadow texels so it does not
   * crawl as the camera moves. Skip either and the shadow edges shimmer, which
   * on a world of hard-edged cubes is extremely obvious.
   * ---------------------------------------------------------------- */

  buildCascades(camX, camY, camZ, forward, aspect, env) {
    const near = 0.1;
    const far = Math.min(this.quality.viewDistance * 16, 220);
    const splits = [near, far * 0.06, far * 0.22, far];
    this.cascadeSplits.set([splits[1], splits[2], splits[3], far]);

    const sd = env.sunDir;
    /* Below the horizon the moon takes over as the caster. */
    const lx = sd[1] > 0.02 ? sd[0] : -sd[0];
    const ly = Math.abs(sd[1]) < 0.02 ? 0.02 : Math.abs(sd[1]);
    const lz = sd[1] > 0.02 ? sd[2] : -sd[2];

    const fovY = this.quality.fov * DEG;
    const tanY = Math.tan(fovY / 2);
    const tanX = tanY * aspect;

    for (let c = 0; c < CASCADES; c++) {
      const n = splits[c], f = splits[c + 1];
      /* Centre of the slice's bounding sphere, along the view axis. */
      const mid = (n + f) * 0.5;
      const cx = camX + forward[0] * mid;
      const cy = camY + forward[1] * mid;
      const cz = camZ + forward[2] * mid;
      const rn = Math.hypot(n * tanX, n * tanY, n);
      const rf = Math.hypot(f * tanX, f * tanY, f);
      let radius = Math.max(rf, Math.hypot(rf, (f - n) * 0.5), rn) * 1.05;
      radius = Math.ceil(radius);

      const texel = (radius * 2) / (this.shadowSize || 1024);
      const sx = Math.round(cx / texel) * texel;
      const sy = Math.round(cy / texel) * texel;
      const sz = Math.round(cz / texel) * texel;

      const dist = radius + 160;
      lookAt(this.tmpA, [sx + lx * dist, sy + ly * dist, sz + lz * dist], [sx, sy, sz], [0, 1, 0]);
      ortho(this.tmpB, -radius, radius, -radius, radius, 1, dist + radius + 200);
      multiply(this.tmpA, this.tmpB, this.tmpA);
      this.shadowMats.set(this.tmpA, c * 16);
    }
  }

  renderShadows(list) {
    const gl = this.gl;
    const p = this.programs.shadow;
    if (!p || !this.shadow) return;

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    this.use(p);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);

    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    /* Front-face culling in the shadow pass pushes the acne to the back faces,
     * which are never lit, and lets the depth bias stay small enough that
     * shadows still touch the things casting them. */
    gl.cullFace(gl.FRONT);

    const sub = mat4();
    for (let c = 0; c < CASCADES; c++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadow.fbs[c]);
      gl.viewport(0, 0, this.shadow.size, this.shadow.size);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      for (let i = 0; i < 16; i++) sub[i] = this.shadowMats[c * 16 + i];
      this.umat(p, 'uViewProj', sub);
      this.u1f(p, 'uAlphaTest', 0.5);
      this.drawSections(p, 'opaque', list);
      this.drawSections(p, 'cutout', list);
    }
    gl.cullFace(gl.BACK);
  }

  /* ---------------------------------------------------------------- *
   * The frame
   * ---------------------------------------------------------------- */

  render(world, player, env, ui = {}) {
    const gl = this.gl;
    const t0 = performance.now();
    if (gl.isContextLost()) return;
    this.resize();
    this.drainRetired(world);
    this.stats.tris = 0;
    this.stats.draws = 0;
    this.time += 1 / 60;

    const eye = player.eyePos();
    const aspect = this.width / this.height;
    const underwater = env.underwater ? 1 : 0;
    const fov = (this.quality.fov + (player.fovKick || 0)) * DEG;
    const far = Math.max(64, this.quality.viewDistance * 16 + 40);

    perspective(this.proj, fov, aspect, 0.05, far);
    viewFromEuler(this.view, eye.x, eye.y, eye.z, player.yaw, player.pitch, player.roll || 0);
    multiply(this.viewProj, this.proj, this.view);
    invert(this.invViewProj, this.viewProj);
    frustumFromMatrix(this.viewProj, this.planes);

    this.camPos[0] = eye.x; this.camPos[1] = eye.y; this.camPos[2] = eye.z;
    const fwd = [
      Math.sin(player.yaw) * Math.cos(player.pitch),
      Math.sin(player.pitch),
      Math.cos(player.yaw) * Math.cos(player.pitch),
    ];

    const list = this.gather(world, eye.x, eye.y, eye.z);

    /* ---- 1. shadows ---------------------------------------------- */
    if (this.shadow && this.quality.shadows > 0) {
      this.buildCascades(eye.x, eye.y, eye.z, fwd, aspect, env);
      this.renderShadows(list);
    }

    /* ---- 2. the scene into HDR ------------------------------------ */
    this.bindTarget(this.targets.scene, false);
    gl.clearColor(0, 0, 0, 1);
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    this.drawSky(env, fwd, underwater);
    this.drawTerrain(list, env, underwater, false);
    this.drawEntities(world, env, ui);
    this.drawTerrain(list, env, underwater, true);
    if (ui.hit) this.drawOutline(ui.hit, ui.breakStage);

    /* ---- 3. what water will refract ------------------------------- */
    if (this.waterList.length) {
      this.blit(this.targets.scene.color, this.targets.refract);
      this.drawWater(env, underwater, eye);
    }

    /* ---- 4. particles -------------------------------------------- */
    if (ui.particles) this.drawParticles(ui.particles, env, eye);

    /* ---- 5. screen-space effects ---------------------------------- */
    const ssao = this.quality.ssao ? this.renderSSAO() : null;
    const bloom = this.quality.bloom ? this.renderBloom() : null;
    const rays = this.quality.godrays ? this.renderGodrays(env) : null;

    /* ---- 6. composite + FXAA -------------------------------------- */
    this.composite(env, ssao, bloom, rays, underwater);

    this.frames++;
    this.stats.ms = performance.now() - t0;
    if (this._capture) { this.capture(); this._capture = false; }
  }

  blit(srcTex, dst) {
    const gl = this.gl;
    const p = this.programs.blur;
    this.bindTarget(dst, false);
    if (!p) return;
    this.use(p);
    this.u1i(p, 'uScene', U_SCENE);
    this.u2f(p, 'uResolution', dst.width, dst.height);
    this.u2f(p, 'uDirection', 0, 0);
    this.bindTex(U_SCENE, gl.TEXTURE_2D, srcTex);
    gl.disable(gl.DEPTH_TEST);
    this.fullscreen();
    gl.enable(gl.DEPTH_TEST);
  }

  /* --------------------------------------------------------- sky --- */

  drawSky(env, fwd, underwater) {
    const gl = this.gl;
    const p = this.programs.sky;
    if (!p) return;
    this.use(p);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    this.umat(p, 'uInvViewProj', this.invViewProj);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uMoonDir', env.moonDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u3v(p, 'uSkyHorizon', env.skyHorizon);
    this.u3v(p, 'uFogColor', env.fogColor);
    this.u1f(p, 'uStarAlpha', env.starAlpha);
    this.u1f(p, 'uMoonPhase', env.moonPhase);
    this.u1f(p, 'uRain', env.rain);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uUnderwater', underwater);
    this.u1f(p, 'uClouds', this.quality.clouds ? 1 : 0);
    this.u2f(p, 'uResolution', this.width, this.height);
    this.u1i(p, 'uNoise', U_NOISE);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.bindTex(U_NOISE, gl.TEXTURE_2D, this.noiseTex);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    this.u1f(p, 'uSunLayer', texLayer('sun'));
    this.u1f(p, 'uMoonLayer', texLayer('moon'));
    this.fullscreen();
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
  }

  /* ----------------------------------------------------- terrain --- */

  terrainUniforms(p, env, underwater) {
    const gl = this.gl;
    this.umat(p, 'uViewProj', this.viewProj);
    this.umat(p, 'uView', this.view);
    this.umat(p, 'uProj', this.proj);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u3v(p, 'uFogColor', env.fogColor);
    this.u1f(p, 'uFogDensity', env.fogDensity);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uRain', env.rain);
    this.u1f(p, 'uUnderwater', underwater);
    this.u1f(p, 'uViewDistance', this.quality.viewDistance * 16);
    this.u1f(p, 'uNear', 0.05);
    this.u1f(p, 'uFar', Math.max(64, this.quality.viewDistance * 16 + 40));
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.u1i(p, 'uNormalAtlas', U_NORMAL);
    this.u1i(p, 'uMerAtlas', U_MER);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    this.bindTex(U_NORMAL, gl.TEXTURE_2D_ARRAY, this.normalTex);
    this.bindTex(U_MER, gl.TEXTURE_2D_ARRAY, this.merTex);

    if (this.shadow && this.quality.shadows > 0) {
      this.u1i(p, 'uShadowMap', U_SHADOW);
      this.bindTex(U_SHADOW, gl.TEXTURE_2D_ARRAY, this.shadow.tex);
      const l = p.u.uShadowMats;
      if (l) gl.uniformMatrix4fv(l, false, this.shadowMats);
      this.ufv(p, 'uCascadeSplits', this.cascadeSplits);
      this.u1f(p, 'uShadowTexel', 1 / this.shadowSize);
      this.u1f(p, 'uShadows', 1);
    } else {
      this.u1f(p, 'uShadows', 0);
    }
  }

  drawTerrain(list, env, underwater, cutout) {
    const gl = this.gl;
    const p = this.programs.chunk;
    if (!p) return;
    this.use(p);
    this.terrainUniforms(p, env, underwater);
    this.u1f(p, 'uBreakStage', -1);
    if (cutout) {
      this.u1f(p, 'uAlphaTest', 0.5);
      gl.disable(gl.CULL_FACE);       /* plants and leaves are two-sided */
      this.drawSections(p, 'cutout', list);
      gl.enable(gl.CULL_FACE);
    } else {
      this.u1f(p, 'uAlphaTest', 0);
      this.drawSections(p, 'opaque', list);
    }
  }

  drawWater(env, underwater, eye) {
    const gl = this.gl;
    const p = this.programs.water;
    if (!p) return;
    this.bindTarget(this.targets.scene, false);
    this.use(p);
    this.terrainUniforms(p, env, underwater);
    this.u1i(p, 'uRefraction', U_REFRACT);
    this.u1i(p, 'uNormalDepth', U_NORMDEPTH);
    this.bindTex(U_REFRACT, gl.TEXTURE_2D, this.targets.refract.color);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, this.targets.scene.color1);
    this.u1f(p, 'uSSR', this.quality.ssr ? 1 : 0);
    this.u2f(p, 'uResolution', this.width, this.height);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    this.drawSections(p, 'water', this.waterList);
    gl.enable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  /* --------------------------------------------------- entities --- */

  drawEntities(world, env, ui) {
    const p = this.programs.entity;
    if (!p) return;
    const mobs = ui.mobs || [];
    const items = ui.items || [];
    if (!mobs.length && !items.length) return;
    const gl = this.gl;
    this.use(p);
    this.umat(p, 'uViewProj', this.viewProj);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u3v(p, 'uFogColor', env.fogColor);
    this.u1f(p, 'uFogDensity', env.fogDensity);
    this.u1f(p, 'uTime', this.time);
    void world;
    void gl;
    /* Mob and item geometry is uploaded by the entity layer through
     * uploadEntityMesh; when it has not been wired up yet there is simply
     * nothing in the list and this costs one branch. */
    for (const e of mobs.concat(items)) {
      if (!e.mesh || !e.mesh.vao) continue;
      identity(this.model);
      this.model[12] = e.pos.x; this.model[13] = e.pos.y; this.model[14] = e.pos.z;
      this.umat(p, 'uModel', this.model);
      const lt = world.getLight(Math.floor(e.pos.x), Math.floor(e.pos.y) + 1, Math.floor(e.pos.z));
      this.u2f(p, 'uLightUV', lt.sky / 15, lt.block / 15);
      gl.bindVertexArray(e.mesh.vao);
      gl.drawElements(gl.TRIANGLES, e.mesh.count, e.mesh.type, 0);
    }
    gl.bindVertexArray(null);
  }

  drawParticles(system, env, eye) {
    const p = this.programs.particle;
    if (!p || !system || !system.count) return;
    const gl = this.gl;
    if (!this.particleVAO) {
      this.particleVAO = createDynamicVAO(gl, {
        stride: 40,
        vertexBytes: 40 * 4096,
        index: false,
        attribs: [
          { loc: 0, size: 3, type: 'FLOAT', offset: 0, divisor: 1 },
          { loc: 1, size: 2, type: 'FLOAT', offset: 12, divisor: 1 },
          { loc: 2, size: 4, type: 'FLOAT', offset: 20, divisor: 1 },
          { loc: 3, size: 1, type: 'FLOAT', offset: 36, divisor: 1 },
        ],
      });
    }
    const data = system.buildInstances ? system.buildInstances(eye) : null;
    if (!data || !data.count) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleVAO.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.array, 0, data.count * 10);

    this.use(p);
    this.umat(p, 'uViewProj', this.viewProj);
    this.umat(p, 'uView', this.view);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.bindVertexArray(this.particleVAO.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, data.count);
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  /*
   * The selection box, and the crack overlay on the block being mined. Both
   * are drawn as a unit cube scaled slightly larger than the block so the
   * wireframe does not z-fight with the face it is outlining.
   */
  drawOutline(hit, stage) {
    const gl = this.gl;
    const p = this.programs.outline;
    if (!p) return;
    if (!this.outline) this.outline = makeOutlineMesh(gl);
    this.use(p);
    identity(this.model);
    this.model[12] = hit.x; this.model[13] = hit.y; this.model[14] = hit.z;
    this.umat(p, 'uViewProj', this.viewProj);
    this.umat(p, 'uModel', this.model);
    this.u1f(p, 'uBreakStage', stage === undefined ? -1 : stage);
    this.u3f(p, 'uTint', 0, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.bindVertexArray(this.outline.vao);
    gl.drawArrays(gl.LINES, 0, this.outline.count);
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  /* ------------------------------------------------- post chain --- */

  renderSSAO() {
    const gl = this.gl;
    const p = this.programs.ssao;
    const b = this.programs.ssaoBlur;
    if (!p || !b) return null;
    gl.disable(gl.DEPTH_TEST);

    this.bindTarget(this.targets.ssao, false);
    this.use(p);
    this.u1i(p, 'uNormalDepth', U_NORMDEPTH);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, this.targets.scene.color1);
    this.umat(p, 'uProj', this.proj);
    this.umat(p, 'uView', this.view);
    this.u2f(p, 'uResolution', this.targets.ssao.width, this.targets.ssao.height);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uNear', 0.05);
    this.u1f(p, 'uFar', Math.max(64, this.quality.viewDistance * 16 + 40));
    this.fullscreen();

    this.bindTarget(this.targets.ssaoBlur, false);
    this.use(b);
    this.u1i(b, 'uSSAO', U_SSAO);
    this.bindTex(U_SSAO, gl.TEXTURE_2D, this.targets.ssao.color);
    this.u2f(b, 'uResolution', this.targets.ssao.width, this.targets.ssao.height);
    this.fullscreen();

    gl.enable(gl.DEPTH_TEST);
    return this.targets.ssaoBlur.color;
  }

  renderBloom() {
    const gl = this.gl;
    const bright = this.programs.bright;
    const blur = this.programs.blur;
    const up = this.programs.bloomUp;
    const mips = this.targets.bloom;
    if (!bright || !blur || !up || !mips || !mips.length) return null;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    this.bindTarget(mips[0], false);
    this.use(bright);
    this.u1i(bright, 'uScene', U_SCENE);
    this.bindTex(U_SCENE, gl.TEXTURE_2D, this.targets.scene.color);
    this.u2f(bright, 'uResolution', mips[0].width, mips[0].height);
    this.u1f(bright, 'uThreshold', 1.05);
    this.fullscreen();

    for (let i = 1; i < mips.length; i++) {
      this.bindTarget(mips[i], false);
      this.use(blur);
      this.u1i(blur, 'uScene', U_SCENE);
      this.bindTex(U_SCENE, gl.TEXTURE_2D, mips[i - 1].color);
      this.u2f(blur, 'uResolution', mips[i - 1].width, mips[i - 1].height);
      this.u2f(blur, 'uDirection', 1, 1);
      this.fullscreen();
    }
    /* Upsample with a tent filter and add, which is what makes the halo wide
     * and smooth instead of a stack of visible boxes. */
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = mips.length - 1; i > 0; i--) {
      this.bindTarget(mips[i - 1], false);
      this.use(up);
      this.u1i(up, 'uScene', U_SCENE);
      this.bindTex(U_SCENE, gl.TEXTURE_2D, mips[i].color);
      this.u2f(up, 'uResolution', mips[i].width, mips[i].height);
      this.u1f(up, 'uRadius', 1.0);
      this.fullscreen();
    }
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    return mips[0].color;
  }

  renderGodrays(env) {
    const gl = this.gl;
    const p = this.programs.godray;
    if (!p) return null;
    /* Project the sun. Behind the camera it contributes nothing and the march
     * would smear the wrong half of the screen. */
    const sd = env.sunDir;
    const vp = this.viewProj;
    const x = vp[0] * sd[0] + vp[4] * sd[1] + vp[8] * sd[2];
    const y = vp[1] * sd[0] + vp[5] * sd[1] + vp[9] * sd[2];
    const w = vp[3] * sd[0] + vp[7] * sd[1] + vp[11] * sd[2];
    if (w <= 0.0001) return null;
    const sx = (x / w) * 0.5 + 0.5;
    const sy = (y / w) * 0.5 + 0.5;
    if (sx < -0.55 || sx > 1.55 || sy < -0.55 || sy > 1.55) return null;

    gl.disable(gl.DEPTH_TEST);
    this.bindTarget(this.targets.godray, false);
    this.use(p);
    this.u1i(p, 'uScene', U_SCENE);
    this.bindTex(U_SCENE, gl.TEXTURE_2D, this.targets.scene.color);
    this.u1i(p, 'uNormalDepth', U_NORMDEPTH);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, this.targets.scene.color1);
    this.u2f(p, 'uSunScreen', sx, sy);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u1f(p, 'uRain', env.rain);
    this.u2f(p, 'uResolution', this.targets.godray.width, this.targets.godray.height);
    this.fullscreen();
    gl.enable(gl.DEPTH_TEST);
    return this.targets.godray.color;
  }

  composite(env, ssao, bloom, rays, underwater) {
    const gl = this.gl;
    const comp = this.programs.composite;
    const fxaa = this.programs.fxaa;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    const target = fxaa ? this.targets.ldr : null;
    this.bindTarget(target, false);
    if (!comp) { gl.enable(gl.DEPTH_TEST); return; }
    this.use(comp);
    this.u1i(comp, 'uScene', U_SCENE);
    this.bindTex(U_SCENE, gl.TEXTURE_2D, this.targets.scene.color);
    this.u1i(comp, 'uSSAO', U_SSAO);
    this.bindTex(U_SSAO, gl.TEXTURE_2D, ssao || this.targets.ssaoBlur.color);
    this.u1i(comp, 'uBloom', U_BLOOM);
    this.bindTex(U_BLOOM, gl.TEXTURE_2D, bloom || this.targets.bloom[0].color);
    this.u1i(comp, 'uNormalDepth', U_NORMDEPTH);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, rays || this.targets.godray.color);
    this.u1f(comp, 'uHasSSAO', ssao ? 1 : 0);
    this.u1f(comp, 'uHasBloom', bloom ? 1 : 0);
    this.u1f(comp, 'uHasRays', rays ? 1 : 0);
    this.u1f(comp, 'uExposure', env.exposure || 1);
    this.u1f(comp, 'uUnderwater', underwater);
    this.u1f(comp, 'uTime', this.time);
    this.u1f(comp, 'uRain', env.rain);
    this.u3v(comp, 'uFogColor', env.fogColor);
    this.u2f(comp, 'uResolution', this.width, this.height);
    this.fullscreen();

    if (fxaa) {
      this.bindTarget(null, false);
      this.use(fxaa);
      this.u1i(fxaa, 'uScene', U_SCENE);
      this.bindTex(U_SCENE, gl.TEXTURE_2D, this.targets.ldr.color);
      this.u2f(fxaa, 'uResolution', this.width, this.height);
      this.fullscreen();
    }
    gl.enable(gl.DEPTH_TEST);
  }

  /* ---------------------------------------------------------------- *
   * Self-inspection, for the smoke test
   *
   * Reading the canvas from outside is undefined once the frame has been
   * composited, so the summary is taken here, inside the frame, off the LDR
   * target that still exists.
   * ---------------------------------------------------------------- */

  requestCapture() { this._capture = true; }

  capture() {
    const gl = this.gl;
    const t = this.targets.ldr;
    if (!t) return;
    const w = Math.min(160, t.width), h = Math.min(100, t.height);
    const small = this.targets.ssao;
    void small;
    const px = new Uint8Array(t.width * t.height * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.readPixels(0, 0, t.width, t.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const stepX = Math.max(1, Math.floor(t.width / w));
    const stepY = Math.max(1, Math.floor(t.height / h));
    let n = 0, sr = 0, sg = 0, sb = 0, black = 0;
    let mn = 1, mx = 0;
    const lum = [];
    for (let y = 0; y < t.height; y += stepY) {
      for (let x = 0; x < t.width; x += stepX) {
        const i = (y * t.width + x) * 4;
        const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
        sr += r; sg += g; sb += b;
        const l = r * 0.21 + g * 0.72 + b * 0.07;
        lum.push(l);
        if (l < mn) mn = l;
        if (l > mx) mx = l;
        if (l < 0.02) black++;
        n++;
      }
    }
    const mean = lum.reduce((a, b) => a + b, 0) / n;
    const varr = lum.reduce((a, b) => a + (b - mean) * (b - mean), 0) / n;
    this.lastCapture = {
      mean: [sr / n, sg / n, sb / n],
      lum: mean, min: mn, max: mx,
      stdev: Math.sqrt(varr),
      black: black / n,
      samples: n,
    };
  }
}

/* ------------------------------------------------------------------ *
 * The selection wireframe
 * ------------------------------------------------------------------ */

function makeOutlineMesh(gl) {
  const e = 0.002;                  /* a hair outside the block, to beat z-fighting */
  const a = -e, b = 1 + e;
  const c = [
    [a, a, a], [b, a, a], [b, a, b], [a, a, b],
    [a, b, a], [b, b, a], [b, b, b], [a, b, b],
  ];
  const edges = [
    0, 1, 1, 2, 2, 3, 3, 0,
    4, 5, 5, 6, 6, 7, 7, 4,
    0, 4, 1, 5, 2, 6, 3, 7,
  ];
  const data = new Float32Array(edges.length * 3);
  for (let i = 0; i < edges.length; i++) data.set(c[edges[i]], i * 3);

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  gl.bindVertexArray(null);
  return { vao, vbo, count: edges.length };
}

export { TEXTURE_KEYS, TEX_SIZE };
