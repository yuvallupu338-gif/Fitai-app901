/*
 * gl.js — the thin layer between this game and WebGL2.
 *
 * Not a framework, and deliberately not a scene graph. It creates the context,
 * compiles programs and introspects their uniforms once so call sites can write
 * `p.u.uViewProj` instead of hoarding locations by hand, and it builds the four
 * kinds of object the renderer needs: array textures, render targets, shadow
 * depth arrays, and vertex arrays.
 *
 * WebGL2 is required and not polyfilled. The WebGL1 path would cost the 2D
 * array textures, the multiple render targets and the float framebuffers that
 * the entire look depends on, and every device that can run this at a playable
 * frame rate has had WebGL2 for years.
 *
 * Nothing here runs at module scope. There is no GL object until someone hands
 * this file a canvas, which is what lets the whole project be imported and
 * parsed under Node with no DOM.
 *
 * The chunk vertex layout in `createChunkVAO` is the one place where this file
 * has an opinion it did not invent: it is CONTRACTS.md section 8, byte for
 * byte, with the fixed attribute locations from section 15. If the mesher and
 * this function ever disagree the world renders as confetti, so both cite the
 * same table rather than deriving it from each other.
 */

/* ------------------------------------------------------------------ *
 * Context
 * ------------------------------------------------------------------ */

export function createContext(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,          /* the post chain resolves its own AA, in FXAA */
    depth: true,
    stencil: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: false,
    /* No `desynchronized`. It shaves a frame of latency on desktop and has a
     * history of producing a blank canvas on mobile Safari, which is not a
     * trade worth making for a game meant to be playable on a phone. */
  });
  if (!gl) return null;

  /*
   * Float colour targets carry the HDR scene, the bloom chain and the
   * normal/depth buffer. Without them the renderer has to fall back to 8-bit,
   * which loses the blown-out sun and makes the SSAO depth term quantise into
   * bands — so ask, record the answer, and let the renderer adapt.
   */
  const caps = {
    colorFloat: !!gl.getExtension('EXT_color_buffer_float'),
    floatLinear: !!gl.getExtension('OES_texture_float_linear'),
    aniso: gl.getExtension('EXT_texture_filter_anisotropic'),
    maxAniso: 1,
    maxTexSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
    maxLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS),
    /* Depth textures and DEPTH_COMPONENT32F are core in WebGL2; the flag exists
     * so the renderer can say what it needs without knowing that. */
    depthTexture: true,
  };
  if (caps.aniso) {
    caps.maxAniso = gl.getParameter(caps.aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
  }
  return { gl, caps };
}

/* ------------------------------------------------------------------ *
 * Programs
 * ------------------------------------------------------------------ */

function compile(gl, type, src, label) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || '';
    /* Number the source so the driver's "ERROR: 0:214" points at a line you can
     * actually find. Worth every byte the first time a shader breaks. */
    const numbered = src.split('\n')
      .map((l, i) => String(i + 1).padStart(4, ' ') + ' | ' + l).join('\n');
    gl.deleteShader(sh);
    throw new Error('shader compile failed (' + label + '):\n' + log + '\n' + numbered);
  }
  return sh;
}

/*
 * Compile, link, and build the uniform map. Attribute locations are fixed in
 * the shader sources with `layout(location = N)` rather than bound here, so a
 * chunk VAO built for one program works with every other chunk program — which
 * is what lets the shadow pass reuse the terrain VAOs without rebuilding them.
 */
