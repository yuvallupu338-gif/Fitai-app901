/*
 * renderer.js — Minecraft's geometry, a modern renderer's light.
 *
 * "The same game, better graphics" has a precise meaning here. Every block is
 * still a cube with a 16x16-derived texture on it and every colour still comes
 * from Minecraft's palette; what changes is what happens to the light between
 * the sun and the eye. Vanilla multiplies a texel by a light level. This does:
 *
 *    1 shadow      three cascades fitted to slices of the view frustum
 *    2 scene       HDR, two attachments: colour, and view normal + linear depth
 *    3 refraction  a copy of the scene for the water to look through
 *    4 water       refraction, screen-space reflection, depth absorption
 *    5 clouds      a raymarched slab, premultiplied
 *    6 particles   instanced, sorted, alpha
 *    7 ssao        contact shadows the cascades are far too coarse for
 *    8 bloom       a real mip chain, so glowstone glows
 *    9 godrays     a sunbeam through a cave mouth, which is the money shot
 *   10 composite   exposure, ACES, grain, vignette
 *   11 fxaa        to the screen
 *
 * The rule that keeps it honest: sky light from the vertex data gates the sun.
 * A cave at noon is dark not because a shadow map says so — it is nowhere near
 * fine enough for that — but because the mesher already knows no sky reaches
 * those faces. The cascades only have to handle the outdoors, which is what
 * they are good at.
 *
 * Every uniform write goes through a helper that skips a location the program
 * did not declare, so a shader with no use for uRain does not have to pretend.
 * The names, units and pass order are pinned in CONTRACTS.md section 15 and in
 * the header of shaders.js; where the two disagreed, the shader won, because
 * the shader is the thing that has to compile.
 */

import {
  createContext, createProgram, createArrayTexture, createTexture2D,
  createTarget, destroyTarget, createDepthTarget, destroyDepthTarget,
  createFullscreenVAO, createChunkVAO, destroyVAO,
} from '../core/gl.js';
import * as S from './shaders.js';
import { bakeAtlasStep, TEX_SIZE, TEXTURE_KEYS, texLayer } from './textures.js';
import { SECTION_H, SECTIONS } from '../world/chunk.js';
import { buildMobMesh, boneMatrices, ENTITY_BYTES, MAX_BONES } from './entitymesh.js';
import { blockDef } from '../world/blocks.js';
import { blockOf as itemBlock } from '../game/items.js';
import {
  mat4, identity, perspective, ortho, multiply, invert, lookAt, viewFromEuler,
  frustumFromMatrix, aabbInFrustum, DEG,
} from '../core/math.js';

const CASCADES = 3;
const SHADOW_SIZES = [0, 1024, 1536, 2048];

