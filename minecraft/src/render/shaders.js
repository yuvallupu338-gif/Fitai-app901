/*
 * shaders.js — every GLSL source the renderer compiles, and nothing else.
 *
 * The brief for the whole project is "an accurate Minecraft, only with better
 * graphics", and this file is where that sentence gets cashed. The split runs
 * through every program here:
 *
 *   Minecraft's — the geometry (blocks, cross plants, greedy-merged quads),
 *                 the palette, and the two-channel sky/block light model that
 *                 makes a torch-lit cave read as a torch-lit cave.
 *   Modern     — the light transport: a real directional sun with three
 *                 cascaded shadow maps, per-pixel normals, Cook-Torrance
 *                 specular off a metallic/emissive/roughness map, a scattering
 *                 atmosphere, water that refracts and reflects, and an HDR
 *                 buffer that is occluded, bloomed, god-rayed and ACES
 *                 tone-mapped before anyone sees it.
 *
 * Nothing here touches GL. These are strings; `core/gl.js` compiles them and
 * `render/renderer.js` decides when. Attribute locations are pinned with
 * `layout(location = N)` so one chunk VAO is drawn by the terrain, shadow and
 * water programs without being rebuilt, and every uniform name is
 * CONTRACTS.md section 15 verbatim, because the renderer looks them up by name.
 *
 * Four conventions the renderer has to match. They are cheaper to state here
 * than to rediscover from a black screen:
 *
 *   - The albedo array is uploaded as RGBA8, *not* SRGB8_ALPHA8. These shaders
 *     decode sRGB themselves, because the same layer stack is also read as a
 *     crack overlay and as a bare alpha mask, and neither wants a hardware
 *     decode applied behind its back.
 *   - `uShadowTexel` is one shadow-map texel in UV, i.e. 1.0 / shadowMapSize.
 *   - `uShadowMap` is the DEPTH_COMPONENT32F array from `createDepthTarget`,
 *     with COMPARE_REF_TO_TEXTURE on, declared here as `sampler2DArrayShadow`.
 *   - `uBreakStage` is the albedo-array *layer* of the crack texture, or -1
 *     for "no block is being broken".
 *
 * The passes that draw into the two-attachment scene target but write colour
 * only — water, clouds, particles, the selection outline — must be issued with
 * `drawBuffers([COLOR_ATTACHMENT0, NONE])`. Leave attachment 1 enabled and it
 * fills with whatever the fragment shader happened not to write, and SSAO eats
 * the result.
 *
 * Section 15 pins the uniform names these programs share. A handful of knobs
 * have no name there because no other module needs them, and they are all
 * scalars the renderer sets once per pass:
 *
 *   uSSR         water: 1 to trace screen-space reflections, 0 for sky only
 *   uMoonLayer   sky: the albedo-array layer holding the moon's face
 *   uBones       entity: mat4[24], the bone palette
 *   uGodrays     composite: the god-ray buffer
 *   uRadius      ssao: sample radius in blocks; bloom upsample: tent width
 *   uStrength    ssao: how hard the occlusion bites
 *   uThreshold   bloom: bright-pass cutoff, and uSoftKnee its knee width
 *   uBloomAmount, uVignette, uGrain   composite: the three lens knobs
 */

/* ------------------------------------------------------------------ *
 * Shared GLSL
 *
 * Injected into the sources that need them rather than being #included,
 * because WebGL has no include and a preprocessor built out of string
 * replacement is a debugging tax paid on every future shader bug.
 * ------------------------------------------------------------------ */

const COMMON = `
const float PI  = 3.14159265359;
const float TAU = 6.28318530718;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}

/* The atlas is authored in sRGB because that is the space a human picks
 * colours in. Every light calculation below needs linear, and the difference
 * between decoding and not is the difference between shadows that look like
 * shadows and shadows that look like grey paint. */
vec3 toLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
`;

/*
 * Cook-Torrance, in the form where the specular term is exactly D * V * F.
 * Smith's height-correlated visibility already carries the 1/(4 NdotL NdotV)
 * of the microfacet denominator, so there is no stray division left to blow up
 * at a grazing angle — which is where the naive form produces the white
 * fireflies that bloom then smears across half the screen.
 */
const PBR = `
float ggxD(float ndh, float rough) {
  float a  = rough * rough;
  float a2 = a * a;
  float d  = ndh * ndh * (a2 - 1.0) + 1.0;
  return a2 / max(PI * d * d, 1e-7);
}

float smithV(float ndv, float ndl, float rough) {
  float a  = rough * rough;
  float a2 = a * a;
  float lv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
  float ll = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
  return 0.5 / max(lv + ll, 1e-6);
}

vec3 fresnel(vec3 f0, float u) {
  return f0 + (vec3(1.0) - f0) * pow(clamp(1.0 - u, 0.0, 1.0), 5.0);
}

/* Returns the specular radiance factor including N.L, so the caller multiplies
 * by the light colour and nothing else. */
vec3 specularGGX(vec3 N, vec3 V, vec3 L, vec3 f0, float rough) {
  vec3 H   = normalize(V + L);
  float ndl = max(dot(N, L), 0.0);
  float ndv = max(dot(N, V), 1e-4);
  float ndh = max(dot(N, H), 0.0);
  float vdh = max(dot(V, H), 0.0);
  return ggxD(ndh, rough) * smithV(ndv, ndl, rough) * fresnel(f0, vdh) * ndl;
}
`;

/*
 * The sky, as a function rather than a pass, because two programs need it: the
 * sky itself, and water, whose reflections mostly leave the screen and land on
 * this instead. If the two ever disagreed the horizon would have a seam in it
 * exactly where the water meets the sky, which is the one place nobody would
 * miss it.
 */
const SKY_LIB = `
/* Henyey-Greenstein. The forward lobe is what puts the white glare around the
 * sun and the haze along the horizon; without it the sky is a flat gradient. */
float hg(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * PI * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5));
}

/*
 * Single-scattering atmosphere, evaluated analytically instead of through a
 * lookup table. Rayleigh is a wavelength^-4 coefficient against an air mass
 * that grows as the ray lies down toward the horizon; Mie is one HG lobe.
 *
 * It is not a Bruneton integral, but it gets the two things that actually
 * read: the sky is blue overhead and red at the horizon at dawn, because the
 * long path has scattered the blue out of the sunlight before it arrives, and
 * the sun sits inside a bright forward-scattered halo rather than on a flat
 * backdrop.
 *
 * The physical result is then mixed toward the sky colour the game clock
 * computed — uSkyTop/uSkyHorizon, which are Minecraft's own numbers. A
 * physically correct noon sky is a cyan that nobody who has played Minecraft
 * would accept, and that (0.47, 0.65, 1.0) blue is part of the game's
 * identity. Physics gets a vote here, not a veto. The mix leans hardest on
 * physics near sunrise and sunset, which is the hour it is worth having, and
 * hands the frame back to the clock at noon and after dark.
 */
vec3 atmosphere(vec3 dir, vec3 sunDir, vec3 skyTop, vec3 skyHorizon, float rain) {
  float up   = clamp(dir.y, -1.0, 1.0);
  float cosT = clamp(dot(dir, sunDir), -1.0, 1.0);

  float mass    = 1.0 / (max(up, 0.0) + 0.10);
  float sunMass = 1.0 / (max(sunDir.y, 0.0) + 0.075);

  const vec3  BETA_R = vec3(0.0580, 0.1350, 0.3310);
  const float BETA_M = 0.0210;

  float phaseR = 0.75 * (1.0 + cosT * cosT);
  float phaseM = hg(cosT, mix(0.80, 0.60, rain));

  /* What survives the trip to the point we are looking at. This one line is
   * the whole sunrise: ten air masses of blue removal at sunDir.y ~ 0. */
  vec3 sunT = exp(-(BETA_R * sunMass * 1.15 + vec3(BETA_M * sunMass * 0.35)));

  vec3 scatter = BETA_R * phaseR * mass + vec3(BETA_M * phaseM * mass * 7.5);
  vec3 sky = scatter * sunT * 3.2;

  /* Below the horizon the ray meets ground, not air. */
  sky = mix(sky, sky * 0.30 + skyHorizon * 0.20, smoothstep(0.0, -0.14, up));

  vec3 game = mix(skyHorizon, skyTop, pow(clamp(up, 0.0, 1.0), 0.55));

  float sunUp       = smoothstep(-0.20, 0.15, sunDir.y);
  float horizonHour = 1.0 - smoothstep(0.0, 0.35, abs(sunDir.y));
  float weight      = sunUp * mix(0.42, 0.80, horizonHour);

  vec3 col = mix(game, sky, weight);

  /* Rain flattens the sky into one grey sheet and kills the gradient. */
  col = mix(col, vec3(luma(col)) * mix(vec3(1.0), vec3(0.86, 0.90, 0.96), 0.6), rain * 0.75);
  return max(col, vec3(0.0));
}

/*
 * The sun. Minecraft's sun is a SQUARE, and that is not negotiable — it has
 * been a square since 2009 and it is one of the two or three shapes that make
 * a screenshot read as Minecraft before anything else registers. "Better
 * graphics" here means what a shader pack means: keep the square, and give it
 * what the flat texture never had — a hot core, a soft warm halo for the bloom
 * pass to pick up, and the vanilla behaviour of growing as it approaches the
 * horizon.
 *
 * The square is built in the sun's own frame: project the view ray onto the
 * two axes perpendicular to the sun direction and take the Chebyshev distance,
 * which is to a square what the Euclidean distance is to a circle.
 */
vec3 sunDisc(vec3 dir, vec3 sunDir, vec3 sunColor) {
  float c = dot(dir, sunDir);
  if (c < 0.95) {
    /* Only the wide halo reaches out here. */
    return sunColor * pow(max(c, 0.0), 48.0) * 0.30;
  }
  vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), sunDir) + vec3(1e-4, 0.0, 0.0));
  vec3 up = cross(sunDir, right);
  vec3 rel = dir / max(c, 1e-3) - sunDir;
  vec2 uv = vec2(dot(rel, right), dot(rel, up));

  /* Vanilla's sun swells near the horizon. */
  float half_ = 0.028 * (1.0 + (1.0 - smoothstep(0.0, 0.35, abs(sunDir.y))) * 0.5);
  float cheb = max(abs(uv.x), abs(uv.y));
  float square = 1.0 - smoothstep(half_ * 0.92, half_, cheb);
  /* The core brightens toward the centre so the square is not a flat decal. */
  float core = 1.0 - smoothstep(0.0, half_, cheb) * 0.35;

  float glow = pow(max(c, 0.0), 900.0) * 0.8 + pow(max(c, 0.0), 48.0) * 0.30;
  return sunColor * (square * 24.0 * core + glow * 5.0);
}

/*
 * Stars. Hashing a quantised direction and lighting one cell in a few hundred
 * puts a *cell* on screen, and near the horizon those cells are enormous — the
 * sky fills up with white lozenges. Placing a point inside each cell and
 * measuring the distance to it gives an actual point of light at any angle.
 */
float starField(vec3 dir) {
  vec3 p  = dir * 210.0;
  vec3 id = floor(p);
  vec3 f  = fract(p) - 0.5;
  vec3 j  = hash33(id) - 0.5;
  float d = length(f - j * 0.85);
  float s = hash13(id + 3.71);
  return step(0.9755, s) * smoothstep(0.16, 0.0, d) * (0.45 + 0.55 * fract(s * 37.0));
}
`;

/*
 * Shadow lookup.
 *
 * The depth array is a comparison sampler, so every fetch is already a
 * hardware 2x2 percentage-closer filter. The kernel below only has to widen
 * that, not invent it — which is why nine taps are enough to look soft instead
 * of the twenty-five a raw depth compare would need.
 *
 * The offsets are a poisson disc rotated per pixel. A fixed kernel makes the
 * penumbra band into a visible staircase along a diagonal shadow edge; the
 * rotation trades that for noise, and noise at this amplitude disappears into
 * the texture underneath it.
 */