export function createProgram(gl, vsSrc, fsSrc, label = 'program') {
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc, label + '.vert');
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc, label + '.frag');
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error('program link failed (' + label + '): ' + log);
  }

  const u = Object.create(null);
  const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(prog, i);
    if (!info) continue;
    u[info.name] = gl.getUniformLocation(prog, info.name);
    /* Arrays come back named "uShadowMats[0]". Store the bare name as well, so
     * the renderer can upload all three cascade matrices in one
     * uniformMatrix4fv without knowing how the driver spelled it. Individual
     * elements past [0] are queried on demand below. */
    const m = /^(.*)\[0\]$/.exec(info.name);
    if (m) {
      u[m[1]] = u[info.name];
      for (let k = 1; k < info.size; k++) {
        const el = m[1] + '[' + k + ']';
        const loc = gl.getUniformLocation(prog, el);
        if (loc) u[el] = loc;
      }
    }
  }

  const a = Object.create(null);
  const an = gl.getProgramParameter(prog, gl.ACTIVE_ATTRIBUTES);
  for (let i = 0; i < an; i++) {
    const info = gl.getActiveAttrib(prog, i);
    if (!info) continue;
    a[info.name] = gl.getAttribLocation(prog, info.name);
  }

  return { prog, u, a, label, use: () => gl.useProgram(prog) };
}

/* ------------------------------------------------------------------ *
 * Textures
 * ------------------------------------------------------------------ */

/*
 * The block atlas: a 2D array texture, one square layer per texture key.
 *
 * An array is used instead of a packed atlas for one reason, and it is the
 * reason every voxel game with a packed atlas has a bleeding problem: a layer
 * has its own edges, so mipmaps and 16x anisotropy never sample a neighbouring
 * tile. Stone stays stone at the horizon instead of turning into a grey-brown
 * average of whatever happened to be drawn next to it.
 *
 * `pixels` may be one flat Uint8Array of `layers * size * size * 4` bytes, laid
 * out layer after layer — which is exactly what `render/textures.js` bakeAtlas
 * returns — or an array of per-layer views.
 *
 * Filtering is the Minecraft compromise: NEAREST magnification, because crisp
 * texels are the whole visual identity and a blurred close-up block looks
 * wrong immediately; trilinear minification, because a 64x64 texture at forty
 * blocks distance without mipmaps is a field of crawling noise.
 */
export function createArrayTexture(gl, caps, size, layers, pixels, opts = {}) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);

  const mips = opts.mips !== false;
  const levels = mips ? Math.floor(Math.log2(size)) + 1 : 1;
  const internal = opts.srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8;
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, internal, size, size, layers);

  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  if (pixels) {
    if (Array.isArray(pixels)) {
      for (let i = 0; i < layers; i++) {
        if (!pixels[i]) continue;
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, size, size, 1,
          gl.RGBA, gl.UNSIGNED_BYTE, pixels[i]);
      }
    } else {
      /* One upload for the whole stack. */
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, size, size, layers,
        gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
  }
  if (mips) gl.generateMipmap(gl.TEXTURE_2D_ARRAY);

  const min = opts.min !== undefined ? opts.min
    : (mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  const mag = opts.mag !== undefined ? opts.mag : gl.NEAREST;
  const wrap = opts.wrap !== undefined ? opts.wrap : gl.REPEAT;
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, min);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, mag);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, wrap);
  if (caps && caps.aniso && mips) {
    gl.texParameterf(gl.TEXTURE_2D_ARRAY, caps.aniso.TEXTURE_MAX_ANISOTROPY_EXT,
      Math.min(opts.aniso || 16, caps.maxAniso));
  }

  gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  return tex;
}

export function createTexture2D(gl, w, h, pixels, opts = {}) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  const internal = opts.srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8;
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0,
    gl.RGBA, gl.UNSIGNED_BYTE, pixels || null);

  const nearest = !!opts.nearest;
  const mips = !!opts.mips;
  if (mips) gl.generateMipmap(gl.TEXTURE_2D);
  const min = opts.min !== undefined ? opts.min
    : (mips ? (nearest ? gl.NEAREST_MIPMAP_LINEAR : gl.LINEAR_MIPMAP_LINEAR)
            : (nearest ? gl.NEAREST : gl.LINEAR));
  const mag = opts.mag !== undefined ? opts.mag : (nearest ? gl.NEAREST : gl.LINEAR);
  const wrap = opts.wrap !== undefined ? opts.wrap
    : (opts.clamp ? gl.CLAMP_TO_EDGE : gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mag);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);

  gl.bindTexture(gl.TEXTURE_2D, null);
  return tex;
}