/* Texture units, fixed by the contract. */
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

    this.programs = {};
    this.compile();

    this.fsVAO = createFullscreenVAO(this.gl);
    this.targets = { bloom: [] };
    this.width = 0;
    this.height = 0;

    this.atlas = null;
    this.albedoTex = null;
    this.normalTex = null;
    this.merTex = null;
    this.noiseTex = null;

    this.proj = mat4();
    this.view = mat4();
    this.viewProj = mat4();
    this.invViewProj = mat4();
    this.model = mat4();
    this.planes = new Float32Array(24);
    this.shadowMats = new Float32Array(16 * CASCADES);
    this.cascadeSplits = new Float32Array(3);
    this.tmpA = mat4();
    this.tmpB = mat4();
    this.sub = mat4();
    this.camPos = new Float32Array(3);
    this.bones = new Float32Array(16 * MAX_BONES);
    for (let i = 0; i < MAX_BONES; i++) { this.bones[i * 16] = 1; this.bones[i * 16 + 5] = 1; this.bones[i * 16 + 10] = 1; this.bones[i * 16 + 15] = 1; }

    this.shadow = null;
    this.shadowSize = 0;
    this.far = 256;

    this.drawList = [];
    this.waterList = [];
    this.shadowList = [];
    this.shadowPlanes = new Float32Array(24);
    this.stats = { chunks: 0, sections: 0, tris: 0, draws: 0, ms: 0 };
    this.frames = 0;
    this.time = 0;
    this._capture = false;
    this.lastCapture = null;

    this.outline = null;
    this.breakMesh = null;
    this.breakKey = '';
    this.particleVAO = null;
    this.cornerVBO = null;
    this.mobVAOs = new Map();
    this.itemCubes = new Map();
    this.handCubes = new Map();
    this.handSwing = 0;

    const gl = this.gl;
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
    /* One broken shader costs its own effect, not the whole game. The error
     * carries the numbered source, so the console still names the line. */
    const P = (name, vs, fs) => {
      if (!vs || !fs) return null;
      try { return createProgram(gl, vs, fs, name); }
      catch (err) { console.error(err); return null; }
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
    this.failed = Object.keys(p).filter((k) => !p[k]);
  }

  u1f(p, n, v) { const l = p.u[n]; if (l) this.gl.uniform1f(l, v); }
  u1i(p, n, v) { const l = p.u[n]; if (l) this.gl.uniform1i(l, v); }
  u2f(p, n, a, b) { const l = p.u[n]; if (l) this.gl.uniform2f(l, a, b); }
  u3f(p, n, a, b, c) { const l = p.u[n]; if (l) this.gl.uniform3f(l, a, b, c); }
  u3v(p, n, v) { const l = p.u[n]; if (l && v) this.gl.uniform3f(l, v[0], v[1], v[2]); }
  u4f(p, n, a, b, c, d) { const l = p.u[n]; if (l) this.gl.uniform4f(l, a, b, c, d); }
  u3fv(p, n, v) { const l = p.u[n]; if (l) this.gl.uniform3fv(l, v); }
  umat(p, n, m) { const l = p.u[n]; if (l) this.gl.uniformMatrix4fv(l, false, m); }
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
  }

  /* ---------------------------------------------------------------- *
   * The atlas
   * ---------------------------------------------------------------- */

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
      /* Yield often enough that the loading bar actually paints; baking a
       * hundred and fifty materials in one go is indistinguishable from a hang. */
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

    /* RGBA8, not SRGB8: the shaders decode sRGB themselves, because the same
     * layers are also read as crack overlays and bare alpha masks. */
    this.albedoTex = createArrayTexture(gl, this.caps, TEX_SIZE, layers, result.albedo, {});
    this.normalTex = createArrayTexture(gl, this.caps, TEX_SIZE, layers, result.normal, { mag: gl.LINEAR });
    this.merTex = createArrayTexture(gl, this.caps, TEX_SIZE, layers, result.mer, { mag: gl.LINEAR });

    if (!this.noiseTex) this.noiseTex = this.makeNoise(256);
    if (!this.shadow) this.buildShadow();
    if (onProgress) onProgress(1, '');
    return this.atlas;
  }

  /*
   * The cloud noise. R and G hold two adjacent Z slices of one 3D value-noise
   * field, so the shader gets a 3D lookup out of a 2D texture by lerping
   * between the channels — the standard trick, and the reason the clouds cost
   * a few taps rather than a few dozen.
   */
  makeNoise(size) {
    const px = new Uint8Array(size * size * 4);
    const h3 = (x, y, z) => {
      let n = Math.imul(x & 1023, 0x27d4eb2d) ^ Math.imul(y & 1023, 0x165667b1)
        ^ Math.imul(z & 1023, 0x9e3779b1);
      n = Math.imul(n ^ (n >>> 15), 0x85ebca6b);
      n ^= n >>> 13;
      return (n >>> 0) / 4294967296;
    };
    const smooth3 = (x, y, z, cell) => {
      const m = Math.max(1, Math.round(size / cell));
      const w = (v) => ((v % m) + m) % m;
      const fx = x / cell, fy = y / cell;
      const x0 = Math.floor(fx), y0 = Math.floor(fy);
      const tx = fx - x0, ty = fy - y0;
      const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
      const a = h3(w(x0), w(y0), z), b = h3(w(x0 + 1), w(y0), z);
      const c = h3(w(x0), w(y0 + 1), z), d = h3(w(x0 + 1), w(y0 + 1), z);
      const t = a + (b - a) * sx, u = c + (d - c) * sx;
      return t + (u - t) * sy;
    };
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        px[i] = smooth3(x, y, 0, 32) * 255;
        px[i + 1] = smooth3(x, y, 1, 32) * 255;
        px[i + 2] = smooth3(x, y, 0, 8) * 255;
        px[i + 3] = smooth3(x, y, 1, 8) * 255;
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
    try { this.shadow = createDepthTarget(gl, size, CASCADES); }
    catch (err) { console.error(err); this.shadow = null; }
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

    for (const k of Object.keys(this.targets)) {
      if (k === 'bloom') { for (const b of this.targets.bloom) destroyTarget(gl, b); }
      else destroyTarget(gl, this.targets[k]);
    }
    this.targets = { bloom: [] };
    const t = this.targets;
    const hw = Math.max(1, w >> 1), hh = Math.max(1, h >> 1);

    t.scene = createTarget(gl, this.caps, w, h, { attachments: 2, float: true, depthTexture: true });
    t.refract = createTarget(gl, this.caps, w, h, { float: true });
    t.ssao = createTarget(gl, this.caps, hw, hh, { float: false });
    t.ssaoBlur = createTarget(gl, this.caps, hw, hh, { float: false });
    t.godray = createTarget(gl, this.caps, hw, hh, { float: true });
    t.ldr = createTarget(gl, this.caps, w, h, { float: false });

    let bw = hw, bh = hh;
    for (let i = 0; i < 5; i++) {
      t.bloom.push(createTarget(gl, this.caps, Math.max(1, bw), Math.max(1, bh), { float: true }));
      bw >>= 1; bh >>= 1;
      if (bw < 2 || bh < 2) break;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  bindTarget(t) {
    const gl = this.gl;
    if (t) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      gl.viewport(0, 0, t.width, t.height);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
    }
  }

  fullscreen() {
    const gl = this.gl;
    gl.bindVertexArray(this.fsVAO.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  /* A pass that draws colour only into the two-attachment scene target has to
   * say so, or attachment 1 fills with whatever the shader did not write and
   * SSAO eats the result. */
  colourOnly(on) {
    const gl = this.gl;
    gl.drawBuffers(on ? [gl.COLOR_ATTACHMENT0, gl.NONE]
      : [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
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
      ox: chunk.cx * 16, oy: sy * SECTION_H, oz: chunk.cz * 16,
      dist: 0,
    };
  }

  dropSection(chunk, sy) { this.uploadSection(chunk, sy, null); }

  drainRetired(world) {
    const gl = this.gl;
    const r = world.retired;
    if (!r) return;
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
    this.shadowList.length = 0;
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
        const dy = (y0 + 8) - camY;
        m.dist = dx * dx + dy * dy + dz * dz;
        /*
         * The shadow pass gets its own list, culled against the light rather
         * than the camera. A wall just off the left edge of the screen still
         * casts a shadow across what is on it, and culling the shadow pass by
         * the view frustum makes that shadow appear and vanish as the player
         * turns — which is far more distracting than the draw calls cost.
         */
        this.shadowList.push(m);
        if (!aabbInFrustum(this.planes, m.ox, y0, m.oz, m.ox + 16, y0 + SECTION_H, m.oz + 16)) continue;
        list.push(m);
        if (m.water) water.push(m);
        any = true;
      }
      if (any) chunks++;
    }
    /* Opaque front-to-back so the depth test rejects the most fragments;
     * water back-to-front so the blend composites correctly. */
    list.sort(byNear);
    water.sort(byFar);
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
   * Each cascade is an ortho box around a slice of the view frustum, sized by
   * the slice's bounding sphere so it does not change size as the camera
   * turns, and snapped to whole shadow texels so it does not crawl as the
   * camera moves. Skip either and the edges shimmer, which on a world made of
   * hard-edged cubes is impossible not to see.
   * ---------------------------------------------------------------- */

  buildCascades(camX, camY, camZ, fwd, aspect, env) {
    const near = 0.1;
    const far = Math.min(this.quality.viewDistance * 16, 200);
    const splits = [near, far * 0.07, far * 0.24, far];
    this.cascadeSplits[0] = splits[1];
    this.cascadeSplits[1] = splits[2];
    this.cascadeSplits[2] = splits[3];

    /* Below the horizon the moon takes over as the caster, so a full moon
     * still casts and a new moon does not have to be special-cased. */
    const sd = env.sunDir;
    const up = sd[1] > 0.02;
    const lx = up ? sd[0] : -sd[0];
    const ly = Math.max(0.12, up ? sd[1] : -sd[1]);
    const lz = up ? sd[2] : -sd[2];

    const tanY = Math.tan((this.quality.fov * DEG) / 2);
    const tanX = tanY * aspect;

    for (let c = 0; c < CASCADES; c++) {
      const n = splits[c], f = splits[c + 1];
      const mid = (n + f) * 0.5;
      const cx = camX + fwd[0] * mid;
      const cy = camY + fwd[1] * mid;
      const cz = camZ + fwd[2] * mid;
      const rf = Math.hypot(f * tanX, f * tanY, f);
      const radius = Math.ceil(Math.max(rf, (f - n) * 0.5) * 1.06);

      const texel = (radius * 2) / (this.shadowSize || 1024);
      const sx = Math.round(cx / texel) * texel;
      const sy = Math.round(cy / texel) * texel;
      const sz = Math.round(cz / texel) * texel;

      const dist = radius + 160;
      lookAt(this.tmpA, [sx + lx * dist, sy + ly * dist, sz + lz * dist], [sx, sy, sz], [0, 1, 0]);
      ortho(this.tmpB, -radius, radius, -radius, radius, 1, dist + radius + 220);
      multiply(this.tmpA, this.tmpB, this.tmpA);
      this.shadowMats.set(this.tmpA, c * 16);
    }
  }

  cullForShadow(out) {
    out.length = 0;
    const pl = this.shadowPlanes;
    for (const m of this.shadowList) {
      if (!aabbInFrustum(pl, m.ox, m.oy, m.oz, m.ox + 16, m.oy + SECTION_H, m.oz + 16)) continue;
      out.push(m);
    }
    return out;
  }

  renderShadows(list) {
    const gl = this.gl;
    const p = this.programs.shadow;
    if (!p || !this.shadow) return;

    this.use(p);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uRain', 0);

    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    /* Front-face culling pushes the acne onto back faces, which are never lit,
     * and lets the depth bias stay small enough that shadows still touch the
     * things casting them. */
    gl.cullFace(gl.FRONT);

    for (let c = 0; c < CASCADES; c++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadow.fbs[c]);
      gl.viewport(0, 0, this.shadow.size, this.shadow.size);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      for (let i = 0; i < 16; i++) this.sub[i] = this.shadowMats[c * 16 + i];
      this.umat(p, 'uViewProj', this.sub);
      /* Cull against this cascade's own box: the near cascade covers a few
       * metres and would otherwise redraw the entire view distance into it. */
      frustumFromMatrix(this.sub, this.shadowPlanes);
      const casters = this.cullForShadow(list);
      this.u1f(p, 'uAlphaTest', 0);
      this.drawSections(p, 'opaque', casters);
      this.u1f(p, 'uAlphaTest', 0.5);
      gl.disable(gl.CULL_FACE);
      this.drawSections(p, 'cutout', casters);
      gl.enable(gl.CULL_FACE);
    }
    gl.cullFace(gl.BACK);
  }

  /* ---------------------------------------------------------------- *
   * The frame
   * ---------------------------------------------------------------- */

  render(world, player, env, ui = {}) {
    const gl = this.gl;
    const t0 = performance.now();
    if (gl.isContextLost() || !this.atlas) return;
    this.resize();
    this.drainRetired(world);
    this.stats.tris = 0;
    this.stats.draws = 0;
    this.time += 1 / 60;

    /* The player reports its eye as a three-element array; everything else in
     * the game that has a position uses {x, y, z}. Convert once, here. */
    const cam = player.cameraPos ? player.cameraPos() : player.eyePos();
    const eye = cam.x !== undefined ? cam : { x: cam[0], y: cam[1], z: cam[2] };
    const aspect = this.width / this.height;
    const underwater = env.underwater ? 1 : 0;
    const fov = this.quality.fov * (player.fovMul || 1) * DEG;
    this.far = Math.max(64, this.quality.viewDistance * 16 + 48);

    perspective(this.proj, fov, aspect, 0.05, this.far);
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
    const shadowsOn = !!(this.shadow && this.quality.shadows > 0);
    if (shadowsOn) {
      this.buildCascades(eye.x, eye.y, eye.z, fwd, aspect, env);
      this.renderShadows(this.casterScratch || (this.casterScratch = []));
    }

    /* ---- 2. scene ------------------------------------------------- */
    this.bindTarget(this.targets.scene);
    this.colourOnly(false);
    gl.clearColor(0, 0, 0, 1);
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.BLEND);

    this.drawSky(env, underwater);
    this.drawTerrain(list, env, underwater, shadowsOn, false, -1);
    this.drawEntities(world, env, ui, shadowsOn);
    this.drawTerrain(list, env, underwater, shadowsOn, true, -1);
    if (ui.hit) this.drawBreak(world, ui, env, underwater, shadowsOn);

    /* ---- 3 and 4. water ------------------------------------------- */
    if (this.waterList.length) {
      this.copyScene();
      this.drawWater(env, underwater);
    }

    /* ---- 5 and 6. clouds, outline, particles ---------------------- */
    this.bindTarget(this.targets.scene);
    this.colourOnly(true);
    if (this.quality.clouds && !underwater) this.drawClouds(env);
    if (ui.hit) this.drawOutline(ui.hit);
    if (ui.particles) this.drawParticles(ui.particles, env, eye);
    this.colourOnly(false);

    /* ---- 7 to 11. the lens ---------------------------------------- */
    const ssao = this.quality.ssao ? this.renderSSAO() : null;
    const bloom = this.quality.bloom ? this.renderBloom() : null;
    const rays = this.quality.godrays ? this.renderGodrays(env, fwd) : null;
    this.composite(env, ssao, bloom, rays, underwater);

    /* ---- 12. the hand ---------------------------------------------- */
    this.handSwing = ui.breakStage >= 0
      ? (this.handSwing + 0.25) % 1
      : Math.max(0, this.handSwing - 0.12);
    if (ui.heldBlock) this.drawHand(world, player, env, ui.heldBlock);

    this.frames++;
    this.stats.ms = performance.now() - t0;
    if (this._capture) { this.capture(); this._capture = false; }
  }

  /* Blit the scene colour into the refraction target: what the water sees
   * through itself. */
  copyScene() {
    const gl = this.gl;
    const src = this.targets.scene;
    const dst = this.targets.refract;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, src.fb);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dst.fb);
    gl.blitFramebuffer(0, 0, src.width, src.height, 0, 0, dst.width, dst.height,
      gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /* --------------------------------------------------------- sky --- */

  drawSky(env, underwater) {
    const gl = this.gl;
    const p = this.programs.sky;
    if (!p) return;
    this.use(p);
    /*
     * The sky is a fullscreen triangle at the far plane, so its fragments sit
     * at depth exactly 1.0 — the same value the buffer was just cleared to,
     * which a LESS test rejects outright. It is drawn first and has nothing to
     * be occluded by, so the test comes off entirely rather than being
     * loosened to LEQUAL and left as a trap for the next pass.
     */
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    this.umat(p, 'uInvViewProj', this.invViewProj);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uMoonDir', env.moonDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uMoonColor', env.moonColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u3v(p, 'uSkyHorizon', env.skyHorizon);
    this.u3v(p, 'uFogColor', env.fogColor);
    this.u1f(p, 'uStarAlpha', env.starAlpha);
    this.u1f(p, 'uMoonPhase', env.moonPhaseT !== undefined ? env.moonPhaseT : env.moonPhase / 8);
    this.u1f(p, 'uRain', env.rain);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uUnderwater', underwater);
    this.u1f(p, 'uFar', this.far);
    this.u1f(p, 'uMoonLayer', texLayer('moon'));
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    this.fullscreen();
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
  }

  drawClouds(env) {
    const gl = this.gl;
    const p = this.programs.cloud;
    if (!p) return;
    this.use(p);
    this.umat(p, 'uInvViewProj', this.invViewProj);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u3v(p, 'uSkyHorizon', env.skyHorizon);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u1f(p, 'uRain', env.rain);
    this.u1f(p, 'uTime', this.time);
    this.u1i(p, 'uNoise', U_NOISE);
    this.bindTex(U_NOISE, gl.TEXTURE_2D, this.noiseTex);
    gl.depthMask(false);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    /* The cloud shader outputs premultiplied alpha, and does its own depth
     * rejection against MRT1 rather than against the depth buffer. */
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.fullscreen();
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.enable(gl.CULL_FACE);
    gl.depthMask(true);
  }

  /* ----------------------------------------------------- terrain --- */

  terrainUniforms(p, env, underwater, shadowsOn) {
    const gl = this.gl;
    this.umat(p, 'uViewProj', this.viewProj);
    this.umat(p, 'uView', this.view);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uMoonDir', env.moonDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uMoonColor', env.moonColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u3v(p, 'uSkyHorizon', env.skyHorizon);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u3v(p, 'uFogColor', env.fogColor);
    this.u1f(p, 'uFogDensity', env.fogDensity);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uRain', env.rain);
    this.u1f(p, 'uUnderwater', underwater);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.u1i(p, 'uNormalAtlas', U_NORMAL);
    this.u1i(p, 'uMerAtlas', U_MER);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    this.bindTex(U_NORMAL, gl.TEXTURE_2D_ARRAY, this.normalTex);
    this.bindTex(U_MER, gl.TEXTURE_2D_ARRAY, this.merTex);

    /* uShadowTexel of zero is how the shaders are told there is no map. */
    if (shadowsOn) {
      this.u1i(p, 'uShadowMap', U_SHADOW);
      this.bindTex(U_SHADOW, gl.TEXTURE_2D_ARRAY, this.shadow.tex);
      const l = p.u.uShadowMats;
      if (l) gl.uniformMatrix4fv(l, false, this.shadowMats);
      this.u3fv(p, 'uCascadeSplits', this.cascadeSplits);
      this.u1f(p, 'uShadowTexel', 1 / this.shadowSize);
    } else {
      this.u1f(p, 'uShadowTexel', 0);
    }
  }

  drawTerrain(list, env, underwater, shadowsOn, cutout, breakLayer) {
    const gl = this.gl;
    const p = this.programs.chunk;
    if (!p) return;
    this.use(p);
    this.terrainUniforms(p, env, underwater, shadowsOn);
    this.u1f(p, 'uBreakStage', breakLayer);
    if (cutout) {
      this.u1f(p, 'uAlphaTest', 0.5);
      gl.disable(gl.CULL_FACE);        /* plants and leaves are two-sided */
      this.drawSections(p, 'cutout', list);
      gl.enable(gl.CULL_FACE);
    } else {
      this.u1f(p, 'uAlphaTest', 0);
      this.drawSections(p, 'opaque', list);
    }
  }

  /*
   * The crack overlay. The block being mined is drawn a second time with
   * uBreakStage set to the crack layer, which the chunk shader multiplies over
   * the albedo. Coincident geometry, so the depth test has to be LEQUAL for
   * the second pass to survive.
   */
  drawBreak(world, ui, env, underwater, shadowsOn) {
    const stage = ui.breakStage;
    if (stage === undefined || stage < 0) return;
    const gl = this.gl;
    const p = this.programs.chunk;
    if (!p) return;
    const hit = ui.hit;
    const id = world.getBlock(hit.x, hit.y, hit.z);
    if (!id) return;

    const key = `${hit.x},${hit.y},${hit.z},${id}`;
    if (key !== this.breakKey) {
      if (this.breakMesh) destroyVAO(gl, this.breakMesh);
      this.breakMesh = buildBlockVAO(gl, id);
      this.breakKey = key;
    }
    if (!this.breakMesh) return;

    this.use(p);
    this.terrainUniforms(p, env, underwater, shadowsOn);
    this.u1f(p, 'uAlphaTest', 0);
    this.u1f(p, 'uBreakStage', texLayer('break_' + Math.max(0, Math.min(9, stage | 0))));
    const loc = p.u.uSectionOrigin;
    if (loc) gl.uniform3f(loc, hit.x, hit.y, hit.z);
    gl.depthFunc(gl.LEQUAL);
    gl.bindVertexArray(this.breakMesh.vao);
    gl.drawElements(gl.TRIANGLES, this.breakMesh.count, this.breakMesh.type, 0);
    gl.bindVertexArray(null);
    gl.depthFunc(gl.LESS);
  }

  drawWater(env, underwater) {
    const gl = this.gl;
    const p = this.programs.water;
    if (!p) return;
    this.bindTarget(this.targets.scene);
    this.colourOnly(true);
    this.use(p);
    this.umat(p, 'uViewProj', this.viewProj);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u3v(p, 'uSkyHorizon', env.skyHorizon);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u3v(p, 'uFogColor', env.fogColor);
    this.u1f(p, 'uFogDensity', env.fogDensity);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uRain', env.rain);
    this.u1f(p, 'uUnderwater', underwater);
    this.u1f(p, 'uSSR', this.quality.ssr ? 1 : 0);
    this.u2f(p, 'uResolution', this.width, this.height);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.u1i(p, 'uRefraction', U_REFRACT);
    this.u1i(p, 'uNormalDepth', U_NORMDEPTH);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    this.bindTex(U_REFRACT, gl.TEXTURE_2D, this.targets.refract.color);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, this.targets.scene.color1);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    this.drawSections(p, 'water', this.waterList);
    gl.enable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    this.colourOnly(false);
  }

  /* --------------------------------------------------- entities --- */

  /*
   * A mob's geometry is the same for every individual of its kind, so one VAO
   * per kind is built the first time one is seen and every pig after that is a
   * matrix palette and a draw call.
   */
  mobVAO(kind) {
    let v = this.mobVAOs.get(kind);
    if (v !== undefined) return v;
    const mesh = buildMobMesh(kind);
    v = mesh ? { ...makeEntityVAO(this.gl, mesh), mesh } : null;
    this.mobVAOs.set(kind, v);
    return v;
  }

  drawEntities(world, env, ui, shadowsOn) {
    const p = this.programs.entity;
    if (!p) return;
    const mobs = ui.mobs || [];
    const items = ui.items || [];
    if (!mobs.length && !items.length) return;
    const gl = this.gl;
    this.use(p);
    this.umat(p, 'uViewProj', this.viewProj);
    this.umat(p, 'uView', this.view);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u3v(p, 'uSkyHorizon', env.skyHorizon);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u3v(p, 'uFogColor', env.fogColor);
    this.u1f(p, 'uFogDensity', env.fogDensity);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uAlphaTest', 0.5);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.u1i(p, 'uMerAtlas', U_MER);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    this.bindTex(U_MER, gl.TEXTURE_2D_ARRAY, this.merTex);
    if (shadowsOn) {
      this.u1i(p, 'uShadowMap', U_SHADOW);
      this.bindTex(U_SHADOW, gl.TEXTURE_2D_ARRAY, this.shadow.tex);
      const l = p.u.uShadowMats;
      if (l) gl.uniformMatrix4fv(l, false, this.shadowMats);
      this.u3fv(p, 'uCascadeSplits', this.cascadeSplits);
      this.u1f(p, 'uShadowTexel', 1 / this.shadowSize);
    } else this.u1f(p, 'uShadowTexel', 0);

    const bonesLoc = p.u.uBones;
    for (const e of mobs) {
      const v = this.mobVAO(e.kind);
      if (!v) continue;
      /* The model is placed and turned here; the bones only ever do local limb
       * rotations, so a walk cycle is the same eight matrices whichever way
       * the mob happens to be facing. */
      yawTranslate(this.model, e.pos.x, e.pos.y, e.pos.z, e.yaw);
      this.umat(p, 'uModel', this.model);
      const lt = world.getLight(Math.floor(e.pos.x), Math.floor(e.pos.y) + 1, Math.floor(e.pos.z));
      this.u2f(p, 'uLightUV', lt.sky / 15, lt.block / 15);
      /* A mob flashes red for the fraction of a second after it is hit, which
       * is the only feedback that a swing connected. */
      const hurt = e.hurtTime > 0 ? Math.min(1, e.hurtTime * 2.5) : 0;
      this.u4f(p, 'uTint', 1, 0.32, 0.28, hurt * 0.7);
      if (bonesLoc) gl.uniformMatrix4fv(bonesLoc, false, boneMatrices(e, v.mesh, this.bones));
      gl.bindVertexArray(v.vao);
      gl.drawElements(gl.TRIANGLES, v.count, gl.UNSIGNED_SHORT, 0);
      this.stats.draws++;
    }

    /* Dropped items: a small cube of the block's own texture, bobbing and
     * turning, drawn with the terrain program because that is what it is. */
    if (items.length) this.drawDroppedItems(items, world, env, shadowsOn);
    gl.bindVertexArray(null);
  }

  drawDroppedItems(items, world, env, shadowsOn) {
    const gl = this.gl;
    const p = this.programs.chunk;
    if (!p) return;
    this.use(p);
    this.terrainUniforms(p, env, env.underwater ? 1 : 0, shadowsOn);
    this.u1f(p, 'uAlphaTest', 0.3);
    this.u1f(p, 'uBreakStage', -1);
    const loc = p.u.uSectionOrigin;
    gl.disable(gl.CULL_FACE);
    for (const it of items) {
      const id = it.blockId || (it.item && blockOfItem(it.item)) || 0;
      if (!id) continue;
      const v = this.itemCube(id);
      if (!v) continue;
      const bob = Math.sin((this.time + (it.spin || 0)) * 2.2) * 0.06;
      if (loc) gl.uniform3f(loc, it.pos.x - 0.125, it.pos.y + 0.06 + bob, it.pos.z - 0.125);
      gl.bindVertexArray(v.vao);
      gl.drawElements(gl.TRIANGLES, v.count, v.type, 0);
      this.stats.draws++;
    }
    gl.enable(gl.CULL_FACE);
  }

  itemCube(id) {
    let v = this.itemCubes.get(id);
    if (v !== undefined) return v;
    v = buildBlockVAO(this.gl, id, 0.25);
    this.itemCubes.set(id, v);
    return v;
  }

  drawParticles(system, env, eye) {
    const p = this.programs.particle;
    if (!p || !system || !system.count) return;
    const gl = this.gl;
    const data = system.buildInstances ? system.buildInstances(eye) : null;
    if (!data || !data.count) return;

    if (!this.particleVAO) this.particleVAO = this.makeParticleVAO(system.max || 4096);
    const cap = this.particleVAO.capacity;
    const n = Math.min(data.count, cap);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleVAO.instVBO);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.array, 0, n * 17);

    this.use(p);
    this.umat(p, 'uViewProj', this.viewProj);
    this.umat(p, 'uView', this.view);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u1f(p, 'uAlphaTest', 0.02);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(this.particleVAO.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    gl.bindVertexArray(null);
    gl.enable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    this.stats.draws++;
  }

  /* One static quad plus a big instance buffer: 17 floats per particle,
   * matching PARTICLE_VERT's declarations exactly. */
  makeParticleVAO(capacity) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const corner = new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]);
    const cVBO = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, cVBO);
    gl.bufferData(gl.ARRAY_BUFFER, corner, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);

    const stride = 17 * 4;
    const iVBO = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, iVBO);
    gl.bufferData(gl.ARRAY_BUFFER, capacity * stride, gl.DYNAMIC_DRAW);
    const attribs = [[1, 3, 0], [2, 4, 12], [3, 4, 28], [4, 4, 44], [5, 2, 60]];
    for (const [loc, size, off] of attribs) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, off);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return { vao, cVBO, instVBO: iVBO, capacity };
  }

  drawOutline(hit) {
    const gl = this.gl;
    const p = this.programs.outline;
    if (!p) return;
    if (!this.outline) this.outline = makeOutlineMesh(gl);
    this.use(p);
    identity(this.model);
    this.model[12] = hit.x; this.model[13] = hit.y; this.model[14] = hit.z;
    this.umat(p, 'uViewProj', this.viewProj);
    this.umat(p, 'uModel', this.model);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u4f(p, 'uTint', 0, 0, 0, 0.42);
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
    gl.disable(gl.BLEND);

    const t = this.targets.ssao;
    this.bindTarget(t);
    this.use(p);
    this.u1i(p, 'uNormalDepth', U_NORMDEPTH);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, this.targets.scene.color1);
    this.umat(p, 'uProj', this.proj);
    this.u2f(p, 'uResolution', t.width, t.height);
    this.u1f(p, 'uFar', this.far);
    this.u1f(p, 'uRadius', 0.65);
    this.u1f(p, 'uStrength', 1.0);
    this.fullscreen();

    this.bindTarget(this.targets.ssaoBlur);
    this.use(b);
    this.u1i(b, 'uSSAO', U_SSAO);
    this.u1i(b, 'uNormalDepth', U_NORMDEPTH);
    this.bindTex(U_SSAO, gl.TEXTURE_2D, t.color);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, this.targets.scene.color1);
    this.u2f(b, 'uPixel', 1 / t.width, 1 / t.height);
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
    if (!bright || !blur || !up || !mips.length) return null;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    this.bindTarget(mips[0]);
    this.use(bright);
    this.u1i(bright, 'uScene', U_SCENE);
    this.bindTex(U_SCENE, gl.TEXTURE_2D, this.targets.scene.color);
    this.u2f(bright, 'uPixel', 1 / this.width, 1 / this.height);
    this.u1f(bright, 'uThreshold', 1.0);
    this.u1f(bright, 'uSoftKnee', 0.6);
    this.fullscreen();

    for (let i = 1; i < mips.length; i++) {
      this.bindTarget(mips[i]);
      this.use(blur);
      this.u1i(blur, 'uBloom', U_BLOOM);
      this.bindTex(U_BLOOM, gl.TEXTURE_2D, mips[i - 1].color);
      this.u2f(blur, 'uPixel', 1 / mips[i - 1].width, 1 / mips[i - 1].height);
      this.fullscreen();
    }
    /* Upsample with a tent filter and add, which is what makes the halo wide
     * and smooth instead of a stack of visible boxes. */
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = mips.length - 1; i > 0; i--) {
      this.bindTarget(mips[i - 1]);
      this.use(up);
      this.u1i(up, 'uBloom', U_BLOOM);
      this.bindTex(U_BLOOM, gl.TEXTURE_2D, mips[i].color);
      this.u2f(up, 'uPixel', 1 / mips[i].width, 1 / mips[i].height);
      this.u1f(up, 'uRadius', 1.0);
      this.fullscreen();
    }
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    return mips[0].color;
  }

  renderGodrays(env, fwd) {
    const gl = this.gl;
    const p = this.programs.godray;
    if (!p) return null;
    /* Nothing to march when the sun is behind you or under the horizon. */
    const sd = env.sunDir;
    if (sd[1] < -0.08) return null;
    if (sd[0] * fwd[0] + sd[1] * fwd[1] + sd[2] * fwd[2] < 0.05) return null;

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    this.bindTarget(this.targets.godray);
    this.use(p);
    this.u1i(p, 'uScene', U_SCENE);
    this.bindTex(U_SCENE, gl.TEXTURE_2D, this.targets.scene.color);
    this.u1i(p, 'uNormalDepth', U_NORMDEPTH);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, this.targets.scene.color1);
    this.umat(p, 'uViewProj', this.viewProj);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u1f(p, 'uRain', env.rain);
    this.u1f(p, 'uFar', this.far);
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

    this.bindTarget(fxaa ? this.targets.ldr : null);
    if (!comp) { gl.enable(gl.DEPTH_TEST); return; }
    this.use(comp);
    this.u1i(comp, 'uScene', U_SCENE);
    this.bindTex(U_SCENE, gl.TEXTURE_2D, this.targets.scene.color);
    this.u1i(comp, 'uSSAO', U_SSAO);
    this.bindTex(U_SSAO, gl.TEXTURE_2D, ssao || this.white());
    this.u1i(comp, 'uBloom', U_BLOOM);
    this.bindTex(U_BLOOM, gl.TEXTURE_2D, bloom || this.black());
    this.u1i(comp, 'uGodrays', U_NORMDEPTH);
    this.bindTex(U_NORMDEPTH, gl.TEXTURE_2D, rays || this.black());
    this.u1f(comp, 'uBloomAmount', bloom ? 0.055 : 0);
    this.u1f(comp, 'uExposure', env.exposure || 1);
    this.u1f(comp, 'uUnderwater', underwater);
    this.u1f(comp, 'uTime', this.time);
    this.u1f(comp, 'uRain', env.rain);
    this.u1f(comp, 'uVignette', 0.32);
    this.u1f(comp, 'uGrain', 0.022);
    this.u3v(comp, 'uFogColor', env.fogColor);
    this.u2f(comp, 'uResolution', this.width, this.height);
    this.fullscreen();

    if (fxaa) {
      this.bindTarget(null);
      this.use(fxaa);
      this.u1i(fxaa, 'uScene', U_SCENE);
      this.bindTex(U_SCENE, gl.TEXTURE_2D, this.targets.ldr.color);
      this.u2f(fxaa, 'uPixel', 1 / this.width, 1 / this.height);
      this.fullscreen();
    }
    gl.enable(gl.DEPTH_TEST);
  }

  /* ---------------------------------------------------------------- *
   * The held block
   *
   * The last thing drawn, over the finished frame with the depth cleared —
   * which is exactly how the original does it, and for the same reason: the
   * hand must never clip into a wall the player is standing against.
   *
   * The cube is placed in world space every frame from the camera's own
   * basis, so it inherits the world's lighting: it goes dark in a cave and
   * warm near a torch, because uLightUV is sampled at the player. That one
   * detail is most of what makes a held block feel attached to the scene
   * rather than pasted on it.
   * ---------------------------------------------------------------- */

  drawHand(world, player, env, blockId) {
    const p = this.programs.entity;
    if (!p || !blockId) return;
    const gl = this.gl;
    let v = this.handCubes.get(blockId);
    if (v === undefined) {
      v = makeHandCube(gl, blockId);
      this.handCubes.set(blockId, v);
    }
    if (!v) return;

    const cam = player.cameraPos ? player.cameraPos() : player.eyePos();
    const ex = cam.x !== undefined ? cam.x : cam[0];
    const ey = cam.y !== undefined ? cam.y : cam[1];
    const ez = cam.z !== undefined ? cam.z : cam[2];
    const cy = Math.cos(player.yaw), sy = Math.sin(player.yaw);
    const cp = Math.cos(player.pitch), sp = Math.sin(player.pitch);
    const fwd = [sy * cp, sp, cy * cp];
    const right = [cy, 0, -sy];
    const up = [-sy * sp, cp, -cy * sp];

    /* Down-right of the view, swaying with the walk, dipping with the swing. */
    const bobX = player.bob ? player.bob.x * 2.5 : 0;
    const bobY = player.bob ? player.bob.y * 2.5 : 0;
    const swing = this.handSwing || 0;
    const dip = Math.sin(Math.min(1, swing) * Math.PI) * 0.22;
    const ox = ex + fwd[0] * 0.62 + right[0] * (0.38 + bobX) + up[0] * (-0.34 + bobY - dip);
    const oy = ey + fwd[1] * 0.62 + right[1] * (0.38 + bobX) + up[1] * (-0.34 + bobY - dip);
    const oz = ez + fwd[2] * 0.62 + right[2] * (0.38 + bobX) + up[2] * (-0.34 + bobY - dip);

    /* The camera basis, scaled, with a fixed friendly turn so two faces show. */
    const a = 0.55, m = this.model;
    const ca = Math.cos(0.65), sa = Math.sin(0.65);
    const rx = [right[0] * ca - fwd[0] * sa, right[1] * ca - fwd[1] * sa, right[2] * ca - fwd[2] * sa];
    const rz = [right[0] * sa + fwd[0] * ca, right[1] * sa + fwd[1] * ca, right[2] * sa + fwd[2] * ca];
    m[0] = rx[0] * a; m[1] = rx[1] * a; m[2] = rx[2] * a; m[3] = 0;
    m[4] = up[0] * a; m[5] = up[1] * a; m[6] = up[2] * a; m[7] = 0;
    m[8] = rz[0] * a; m[9] = rz[1] * a; m[10] = rz[2] * a; m[11] = 0;
    m[12] = ox; m[13] = oy; m[14] = oz; m[15] = 1;

    gl.clear(gl.DEPTH_BUFFER_BIT);
    this.use(p);
    this.umat(p, 'uViewProj', this.viewProj);
    this.umat(p, 'uView', this.view);
    this.umat(p, 'uModel', m);
    this.u3v(p, 'uCamPos', this.camPos);
    this.u3v(p, 'uSunDir', env.sunDir);
    this.u3v(p, 'uSunColor', env.sunColor);
    this.u3v(p, 'uSkyTop', env.skyTop);
    this.u3v(p, 'uSkyHorizon', env.skyHorizon);
    this.u3v(p, 'uAmbient', env.ambient);
    this.u3v(p, 'uFogColor', env.fogColor);
    this.u1f(p, 'uFogDensity', 0);
    this.u1f(p, 'uTime', this.time);
    this.u1f(p, 'uAlphaTest', 0.4);
    this.u1f(p, 'uShadowTexel', 0);
    const lt = world.getLight(Math.floor(ex), Math.floor(ey), Math.floor(ez));
    this.u2f(p, 'uLightUV', lt.sky / 15, lt.block / 15);
    this.u4f(p, 'uTint', 1, 1, 1, 0);
    const bl = p.u.uBones;
    if (bl) gl.uniformMatrix4fv(bl, false, this.bones);
    this.u1i(p, 'uAtlas', U_ALBEDO);
    this.u1i(p, 'uMerAtlas', U_MER);
    this.bindTex(U_ALBEDO, gl.TEXTURE_2D_ARRAY, this.albedoTex);
    this.bindTex(U_MER, gl.TEXTURE_2D_ARRAY, this.merTex);
    gl.bindVertexArray(v.vao);
    gl.drawElements(gl.TRIANGLES, v.count, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
  }

  /* One-pixel stand-ins, so a disabled effect still has something to sample
   * and the composite shader needs no branch for it. */
  white() {
    if (!this._white) this._white = createTexture2D(this.gl, 1, 1, new Uint8Array([255, 255, 255, 255]), { clamp: true });
    return this._white;
  }
  black() {
    if (!this._black) this._black = createTexture2D(this.gl, 1, 1, new Uint8Array([0, 0, 0, 255]), { clamp: true });
    return this._black;
  }

  /* ---------------------------------------------------------------- *
   * Self-inspection, for the smoke test
   * ---------------------------------------------------------------- */

  requestCapture() { this._capture = true; }

  capture() {
    const gl = this.gl;
    const t = this.targets.ldr;
    if (!t) return;
    const px = new Uint8Array(t.width * t.height * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.readPixels(0, 0, t.width, t.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const stepX = Math.max(1, Math.floor(t.width / 160));
    const stepY = Math.max(1, Math.floor(t.height / 100));
    let n = 0, sr = 0, sg = 0, sb = 0, black = 0, sum = 0, sum2 = 0;
    let mn = 1, mx = 0;
    for (let y = 0; y < t.height; y += stepY) {
      for (let x = 0; x < t.width; x += stepX) {
        const i = (y * t.width + x) * 4;
        const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
        sr += r; sg += g; sb += b;
        const l = r * 0.21 + g * 0.72 + b * 0.07;
        sum += l; sum2 += l * l;
        if (l < mn) mn = l;
        if (l > mx) mx = l;
        if (l < 0.02) black++;
        n++;
      }
    }
    const mean = sum / n;
    this.lastCapture = {
      mean: [sr / n, sg / n, sb / n],
      lum: mean, min: mn, max: mx,
      stdev: Math.sqrt(Math.max(0, sum2 / n - mean * mean)),
      black: black / n,
      samples: n,
    };
  }
}

/* Translate and turn, without composing two matrices to do it. */
function yawTranslate(m, x, y, z, yaw) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  m[0] = c; m[1] = 0; m[2] = -s; m[3] = 0;
  m[4] = 0; m[5] = 1; m[6] = 0; m[7] = 0;
  m[8] = s; m[9] = 0; m[10] = c; m[11] = 0;
  m[12] = x; m[13] = y; m[14] = z; m[15] = 1;
}

/* The entity vertex: position, normal, uv, part index, atlas layer. */
function makeEntityVAO(gl, mesh) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
  const layout = [[0, 3, 0], [1, 3, 12], [2, 2, 24], [3, 1, 32], [4, 1, 36]];
  for (const [loc, size, off] of layout) {
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, ENTITY_BYTES, off);
  }
  const ibo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  return { vao, vbo, ibo, count: mesh.count };
}