const SHADOW_LIB = `
const vec2 POISSON[9] = vec2[9](
  vec2( 0.0000,  0.0000),
  vec2(-0.9426, -0.2996),
  vec2(-0.0940, -0.9294),
  vec2( 0.3450, -0.2929),
  vec2(-0.9160,  0.4577),
  vec2(-0.8154, -0.8791),
  vec2( 0.9748,  0.7565),
  vec2( 0.4432, -0.9751),
  vec2( 0.5374,  0.4737));

float pcfShadow(highp sampler2DArrayShadow smap, vec3 sp, float layer,
                float texel, float spread, float rot) {
  /* Outside the cascade's depth range there is nothing to occlude with. */
  if (sp.z > 1.0 || sp.z < 0.0) return 1.0;
  float c = cos(rot), s = sin(rot);
  mat2 R = mat2(c, -s, s, c);
  float sum = 0.0;
  for (int i = 0; i < 9; i++) {
    vec2 o = R * POISSON[i] * texel * spread;
    sum += texture(smap, vec4(sp.xy + o, layer, sp.z));
  }
  return sum * (1.0 / 9.0);
}
`;

/*
 * The six faces, in the mesher's order: 0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z.
 *
 * Each face gets one fixed tangent. Deterministic per face is the whole point:
 * a greedy-merged quad spans many blocks, and a tangent derived from the
 * triangle's own UVs would flip where two runs meet and shear every normal map
 * across the seam.
 */
const CHUNK_FACES = `
const vec3 FACE_NORMAL[6] = vec3[6](
  vec3( 1.0,  0.0,  0.0), vec3(-1.0,  0.0,  0.0),
  vec3( 0.0,  1.0,  0.0), vec3( 0.0, -1.0,  0.0),
  vec3( 0.0,  0.0,  1.0), vec3( 0.0,  0.0, -1.0));

const vec3 FACE_TANGENT[6] = vec3[6](
  vec3( 0.0,  0.0, -1.0), vec3( 0.0,  0.0,  1.0),
  vec3( 1.0,  0.0,  0.0), vec3( 1.0,  0.0,  0.0),
  vec3( 1.0,  0.0,  0.0), vec3(-1.0,  0.0,  0.0));
`;

/*
 * Wind.
 *
 * `wave` is a block property carried per vertex: 0 still, 1 top-anchored
 * (leaves, sugar cane), 2 the whole thing (grass, flowers).
 *
 * Telling the tip of a quad from its root is the awkward part, because a cross
 * plant spans exactly one block and both its top and bottom vertices sit on an
 * integer Y — fract() cannot separate them. The one per-vertex signal that
 * can is the V coordinate: the mesher runs V from 0 at the top of the texture
 * downwards, exactly as Minecraft's own UVs do, so a small V means "up the
 * plant". The floor of 0.25 is deliberate insurance — if a mesher ever emits V
 * the other way up, the plant sways as a whole instead of shearing off at its
 * root, and a slightly over-animated fern is a far cheaper failure than a torn
 * quad.
 *
 * Sky light scales the amplitude so a fern in a cave does not sway in a wind
 * that cannot reach it, and rain multiplies it so a storm visibly moves the
 * world rather than only recolouring it.
 */
const CHUNK_WIND = `
vec3 windSway(vec3 p, float wave, float uvV, float sky, float t, float rain) {
  if (wave < 0.5) return p;
  float topness = 1.0 - clamp(uvV, 0.0, 1.0);
  float amount  = wave > 1.5 ? 1.0 : mix(0.25, 1.0, topness);
  float gust    = smoothstep(0.10, 0.60, sky);
  float amp     = 0.055 * amount * gust * (1.0 + rain * 2.4);

  float a = sin(p.x * 0.72 + p.z * 0.41 + t * 1.65);
  float b = sin(p.x * 1.93 - p.z * 1.27 + t * 2.70);
  p.x += (a * 0.72 + b * 0.28) * amp;
  p.z += (a * 0.28 - b * 0.72) * amp;
  /* A stalk that leans is shorter. Without this the plant visibly stretches. */
  p.y -= abs(a) * amp * 0.35;
  return p;
}
`;

/*
 * Water surface, shared by the water vertex and fragment shaders so the height
 * the geometry is displaced by and the normal the lighting uses come from the
 * same four waves. A vertex displacement lit by a normal map that knows
 * nothing about it is the classic way to get water that shimmers in the wrong
 * places.
 *
 * The gradient is analytic — the derivative of the same sum — so the normal is
 * exact at any distance and does not depend on the tessellation, which for
 * water made of block-sized quads is roughly none.
 */
const WATER_LIB = `
const vec2  WAVE_DIR[4] = vec2[4](
  vec2( 0.860,  0.510), vec2(-0.420,  0.907),
  vec2( 0.707, -0.707), vec2(-0.940, -0.341));
const float WAVE_FREQ[4] = float[4](0.62, 1.13, 2.31, 3.97);
const float WAVE_SPEED[4] = float[4](1.10, 0.83, 1.42, 1.91);
const float WAVE_AMP[4]  = float[4](0.046, 0.030, 0.014, 0.007);

float waterField(vec2 p, float t, out vec2 grad) {
  float h = 0.0;
  grad = vec2(0.0);
  for (int i = 0; i < 4; i++) {
    float ph = dot(WAVE_DIR[i], p) * WAVE_FREQ[i] + t * WAVE_SPEED[i];
    h    += WAVE_AMP[i] * sin(ph);
    grad += WAVE_DIR[i] * (WAVE_FREQ[i] * WAVE_AMP[i] * cos(ph));
  }
  return h;
}
`;

/*
 * 3D value noise built out of one 2D texture, the way iq's classic trick does
 * it: two Z slices live side by side in the red and green channels of the same
 * fetch, and the Z interpolation is a mix between them. One bilinear sample
 * instead of eight, which is what makes a volumetric cloud march affordable at
 * all on a phone.
 *
 * `uNoise` is a 256x256 RGBA texture with REPEAT wrap and LINEAR filtering,
 * where R and G hold two slices offset by one step in Z.
 */
const NOISE_LIB = `
float noise3(sampler2D tex, vec3 p) {
  vec3 f = floor(p);
  vec3 r = fract(p);
  r = r * r * (3.0 - 2.0 * r);
  vec2 uv = (f.xy + vec2(37.0, 17.0) * f.z) + r.xy;
  vec2 rg = textureLod(tex, (uv + 0.5) / 256.0, 0.0).rg;
  return mix(rg.x, rg.y, r.z);
}

float fbm3(sampler2D tex, vec3 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise3(tex, p);
    p = p * 2.03 + vec3(11.3, 7.1, 3.7);
    a *= 0.5;
  }
  return v;
}
`;

/* ACES filmic, the Narkowicz fit. The toe is the part that matters: it keeps
 * the shadows off pure black, which is what a real camera does and what makes
 * distance fog read as air instead of as paint. */
const TONEMAP = `
vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
`;

/* ------------------------------------------------------------------ *
 * Terrain
 * ------------------------------------------------------------------ */

/*
 * The 20-byte vertex of CONTRACTS.md section 8, read exactly as `core/gl.js`
 * binds it: every integer attribute arrives through vertexAttribPointer with
 * normalized = false, so the hardware hands the shader a float and these are
 * declared as floats. Declaring them as `uvec3`/`uint` would require
 * vertexAttribIPointer on the other side and the VAO would silently feed
 * garbage instead of failing.
 */
export const CHUNK_VERT = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in vec3  aPos;    /* 1/256 block units, section-relative */
layout(location = 1) in float aLayer;  /* array-texture layer                 */
layout(location = 2) in vec2  aUV;     /* 0..16, tiles across a merged quad   */
layout(location = 3) in vec2  aLight;  /* sky, block — each 0..15             */
layout(location = 4) in vec2  aFlags;  /* [normalIndex 0..5, ao | wave << 2]  */
layout(location = 5) in vec4  aTint;   /* biome tint, normalized              */

uniform mat4 uViewProj;
uniform mat4 uView;
uniform mat4 uShadowMats[3];
uniform vec3 uSectionOrigin;
uniform float uTime;
uniform float uRain;

out vec3  vWorld;
out vec3  vNormal;
out vec3  vTangent;
out vec4  vUVLight;          /* uv.xy, sky, block — packed to spend one slot  */
out vec4  vTintAO;           /* biome tint rgb, vertex AO 0..1                */
out float vViewDepth;
flat out float vLayer;
out vec3  vShadowPos[3];

${COMMON}
${CHUNK_FACES}
${CHUNK_WIND}