/* ------------------------------------------------------------------ *
 * Render targets
 * ------------------------------------------------------------------ */

function colorAttachment(gl, float, w, h, filter, wrap) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, float ? gl.RGBA16F : gl.RGBA8, w, h, 0,
    gl.RGBA, float ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  return t;
}

/*
 * A framebuffer with one or two colour attachments.
 *
 * Two is the scene pass: attachment 0 is HDR colour, attachment 1 packs the
 * view-space normal and linear depth for SSAO, the water refraction and the
 * god rays. Writing both in the terrain pass is free compared with a separate
 * depth prepass, and it is the difference between an SSAO that follows block
 * edges and one that guesses from depth alone.
 *
 * `opts.depth` attaches a renderbuffer, which is what you want when nothing
 * samples the depth; `opts.depthTexture` attaches a DEPTH_COMPONENT24 texture
 * instead, for the passes that do.
 */
export function createTarget(gl, caps, w, h, opts = {}) {
  const float = opts.float !== false && !!(caps && caps.colorFloat);
  const filter = opts.nearest ? gl.NEAREST
    : (float && caps && !caps.floatLinear ? gl.NEAREST : gl.LINEAR);
  const wrap = opts.wrap !== undefined ? opts.wrap : gl.CLAMP_TO_EDGE;
  const count = Math.max(1, Math.min(2, opts.attachments || 1));

  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);

  const colors = [];
  const draws = [];
  for (let i = 0; i < count; i++) {
    const t = colorAttachment(gl, float, w, h, filter, wrap);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
    colors.push(t);
    draws.push(gl.COLOR_ATTACHMENT0 + i);
  }
  gl.drawBuffers(draws);

  let depth = null, depthTex = null;
  if (opts.depthTexture) {
    depthTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, depthTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0,
      gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
  } else if (opts.depth) {
    depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  }

  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    for (const t of colors) gl.deleteTexture(t);
    if (depthTex) gl.deleteTexture(depthTex);
    if (depth) gl.deleteRenderbuffer(depth);
    gl.deleteFramebuffer(fb);
    throw new Error('framebuffer incomplete: 0x' + status.toString(16));
  }

  /* `color` is attachment 0 under its old name; every pass that only has one
   * attachment reads it and never learns that `colors` exists. */
  return { fb, colors, color: colors[0], color1: colors[1] || null,
    depth, depthTex, width: w, height: h, float };
}

export function destroyTarget(gl, t) {
  if (!t) return;
  gl.deleteFramebuffer(t.fb);
  for (const c of t.colors || []) gl.deleteTexture(c);
  if (t.depthTex) gl.deleteTexture(t.depthTex);
  if (t.depth) gl.deleteRenderbuffer(t.depth);
}

/*
 * The shadow cascades: one DEPTH_COMPONENT32F array texture, one framebuffer
 * per layer, sampled as a comparison sampler so the hardware does a bilinear
 * 2x2 percentage-closer fetch for free. That free filtering is why the shadow
 * edges are soft at all — the fragment shader's own PCF kernel then only has to
 * widen it, not invent it.
 *
 * 32F rather than 24-bit because the far cascade covers a couple of hundred
 * blocks and 24 bits of a very shallow ortho range acnes badly on flat ground,
 * which on a world made of flat ground is not a subtle artefact.
 *
 * Declared in GLSL as `uniform highp sampler2DArrayShadow uShadowMap;` and
 * sampled with `texture(uShadowMap, vec4(uv, layer, compareDepth))`.
 */
export function createDepthTarget(gl, size, layers = 3) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.DEPTH_COMPONENT32F, size, size, layers);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  /* Clamp to edge, and let the shader treat "outside the cascade" as lit; a
   * repeating shadow map tiles the world with ghost shadows. */
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);

  const fbs = [];
  for (let i = 0; i < layers; i++) {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, tex, 0, i);
    /* No colour attachment at all: depth-only is roughly twice the fill rate,
     * and the shadow pass has nothing to say in colour. */
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      for (const f of fbs) gl.deleteFramebuffer(f);
      gl.deleteFramebuffer(fb);
      gl.deleteTexture(tex);
      throw new Error('shadow framebuffer incomplete: 0x' + status.toString(16));
    }
    fbs.push(fb);
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  return { tex, fbs, fb: fbs[0], size, layers };
}