/*
 * A unit cube in the ENTITY layout, textured per face from the block's own
 * atlas layers, centred on its origin so the hand matrix can spin it.
 */
function makeHandCube(gl, blockId) {
  const def = blockDef(blockId);
  if (!def || def.render === 'none') return null;
  const texFor = (f) => {
    const t = def.tex;
    if (f === 2) return t.top;
    if (f === 3) return t.bottom;
    if (f === 4) return t.south || t.side;
    if (f === 5) return t.north || t.side;
    if (f === 0) return t.east || t.side;
    return t.west || t.side;
  };
  const CORNERS = [
    [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]],
    [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]],
    [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]],
    [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]],
    [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]],
  ];
  const NORMALS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const verts = new Float32Array(24 * 10);
  const idx = new Uint16Array(36);
  let vi = 0, ii = 0;
  for (let f = 0; f < 6; f++) {
    const layer = texLayer(texFor(f));
    const n = NORMALS[f];
    const uvAxis = (f === 2 || f === 3) ? [0, 2] : (f === 0 || f === 1) ? [2, 1] : [0, 1];
    const base = vi / 10;
    for (let k = 0; k < 4; k++) {
      const c = CORNERS[f][k];
      verts[vi++] = c[0] - 0.5; verts[vi++] = c[1] - 0.5; verts[vi++] = c[2] - 0.5;
      verts[vi++] = n[0]; verts[vi++] = n[1]; verts[vi++] = n[2];
      verts[vi++] = c[uvAxis[0]]; verts[vi++] = 1 - c[uvAxis[1]];
      verts[vi++] = 0; verts[vi++] = layer;
    }
    idx[ii++] = base; idx[ii++] = base + 1; idx[ii++] = base + 2;
    idx[ii++] = base; idx[ii++] = base + 2; idx[ii++] = base + 3;
  }
  return makeEntityVAO(gl, { vertices: verts, indices: idx, count: 36 });
}