void main() {
  int face  = int(aFlags.x + 0.5);
  int flags = int(aFlags.y + 0.5);
  float ao   = float(flags & 3) / 3.0;
  float wave = float(flags >> 2);

  float sky = aLight.x * (1.0 / 15.0);

  vec3 world = uSectionOrigin + aPos * (1.0 / 256.0);
  world = windSway(world, wave, aUV.y, sky, uTime, uRain);

  vWorld     = world;
  vNormal    = FACE_NORMAL[face];
  vTangent   = FACE_TANGENT[face];
  vUVLight   = vec4(aUV, aLight);
  vTintAO    = vec4(aTint.rgb, ao);
  vLayer     = aLayer;
  vViewDepth = -(uView * vec4(world, 1.0)).z;

  /* The cascades are orthographic, so w is 1 and the divide is free insurance
   * rather than a cost. The 0.5 + 0.5 lands the result in the 0..1 the depth
   * texture is stored in. */
  for (int i = 0; i < 3; i++) {
    vec4 sp = uShadowMats[i] * vec4(world, 1.0);
    vShadowPos[i] = sp.xyz / sp.w * 0.5 + 0.5;
  }

  gl_Position = uViewProj * vec4(world, 1.0);
}
`;

/*
 * The terrain fragment shader — the file's centre of gravity, and the program
 * that decides whether this looks like Minecraft with a shader pack or like a
 * voxel demo with fog.
 *
 * The light model is CONTRACTS.md section 15 and it is not negotiable, because
 * it is the part that is *Minecraft's*:
 *
 *   skyTerm   = pow(sky/15, 1.4) * uSunColor * shadow + pow(sky/15, 2.0) * uAmbient
 *   blockTerm = pow(block/15, 1.6) * vec3(1.00, 0.62, 0.28) * 1.7
 *
 * A warm block light against a cool sky ambient is the single biggest reason a
 * shader pack reads better than vanilla, and it costs nothing. Everything else
 * here — the normal maps, the GGX lobe, the cascades — is layered on top of
 * that split without moving it.
 *
 * Two colour attachments: HDR linear out of 0, and a view-space normal plus
 * linear depth out of 1 for SSAO, the water refraction and the god rays.
 */
export const CHUNK_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
precision highp sampler2DArrayShadow;

in vec3  vWorld;
in vec3  vNormal;
in vec3  vTangent;
in vec4  vUVLight;
in vec4  vTintAO;
in float vViewDepth;
flat in float vLayer;
in vec3  vShadowPos[3];

layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oNormalDepth;

uniform sampler2DArray uAtlas;
uniform sampler2DArray uNormalAtlas;
uniform sampler2DArray uMerAtlas;
uniform highp sampler2DArrayShadow uShadowMap;

uniform mat4 uView;
uniform mat4 uShadowMats[3];
uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform vec3 uSunColor;
uniform vec3 uMoonColor;
uniform vec3 uSkyTop;
uniform vec3 uSkyHorizon;
uniform vec3 uAmbient;
uniform vec3 uFogColor;
uniform vec3 uCascadeSplits;
uniform float uFogDensity;
uniform float uShadowTexel;
uniform float uAlphaTest;
uniform float uBreakStage;
uniform float uUnderwater;
uniform float uTime;
uniform float uRain;

${COMMON}
${PBR}
${SHADOW_LIB}

/* Minecraft's torch, in linear light. The 1.7 and the exponents are section
 * 15's; the flicker is not, and it is what stops a lit corridor reading as a
 * row of identical orange stickers. The phase comes from the block's own
 * position so two torches never pulse together. */
const vec3 TORCH = vec3(1.00, 0.62, 0.28);

float torchFlicker(vec3 wp, float t) {
  float ph = hash13(floor(wp)) * 43.0;
  return 0.92 + 0.05 * sin(t * 6.1 + ph) + 0.03 * sin(t * 13.7 + ph * 1.7);
}

/*
 * Cascade lookup with a normal-offset bias.
 *
 * Offsetting the *lookup* along the geometric normal, rather than biasing the
 * compared depth, is what removes acne and peter-panning at the same time: the
 * sample moves sideways out of the surface's own depth quantisation instead of
 * sinking the whole surface into the ground. The offset grows as the light
 * grazes the surface, which is exactly where the quantisation is worst.
 */
float sunShadow(vec3 N, float ndl) {
  if (uShadowTexel <= 0.0) return 1.0;          /* shadows switched off       */

  int c = 0;
  if (vViewDepth > uCascadeSplits.x) c = 1;
  if (vViewDepth > uCascadeSplits.y) c = 2;

  vec3 sp = vShadowPos[c];

  /* The normal in this cascade's clip space; only its direction is wanted, so
   * the cascade's own scale drops out with the normalize. */
  vec2 nOff = (mat3(uShadowMats[c]) * N).xy;
  float l = length(nOff);
  if (l > 1e-5) sp.xy += (nOff / l) * uShadowTexel * (2.0 - ndl) * 1.5;

  float rot = hash12(gl_FragCoord.xy) * TAU;
  float spread = c == 0 ? 1.6 : (c == 1 ? 1.2 : 1.0);
  float s = pcfShadow(uShadowMap, sp, float(c), uShadowTexel, spread, rot);

  /* Past the last cascade there is no shadow data, and a hard edge there is a
   * line drawn across the world at a fixed distance. Fade to lit instead. */
  float fade = smoothstep(uCascadeSplits.z * 0.80, uCascadeSplits.z, vViewDepth);
  return mix(s, 1.0, fade);
}

void main() {
  /* fract() keeps a greedy-merged quad inside its own array layer no matter
   * how the sampler is wrapped. The derivatives come from the *unwrapped*
   * coordinate, because the wrapped one jumps by a whole tile at the seam and
   * the hardware would read that as "this pixel covers the entire texture" and
   * drop to the smallest mip — a black line along every merged run. */
  vec2 uv = fract(vUVLight.xy);
  vec2 ddx = dFdx(vUVLight.xy);
  vec2 ddy = dFdy(vUVLight.xy);

  vec4 alb = textureGrad(uAtlas, vec3(uv, vLayer), ddx, ddy);
  if (alb.a < uAlphaTest) discard;

  /*
   * The biome tint multiplies in sRGB and the product is linearised, which is
   * the order the original works in: its tint is an sRGB colour applied to an
   * sRGB texture, and the hardware converts what comes out. Linearising first
   * and multiplying after applies the gamma curve to the tint as well and
   * costs foliage most of its brightness — a forest canopy comes out nearly
   * black, which is exactly how this was found.
   */
  vec3 albedo = toLinear(alb.rgb * vTintAO.rgb);

  /* The break overlay. The renderer draws the selected block a second time
   * with uBreakStage set to the crack layer, so this pass has nothing to
   * decide — if the uniform is non-negative, this fragment is on that block. */
  if (uBreakStage >= 0.0) {
    vec4 crack = textureGrad(uAtlas, vec3(uv, uBreakStage), ddx, ddy);
    albedo *= mix(vec3(1.0), toLinear(crack.rgb), crack.a);
  }

  vec4 nrm = textureGrad(uNormalAtlas, vec3(uv, vLayer), ddx, ddy);
  vec4 mer = textureGrad(uMerAtlas,    vec3(uv, vLayer), ddx, ddy);

  float skyF = clamp(vUVLight.z * (1.0 / 15.0), 0.0, 1.0);
  float blkF = clamp(vUVLight.w * (1.0 / 15.0), 0.0, 1.0);
  float ao   = mix(0.42, 1.0, vTintAO.a);

  float metallic = mer.r;
  float emissive = mer.g;
  float rough    = clamp(mer.b, 0.045, 1.0);
  float sss      = mer.a;

  /* Rain. A wet surface is darker and much smoother, and only the faces the
   * sky can actually reach get wet — the floor of a cave stays dry through a
   * thunderstorm. Two lines, and it is the difference between rain that is a
   * particle effect and rain that happens to the world. */
  float wet = uRain * smoothstep(0.55, 0.95, skyF) * clamp(vNormal.y, 0.0, 1.0);
  albedo *= 1.0 - wet * 0.35;
  rough = mix(rough, 0.09, wet);

  vec3 Ng = normalize(vNormal);
  vec3 T  = normalize(vTangent - Ng * dot(Ng, vTangent));
  vec3 B  = cross(Ng, T);
  vec3 tn = vec3(nrm.rg * 2.0 - 1.0, 0.0);
  tn.z = sqrt(max(1e-4, 1.0 - dot(tn.xy, tn.xy)));
  vec3 N = normalize(mat3(T, B, Ng) * tn);

  vec3 V = normalize(uCamPos - vWorld);
  vec3 L = normalize(uSunDir);
  vec3 M = normalize(uMoonDir);

  /*
   * Wrapped diffuse, and it is not a cheat.
   *
   * This world is made entirely of axis-aligned faces. At noon the sun is very
   * nearly straight down, so every vertical face sits at ninety degrees to it
   * and a plain Lambert term hands it exactly nothing — every wall in the
   * world goes black at midday while the ground above it is at full
   * brightness. Minecraft never has that problem because it does not use a
   * directional light at all: it shades by face, top 1.0, sides 0.8 and 0.6,
   * bottom 0.5, and nothing is ever unlit.
   *
   * Wrapping keeps the physics and borrows the outcome. The terminator
   * softens over a band instead of falling off a cliff, a perpendicular face
   * keeps roughly a quarter of the light, and the direction the sun is coming
   * from still reads across the frame — which is the whole reason for having a
   * directional light in a game that did not have one.
   */
  const float WRAP = 0.45;
  float ndl = max((dot(N, L) + WRAP) / (1.0 + WRAP), 0.0);
  float ndm = max((dot(N, M) + WRAP) / (1.0 + WRAP), 0.0);

  /*
   * The sky gate. pow(sky, 1.4) is section 15's falloff; the smoothstep on top
   * of it is what keeps a cave black at noon — the sun is a global light and
   * without a gate it lights the inside of the world through solid stone. A
   * smoothstep rather than a step because a hard cut leaves a visible seam
   * across the block where the sky light drops by one level.
   */
  float gate = smoothstep(0.12, 0.62, skyF) * pow(skyF, 1.4);
  float shadow = sunShadow(Ng, max(dot(Ng, L), 0.0));

  vec3 sunLight  = uSunColor * shadow * gate;
  vec3 moonLight = uMoonColor * gate * 0.16;

  /* Hemisphere ambient. Up-facing surfaces see the sky, down-facing see what
   * the ground throws back. Flat ambient is the other big tell — it erases
   * every normal map in the frame the moment the sun goes behind something. */
  float upness = N.y * 0.5 + 0.5;
  vec3 bounce  = uFogColor * 0.55 + uSkyHorizon * 0.25;
  vec3 hemi    = mix(bounce, uSkyTop, upness);
  /* pow(skyF, 2.0) darkens fast; 1.5 keeps a face that can see most of the sky
   * looking like it can, which matters far more on side faces than on tops. */
  vec3 skyAmb  = pow(skyF, 1.5) * uAmbient * (0.42 + 1.35 * hemi);

  vec3 blockAmb = pow(blkF, 1.6) * TORCH * 1.7 * torchFlicker(vWorld, uTime);

  /* AO is a geometric term: it says how much of the *sky* a corner can see. It
   * has no business dimming a directional light that has already been tested
   * against a shadow map, so it multiplies ambient only. */
  /*
   * One bounce of sunlight.
   *
   * A shadow is not an absence of light, it is an absence of *direct* light —
   * the ground in a tree's shadow at noon is still lit by everything around it
   * that the sun can reach. Leaving that term out is what turns a shadow into
   * a hole, and it is why the measured black area of this frame trebled the
   * moment the cascades were switched on.
   *
   * The honest version is a second bounce integral nobody can afford. This is
   * the approximation every shader pack makes instead: a flat fraction of the
   * sun's colour, gated by how much sky the surface can see, and deliberately
   * NOT gated by the shadow map — a shadowed surface is exactly the one that
   * needs it.
   */
  vec3 indirect = uSunColor * gate * 0.17 * smoothstep(-0.05, 0.25, uSunDir.y);

  vec3 ambient = (skyAmb + blockAmb + indirect) * ao;

  vec3 F0 = mix(vec3(0.04), albedo, metallic);
  vec3 diffuse = albedo * (1.0 - metallic);

  vec3 color = diffuse * (sunLight * ndl + moonLight * ndm + ambient);

  /* Cook-Torrance against the sun, and a cheap environment lobe so polished
   * blocks — ice, diamond, gold — do not go matte the instant they are in
   * shade. There is no probe to sample, so the environment is the same
   * hemisphere the ambient came from, read along the reflection vector. */
  color += specularGGX(N, V, L, F0, rough) * sunLight;
  color += specularGGX(N, V, M, F0, rough) * moonLight;

  vec3 R = reflect(-V, N);
  vec3 envColor = mix(bounce, uSkyTop, R.y * 0.5 + 0.5) * pow(skyF, 2.0) * uAmbient;
  color += fresnel(F0, max(dot(N, V), 0.0)) * envColor * (1.0 - rough * 0.82) * ao;

  /* Translucency. Leaves and grass are thin enough to light from behind, and
   * the alpha channel of the MER map is where the atlas says so. This is the
   * effect that makes a tree canopy glow when the sun is on the far side of
   * it, which is most of what "better graphics" means outdoors. */
  if (sss > 0.01) {
    float back = pow(max(dot(V, -L), 0.0), 3.0);
    color += albedo * sunLight * sss * (back * 0.9 + 0.25);
  }

  /* Emissive goes straight into the HDR buffer, unclamped, so bloom has
   * something to grab. Glowstone at 1.0 is a beige block; at 4.0 it is a lamp. */
  color += albedo * emissive * 4.0;

  /* Fog. Exponential-squared on distance, and a much denser blue-green when
   * the camera is under water, where visibility is the point rather than a
   * nicety. */
  float dist = length(uCamPos - vWorld);
  float fog = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
  color = mix(color, uFogColor, clamp(fog, 0.0, 1.0));

  if (uUnderwater > 0.5) {
    vec3 deep = uFogColor * vec3(0.22, 0.62, 0.72) + vec3(0.006, 0.028, 0.040);
    float wf = 1.0 - exp(-dist * 0.115);
    color = mix(color, deep, clamp(wf, 0.0, 1.0));
  }

  oColor = vec4(color, 1.0);

  /* Attachment 1: view-space normal and linear depth. SSAO needs the normal in
   * view space to build its hemisphere, and everything downstream reads the
   * depth in metres rather than as a non-linear z. */
  oNormalDepth = vec4(normalize(mat3(uView) * N), vViewDepth);
}
`;

/* ------------------------------------------------------------------ *
 * Shadow cascades
 * ------------------------------------------------------------------ */

/*
 * Depth only, from the same VAOs as the terrain — which is the reason the
 * attribute locations are pinned in the contract rather than bound per
 * program. The renderer sets uViewProj to the cascade's matrix.
 *
 * The wind displacement is repeated here verbatim. It has to be: a leaf that
 * sways in the colour pass and stands still in the shadow pass casts a shadow
 * that slides out from under it, which is more distracting than no animation
 * at all.
 */
export const SHADOW_VERT = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in vec3  aPos;
layout(location = 1) in float aLayer;
layout(location = 2) in vec2  aUV;
layout(location = 3) in vec2  aLight;
layout(location = 4) in vec2  aFlags;
layout(location = 5) in vec4  aTint;

uniform mat4 uViewProj;
uniform vec3 uSectionOrigin;
uniform float uTime;
uniform float uRain;

out vec2  vUV;
flat out float vLayer;

${CHUNK_WIND}