export function destroyDepthTarget(gl, t) {
  if (!t) return;
  for (const f of t.fbs) gl.deleteFramebuffer(f);
  gl.deleteTexture(t.tex);
}

/* ------------------------------------------------------------------ *
 * Geometry
 * ------------------------------------------------------------------ */

/*
 * One oversized triangle instead of two, for every fullscreen pass.
 *
 * A quad's diagonal is a real cost: the GPU shades 2x2 quads of pixels, and
 * every pixel straddling the seam is shaded twice. It also produces a faint
 * visible crease in any pass whose derivative changes across it, which for the
 * god rays is a diagonal line down the middle of the sky. One triangle
 * covering the whole viewport has neither problem, and since the vertex shader
 * derives its position from gl_VertexID there is no buffer to bind at all —
 * just an empty VAO to satisfy the driver.
 */
export function createFullscreenVAO(gl) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindVertexArray(null);
  return { vao, vbo: null, ibo: null, count: 3, type: 0 };
}

/*
 * CONTRACTS.md section 8, verbatim. 20 bytes, and the offsets are not
 * negotiable because the mesher writes them by hand into a DataView.
 *
 *   0  aPos    3 x UNSIGNED_SHORT   position in 1/256 block, section-relative
 *   6  aLayer  1 x UNSIGNED_SHORT   array texture layer
 *   8  aUV     2 x UNSIGNED_BYTE    0..16, tiles across a merged quad
 *  10  aLight  2 x UNSIGNED_BYTE    sky 0..15, block 0..15
 *  12  aFlags  2 x UNSIGNED_BYTE    normalIndex 0..5, ao | wave << 2
 *  14  aTint   4 x UNSIGNED_BYTE    biome tint, normalized
 *  18  --      2 bytes of padding to a 4-byte stride
 *
 * Everything except aTint is unnormalized: the shader wants the raw integer as
 * a float and does its own scaling, because 1/256 block units and a 0..15 light
 * level do not survive a normalize into 0..1 with their meaning intact. aTint
 * is the one attribute that genuinely is a colour, so the hardware normalizes
 * it and the shader gets it in 0..1 for free.
 */
const CHUNK_ATTRIBS = [
  { loc: 0, size: 3, type: 'UNSIGNED_SHORT', norm: false, offset: 0 },
  { loc: 1, size: 1, type: 'UNSIGNED_SHORT', norm: false, offset: 6 },
  { loc: 2, size: 2, type: 'UNSIGNED_BYTE', norm: false, offset: 8 },
  { loc: 3, size: 2, type: 'UNSIGNED_BYTE', norm: false, offset: 10 },
  { loc: 4, size: 2, type: 'UNSIGNED_BYTE', norm: false, offset: 12 },
  { loc: 5, size: 4, type: 'UNSIGNED_BYTE', norm: true, offset: 14 },
];
const CHUNK_STRIDE = 20;

/* An index buffer is Uint16Array below 65536 vertices and Uint32Array above.
 * Reading the element type off the array the mesher actually produced means
 * neither side has to carry a flag. */
function indexType(gl, indices) {
  if (indices instanceof Uint32Array) return gl.UNSIGNED_INT;
  if (indices instanceof Uint8Array) return gl.UNSIGNED_BYTE;
  return gl.UNSIGNED_SHORT;
}

/*
 * A terrain section's VAO. Attribute locations are fixed by the contract, so no
 * program is needed to build one and the same VAO is drawn by the terrain, the
 * shadow and the water programs without rebinding a thing.
 *
 * Both call shapes work: createChunkVAO(gl, vertices, indices, count) and the
 * older createChunkVAO(gl, prog, vertices, indices, count). The program is
 * ignored either way — it is there only so a call site that already had one
 * does not have to be rewritten.
 */