/* An item entity carries an item id; the cube it is drawn as needs a block. */
function blockOfItem(itemId) {
  try { return itemBlock(itemId); } catch { return 0; }
}

function byNear(a, b) { return a.dist - b.dist; }
function byFar(a, b) { return b.dist - a.dist; }

/* ------------------------------------------------------------------ *
 * Two small meshes the renderer owns
 * ------------------------------------------------------------------ */

function makeOutlineMesh(gl) {
  const e = 0.002;                  /* a hair outside the block, to beat z-fighting */
  const a = -e, b = 1 + e;
  const c = [
    [a, a, a], [b, a, a], [b, a, b], [a, a, b],
    [a, b, a], [b, b, a], [b, b, b], [a, b, b],
  ];
  const edges = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7];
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

/*
 * One block, in the chunk vertex format, for the crack overlay pass. Full
 * light and no occlusion: the cracks are drawn over an already-lit block and
 * only the albedo multiply matters.
 */
const FACE_CORNERS = [
  [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]],
  [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]],
  [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]],
  [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]],
  [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]],
  [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]],
];

function buildBlockVAO(gl, id, scale = 1) {
  const def = blockDef(id);
  if (!def || def.render === 'none') return null;
  const V = 20;
  const buf = new ArrayBuffer(24 * V);
  const u8 = new Uint8Array(buf);
  const u16 = new Uint16Array(buf);
  const idx = new Uint16Array(36);
  const texFor = (f) => {
    const t = def.tex;
    if (f === 2) return t.top;
    if (f === 3) return t.bottom;
    if (f === 4) return t.south || t.side;
    if (f === 5) return t.north || t.side;
    if (f === 0) return t.east || t.side;
    return t.west || t.side;
  };

  let v = 0, i = 0;
  for (let f = 0; f < 6; f++) {
    const layer = texLayer(texFor(f));
    const uvAxis = (f === 2 || f === 3) ? [0, 2] : (f === 0 || f === 1) ? [2, 1] : [0, 1];
    for (let k = 0; k < 4; k++) {
      const c = FACE_CORNERS[f][k];
      const o = v * V, h = o >> 1;
      u16[h] = c[0] * 256 * scale; u16[h + 1] = c[1] * 256 * scale; u16[h + 2] = c[2] * 256 * scale;
      u16[h + 3] = layer;
      u8[o + 8] = c[uvAxis[0]] * 16;
      u8[o + 9] = c[uvAxis[1]] * 16;
      u8[o + 10] = 15; u8[o + 11] = 15;
      u8[o + 12] = f; u8[o + 13] = 3;
      u8[o + 14] = 255; u8[o + 15] = 255; u8[o + 16] = 255; u8[o + 17] = 255;
      v++;
    }
    const b = v - 4;
    idx[i++] = b; idx[i++] = b + 1; idx[i++] = b + 2;
    idx[i++] = b; idx[i++] = b + 2; idx[i++] = b + 3;
  }
  return createChunkVAO(gl, buf, idx, 36);
}

export { TEXTURE_KEYS, TEX_SIZE };