void main() {
  int flags = int(aFlags.y + 0.5);
  float wave = float(flags >> 2);
  vec3 world = uSectionOrigin + aPos * (1.0 / 256.0);
  world = windSway(world, wave, aUV.y, aLight.x * (1.0 / 15.0), uTime, uRain);
  vUV = aUV;
  vLayer = aLayer;
  gl_Position = uViewProj * vec4(world, 1.0);
}
`;

/*
 * No colour output at all — depth-only is roughly twice the fill rate and this
 * pass has nothing to say in colour. The one thing it does have to do is read
 * the albedo alpha, so that leaves cast leaf-shaped shadows instead of the
 * solid cubes their geometry actually is.
 */
export const SHADOW_FRAG = `#version 300 es
precision highp float;
precision highp sampler2DArray;

in vec2  vUV;
flat in float vLayer;

uniform sampler2DArray uAtlas;
uniform float uAlphaTest;

void main() {
  if (uAlphaTest > 0.0) {
    float a = texture(uAtlas, vec3(fract(vUV), vLayer)).a;
    if (a < uAlphaTest) discard;
  }
}
`;

/* ------------------------------------------------------------------ *
 * Water
 * ------------------------------------------------------------------ */

/*
 * Water uses the terrain's VAOs and therefore the terrain's vertex layout. The
 * top face is displaced by the wave field; the sides are not, because a side
 * face belongs to a block whose neighbour is air and moving it opens a gap
 * between the water and the block beside it.
 */
export const WATER_VERT = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in vec3  aPos;
layout(location = 1) in float aLayer;
layout(location = 2) in vec2  aUV;
layout(location = 3) in vec2  aLight;
layout(location = 4) in vec2  aFlags;
layout(location = 5) in vec4  aTint;

uniform mat4 uViewProj;
uniform vec3 uSectionOrigin;
uniform float uTime;

out vec3  vWorld;
out vec4  vUVLight;      /* uv.xy, sky, block */
out vec3  vTint;
out float vViewDepth;
flat out float vLayer;
flat out float vFace;

${COMMON}
${CHUNK_FACES}
${WATER_LIB}

void main() {
  int face = int(aFlags.x + 0.5);
  vec3 world = uSectionOrigin + aPos * (1.0 / 256.0);

  if (face == 2) {
    vec2 grad;
    world.y += waterField(world.xz, uTime, grad);
  }

  vWorld   = world;
  vUVLight = vec4(aUV, aLight);
  vTint    = aTint.rgb;
  vLayer   = aLayer;
  vFace    = float(face);

  /* For a standard perspective matrix the clip w *is* the view-space distance
   * to the camera plane, which is the same number attachment 1 stores. Taking
   * it from here means the water program never needs uView. */
  vec4 clip = uViewProj * vec4(world, 1.0);
  vViewDepth = clip.w;
  gl_Position = clip;
}
`;

/*
 * Water is the single most visible upgrade over vanilla, and it is four
 * effects stacked in the right order rather than one clever one:
 *
 *   refraction   — what is behind the surface, displaced by the wave normal,
 *                  with the displacement scaled down as the water gets shallow
 *                  so a puddle does not smear the block underneath it.
 *   absorption   — the refracted colour attenuated by exp(-depth * coeff) with
 *                  a blue-green coefficient. Red dies first, which is why deep
 *                  water is teal and a shoreline is clear.
 *   reflection   — a screen-space march when the renderer allows it, and the
 *                  analytic sky where the ray leaves the screen. The fallback
 *                  matters more than the march: most reflections *do* leave the
 *                  screen, and an SSR with no fallback draws black holes in the
 *                  lake wherever the sky should be.
 *   glint + foam — a tight GGX lobe for the sun, and white where the scene
 *                  behind the water is within a few centimetres of its surface.
 *
 * Everything is gated by the vertex sky light, so an underground lake is not a
 * mirror of a sun it cannot see.
 */
export const WATER_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp sampler2DArray;

in vec3  vWorld;
in vec4  vUVLight;
in vec3  vTint;
in float vViewDepth;
flat in float vLayer;
flat in float vFace;

layout(location = 0) out vec4 oColor;

uniform sampler2DArray uAtlas;
uniform sampler2D uRefraction;
uniform sampler2D uNormalDepth;

uniform mat4 uViewProj;
uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyTop;
uniform vec3 uSkyHorizon;
uniform vec3 uAmbient;
uniform vec3 uFogColor;
uniform vec2 uResolution;
uniform float uFogDensity;
uniform float uTime;
uniform float uRain;
uniform float uSSR;
uniform float uUnderwater;

${COMMON}
${PBR}
${SKY_LIB}
${CHUNK_FACES}
${WATER_LIB}

/* Sea water's absorption, per block, in the order red-green-blue. Red is gone
 * by about two blocks and blue survives twenty, which is the entire reason a
 * deep ocean is that colour and not simply darker. */
const vec3 ABSORB = vec3(0.62, 0.16, 0.09);

/* The same torch colour the terrain uses, so a lantern under a jetty lights
 * the water the same warm orange it lights the planks. */
const vec3 TORCH_W = vec3(1.00, 0.62, 0.28);

/*
 * Screen-space reflection. Twenty-four steps with a geometric step growth, and
 * six halvings of binary refinement once the ray crosses the depth buffer —
 * refinement is what turns the staircase of a fixed-step march into an edge.
 *
 * Returns false when the ray leaves the screen or finds nothing, and the caller
 * uses the sky instead. That path is the common one, not the exception.
 */
bool ssrTrace(vec3 origin, vec3 R, out vec2 hitUV) {
  hitUV = vec2(0.0);
  vec3 p = origin;
  vec3 prev = p;
  float stepLen = 0.30;

  for (int i = 0; i < 24; i++) {
    prev = p;
    p += R * stepLen;
    stepLen *= 1.18;

    vec4 clip = uViewProj * vec4(p, 1.0);
    if (clip.w <= 0.001) return false;
    vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return false;

    float sceneD = texture(uNormalDepth, uv).w;
    /* Behind the surface we just crossed, but not so far behind that we have
     * fallen through a thin object and are reflecting whatever is beyond it. */
    if (clip.w > sceneD && clip.w - sceneD < stepLen * 3.0 + 0.75) {
      vec3 a = prev, b = p;
      for (int j = 0; j < 6; j++) {
        vec3 m = (a + b) * 0.5;
        vec4 c = uViewProj * vec4(m, 1.0);
        vec2 u = c.xy / c.w * 0.5 + 0.5;
        if (c.w > texture(uNormalDepth, u).w) b = m; else a = m;
      }
      vec4 c = uViewProj * vec4((a + b) * 0.5, 1.0);
      hitUV = c.xy / c.w * 0.5 + 0.5;
      return true;
    }
  }
  return false;
}

void main() {
  vec2 suv = gl_FragCoord.xy / uResolution;

  float skyF = clamp(vUVLight.z * (1.0 / 15.0), 0.0, 1.0);
  float blkF = clamp(vUVLight.w * (1.0 / 15.0), 0.0, 1.0);
  float open = smoothstep(0.10, 0.62, skyF);

  /* The wave normal, analytic from the same four waves that displaced the
   * geometry. A normal map alone would shimmer in places the surface is not
   * actually moving; this cannot, because it is the same function. */
  vec2 grad;
  waterField(vWorld.xz, uTime, grad);
  float steep = mix(1.0, 2.6, uRain);
  vec3 waveN = normalize(vec3(-grad.x * steep, 1.0, -grad.y * steep));

  int face = int(vFace + 0.5);
  vec3 N = face == 2 ? waveN : FACE_NORMAL[face];
  if (uUnderwater > 0.5 && face == 2) N = -N;   /* seen from below            */

  vec3 V = normalize(uCamPos - vWorld);
  vec3 L = normalize(uSunDir);

  /* How much water the view ray has to cross before it hits something. */
  float sceneD = texture(uNormalDepth, suv).w;
  float depth  = max(sceneD - vViewDepth, 0.0);

  /* Refraction. The offset shrinks with depth so shallow water stays honest —
   * a smeared block one texel under the surface reads as a bug, not as water. */
  vec2 offset = N.xz * 0.085 * clamp(depth * 0.6, 0.0, 1.0);
  vec2 ruv = clamp(suv + offset, vec2(0.001), vec2(0.999));
  /* If the offset pulled in something in *front* of the water, it would appear
   * to bleed through the surface. Fall back to the straight sample. */
  float refrD = texture(uNormalDepth, ruv).w;
  if (refrD < vViewDepth) { ruv = suv; refrD = sceneD; }
  float refrDepth = max(refrD - vViewDepth, 0.0);

  vec3 behind = texture(uRefraction, ruv).rgb;

  /* Absorption plus in-scattering: what is left of the light that came through,
   * plus the water's own colour building up with distance. */
  vec3 tint = vTint * vec3(0.32, 0.62, 0.72);
  vec3 waterLight = (uSunColor * open * 0.35 + uAmbient * pow(skyF, 2.0) + TORCH_W * pow(blkF, 1.6));
  vec3 through = behind * exp(-ABSORB * refrDepth * 1.35)
               + tint * waterLight * (1.0 - exp(-refrDepth * 0.55));

  /* Fresnel. F0 = 0.02 is water's real value; the whole character of a lake —
   * transparent underfoot, a mirror at the far shore — is this one curve. */
  float fres = 0.02 + 0.98 * pow(clamp(1.0 - max(dot(N, V), 0.0), 0.0, 1.0), 5.0);

  vec3 R = reflect(-V, N);

  /* The sky fallback. Rays that graze below the horizon are pulled just above
   * it rather than sampling ground colour out of an atmosphere function that
   * has none — a lake reflecting black under a bright sky is worse than a lake
   * reflecting slightly too much horizon. */
  vec3 skyDir = normalize(vec3(R.x, max(R.y, 0.02), R.z));
  vec3 skyRefl = atmosphere(skyDir, L, uSkyTop, uSkyHorizon, uRain)
               + sunDisc(skyDir, L, uSunColor) * 0.35;
  vec3 reflection = skyRefl;

  if (uSSR > 0.5 && uUnderwater < 0.5 && R.y > -0.02) {
    vec2 hitUV;
    if (ssrTrace(vWorld + N * 0.05, normalize(R), hitUV)) {
      /* Fade the hit out at the edges of the screen, where the data simply
       * stops. Without it every reflection ends in a hard vertical line. */
      vec2 e = smoothstep(vec2(0.0), vec2(0.14), hitUV)
             * smoothstep(vec2(0.0), vec2(0.14), 1.0 - hitUV);
      reflection = mix(skyRefl, texture(uRefraction, hitUV).rgb, e.x * e.y * 0.92);
    }
  }
  reflection *= mix(0.18, 1.0, open);

  vec3 color = mix(through, reflection, fres);

  /* Sun glint. A very tight lobe, because open water is nearly smooth and a
   * broad highlight makes it look like plastic. */
  float glintRough = mix(0.045, 0.12, uRain);
  color += specularGGX(N, V, L, vec3(0.02), glintRough) * uSunColor * open * 4.0;

  /* Foam where the bed comes up to meet the surface. Broken up by a travelling
   * sine so it is a shoreline rather than a contour line on a map. */
  float foam = 1.0 - smoothstep(0.0, 0.32, depth);
  float fnoise = 0.55 + 0.45 * sin((vWorld.x + vWorld.z) * 3.1 + uTime * 1.7)
                      * sin(vWorld.x * 1.7 - uTime * 1.1);
  color += vec3(0.85, 0.92, 0.95) * foam * fnoise * (0.35 + 0.65 * open) * 0.55;

  /* A trace of the block texture keeps the surface recognisably Minecraft's
   * water rather than a generic ocean shader. */
  vec4 alb = texture(uAtlas, vec3(fract(vUVLight.xy + vec2(uTime * 0.03, 0.0)), vLayer));
  color = mix(color, color * toLinear(alb.rgb) * vTint * 2.0, 0.10);

  float dist = length(uCamPos - vWorld);
  float fog = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
  color = mix(color, uFogColor, clamp(fog, 0.0, 1.0));

  if (uUnderwater > 0.5) {
    vec3 deep = uFogColor * vec3(0.22, 0.62, 0.72) + vec3(0.006, 0.028, 0.040);
    color = mix(color, deep, clamp(1.0 - exp(-dist * 0.115), 0.0, 1.0));
  }

  /* Alpha is 1 on purpose: the refraction sample already carries everything
   * behind the surface, so the blend has nothing left to do and any blend mode
   * produces the same pixel. */
  oColor = vec4(color, 1.0);
}
`;

/* ------------------------------------------------------------------ *
 * Sky
 * ------------------------------------------------------------------ */

/*
 * A fullscreen triangle at w = 1, so every fragment lands exactly on the far
 * plane and a LEQUAL depth test with no depth write draws it only where
 * nothing else has been. The view ray is unprojected from uInvViewProj rather
 * than rebuilt from a camera basis, because the same matrix already has to be
 * right for the water and the god rays and one source of truth is one bug.
 */
export const SKY_VERT = `#version 300 es
precision highp float;