export function createChunkVAO(gl, a, b, c, d) {
  let vertices = a, indices = b, count = c;
  if (a && !ArrayBuffer.isView(a) && !(a instanceof ArrayBuffer)) {
    vertices = b; indices = c; count = d;
  }
  if (count === undefined) count = indices ? indices.length : 0;

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);

  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

  for (const at of CHUNK_ATTRIBS) {
    gl.enableVertexAttribArray(at.loc);
    gl.vertexAttribPointer(at.loc, at.size, gl[at.type], at.norm,
      CHUNK_STRIDE, at.offset);
  }

  const ibo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  const type = indexType(gl, indices);

  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  return { vao, vbo, ibo, count, type, stride: CHUNK_STRIDE };
}

/*
 * A mesh whose contents change every frame: mobs, dropped items, particles, the
 * held item, the selection outline. The buffers are allocated once at a
 * capacity and refilled with bufferSubData, because allocating a fresh buffer
 * per frame is the classic way to make a driver stall on a synchronisation
 * point that has nothing to do with your draw call.
 *
 * `layout` is `{ stride, attribs: [{loc, size, type, normalized, offset,
 * divisor}], vertexBytes, indexBytes, index }`. `type` may be a GL enum or the
 * name of one ('FLOAT', 'UNSIGNED_BYTE'), and when `stride` and the offsets are
 * omitted they are derived from the sizes assuming tightly packed floats.
 */
export function createDynamicVAO(gl, layout = {}) {
  const attribs = layout.attribs || layout.layout || [];
  let stride = layout.stride || 0;
  if (!stride) {
    let o = 0;
    for (const at of attribs) {
      if (at.offset === undefined) at.offset = o;
      o += at.size * 4;
    }
    stride = o;
  }

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);

  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  const vertexBytes = layout.vertexBytes || 0;
  if (vertexBytes) gl.bufferData(gl.ARRAY_BUFFER, vertexBytes, gl.DYNAMIC_DRAW);

  for (const at of attribs) {
    const type = typeof at.type === 'string' ? gl[at.type] : (at.type ?? gl.FLOAT);
    gl.enableVertexAttribArray(at.loc);
    gl.vertexAttribPointer(at.loc, at.size, type, !!at.normalized, stride, at.offset || 0);
    if (at.divisor) gl.vertexAttribDivisor(at.loc, at.divisor);
  }

  let ibo = null;
  const wantIndex = layout.index !== false && (layout.indexBytes || layout.index === true);
  if (wantIndex) {
    ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    if (layout.indexBytes) {
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, layout.indexBytes, gl.DYNAMIC_DRAW);
    }
  }

  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);

  const m = {
    vao, vbo, ibo, stride, count: 0,
    type: layout.indexType ? gl[layout.indexType] : gl.UNSIGNED_SHORT,
    vertexBytes, indexBytes: layout.indexBytes || 0,
  };

  /*
   * Refill. Grows the storage if the caller outran its own estimate, which is
   * a reallocation and a stall — but once, on the frame a particle burst gets
   * bigger than any before it, rather than every frame forever.
   */
  m.upload = (vertices, indices, drawCount) => {
    gl.bindVertexArray(m.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.vbo);
    const vb = vertices.byteLength !== undefined ? vertices.byteLength : 0;
    if (vb > m.vertexBytes) {
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
      m.vertexBytes = vb;
    } else {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices);
    }
    if (indices && m.ibo) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.ibo);
      const ib = indices.byteLength || 0;
      if (ib > m.indexBytes) {
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW);
        m.indexBytes = ib;
      } else {
        gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, indices);
      }
      m.type = indexType(gl, indices);
      m.count = drawCount !== undefined ? drawCount : indices.length;
    } else if (drawCount !== undefined) {
      m.count = drawCount;
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return m;
  };

  return m;
}

export function destroyVAO(gl, m) {
  if (!m) return;
  if (m.vao) gl.deleteVertexArray(m.vao);
  if (m.vbo) gl.deleteBuffer(m.vbo);
  if (m.ibo) gl.deleteBuffer(m.ibo);
  m.vao = null; m.vbo = null; m.ibo = null; m.count = 0;
}