uniform mat4 uInvViewProj;
uniform vec3 uCamPos;

out vec2 vUV;
out vec3 vRay;

void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUV = p;
  vec2 ndc = p * 2.0 - 1.0;

  vec4 far = uInvViewProj * vec4(ndc, 1.0, 1.0);
  vRay = far.xyz / far.w - uCamPos;

  gl_Position = vec4(ndc, 1.0, 1.0);
}
`;

export const SKY_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp sampler2DArray;

in vec2 vUV;
in vec3 vRay;

layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oNormalDepth;

uniform sampler2DArray uAtlas;

uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform vec3 uSunColor;
uniform vec3 uMoonColor;
uniform vec3 uSkyTop;
uniform vec3 uSkyHorizon;
uniform vec3 uFogColor;
uniform float uStarAlpha;
uniform float uMoonPhase;
uniform float uMoonLayer;      /* albedo-array layer holding the moon face */
uniform float uRain;
uniform float uTime;
uniform float uFar;
uniform float uUnderwater;

${COMMON}
${SKY_LIB}

void main() {
  vec3 dir = normalize(vRay);
  vec3 col = atmosphere(dir, uSunDir, uSkyTop, uSkyHorizon, uRain);

  /* Stars sit behind everything, so they go in first and the discs overwrite
   * them. They stop at the horizon line — below it is ground, not sky. */
  if (uStarAlpha > 0.001) {
    col += vec3(0.85, 0.90, 1.00) * starField(dir) * uStarAlpha
         * (1.0 - uRain * 0.9) * smoothstep(-0.04, 0.12, dir.y);
  }

  /*
   * The moon. Sampled from its own atlas layer so it has maria rather than
   * being a white circle, and cut by a terminator that follows the phase: the
   * day/night great circle projects to an ellipse whose half-width is
   * cos(phase), which is why a quarter moon has a straight edge and a gibbous
   * one has a curved edge bowing the other way.
   */
  float md = dot(dir, uMoonDir);
  if (md > 0.9) {
    vec3 mRight = normalize(cross(vec3(0.0, 1.0, 0.0), uMoonDir) + vec3(1e-4, 0.0, 0.0));
    vec3 mUp    = cross(uMoonDir, mRight);
    const float MOON_R = 0.038;
    vec3 rel = dir / max(md, 1e-3) - uMoonDir;
    vec2 muv = vec2(dot(rel, mRight), dot(rel, mUp)) / MOON_R;
    /* Square, like the sun — vanilla's moon is the same flat quad, and a round
     * moon over a square sun looks like two different games sharing a sky.
     * The phase terminator still sweeps across it as an ellipse, because that
     * is how a shadow falls on anything, square or not. */
    float cheb = max(abs(muv.x), abs(muv.y));
    if (cheb < 1.0) {
      float k = cos(uMoonPhase * TAU);
      float term = muv.x - k * sqrt(max(0.0, 1.0 - muv.y * muv.y));
      float lit = smoothstep(-0.07, 0.07, term);
      vec4 face = texture(uAtlas, vec3(muv * 0.5 + 0.5, uMoonLayer));
      vec3 disc = toLinear(face.rgb) * uMoonColor * 2.4;
      col = mix(col, disc, (1.0 - smoothstep(0.92, 1.0, cheb)) * lit
                * (1.0 - uRain * 0.85) * mix(0.12, 1.0, uStarAlpha));
    }
  }

  col += sunDisc(dir, uSunDir, uSunColor) * (1.0 - uRain * 0.85);

  /* Under water the sky is a ceiling of moving light, not a sky. The renderer
   * still runs this pass because the surface may be visible above; flattening
   * it toward the fog colour keeps the two agreeing. */
  if (uUnderwater > 0.5) {
    vec3 deep = uFogColor * vec3(0.22, 0.62, 0.72) + vec3(0.006, 0.028, 0.040);
    col = mix(col, deep, 0.88);
  }

  oColor = vec4(col, 1.0);

  /* Attachment 1 has to say "background" or SSAO occludes the sky against
   * itself along every silhouette in the frame. A zero normal and the far
   * plane say it, and the god rays read the same far value as "sky here". */
  oNormalDepth = vec4(0.0, 0.0, 0.0, uFar);
}
`;

/* ------------------------------------------------------------------ *
 * Clouds
 * ------------------------------------------------------------------ */

/*
 * Volumetric clouds on a slab between two altitudes, above the top of the
 * world so the camera is always underneath them.
 *
 * The budget is the design constraint, not the physics. Fourteen steps through
 * the slab and three toward the sun is enough for a shape that turns and lights
 * from the right side; anything more is a few milliseconds this game does not
 * have on a phone. The ray is dropped entirely when it points down or misses
 * the slab, which is most of the screen most of the time.
 *
 * Drawn blended over the sky with premultiplied alpha:
 * blendFunc(ONE, ONE_MINUS_SRC_ALPHA), drawBuffers([COLOR_ATTACHMENT0, NONE]).
 */
export const CLOUD_VERT = SKY_VERT;

export const CLOUD_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
in vec3 vRay;

layout(location = 0) out vec4 oColor;

uniform sampler2D uNoise;

uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyTop;
uniform vec3 uSkyHorizon;
uniform vec3 uAmbient;
uniform float uTime;
uniform float uRain;

${COMMON}
${NOISE_LIB}

const float CLOUD_BOTTOM = 150.0;
const float CLOUD_TOP    = 158.0;

/*
 * Minecraft's clouds are blocky prisms on a 12-block grid, about four blocks
 * thick, drifting slowly west with their position tied to the world clock —
 * and that blockiness is as much a part of the game's silhouette as the
 * square sun. So the density field is quantised to the cloud grid before the
 * noise reads it: the outlines come out as steps, exactly as the original
 * draws them, while the march through the volume still lights them like
 * bodies — Beer's law, a powder edge, a lit face toward the sun — which is
 * what the flat vanilla quad never had.
 */
const float CLOUD_CELL = 12.0;

float cloudDensity(vec3 p) {
  float h = (p.y - CLOUD_BOTTOM) / (CLOUD_TOP - CLOUD_BOTTOM);
  if (h < 0.0 || h > 1.0) return 0.0;
  /* West is -X. The drift is slow enough to be invisible until you stop and
   * watch for it, which is the vanilla speed. */
  vec2 drifted = p.xz + vec2(uTime * 0.85, 0.0);
  vec2 cell = floor(drifted / CLOUD_CELL) * CLOUD_CELL;
  float d = fbm3(uNoise, vec3(cell.x, 0.0, cell.y) * 0.0072)
          - mix(0.54, 0.38, uRain);
  /* A soft top and a flat base: vanilla's prisms are flat underneath, and the
   * asymmetry is visible from the ground. */
  float shape = smoothstep(0.0, 0.10, h) * smoothstep(1.0, 0.65, h);
  return max(d, 0.0) * shape * mix(3.2, 6.0, uRain);
}

void main() {
  vec3 dir = normalize(vRay);
  /* Looking down or level: nothing to march. This early out is most of the
   * reason the pass is affordable at all. */
  if (dir.y < 0.035 || uCamPos.y > CLOUD_BOTTOM) { oColor = vec4(0.0); return; }

  float t0 = (CLOUD_BOTTOM - uCamPos.y) / dir.y;
  float t1 = (CLOUD_TOP    - uCamPos.y) / dir.y;
  if (t1 <= 0.0) { oColor = vec4(0.0); return; }
  t0 = max(t0, 0.0);
  /*
   * The span cap is a sampling constraint, not a distance one. Fourteen steps
   * across it must not be coarser than the noise they are sampling: at the
   * 0.0072 scale below, one feature is about 140 units, so a step over about
   * 35 aliases the cloud into streaks drawn along the view ray. That is
   * exactly what a 1400-unit cap produced near the horizon, where t1 - t0 runs
   * away as dir.y goes to zero. Capping the span caps the step.
   */
  float span = min(t1 - t0, 480.0);
  if (span <= 0.0) { oColor = vec4(0.0); return; }

  const int STEPS = 14;
  float dt = span / float(STEPS);
  /* A per-pixel jitter of the first step trades banding for noise, and noise
   * at this frequency is invisible against a cloud. */
  float jitter = hash12(gl_FragCoord.xy);

  vec3 sun = normalize(uSunDir);
  vec3 col = vec3(0.0);
  float trans = 1.0;

  for (int i = 0; i < STEPS; i++) {
    vec3 p = uCamPos + dir * (t0 + (float(i) + jitter) * dt);
    float d = cloudDensity(p);
    if (d > 0.001) {
      /* Beer's law toward the sun for the shadowing, plus a powder term for
       * the darkening that happens just inside a cloud's lit edge — the one
       * detail that makes a cumulus read as a solid body and not as fog. */
      float ls = 0.0;
      for (int j = 1; j <= 3; j++) ls += cloudDensity(p + sun * float(j) * 7.0);
      float beer   = exp(-ls * 1.05);
      float powder = 1.0 - exp(-d * 2.6);

      vec3 lit = uSunColor * beer * (0.30 + 0.70 * powder)
               + mix(uSkyHorizon, uSkyTop, 0.6) * uAmbient * 0.55;

      float a = 1.0 - exp(-d * dt * 0.9);
      col += lit * a * trans;
      trans *= 1.0 - a;
      if (trans < 0.02) break;
    }
  }

  /* Fade out toward the horizon: the slab is flat and an infinite plane seen
   * edge-on turns into an opaque wall of cloud exactly where the sky should be
   * opening up. */
  float horizon = smoothstep(0.035, 0.30, dir.y);
  float alpha = (1.0 - trans) * horizon;
  col *= horizon;

  oColor = vec4(col, clamp(alpha, 0.0, 1.0));
}
`;

/* ------------------------------------------------------------------ *
 * Entities
 * ------------------------------------------------------------------ */

/*
 * Mobs, dropped items and the first-person hand.
 *
 * A Minecraft mob is a handful of cuboids on a skeleton, and the naive way to
 * animate one is a draw call per limb. That is six draws for a pig and a
 * hundred and eighty for a field of them. Instead every vertex carries the
 * index of the bone it belongs to and the whole model goes out in one call,
 * with the bone transforms in a uniform array. Twenty-four is more than any
 * vanilla model needs and costs 96 uniform vectors, which fits inside the
 * smallest limit WebGL2 guarantees.
 *
 * The bones are rigid — rotation and translation only — so mat3 of the bone is
 * its own normal matrix and there is no inverse-transpose to compute.
 *
 * Light comes from a uniform rather than from vertices: the renderer looks up
 * the sky and block light of the block the entity is standing in and hands it
 * over as uLightUV, each channel already normalised to 0..1.
 */
export const ENTITY_VERT = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in vec3  aPos;
layout(location = 1) in vec3  aNormal;
layout(location = 2) in vec2  aUV;
layout(location = 3) in float aBone;
layout(location = 4) in float aLayer;

const int MAX_BONES = 24;

uniform mat4 uViewProj;
uniform mat4 uView;
uniform mat4 uModel;
uniform mat4 uBones[MAX_BONES];
uniform mat4 uShadowMats[3];

out vec3  vWorld;
out vec3  vNormal;
out vec2  vUV;
out float vViewDepth;
flat out float vLayer;
out vec3  vShadowPos[3];

void main() {
  int b = clamp(int(aBone + 0.5), 0, MAX_BONES - 1);
  mat4 bone = uBones[b];

  vec4 world = uModel * (bone * vec4(aPos, 1.0));
  vWorld  = world.xyz;
  vNormal = mat3(uModel) * (mat3(bone) * aNormal);
  vUV     = aUV;
  vLayer  = aLayer;
  vViewDepth = -(uView * world).z;

  for (int i = 0; i < 3; i++) {
    vec4 sp = uShadowMats[i] * world;
    vShadowPos[i] = sp.xyz / sp.w * 0.5 + 0.5;
  }

  gl_Position = uViewProj * world;
}
`;

export const ENTITY_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
precision highp sampler2DArrayShadow;

in vec3  vWorld;
in vec3  vNormal;
in vec2  vUV;
in float vViewDepth;
flat in float vLayer;
in vec3  vShadowPos[3];

layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oNormalDepth;

uniform sampler2DArray uAtlas;
uniform sampler2DArray uMerAtlas;
uniform highp sampler2DArrayShadow uShadowMap;

uniform mat4 uView;
uniform mat4 uShadowMats[3];
uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyTop;
uniform vec3 uSkyHorizon;
uniform vec3 uAmbient;
uniform vec3 uFogColor;
uniform vec3 uCascadeSplits;
uniform vec4 uTint;            /* rgb multiply, a = strength of the multiply  */
uniform vec2 uLightUV;         /* sky, block — each 0..1, at the entity       */
uniform float uFogDensity;
uniform float uShadowTexel;
uniform float uAlphaTest;
uniform float uUnderwater;
uniform float uTime;

${COMMON}
${PBR}
${SHADOW_LIB}

const vec3 TORCH = vec3(1.00, 0.62, 0.28);

void main() {
  vec4 alb = texture(uAtlas, vec3(fract(vUV), vLayer));
  if (alb.a < uAlphaTest) discard;

  /* uTint carries the damage flash and the dyed-leather case in one uniform:
   * rgb is what to multiply by and a is how much of it to apply. */
  vec3 albedo = toLinear(alb.rgb) * mix(vec3(1.0), uTint.rgb, uTint.a);
  vec4 mer = texture(uMerAtlas, vec3(fract(vUV), vLayer));
  float metallic = mer.r;
  float rough = clamp(mer.b, 0.08, 1.0);

  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCamPos - vWorld);
  vec3 L = normalize(uSunDir);

  float skyF = clamp(uLightUV.x, 0.0, 1.0);
  float blkF = clamp(uLightUV.y, 0.0, 1.0);
  float gate = smoothstep(0.12, 0.62, skyF) * pow(skyF, 1.4);

  float ndl = max(dot(N, L), 0.0);

  float shadow = 1.0;
  if (uShadowTexel > 0.0) {
    int c = 0;
    if (vViewDepth > uCascadeSplits.x) c = 1;
    if (vViewDepth > uCascadeSplits.y) c = 2;
    vec3 sp = vShadowPos[c];
    vec2 nOff = (mat3(uShadowMats[c]) * N).xy;
    float l = length(nOff);
    if (l > 1e-5) sp.xy += (nOff / l) * uShadowTexel * (2.0 - ndl) * 1.5;
    float rot = hash12(gl_FragCoord.xy) * TAU;
    shadow = pcfShadow(uShadowMap, sp, float(c), uShadowTexel, 1.4, rot);
    shadow = mix(shadow, 1.0,
      smoothstep(uCascadeSplits.z * 0.80, uCascadeSplits.z, vViewDepth));
  }

  /* Same model as the terrain, so a pig standing next to a block of dirt is
   * lit by the same numbers the dirt is. The only difference is where the two
   * light channels came from. */
  vec3 sunLight = uSunColor * shadow * gate;
  float upness = N.y * 0.5 + 0.5;
  vec3 bounce = uFogColor * 0.55 + uSkyHorizon * 0.25;
  vec3 hemi = mix(bounce, uSkyTop, upness);
  vec3 ambient = pow(skyF, 2.0) * uAmbient * (0.30 + 1.15 * hemi)
               + pow(blkF, 1.6) * TORCH * 1.7;

  vec3 F0 = mix(vec3(0.04), albedo, metallic);
  vec3 color = albedo * (1.0 - metallic) * (sunLight * ndl + ambient);
  color += specularGGX(N, V, L, F0, rough) * sunLight;
  color += albedo * mer.g * 4.0;

  float dist = length(uCamPos - vWorld);
  color = mix(color, uFogColor, clamp(1.0 - exp(-pow(dist * uFogDensity, 2.0)), 0.0, 1.0));
  if (uUnderwater > 0.5) {
    vec3 deep = uFogColor * vec3(0.22, 0.62, 0.72) + vec3(0.006, 0.028, 0.040);
    color = mix(color, deep, clamp(1.0 - exp(-dist * 0.115), 0.0, 1.0));
  }

  oColor = vec4(color, 1.0);
  oNormalDepth = vec4(normalize(mat3(uView) * N), vViewDepth);
}
`;

/* ------------------------------------------------------------------ *
 * Particles
 * ------------------------------------------------------------------ */

/*
 * One quad, drawn instanced. Everything that varies per particle is an
 * instanced attribute, so a burst of two hundred break particles is one draw
 * call and one buffer refill.
 *
 * The quad is turned to face the camera in the vertex shader out of the view
 * matrix's own rows, which is exact and costs two swizzles — building a
 * billboard matrix on the CPU per particle is the same result for a great deal
 * more work.
 */
export const PARTICLE_VERT = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aCorner;   /* -0.5..0.5, the quad itself         */
layout(location = 1) in vec3 aOffset;   /* instance: world position           */
layout(location = 2) in vec4 aParams;   /* instance: size, rotation, life, layer */
layout(location = 3) in vec4 aColor;    /* instance: rgba                     */
layout(location = 4) in vec4 aUVRect;   /* instance: u0, v0, du, dv — 0..1    */
layout(location = 5) in vec2 aLight;    /* instance: sky, block — each 0..15  */

uniform mat4 uViewProj;
uniform mat4 uView;

out vec2  vUV;
out vec4  vColor;
out vec2  vLight;
out float vLife;
flat out float vLayer;

void main() {
  vec3 right = vec3(uView[0][0], uView[1][0], uView[2][0]);
  vec3 up    = vec3(uView[0][1], uView[1][1], uView[2][1]);

  float c = cos(aParams.y), s = sin(aParams.y);
  vec2 q = mat2(c, -s, s, c) * aCorner * aParams.x;

  vec3 world = aOffset + right * q.x + up * q.y;

  vUV    = aUVRect.xy + (aCorner + 0.5) * aUVRect.zw;
  vColor = aColor;
  vLight = aLight;
  vLife  = aParams.z;
  vLayer = aParams.w;

  gl_Position = uViewProj * vec4(world, 1.0);
}
`;

export const PARTICLE_FRAG = `#version 300 es
precision highp float;
precision highp sampler2DArray;

in vec2  vUV;
in vec4  vColor;
in vec2  vLight;
in float vLife;
flat in float vLayer;

layout(location = 0) out vec4 oColor;

uniform sampler2DArray uAtlas;
uniform vec3 uSunColor;
uniform vec3 uAmbient;
uniform vec3 uSkyTop;
uniform float uAlphaTest;

${COMMON}

const vec3 TORCH = vec3(1.00, 0.62, 0.28);

void main() {
  vec4 tex = texture(uAtlas, vec3(vUV, vLayer));
  vec4 c = tex * vColor;
  if (c.a < max(uAlphaTest, 0.02)) discard;

  /* Particles have no normal worth having, so they get the ambient half of the
   * terrain's light model and nothing else. That is enough for the thing that
   * matters: a chip knocked off a torch-lit block is the same orange as the
   * block it came from. */
  float skyF = clamp(vLight.x * (1.0 / 15.0), 0.0, 1.0);
  float blkF = clamp(vLight.y * (1.0 / 15.0), 0.0, 1.0);
  vec3 light = pow(skyF, 1.6) * (uAmbient * uSkyTop * 1.3 + uSunColor * 0.45)
             + pow(blkF, 1.6) * TORCH * 1.7;

  /* Fade in over the first tenth of the life and out over the last quarter, so
   * nothing ever pops into or out of existence. */
  float fade = smoothstep(0.0, 0.10, vLife) * smoothstep(0.0, 0.25, 1.0 - vLife);

  oColor = vec4(toLinear(c.rgb) * light, c.a * fade);
}
`;

/* ------------------------------------------------------------------ *
 * Selection outline
 * ------------------------------------------------------------------ */

/*
 * The black wireframe around the block under the crosshair.
 *
 * The bias is applied in world space, along the view ray, rather than as a
 * constant subtracted from clip z. A clip-space bias has to be tuned for one
 * depth range and z-fights everywhere else; moving the line a fixed fraction of
 * its own distance toward the eye is stable at two blocks and at forty, and at
 * 0.2% it is well under a pixel of parallax.
 */
export const OUTLINE_VERT = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPos;

uniform mat4 uViewProj;
uniform mat4 uModel;
uniform vec3 uCamPos;

void main() {
  vec4 world = uModel * vec4(aPos, 1.0);
  vec3 d = uCamPos - world.xyz;
  float dist = max(length(d), 1e-4);
  world.xyz += (d / dist) * (0.004 + dist * 0.002);
  gl_Position = uViewProj * world;
}
`;

export const OUTLINE_FRAG = `#version 300 es
precision highp float;

layout(location = 0) out vec4 oColor;

uniform vec4 uTint;

void main() {
  /* Minecraft draws this line pure black at about a third alpha. Keeping it
   * black rather than white is what lets it read against snow and against
   * obsidian without a second colour. */
  oColor = uTint.a > 0.0 ? uTint : vec4(0.0, 0.0, 0.0, 0.36);
}
`;

/* ------------------------------------------------------------------ *
 * Post chain
 * ------------------------------------------------------------------ */

/*
 * One oversized triangle instead of two, shared by every fullscreen pass.
 *
 * A quad's diagonal is a real cost: the GPU shades in 2x2 quads and every
 * pixel straddling the seam is shaded twice. It also leaves a faint crease in
 * any pass whose derivatives change across it — for the god rays that is a
 * diagonal line down the middle of the sky. Deriving the position from
 * gl_VertexID means there is no buffer to bind either, just an empty VAO.
 */
export const POST_VERT = `#version 300 es
precision highp float;

out vec2 vUV;

void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUV = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/*
 * SSAO, from attachment 1 of the scene target.
 *
 * A sixteen-sample hemisphere in view space, oriented by the stored normal and
 * spun by a per-pixel angle so the sample pattern never repeats across a flat
 * wall. The view position is rebuilt from the linear depth and the projection's
 * own two scale terms rather than from an inverse matrix — exact for a standard
 * perspective, and it saves carrying a uniform nothing else needs.
 *
 * The range check is what stops a block edge in the foreground from darkening
 * the terrain a hundred metres behind it.
 */
export const SSAO_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
layout(location = 0) out vec4 oColor;

uniform sampler2D uNormalDepth;
uniform mat4 uProj;
uniform vec2 uResolution;
uniform float uRadius;
uniform float uStrength;
uniform float uFar;

${COMMON}

const vec3 KERNEL[16] = vec3[16](
  vec3( 0.5381,  0.1856,  0.4319), vec3( 0.1379,  0.2486,  0.4430),
  vec3( 0.3371,  0.5679,  0.0057), vec3(-0.6999, -0.0451,  0.0019),
  vec3( 0.0689, -0.1598,  0.8547), vec3( 0.0560,  0.0069,  0.1843),
  vec3(-0.0146,  0.1402,  0.0762), vec3( 0.0100, -0.1924,  0.0344),
  vec3(-0.3577, -0.5301,  0.4358), vec3(-0.3169,  0.1063,  0.0158),
  vec3( 0.0103, -0.5869,  0.0046), vec3(-0.0897, -0.4940,  0.3287),
  vec3( 0.7119, -0.0154,  0.0918), vec3(-0.0533,  0.0596,  0.5411),
  vec3( 0.0352, -0.0631,  0.5460), vec3(-0.4776,  0.2847,  0.0271));

vec3 viewPos(vec2 uv, float depth) {
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3(ndc.x / uProj[0][0], ndc.y / uProj[1][1], -1.0) * depth;
}

void main() {
  vec4 nd = texture(uNormalDepth, vUV);
  float depth = nd.w;
  /* Sky. Occluding the background against itself draws a dark halo around
   * every silhouette in the frame. */
  if (depth >= uFar * 0.98 || depth <= 0.0) { oColor = vec4(1.0); return; }

  vec3 N = normalize(nd.xyz);
  vec3 P = viewPos(vUV, depth);

  float a = hash12(gl_FragCoord.xy) * TAU;
  vec3 rand = vec3(cos(a), sin(a), 0.0);
  vec3 T = normalize(rand - N * dot(rand, N));
  vec3 B = cross(N, T);
  mat3 TBN = mat3(T, B, N);

  float occ = 0.0;
  for (int i = 0; i < 16; i++) {
    vec3 sp = P + TBN * KERNEL[i] * uRadius;
    vec4 clip = uProj * vec4(sp, 1.0);
    if (clip.w <= 0.0) continue;
    vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) continue;

    float sceneDepth = texture(uNormalDepth, uv).w;
    float sampleDepth = -sp.z;
    float range = smoothstep(0.0, 1.0, uRadius / max(abs(sampleDepth - sceneDepth), 1e-4));
    occ += (sceneDepth < sampleDepth - 0.02 ? 1.0 : 0.0) * range;
  }

  oColor = vec4(vec3(clamp(1.0 - occ * (1.0 / 16.0) * uStrength, 0.0, 1.0)), 1.0);
}
`;

/*
 * A 4x4 box over the SSAO buffer, weighted by how close each tap's depth is to
 * the centre's. A plain box would drag occlusion across a silhouette and leave
 * a grey fringe in the air beside every block edge, which is the exact artefact
 * SSAO is supposed to remove.
 */
export const SSAO_BLUR_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
layout(location = 0) out vec4 oColor;

uniform sampler2D uSSAO;
uniform sampler2D uNormalDepth;
uniform vec2 uPixel;          /* one texel of the SSAO buffer */

void main() {
  float centre = texture(uNormalDepth, vUV).w;
  float sum = 0.0, wsum = 0.0;
  for (int y = -2; y < 2; y++) {
    for (int x = -2; x < 2; x++) {
      vec2 o = (vec2(float(x), float(y)) + 0.5) * uPixel;
      float d = texture(uNormalDepth, vUV + o).w;
      float w = exp(-abs(d - centre) * 3.0);
      sum  += texture(uSSAO, vUV + o).r * w;
      wsum += w;
    }
  }
  oColor = vec4(vec3(sum / max(wsum, 1e-4)), 1.0);
}
`;

/* ------------------------------------------------------------------ *
 * Bloom
 * ------------------------------------------------------------------ */

/*
 * A mip-chain bloom, not a two-pass gaussian.
 *
 * The difference is the shape of the falloff. A gaussian at one radius gives a
 * halo with an edge to it; a chain of downsamples summed back up gives the
 * long, soft, scale-free glow a real lens produces, and it costs less because
 * every level is a quarter of the pixels of the one above.
 *
 * The Karis average is what keeps it from sparkling. One extremely bright
 * pixel — a specular hit on water, an emissive block edge — survives a plain
 * box downsample as a firefly that flickers on and off with sub-pixel motion.
 * Weighting each tap by 1/(1+luma) before averaging bounds its influence.
 */
export const BRIGHT_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
layout(location = 0) out vec4 oColor;

uniform sampler2D uScene;
uniform vec2 uPixel;          /* one texel of the *source* */
uniform float uThreshold;
uniform float uSoftKnee;

${COMMON}

vec3 karis(vec3 a, vec3 b, vec3 c, vec3 d) {
  float wa = 1.0 / (1.0 + luma(a));
  float wb = 1.0 / (1.0 + luma(b));
  float wc = 1.0 / (1.0 + luma(c));
  float wd = 1.0 / (1.0 + luma(d));
  return (a * wa + b * wb + c * wc + d * wd) / (wa + wb + wc + wd);
}

void main() {
  vec2 t = uPixel;
  vec3 a = texture(uScene, vUV + vec2(-2.0 * t.x,  2.0 * t.y)).rgb;
  vec3 b = texture(uScene, vUV + vec2( 0.0,        2.0 * t.y)).rgb;
  vec3 c = texture(uScene, vUV + vec2( 2.0 * t.x,  2.0 * t.y)).rgb;
  vec3 d = texture(uScene, vUV + vec2(-2.0 * t.x,  0.0)).rgb;
  vec3 e = texture(uScene, vUV).rgb;
  vec3 f = texture(uScene, vUV + vec2( 2.0 * t.x,  0.0)).rgb;
  vec3 g = texture(uScene, vUV + vec2(-2.0 * t.x, -2.0 * t.y)).rgb;
  vec3 h = texture(uScene, vUV + vec2( 0.0,       -2.0 * t.y)).rgb;
  vec3 i = texture(uScene, vUV + vec2( 2.0 * t.x, -2.0 * t.y)).rgb;
  vec3 j = texture(uScene, vUV + vec2(-t.x,  t.y)).rgb;
  vec3 k = texture(uScene, vUV + vec2( t.x,  t.y)).rgb;
  vec3 l = texture(uScene, vUV + vec2(-t.x, -t.y)).rgb;
  vec3 m = texture(uScene, vUV + vec2( t.x, -t.y)).rgb;

  vec3 col = karis(j, k, l, m) * 0.5
           + karis(a, b, d, e) * 0.125
           + karis(b, c, e, f) * 0.125
           + karis(d, e, g, h) * 0.125
           + karis(e, f, h, i) * 0.125;

  /* Soft knee. Without it a highlight crossing the threshold pops the bloom on
   * and off between frames, which is far more visible than the bloom itself. */
  float lm = luma(col);
  float knee = uThreshold * uSoftKnee + 1e-5;
  float soft = clamp(lm - uThreshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee);
  float contrib = max(soft, lm - uThreshold) / max(lm, 1e-4);

  oColor = vec4(col * contrib, 1.0);
}
`;

/* The same thirteen taps without the threshold — every level of the chain
 * after the first. Karis is applied once, at the bright pass; repeating it
 * here would keep flattening contrast the further down the chain it went. */
export const BLUR_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
layout(location = 0) out vec4 oColor;

uniform sampler2D uBloom;
uniform vec2 uPixel;

void main() {
  vec2 t = uPixel;
  vec3 a = texture(uBloom, vUV + vec2(-2.0 * t.x,  2.0 * t.y)).rgb;
  vec3 b = texture(uBloom, vUV + vec2( 0.0,        2.0 * t.y)).rgb;
  vec3 c = texture(uBloom, vUV + vec2( 2.0 * t.x,  2.0 * t.y)).rgb;
  vec3 d = texture(uBloom, vUV + vec2(-2.0 * t.x,  0.0)).rgb;
  vec3 e = texture(uBloom, vUV).rgb;
  vec3 f = texture(uBloom, vUV + vec2( 2.0 * t.x,  0.0)).rgb;
  vec3 g = texture(uBloom, vUV + vec2(-2.0 * t.x, -2.0 * t.y)).rgb;
  vec3 h = texture(uBloom, vUV + vec2( 0.0,       -2.0 * t.y)).rgb;
  vec3 i = texture(uBloom, vUV + vec2( 2.0 * t.x, -2.0 * t.y)).rgb;
  vec3 j = texture(uBloom, vUV + vec2(-t.x,  t.y)).rgb;
  vec3 k = texture(uBloom, vUV + vec2( t.x,  t.y)).rgb;
  vec3 l = texture(uBloom, vUV + vec2(-t.x, -t.y)).rgb;
  vec3 m = texture(uBloom, vUV + vec2( t.x, -t.y)).rgb;

  vec3 col = (j + k + l + m) * 0.5 * 0.25
           + (a + b + d + e) * 0.125 * 0.25
           + (b + c + e + f) * 0.125 * 0.25
           + (d + e + g + h) * 0.125 * 0.25
           + (e + f + h + i) * 0.125 * 0.25;

  oColor = vec4(col, 1.0);
}
`;

/* Nine-tap tent on the way back up, drawn into the next mip with additive
 * blending. The tent is what dissolves the block edges the downsample left; a
 * bilinear upsample alone puts a visible grid over the whole glow. */
export const BLOOM_UP_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
layout(location = 0) out vec4 oColor;

uniform sampler2D uBloom;
uniform vec2 uPixel;
uniform float uRadius;

void main() {
  vec2 r = uPixel * uRadius;
  vec3 s = texture(uBloom, vUV + vec2(-r.x,  r.y)).rgb;
  s += texture(uBloom, vUV + vec2( 0.0,  r.y)).rgb * 2.0;
  s += texture(uBloom, vUV + vec2( r.x,  r.y)).rgb;
  s += texture(uBloom, vUV + vec2(-r.x,  0.0)).rgb * 2.0;
  s += texture(uBloom, vUV).rgb * 4.0;
  s += texture(uBloom, vUV + vec2( r.x,  0.0)).rgb * 2.0;
  s += texture(uBloom, vUV + vec2(-r.x, -r.y)).rgb;
  s += texture(uBloom, vUV + vec2( 0.0, -r.y)).rgb * 2.0;
  s += texture(uBloom, vUV + vec2( r.x, -r.y)).rgb;
  oColor = vec4(s * (1.0 / 16.0), 1.0);
}
`;

/*
 * God rays: a radial occlusion march from the sun's position on screen.
 *
 * The sun's screen position is derived here from uViewProj and uSunDir rather
 * than passed in, because a direction projected through the view-projection
 * lands on the point at infinity along it — which is exactly where the sun is
 * — and its clip w comes out positive only when the sun is in front of the
 * camera. That one sign is the whole "masked out when the sun is behind you"
 * test, and it is free.
 *
 * The occlusion source is the depth in attachment 1, not the colour: a pixel is
 * "sky" when nothing was drawn there. Sampling the scene colour at those
 * pixels keeps the rays the colour of the sky they came through.
 */
export const GODRAY_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
layout(location = 0) out vec4 oColor;

uniform sampler2D uScene;
uniform sampler2D uNormalDepth;
uniform mat4 uViewProj;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uFar;
uniform float uRain;

${COMMON}

const int   STEPS   = 48;
const float DENSITY = 0.72;
const float DECAY   = 0.965;
const float WEIGHT  = 0.62;
const float EXPOSURE = 0.42;

void main() {
  vec4 sp = uViewProj * vec4(uSunDir, 0.0);
  if (sp.w <= 0.0) { oColor = vec4(0.0); return; }
  vec2 sunUV = sp.xy / sp.w * 0.5 + 0.5;

  vec2 uv = vUV;
  vec2 delta = (uv - sunUV) * (DENSITY / float(STEPS));

  /* Jitter the first step. Forty-eight taps along a line otherwise band into
   * visible concentric rings around the sun. */
  uv -= delta * hash12(gl_FragCoord.xy);

  vec3 sum = vec3(0.0);
  float illum = 1.0;
  for (int i = 0; i < STEPS; i++) {
    uv -= delta;
    vec2 s = clamp(uv, vec2(0.0), vec2(1.0));
    float sky = step(uFar * 0.98, texture(uNormalDepth, s).w);
    sum += texture(uScene, s).rgb * sky * illum;
    illum *= DECAY;
  }

  /* Fade the effect out as the sun leaves the frame, or it snaps off the
   * instant it crosses the edge of the screen. */
  vec2 d = abs(sunUV - 0.5);
  float onScreen = 1.0 - smoothstep(0.5, 1.05, max(d.x, d.y));

  vec3 col = sum * (WEIGHT / float(STEPS)) * EXPOSURE * onScreen * (1.0 - uRain * 0.6);
  oColor = vec4(col * normalize(uSunColor + vec3(1e-4)) * 1.7, 1.0);
}
`;

/*
 * Composite: the one place the frame stops being radiance and becomes a
 * picture. Everything upstream is linear and unbounded; everything downstream
 * is 0..1 and about to be looked at.
 *
 * Order matters and this is the order:
 *   scene x ambient occlusion, then the additive terms (bloom, god rays),
 *   then exposure, then the tone map, then everything that is a property of
 *   the lens rather than of the light — vignette, grain, dither.
 *
 * Tone-mapping before adding bloom would clip the highlights the bloom exists
 * to describe; grain before the tone map would be squashed into invisibility
 * in the shadows, which is the one place sensor noise actually lives.
 */
export const COMPOSITE_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
layout(location = 0) out vec4 oColor;

uniform sampler2D uScene;
uniform sampler2D uSSAO;
uniform sampler2D uBloom;
uniform sampler2D uGodrays;

uniform vec2 uResolution;
uniform vec3 uFogColor;
uniform float uTime;
uniform float uExposure;
uniform float uBloomAmount;
uniform float uVignette;
uniform float uGrain;
uniform float uUnderwater;
uniform float uRain;

${COMMON}
${TONEMAP}

void main() {
  vec2 uv = vUV;

  /*
   * Under water the image itself moves. The wobble is what says "submerged"
   * before the colour does — a static blue tint reads as a filter, and a
   * moving one reads as being in the water.
   */
  if (uUnderwater > 0.5) {
    uv.x += sin(uv.y * 26.0 + uTime * 1.6) * 0.0035;
    uv.y += cos(uv.x * 22.0 + uTime * 1.3) * 0.0035;
    uv = clamp(uv, vec2(0.0), vec2(1.0));
  }

  vec3 col = texture(uScene, uv).rgb;

  /* Occlusion multiplies the scene and nothing else. It is a visibility term,
   * so adding bloom or god rays through it would be occluding light that never
   * came from the geometry in the first place. */
  col *= texture(uSSAO, uv).r;
  col += texture(uBloom, uv).rgb * uBloomAmount;
  col += texture(uGodrays, uv).rgb;

  if (uUnderwater > 0.5) {
    /* Caustics: two crossed wave trains raised to a high power, which leaves
     * only the crests where the trains agree — the bright net that a rippled
     * surface throws onto everything beneath it. */
    vec2 c = uv * vec2(uResolution.x / max(uResolution.y, 1.0), 1.0) * 7.0;
    float caustic = sin(c.x + uTime * 1.1) * sin(c.y * 1.3 - uTime * 0.9)
                  + sin(c.x * 1.7 - uTime * 0.7) * sin(c.y * 0.8 + uTime * 1.3);
    col += vec3(0.14, 0.30, 0.33) * pow(clamp(caustic * 0.25 + 0.5, 0.0, 1.0), 6.0) * 0.7;
  }

  col *= uExposure;
  col = aces(col);

  /* A gentle S on top of ACES. ACES has its own toe and shoulder, but its
   * midtones are deliberately flat, and an overcast Minecraft afternoon comes
   * out of it reading as grey card. */
  col = mix(col, col * col * (3.0 - 2.0 * col), 0.18);

  /* Saturation lift. Minecraft's palette is saturated and a physically
   * neutral render of it is not; 12% back is the difference between grass that
   * looks like grass and grass that looks like a photograph of grass on a
   * cloudy day. Rain takes it back out again. */
  float l = luma(col);
  col = mix(vec3(l), col, mix(1.12, 0.86, uRain));

  vec2 d = uv - 0.5;
  float r2 = dot(d, d);
  col *= clamp(1.0 - uVignette * r2 * 2.1, 0.0, 1.0);

  /* Grain, scaled by how dark the pixel is. Uniform grain over a bright sky
   * looks like dirt on the lens; grain in the shadows looks like a sensor. */
  float g = hash12(gl_FragCoord.xy + fract(uTime) * 719.0) - 0.5;
  col += g * uGrain * (1.20 - luma(col));

  /* Ordered dither before the 8-bit write. The sky is a slow gradient across
   * two thousand pixels, which is exactly the case 8 bits cannot hold; without
   * this it bands into visible stripes every evening. */
  col += (hash12(gl_FragCoord.xy * 1.7) - 0.5) / 255.0;

  oColor = vec4(col, 1.0);
}
`;

/*
 * FXAA 3.11, the quality preset, with luma taken from the green channel.
 *
 * Green rather than a proper luma dot product is Lottes's own shortcut and it
 * is the right one here: green carries about three quarters of perceived
 * brightness, the saving is a dot product per tap across thirteen-plus taps,
 * and this runs on the composited image where the difference is not visible.
 *
 * The search walks outward along the edge until the luma stops matching, with
 * the step lengths growing at the end so a long, shallow edge — the top of a
 * distant hill, which is most of what this game draws — is found without
 * paying for sixty taps on every pixel.
 */
export const FXAA_FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUV;
layout(location = 0) out vec4 oColor;

uniform sampler2D uScene;
uniform vec2 uPixel;

const float EDGE_THRESHOLD_MIN = 0.0312;
const float EDGE_THRESHOLD_MAX = 0.125;
const float SUBPIXEL_QUALITY   = 0.75;
const int   ITERATIONS         = 12;
const float QUALITY[12] = float[12](
  1.0, 1.0, 1.0, 1.0, 1.0, 1.5, 2.0, 2.0, 2.0, 2.0, 4.0, 8.0);

void main() {
  vec2 rcp = uPixel;

  vec3 centre = texture(uScene, vUV).rgb;
  float lumaCentre = centre.g;

  float lumaDown  = texture(uScene, vUV + vec2(0.0, -rcp.y)).g;
  float lumaUp    = texture(uScene, vUV + vec2(0.0,  rcp.y)).g;
  float lumaLeft  = texture(uScene, vUV + vec2(-rcp.x, 0.0)).g;
  float lumaRight = texture(uScene, vUV + vec2( rcp.x, 0.0)).g;

  float lumaMin = min(lumaCentre, min(min(lumaDown, lumaUp), min(lumaLeft, lumaRight)));
  float lumaMax = max(lumaCentre, max(max(lumaDown, lumaUp), max(lumaLeft, lumaRight)));
  float lumaRange = lumaMax - lumaMin;

  /* Flat enough that there is no edge to find. This early out is most pixels
   * in most frames and it is why FXAA costs what it does. */
  if (lumaRange < max(EDGE_THRESHOLD_MIN, lumaMax * EDGE_THRESHOLD_MAX)) {
    oColor = vec4(centre, 1.0);
    return;
  }

  float lumaDownLeft  = texture(uScene, vUV + vec2(-rcp.x, -rcp.y)).g;
  float lumaUpRight   = texture(uScene, vUV + vec2( rcp.x,  rcp.y)).g;
  float lumaUpLeft    = texture(uScene, vUV + vec2(-rcp.x,  rcp.y)).g;
  float lumaDownRight = texture(uScene, vUV + vec2( rcp.x, -rcp.y)).g;

  float lumaDownUp      = lumaDown + lumaUp;
  float lumaLeftRight   = lumaLeft + lumaRight;
  float lumaLeftCorners = lumaDownLeft + lumaUpLeft;
  float lumaDownCorners = lumaDownLeft + lumaDownRight;
  float lumaRightCorners = lumaDownRight + lumaUpRight;
  float lumaUpCorners   = lumaUpRight + lumaUpLeft;

  float edgeHorizontal = abs(-2.0 * lumaLeft + lumaLeftCorners)
                       + abs(-2.0 * lumaCentre + lumaDownUp) * 2.0
                       + abs(-2.0 * lumaRight + lumaRightCorners);
  float edgeVertical   = abs(-2.0 * lumaUp + lumaUpCorners)
                       + abs(-2.0 * lumaCentre + lumaLeftRight) * 2.0
                       + abs(-2.0 * lumaDown + lumaDownCorners);

  bool isHorizontal = edgeHorizontal >= edgeVertical;

  float luma1 = isHorizontal ? lumaDown : lumaLeft;
  float luma2 = isHorizontal ? lumaUp : lumaRight;
  float gradient1 = luma1 - lumaCentre;
  float gradient2 = luma2 - lumaCentre;

  bool is1Steepest = abs(gradient1) >= abs(gradient2);
  float gradientScaled = 0.25 * max(abs(gradient1), abs(gradient2));

  float stepLength = isHorizontal ? rcp.y : rcp.x;
  float lumaLocalAverage;
  if (is1Steepest) {
    stepLength = -stepLength;
    lumaLocalAverage = 0.5 * (luma1 + lumaCentre);
  } else {
    lumaLocalAverage = 0.5 * (luma2 + lumaCentre);
  }

  /* Move half a pixel onto the edge itself, then walk along it in both
   * directions until the luma stops matching what we started from. */
  vec2 currentUv = vUV;
  if (isHorizontal) currentUv.y += stepLength * 0.5;
  else              currentUv.x += stepLength * 0.5;

  vec2 offset = isHorizontal ? vec2(rcp.x, 0.0) : vec2(0.0, rcp.y);
  vec2 uv1 = currentUv - offset;
  vec2 uv2 = currentUv + offset;

  float lumaEnd1 = texture(uScene, uv1).g - lumaLocalAverage;
  float lumaEnd2 = texture(uScene, uv2).g - lumaLocalAverage;
  bool reached1 = abs(lumaEnd1) >= gradientScaled;
  bool reached2 = abs(lumaEnd2) >= gradientScaled;

  if (!reached1) uv1 -= offset;
  if (!reached2) uv2 += offset;

  if (!(reached1 && reached2)) {
    for (int i = 2; i < ITERATIONS; i++) {
      if (!reached1) {
        lumaEnd1 = texture(uScene, uv1).g - lumaLocalAverage;
        reached1 = abs(lumaEnd1) >= gradientScaled;
      }
      if (!reached2) {
        lumaEnd2 = texture(uScene, uv2).g - lumaLocalAverage;
        reached2 = abs(lumaEnd2) >= gradientScaled;
      }
      if (!reached1) uv1 -= offset * QUALITY[i];
      if (!reached2) uv2 += offset * QUALITY[i];
      if (reached1 && reached2) break;
    }
  }

  float distance1 = isHorizontal ? (vUV.x - uv1.x) : (vUV.y - uv1.y);
  float distance2 = isHorizontal ? (uv2.x - vUV.x) : (uv2.y - vUV.y);

  bool isDirection1 = distance1 < distance2;
  float distanceFinal = min(distance1, distance2);
  float edgeThickness = distance1 + distance2;
  float pixelOffset = -distanceFinal / max(edgeThickness, 1e-6) + 0.5;

  /* Only shift when this pixel is on the side of the edge the walk says it is.
   * Without this test the filter blurs across corners as happily as along
   * them, which on a world made of right angles is very visible. */
  bool isLumaCentreSmaller = lumaCentre < lumaLocalAverage;
  bool correctVariation =
    ((isDirection1 ? lumaEnd1 : lumaEnd2) < 0.0) != isLumaCentreSmaller;
  float finalOffset = correctVariation ? pixelOffset : 0.0;

  /* Sub-pixel aliasing: a lone bright pixel has no edge to walk, so it is
   * caught by how far its luma is from the local average instead. */
  float lumaAverage = (1.0 / 12.0)
    * (2.0 * (lumaDownUp + lumaLeftRight) + lumaLeftCorners + lumaRightCorners);
  float subPixel1 = clamp(abs(lumaAverage - lumaCentre) / max(lumaRange, 1e-6), 0.0, 1.0);
  float subPixel2 = (-2.0 * subPixel1 + 3.0) * subPixel1 * subPixel1;
  float subPixelFinal = subPixel2 * subPixel2 * SUBPIXEL_QUALITY;

  finalOffset = max(finalOffset, subPixelFinal);

  vec2 finalUv = vUV;
  if (isHorizontal) finalUv.y += finalOffset * stepLength;
  else              finalUv.x += finalOffset * stepLength;

  oColor = vec4(texture(uScene, finalUv).rgb, 1.0);
}
`;
