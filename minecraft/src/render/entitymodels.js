/*
 * entitymodels.js — the mobs, as boxes.
 *
 * Every entity in Minecraft is a handful of rectangular cuboids on a skeleton
 * of three or four bones, textured from one small sheet that is folded round
 * them like a paper model. That is not a limitation to be worked around, it is
 * the whole look: a cow reads as a cow at forty blocks because its silhouette
 * is six boxes in exactly the right proportions, and any attempt to smooth it
 * out makes it read as something else.
 *
 * So the models here are data, in Minecraft's own units — one "pixel" is a
 * sixteenth of a block, a player's head is an 8x8x8 box, and the skin is a
 * 64x64 sheet whose tiles are found by unwrapping each box the way the vanilla
 * format does. `buildModel` turns a list of boxes into one interleaved vertex
 * buffer with a bone index per vertex, so a whole mob is a single draw call
 * and the ENTITY shader poses it from a matrix palette.
 *
 * Three coordinate facts that everything below depends on:
 *   - the model faces +Z, because CONTRACTS.md says yaw 0 looks toward +Z;
 *   - +X is therefore the mob's *left*, which is why the tile at the left of
 *     the sheet's strip is its right-hand side, exactly as in a vanilla skin;
 *   - the origin is between the feet, and Y counts up in pixels from there.
 *
 * Skins are painted here too, from the same noise the block atlas uses, in the
 * same idiom: a logical grid at the original's own resolution, upscaled with
 * grain rather than smoothed. The faces are the part that has to be right —
 * a creeper is a specific arrangement of eight black texels and nothing else
 * about the model matters half as much.
 */

import { hash2 } from '../core/rng.js';
import { clamp, mat4, identity, multiply } from '../core/math.js';
import { texLayer } from './textures.js';

/* ------------------------------------------------------------------ *
 * Vertex format
 *
 * Matches ENTITY_VERT's attribute layout exactly: position, normal, uv, bone,
 * layer. Ten floats, forty bytes, one interleaved buffer.
 * ------------------------------------------------------------------ */

export const ENTITY_VERTEX_FLOATS = 10;
export const ENTITY_VERTEX_BYTES = ENTITY_VERTEX_FLOATS * 4;

export const ENTITY_ATTRIBS = [
  { loc: 0, name: 'aPos', size: 3, type: 'FLOAT', offset: 0 },
  { loc: 1, name: 'aNormal', size: 3, type: 'FLOAT', offset: 12 },
  { loc: 2, name: 'aUV', size: 2, type: 'FLOAT', offset: 24 },
  { loc: 3, name: 'aBone', size: 1, type: 'FLOAT', offset: 32 },
  { loc: 4, name: 'aLayer', size: 1, type: 'FLOAT', offset: 36 },
];

/* The palette size the shader declares. Nothing here comes close to it, but a
 * model that did would silently fold onto bone 23. */
export const MAX_BONES = 24;

/* One block, in model pixels. */
export const PIXEL = 1 / 16;

/* Face order, the mesher's: 0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z. */
export const FACE = { PX: 0, NX: 1, PY: 2, NY: 3, PZ: 4, NZ: 5 };

/* ------------------------------------------------------------------ *
 * The box format
 *
 * origin  minimum corner, in pixels, relative to the feet
 * size    extent in pixels
 * pivot   the point the bone rotates about
 * uv      top-left of this box's unwrapped tile group on the sheet
 * scale   inflation in pixels, for overlay layers (a sheep's fleece)
 * full    ignore `uv` and map every face across the whole texture, which is
 *         what a dropped item and a TNT cube want
 * ------------------------------------------------------------------ */

function box(name, bone, origin, size, pivot, uv, extra) {
  return { name, bone, origin, size, pivot, uv: uv || [0, 0], scale: 0, ...(extra || {}) };
}

/*
 * Where each face of a box lands on the sheet. This is the vanilla unwrap:
 * a horizontal strip of right, front, left, back at v + depth, with top and
 * bottom sitting above it. Returned in FACE order.
 */
export function faceRects(b) {
  const [w, h, d] = b.size;
  const [u, v] = b.uv;
  const r = [];
  r[FACE.NX] = { x: u, y: v + d, w: d, h };                  /* the mob's right */
  r[FACE.PZ] = { x: u + d, y: v + d, w, h };                 /* its face        */
  r[FACE.PX] = { x: u + d + w, y: v + d, w: d, h };          /* its left        */
  r[FACE.NZ] = { x: u + d + w + d, y: v + d, w, h };         /* its back        */
  r[FACE.PY] = { x: u + d, y: v, w, h: d };
  r[FACE.NY] = { x: u + d + w, y: v, w, h: d };
  return r;
}

/* The same six, by the names a painter thinks in. */
function named(b) {
  const r = faceRects(b);
  return {
    right: r[FACE.NX], left: r[FACE.PX], front: r[FACE.PZ],
    back: r[FACE.NZ], top: r[FACE.PY], bottom: r[FACE.NY], all: r,
  };
}

/* ------------------------------------------------------------------ *
 * The models
 *
 * Proportions are Minecraft's, box for box. Where vanilla mirrors one tile
 * onto both limbs this gives the second limb a tile of its own instead —
 * there is room on the sheet, and a painted skin has no mirroring to hide
 * behind.
 * ------------------------------------------------------------------ */

const BIPED_BONES = ['root', 'body', 'head', 'right_arm', 'left_arm', 'right_leg', 'left_leg'];
/* Parent of each bone, by index. Arms and head hang off the body so that a
 * sneak or a death roll moves them without any per-bone bookkeeping. */
const BIPED_PARENTS = [-1, 0, 1, 1, 1, 0, 0];

const QUAD_BONES = ['root', 'body', 'head', 'leg0', 'leg1', 'leg2', 'leg3'];
const QUAD_PARENTS = [-1, 0, 1, 0, 0, 0, 0];

const player = {
  name: 'player',
  sheet: 64,
  height: 1.8,
  bones: BIPED_BONES,
  parents: BIPED_PARENTS,
  boxes: [
    box('head', 'head', [-4, 24, -4], [8, 8, 8], [0, 24, 0], [0, 0]),
    box('body', 'body', [-4, 12, -2], [8, 12, 4], [0, 24, 0], [16, 16]),
    box('right_arm', 'right_arm', [-8, 12, -2], [4, 12, 4], [-4, 23, 0], [40, 16]),
    box('left_arm', 'left_arm', [4, 12, -2], [4, 12, 4], [4, 23, 0], [32, 48]),
    box('right_leg', 'right_leg', [-4, 0, -2], [4, 12, 4], [-2, 12, 0], [0, 16]),
    box('left_leg', 'left_leg', [0, 0, -2], [4, 12, 4], [2, 12, 0], [16, 48]),
  ],
};

/* A zombie is a player with stiff arms, which is a pose rather than a model. */
const zombie = { ...player, name: 'zombie', height: 1.95, boxes: player.boxes.map((b) => ({ ...b })) };

const skeleton = {
  name: 'skeleton',
  sheet: 64,
  height: 1.99,
  bones: BIPED_BONES,
  parents: BIPED_PARENTS,
  boxes: [
    box('head', 'head', [-4, 24, -4], [8, 8, 8], [0, 24, 0], [0, 0]),
    box('body', 'body', [-4, 12, -2], [8, 12, 4], [0, 24, 0], [16, 16]),
    box('right_arm', 'right_arm', [-6, 12, -1], [2, 12, 2], [-4, 23, 0], [40, 16]),
    box('left_arm', 'left_arm', [4, 12, -1], [2, 12, 2], [4, 23, 0], [48, 16]),
    box('right_leg', 'right_leg', [-2, 0, -1], [2, 12, 2], [-2, 12, 0], [0, 16]),
    box('left_leg', 'left_leg', [0, 0, -1], [2, 12, 2], [2, 12, 0], [8, 16]),
  ],
};

const creeper = {
  name: 'creeper',
  sheet: 64,
  height: 1.7,
  bones: ['root', 'body', 'head', 'leg0', 'leg1', 'leg2', 'leg3'],
  parents: [-1, 0, 1, 0, 0, 0, 0],
  boxes: [
    box('head', 'head', [-4, 18, -4], [8, 8, 8], [0, 18, 0], [0, 0]),
    box('body', 'body', [-4, 6, -2], [8, 12, 4], [0, 18, 0], [16, 16]),
    box('leg0', 'leg0', [-4, 0, 2], [4, 6, 4], [-2, 6, 4], [0, 16]),
    box('leg1', 'leg1', [0, 0, 2], [4, 6, 4], [2, 6, 4], [0, 16]),
    box('leg2', 'leg2', [-4, 0, -6], [4, 6, 4], [-2, 6, -4], [0, 16]),
    box('leg3', 'leg3', [0, 0, -6], [4, 6, 4], [2, 6, -4], [0, 16]),
  ],
};

/*
 * The spider's eight legs are eight bones, because they have to alternate in
 * two groups of four and a shared bone cannot. Each leg is one long thin box
 * reaching out sideways from the thorax; the pose fans them forward and back
 * and rolls the tips down onto the floor.
 */
const SPIDER_LEG_Z = [4, 1, -2, -5];
const spiderBoxes = [
  box('head', 'head', [-4, 5, 5], [8, 8, 8], [0, 9, 5], [32, 4]),
  box('thorax', 'body', [-3, 6, -1], [6, 6, 6], [0, 9, 0], [0, 0]),
  box('abdomen', 'body', [-5, 5, -13], [10, 8, 12], [0, 9, -1], [0, 24]),
];
for (let i = 0; i < 4; i++) {
  const z = SPIDER_LEG_Z[i];
  spiderBoxes.push(box('leg' + i, 'leg' + i, [-19, 10, z - 1], [16, 2, 2], [-3, 11, z], [0, 20]));
}
for (let i = 0; i < 4; i++) {
  const z = SPIDER_LEG_Z[i];
  spiderBoxes.push(box('leg' + (i + 4), 'leg' + (i + 4), [3, 10, z - 1], [16, 2, 2], [3, 11, z], [0, 20]));
}

const spider = {
  name: 'spider',
  sheet: 64,
  height: 0.9,
  bones: ['root', 'body', 'head', 'leg0', 'leg1', 'leg2', 'leg3', 'leg4', 'leg5', 'leg6', 'leg7'],
  parents: [-1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  boxes: spiderBoxes,
};

const pig = {
  name: 'pig',
  sheet: 64,
  height: 0.9,
  bones: QUAD_BONES,
  parents: QUAD_PARENTS,
  boxes: [
    box('body', 'body', [-5, 6, -8], [10, 8, 16], [0, 10, 0], [0, 20]),
    box('head', 'head', [-4, 6, 8], [8, 8, 8], [0, 10, 8], [0, 0]),
    box('snout', 'head', [-2, 7, 16], [4, 3, 1], [0, 10, 8], [34, 0]),
    box('leg0', 'leg0', [-5, 0, 3], [4, 6, 4], [-3, 6, 5], [0, 44]),
    box('leg1', 'leg1', [1, 0, 3], [4, 6, 4], [3, 6, 5], [0, 44]),
    box('leg2', 'leg2', [-5, 0, -7], [4, 6, 4], [-3, 6, -5], [0, 44]),
    box('leg3', 'leg3', [1, 0, -7], [4, 6, 4], [3, 6, -5], [0, 44]),
  ],
};

const cow = {
  name: 'cow',
  sheet: 64,
  height: 1.4,
  bones: QUAD_BONES,
  parents: QUAD_PARENTS,
  boxes: [
    box('body', 'body', [-6, 10, -9], [12, 10, 18], [0, 14, 0], [0, 16]),
    box('udder', 'body', [-3, 9, -3], [6, 1, 2], [0, 14, 0], [20, 44]),
    box('head', 'head', [-4, 14, 9], [8, 8, 6], [0, 18, 9], [0, 0]),
    box('horn_r', 'head', [-5, 21, 10], [1, 3, 1], [0, 18, 9], [30, 0]),
    box('horn_l', 'head', [4, 21, 10], [1, 3, 1], [0, 18, 9], [36, 0]),
    box('snout', 'head', [-3, 14, 15], [6, 3, 1], [0, 18, 9], [42, 0]),
    box('leg0', 'leg0', [-6, 0, 4], [4, 12, 4], [-4, 12, 6], [0, 44]),
    box('leg1', 'leg1', [2, 0, 4], [4, 12, 4], [4, 12, 6], [0, 44]),
    box('leg2', 'leg2', [-6, 0, -8], [4, 12, 4], [-4, 12, -6], [0, 44]),
    box('leg3', 'leg3', [2, 0, -8], [4, 12, 4], [4, 12, -6], [0, 44]),
  ],
};

/* The fleece is a second set of boxes over the first, inflated, which is how
 * vanilla gets a sheared sheep out of one model. */
const sheep = {
  name: 'sheep',
  sheet: 64,
  height: 1.3,
  bones: QUAD_BONES,
  parents: QUAD_PARENTS,
  boxes: [
    box('body', 'body', [-4, 12, -8], [8, 6, 16], [0, 15, 0], [0, 14]),
    box('head', 'head', [-3, 12, 8], [6, 6, 8], [0, 15, 8], [0, 0]),
    box('wool_body', 'body', [-4, 12, -8], [8, 6, 16], [0, 15, 0], [16, 36], { scale: 1.75 }),
    box('wool_head', 'head', [-3, 12, 8], [6, 6, 8], [0, 15, 8], [28, 0], { scale: 0.6 }),
    box('leg0', 'leg0', [-4, 0, 3], [4, 12, 4], [-2, 12, 5], [0, 36]),
    box('leg1', 'leg1', [0, 0, 3], [4, 12, 4], [2, 12, 5], [0, 36]),
    box('leg2', 'leg2', [-4, 0, -7], [4, 12, 4], [-2, 12, -5], [0, 36]),
    box('leg3', 'leg3', [0, 0, -7], [4, 12, 4], [2, 12, -5], [0, 36]),
  ],
};

const chicken = {
  name: 'chicken',
  sheet: 64,
  height: 0.7,
  bones: ['root', 'body', 'head', 'right_leg', 'left_leg', 'right_wing', 'left_wing'],
  parents: [-1, 0, 1, 0, 0, 1, 1],
  boxes: [
    box('body', 'body', [-3, 5, -4], [6, 6, 8], [0, 8, 0], [0, 0]),
    box('head', 'head', [-2, 10, 3], [4, 6, 3], [0, 10, 4], [28, 0]),
    box('bill', 'head', [-2, 12, 6], [4, 2, 2], [0, 10, 4], [44, 0]),
    box('wattle', 'head', [-2, 9, 5], [4, 2, 2], [0, 10, 4], [44, 4]),
    box('right_leg', 'right_leg', [-3, 0, -1], [3, 5, 3], [-2, 5, 0], [0, 16]),
    box('left_leg', 'left_leg', [0, 0, -1], [3, 5, 3], [2, 5, 0], [14, 16]),
    box('right_wing', 'right_wing', [-4, 7, -3], [1, 4, 6], [-3, 11, 0], [28, 16]),
    box('left_wing', 'left_wing', [3, 7, -3], [1, 4, 6], [3, 11, 0], [44, 16]),
  ],
};

/*
 * Two models that are not mobs and do not carry a skin: the dropped item, a
 * flat card that takes whatever atlas layer the item's icon lives on, and the
 * primed TNT block, which is a full cube wearing three of the block textures.
 * Both map every face across the whole of their layer rather than unwrapping.
 */
const item = {
  name: 'item',
  sheet: 16,
  height: 0.25,
  bones: ['root'],
  parents: [-1],
  boxes: [box('card', 'root', [-8, 0, -0.5], [16, 16, 1], [0, 8, 0], [0, 0], { full: true })],
};

const tnt = {
  name: 'tnt',
  sheet: 16,
  height: 1,
  bones: ['root'],
  parents: [-1],
  boxes: [box('cube', 'root', [-8, 0, -8], [16, 16, 16], [0, 8, 0], [0, 0], {
    full: true,
    faceKeys: ['tnt_side', 'tnt_side', 'tnt_top', 'tnt_bottom', 'tnt_side', 'tnt_side'],
  })],
};

export const MODELS = { player, zombie, skeleton, creeper, spider, pig, cow, sheep, chicken, item, tnt };

export function modelOf(kind) { return MODELS[kind] || MODELS.player; }

/* ------------------------------------------------------------------ *
 * Geometry
 * ------------------------------------------------------------------ */

/*
 * The six faces, each as four corners in counter-clockwise order seen from
 * outside, given as 0/1 selectors into the box's min and max. Winding matters:
 * the entity pass culls back faces like everything else, and a model built
 * inside out is invisible from the only side anyone looks at it from.
 */
const FACE_CORNERS = [
  /* +X */[[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]],
  /* -X */[[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]],
  /* +Y */[[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]],
  /* -Y */[[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]],
  /* +Z */[[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]],
  /* -Z */[[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]],
];

const FACE_NORMALS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

/* Which corner of the face's texture rect each of those four vertices takes,
 * as (u, v) in 0..1 with v counting down the sheet. Kept parallel to
 * FACE_CORNERS so the two are read together or not at all. */
const FACE_UVS = [
  /* +X */[[0, 1], [1, 1], [1, 0], [0, 0]],
  /* -X */[[0, 1], [1, 1], [1, 0], [0, 0]],
  /* +Y */[[0, 1], [1, 1], [1, 0], [0, 0]],
  /* -Y */[[0, 0], [1, 0], [1, 1], [0, 1]],
  /* +Z */[[0, 1], [1, 1], [1, 0], [0, 0]],
  /* -Z */[[0, 1], [1, 1], [1, 0], [0, 0]],
];

/*
 * One model, as an interleaved buffer the ENTITY program can draw directly.
 * Positions stay in pixels — the bone matrices carry the 1/16 down to blocks,
 * so a pose can scale a mob (a creeper swelling) without touching the mesh.
 *
 * `layer` is the array-texture layer the skin was uploaded to; boxes that name
 * their own block textures (TNT) resolve those instead.
 */
export function buildModel(name, layer = 0) {
  const model = modelOf(name);
  const boxes = model.boxes;
  const sheet = model.sheet || 64;
  const bones = model.bones;

  const vertices = new Float32Array(boxes.length * 24 * ENTITY_VERTEX_FLOATS);
  const indices = new Uint16Array(boxes.length * 36);
  let v = 0, i = 0, base = 0;

  for (const b of boxes) {
    const boneIndex = Math.max(0, bones.indexOf(b.bone));
    const s = b.scale || 0;
    const lo = [b.origin[0] - s, b.origin[1] - s, b.origin[2] - s];
    const hi = [b.origin[0] + b.size[0] + s, b.origin[1] + b.size[1] + s, b.origin[2] + b.size[2] + s];
    const rects = b.full ? null : faceRects(b);

    for (let f = 0; f < 6; f++) {
      const corners = FACE_CORNERS[f];
      const n = FACE_NORMALS[f];
      const uvs = FACE_UVS[f];
      const r = rects ? rects[f] : null;
      const faceLayer = b.faceKeys ? texLayer(b.faceKeys[f]) : layer;

      for (let c = 0; c < 4; c++) {
        const sel = corners[c];
        vertices[v++] = sel[0] ? hi[0] : lo[0];
        vertices[v++] = sel[1] ? hi[1] : lo[1];
        vertices[v++] = sel[2] ? hi[2] : lo[2];
        vertices[v++] = n[0];
        vertices[v++] = n[1];
        vertices[v++] = n[2];
        if (r) {
          vertices[v++] = (r.x + uvs[c][0] * r.w) / sheet;
          vertices[v++] = (r.y + uvs[c][1] * r.h) / sheet;
        } else {
          vertices[v++] = uvs[c][0];
          vertices[v++] = uvs[c][1];
        }
        vertices[v++] = boneIndex;
        vertices[v++] = faceLayer;
      }

      indices[i++] = base; indices[i++] = base + 1; indices[i++] = base + 2;
      indices[i++] = base; indices[i++] = base + 2; indices[i++] = base + 3;
      base += 4;
    }
  }

  return {
    vertices,
    indices,
    count: indices.length,
    bones: bones.slice(),
    parents: model.parents.slice(),
    stride: ENTITY_VERTEX_BYTES,
    sheet,
    height: model.height,
  };
}

/* ------------------------------------------------------------------ *
 * Skins
 *
 * The same idiom as the block atlas: draw on the original's own grid — 64
 * texels across, which is what a vanilla skin is — then upscale with per-pixel
 * grain so there is something for the normal-less entity lighting to catch,
 * rather than a flat wash of one colour per box.
 * ------------------------------------------------------------------ */

const S = 64;

class Skin {
  constructor() {
    this.r = new Float32Array(S * S);
    this.g = new Float32Array(S * S);
    this.b = new Float32Array(S * S);
    this.a = new Float32Array(S * S);
    this.grain = 0.05;
  }

  px(x, y, c, alpha = 1) {
    if (x < 0 || y < 0 || x >= S || y >= S) return;
    const i = (y | 0) * S + (x | 0);
    this.r[i] = c[0]; this.g[i] = c[1]; this.b[i] = c[2]; this.a[i] = alpha;
  }

  rect(x, y, w, h, c, alpha = 1) {
    for (let j = 0; j < h; j++) for (let k = 0; k < w; k++) this.px(x + k, y + j, c, alpha);
  }

  /* A rect filled with the colour varied per texel — the difference between
   * "a green box" and "a creeper". */
  noise(x, y, w, h, c, amount, seed) {
    for (let j = 0; j < h; j++) {
      for (let k = 0; k < w; k++) {
        const n = hash2(x + k, y + j, seed) / 4294967296;
        const f = 1 + (n - 0.5) * 2 * amount;
        this.px(x + k, y + j, [c[0] * f, c[1] * f, c[2] * f]);
      }
    }
  }

  /* Scattered single texels, for spots, patches and torn cloth. */
  speck(x, y, w, h, c, chance, seed) {
    for (let j = 0; j < h; j++) {
      for (let k = 0; k < w; k++) {
        if (hash2(x + k, y + j, seed) / 4294967296 > chance) continue;
        this.px(x + k, y + j, c);
      }
    }
  }

  /* Multiply a whole rect, which is how a face that points down gets darker
   * than one that points up without the shader knowing anything about it. */
  shade(x, y, w, h, f) {
    for (let j = 0; j < h; j++) {
      for (let k = 0; k < w; k++) {
        const px = x + k, py = y + j;
        if (px < 0 || py < 0 || px >= S || py >= S) continue;
        const i = py * S + px;
        this.r[i] *= f; this.g[i] *= f; this.b[i] *= f;
      }
    }
  }

  /* Fill every face of a box at once. `tone` darkens the underside and lifts
   * the top a little, which is free ambient occlusion baked into the sheet. */
  paintBox(b, c, opts = {}) {
    const f = named(b);
    const amount = opts.noise === undefined ? 0.07 : opts.noise;
    const seed = opts.seed || 1;
    const order = [f.right, f.front, f.left, f.back, f.top, f.bottom];
    for (const r of order) this.noise(r.x, r.y, r.w, r.h, c, amount, seed);
    if (opts.flat) return f;
    this.shade(f.top.x, f.top.y, f.top.w, f.top.h, 1.08);
    this.shade(f.bottom.x, f.bottom.y, f.bottom.w, f.bottom.h, 0.74);
    this.shade(f.right.x, f.right.y, f.right.w, f.right.h, 0.94);
    this.shade(f.left.x, f.left.y, f.left.w, f.left.h, 0.94);
    this.shade(f.back.x, f.back.y, f.back.w, f.back.h, 0.9);
    return f;
  }

  /*
   * Out to bytes. The grain is added here, at real-pixel resolution, so a
   * 128px skin has finer noise than a 64px one instead of the same blocks
   * scaled up — exactly what textures.js does with the block atlas.
   */
  toRGBA(size) {
    const out = new Uint8Array(size * size * 4);
    const step = S / size;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const sx = Math.min(S - 1, (x * step) | 0);
        const sy = Math.min(S - 1, (y * step) | 0);
        const i = sy * S + sx;
        const n = (hash2(x, y, 7717) / 4294967296 - 0.5) * 2 * this.grain;
        const o = (y * size + x) * 4;
        out[o] = clamp(this.r[i] * (1 + n), 0, 255);
        out[o + 1] = clamp(this.g[i] * (1 + n), 0, 255);
        out[o + 2] = clamp(this.b[i] * (1 + n), 0, 255);
        out[o + 3] = this.a[i] > 0 ? 255 : 0;
      }
    }
    return out;
  }
}

/* Find a box by name, so a painter can say "the front of the head". */
function boxOf(model, name) {
  for (const b of model.boxes) if (b.name === name) return b;
  return model.boxes[0];
}

/* Two dark texels with a lit one under them: the cheapest eye that still
 * reads as an eye at distance. */
function eyes(skin, r, y, gap, dark, light) {
  const cx = r.x + r.w / 2;
  const lx = Math.floor(cx - gap - 1), rx = Math.floor(cx + gap);
  skin.rect(lx, r.y + y, 1, 1, dark);
  skin.rect(rx, r.y + y, 1, 1, dark);
  if (light) {
    skin.rect(lx - 1, r.y + y, 1, 1, light);
    skin.rect(rx + 1, r.y + y, 1, 1, light);
  }
}

/* ------------------------------------------------------------------ *
 * The painters
 * ------------------------------------------------------------------ */

const SKIN_COL = {
  steve: [222, 174, 132],
  steveDark: [180, 130, 95],
  hair: [70, 44, 26],
  shirt: [58, 176, 176],
  jeans: [58, 74, 148],
  shoe: [110, 90, 74],
  zombieSkin: [70, 128, 68],
  zombieShirt: [82, 96, 158],
  zombieTrouser: [58, 58, 112],
  bone: [212, 212, 204],
  boneDark: [168, 168, 158],
  creeper: [86, 156, 78],
  creeperDark: [58, 118, 52],
  spider: [42, 36, 34],
  spiderHair: [70, 60, 56],
  eyeRed: [190, 30, 30],
  pig: [238, 156, 152],
  snout: [252, 194, 186],
  cowDark: [58, 46, 38],
  cowWhite: [216, 212, 202],
  wool: [234, 234, 230],
  sheepFace: [226, 190, 176],
  chicken: [238, 238, 234],
  beak: [242, 178, 62],
  wattle: [204, 46, 44],
  dark: [22, 20, 20],
  black: [12, 12, 12],
  white: [246, 246, 246],
};

function paintPlayer(skin) {
  const m = MODELS.player;
  const C = SKIN_COL;
  const head = skin.paintBox(boxOf(m, 'head'), C.steve, { seed: 11, noise: 0.05 });
  /* Hair over the top, the back and a fringe on the front. */
  skin.noise(head.top.x, head.top.y, head.top.w, head.top.h, C.hair, 0.1, 12);
  skin.noise(head.back.x, head.back.y, head.back.w, 5, C.hair, 0.1, 13);
  skin.noise(head.front.x, head.front.y, head.front.w, 2, C.hair, 0.1, 14);
  skin.noise(head.right.x, head.right.y, head.right.w, 3, C.hair, 0.1, 15);
  skin.noise(head.left.x, head.left.y, head.left.w, 3, C.hair, 0.1, 15);
  eyes(skin, head.front, 3, 1, [60, 60, 90], C.white);
  skin.rect(head.front.x + 3, head.front.y + 5, 2, 1, C.steveDark);
  skin.rect(head.front.x + 2, head.front.y + 6, 4, 1, [150, 96, 78]);

  const body = skin.paintBox(boxOf(m, 'body'), C.shirt, { seed: 21, noise: 0.06 });
  skin.shade(body.front.x, body.front.y + 9, body.front.w, 3, 0.85);

  for (const n of ['right_arm', 'left_arm']) {
    const a = skin.paintBox(boxOf(m, n), C.shirt, { seed: 31, noise: 0.06 });
    /* Sleeve down to the elbow, skin below it. */
    skin.noise(a.front.x, a.front.y + 4, a.front.w, 8, C.steve, 0.05, 32);
    skin.noise(a.back.x, a.back.y + 4, a.back.w, 8, C.steve, 0.05, 32);
    skin.noise(a.right.x, a.right.y + 4, a.right.w, 8, C.steve, 0.05, 32);
    skin.noise(a.left.x, a.left.y + 4, a.left.w, 8, C.steve, 0.05, 32);
    skin.noise(a.bottom.x, a.bottom.y, a.bottom.w, a.bottom.h, C.steve, 0.05, 33);
  }

  for (const n of ['right_leg', 'left_leg']) {
    const l = skin.paintBox(boxOf(m, n), C.jeans, { seed: 41, noise: 0.05 });
    for (const r of [l.front, l.back, l.right, l.left]) skin.noise(r.x, r.y + 10, r.w, 2, C.shoe, 0.06, 42);
    skin.noise(l.bottom.x, l.bottom.y, l.bottom.w, l.bottom.h, C.shoe, 0.06, 42);
  }
}

/*
 * A zombie is the same silhouette in worse condition: green skin, a torn shirt
 * in that blue-purple the original uses, and eyes that are holes rather than
 * eyes. The tearing is the part that sells it — a flat green man in a flat
 * blue shirt looks like a placeholder.
 */
function paintZombie(skin) {
  const m = MODELS.zombie;
  const C = SKIN_COL;
  const head = skin.paintBox(boxOf(m, 'head'), C.zombieSkin, { seed: 51, noise: 0.13 });
  skin.noise(head.top.x, head.top.y, head.top.w, head.top.h, [46, 92, 46], 0.16, 52);
  skin.speck(head.front.x, head.front.y, head.front.w, head.front.h, [50, 100, 48], 0.22, 53);
  /* Sunken sockets: a dark band with black at the centre of it. */
  skin.rect(head.front.x + 1, head.front.y + 3, 2, 2, [28, 46, 28]);
  skin.rect(head.front.x + 5, head.front.y + 3, 2, 2, [28, 46, 28]);
  skin.rect(head.front.x + 1, head.front.y + 3, 2, 1, C.black);
  skin.rect(head.front.x + 5, head.front.y + 3, 2, 1, C.black);
  skin.rect(head.front.x + 2, head.front.y + 6, 4, 1, [40, 74, 40]);
  skin.rect(head.front.x + 3, head.front.y + 5, 2, 1, [52, 100, 50]);

  const body = skin.paintBox(boxOf(m, 'body'), C.zombieShirt, { seed: 61, noise: 0.1 });
  for (const r of [body.front, body.back, body.right, body.left]) {
    skin.speck(r.x, r.y + 6, r.w, 6, [46, 52, 92], 0.3, 62);
    skin.speck(r.x, r.y + 9, r.w, 3, C.zombieSkin, 0.35, 63);
  }

  for (const n of ['right_arm', 'left_arm']) {
    const a = skin.paintBox(boxOf(m, n), C.zombieShirt, { seed: 71, noise: 0.1 });
    for (const r of [a.front, a.back, a.right, a.left]) {
      skin.noise(r.x, r.y + 5, r.w, 7, C.zombieSkin, 0.12, 72);
      skin.speck(r.x, r.y + 4, r.w, 3, [46, 52, 92], 0.3, 73);
    }
    skin.noise(a.bottom.x, a.bottom.y, a.bottom.w, a.bottom.h, C.zombieSkin, 0.1, 74);
  }

  for (const n of ['right_leg', 'left_leg']) {
    const l = skin.paintBox(boxOf(m, n), C.zombieTrouser, { seed: 81, noise: 0.09 });
    for (const r of [l.front, l.back, l.right, l.left]) {
      skin.speck(r.x, r.y + 7, r.w, 5, [40, 40, 82], 0.3, 82);
      skin.speck(r.x, r.y + 9, r.w, 3, C.zombieSkin, 0.25, 83);
    }
  }
}

function paintSkeleton(skin) {
  const m = MODELS.skeleton;
  const C = SKIN_COL;
  const head = skin.paintBox(boxOf(m, 'head'), C.bone, { seed: 91, noise: 0.06 });
  skin.speck(head.front.x, head.front.y, head.front.w, head.front.h, C.boneDark, 0.14, 92);
  /* Two square sockets and a row of teeth. Nothing else: a skull is mostly
   * the holes in it. */
  skin.rect(head.front.x + 1, head.front.y + 3, 2, 2, C.black);
  skin.rect(head.front.x + 5, head.front.y + 3, 2, 2, C.black);
  skin.rect(head.front.x + 2, head.front.y + 6, 4, 1, [96, 96, 90]);
  for (let x = 2; x < 6; x += 2) skin.rect(head.front.x + x, head.front.y + 6, 1, 1, C.bone);
  skin.rect(head.front.x + 3, head.front.y + 5, 2, 1, [130, 130, 122]);

  const body = skin.paintBox(boxOf(m, 'body'), C.bone, { seed: 101, noise: 0.06 });
  /* Ribs: alternating shaded rows, with a sternum down the middle. */
  for (const r of [body.front, body.back]) {
    for (let y = 3; y < 11; y += 2) skin.shade(r.x + 1, r.y + y, r.w - 2, 1, 0.7);
    skin.rect(r.x + 3, r.y + 2, 2, 9, C.bone);
    skin.shade(r.x + 3, r.y + 2, 2, 9, 0.96);
  }
  skin.shade(body.right.x, body.right.y + 3, body.right.w, 8, 0.86);
  skin.shade(body.left.x, body.left.y + 3, body.left.w, 8, 0.86);

  for (const n of ['right_arm', 'left_arm', 'right_leg', 'left_leg']) {
    const l = skin.paintBox(boxOf(m, n), C.bone, { seed: 111, noise: 0.05 });
    for (const r of [l.front, l.back, l.right, l.left]) {
      skin.shade(r.x, r.y + 3, r.w, 6, 0.9);
      skin.shade(r.x, r.y + 5, r.w, 2, 0.82);
    }
  }
}

/*
 * The creeper. Its face is eight texels of black in a specific arrangement and
 * getting them wrong is the only way to make this model unrecognisable, so
 * they are written out one row at a time rather than derived from anything.
 */
function paintCreeper(skin) {
  const m = MODELS.creeper;
  const C = SKIN_COL;

  const mottle = (r, seed) => {
    skin.noise(r.x, r.y, r.w, r.h, C.creeper, 0.1, seed);
    /* Vertical streaks of the darker green, the way the original's camouflage
     * runs down the body rather than across it. */
    for (let x = 0; x < r.w; x++) {
      for (let y = 0; y < r.h; y++) {
        const n = hash2(r.x + x, (r.y + y) >> 1, seed + 5) / 4294967296;
        if (n > 0.55) continue;
        const f = 0.72 + n * 0.4;
        skin.px(r.x + x, r.y + y, [C.creeperDark[0] * f, C.creeperDark[1] * f, C.creeperDark[2] * f]);
      }
    }
  };

  for (const name of ['head', 'body', 'leg0', 'leg1', 'leg2', 'leg3']) {
    const f = skin.paintBox(boxOf(m, name), C.creeper, { seed: 121, noise: 0.08 });
    for (const r of [f.right, f.front, f.left, f.back, f.top, f.bottom]) mottle(r, 121 + name.length);
    skin.shade(f.bottom.x, f.bottom.y, f.bottom.w, f.bottom.h, 0.7);
    skin.shade(f.top.x, f.top.y, f.top.w, f.top.h, 1.1);
  }

  const face = named(boxOf(m, 'head')).front;
  const K = C.black;
  const P = (x, y, w = 1, h = 1) => skin.rect(face.x + x, face.y + y, w, h, K);
  P(1, 2, 2, 2);          /* right eye  */
  P(5, 2, 2, 2);          /* left eye   */
  P(3, 4, 2, 2);          /* the bridge of the mouth */
  P(2, 6, 4, 1);          /* it widens  */
  P(2, 7, 1, 1);          /* and drops two fangs */
  P(5, 7, 1, 1);
  /* A one-texel rim of shadow round the eyes so they read as sockets. */
  skin.shade(face.x, face.y + 1, 8, 1, 0.8);
  skin.shade(face.x, face.y + 4, 1, 2, 0.85);
  skin.shade(face.x + 7, face.y + 4, 1, 2, 0.85);
}

function paintSpider(skin) {
  const m = MODELS.spider;
  const C = SKIN_COL;
  for (const name of ['head', 'thorax', 'abdomen']) {
    const f = skin.paintBox(boxOf(m, name), C.spider, { seed: 131, noise: 0.14 });
    for (const r of [f.right, f.front, f.left, f.back, f.top, f.bottom]) {
      skin.speck(r.x, r.y, r.w, r.h, C.spiderHair, 0.28, 132);
    }
    skin.shade(f.top.x, f.top.y, f.top.w, f.top.h, 1.2);
  }
  for (let i = 0; i < 8; i++) {
    const f = skin.paintBox(boxOf(m, 'leg' + i), [34, 30, 28], { seed: 141, noise: 0.1 });
    for (const r of [f.front, f.back, f.top, f.bottom]) skin.speck(r.x, r.y, r.w, r.h, C.spiderHair, 0.2, 142);
  }

  /* Eight eyes: four across the middle, two large above, two small at the
   * sides. Red, and they are the only saturated thing on the whole sheet. */
  const face = named(boxOf(m, 'head')).front;
  const bright = C.eyeRed;
  const dim = [130, 22, 22];
  skin.rect(face.x + 1, face.y + 2, 2, 2, bright);
  skin.rect(face.x + 5, face.y + 2, 2, 2, bright);
  skin.rect(face.x + 3, face.y + 3, 1, 1, dim);
  skin.rect(face.x + 4, face.y + 3, 1, 1, dim);
  skin.rect(face.x + 1, face.y + 5, 1, 1, dim);
  skin.rect(face.x + 6, face.y + 5, 1, 1, dim);
  skin.rect(face.x + 3, face.y + 5, 2, 1, [58, 20, 18]);
  const top = named(boxOf(m, 'head')).top;
  skin.rect(top.x + 2, top.y + 5, 1, 1, dim);
  skin.rect(top.x + 5, top.y + 5, 1, 1, dim);
}

function paintPig(skin) {
  const m = MODELS.pig;
  const C = SKIN_COL;
  for (const name of ['body', 'head', 'leg0', 'leg1', 'leg2', 'leg3']) {
    skin.paintBox(boxOf(m, name), C.pig, { seed: 151, noise: 0.07 });
  }
  const snout = skin.paintBox(boxOf(m, 'snout'), C.snout, { seed: 152, noise: 0.06 });
  skin.rect(snout.front.x + 1, snout.front.y + 1, 1, 1, [172, 108, 104]);
  skin.rect(snout.front.x + 2, snout.front.y + 1, 1, 1, [172, 108, 104]);

  const head = named(boxOf(m, 'head'));
  eyes(skin, head.front, 2, 2, [40, 30, 30], C.white);
  /* Ears: two darker squares on the top edge of the head. */
  skin.rect(head.top.x + 1, head.top.y + 1, 2, 2, [210, 128, 126]);
  skin.rect(head.top.x + 5, head.top.y + 1, 2, 2, [210, 128, 126]);
  const body = named(boxOf(m, 'body'));
  skin.speck(body.top.x, body.top.y, body.top.w, body.top.h, [248, 172, 168], 0.14, 153);
  skin.shade(body.bottom.x, body.bottom.y, body.bottom.w, body.bottom.h, 0.8);
  /* A curl of tail at the back. */
  skin.rect(body.back.x + 3, body.back.y + 1, 2, 2, [214, 132, 130]);
}

function paintCow(skin) {
  const m = MODELS.cow;
  const C = SKIN_COL;

  /* Black with white patches, not white with black ones: the patches are
   * blobs of worley-ish noise thresholded hard so their edges stay square. */
  const patchy = (r, seed) => {
    skin.noise(r.x, r.y, r.w, r.h, C.cowDark, 0.12, seed);
    for (let y = 0; y < r.h; y++) {
      for (let x = 0; x < r.w; x++) {
        const a = hash2((r.x + x) >> 1, (r.y + y) >> 1, seed) / 4294967296;
        const b = hash2((r.x + x + 3) >> 2, (r.y + y) >> 2, seed + 9) / 4294967296;
        if (a * 0.5 + b * 0.7 < 0.52) continue;
        const f = 0.9 + a * 0.2;
        skin.px(r.x + x, r.y + y, [C.cowWhite[0] * f, C.cowWhite[1] * f, C.cowWhite[2] * f]);
      }
    }
  };

  for (const name of ['body', 'head', 'leg0', 'leg1', 'leg2', 'leg3']) {
    const f = skin.paintBox(boxOf(m, name), C.cowDark, { seed: 161, noise: 0.09 });
    for (const r of [f.right, f.front, f.left, f.back, f.top, f.bottom]) patchy(r, 161 + name.length * 3);
    skin.shade(f.bottom.x, f.bottom.y, f.bottom.w, f.bottom.h, 0.72);
  }
  for (const name of ['leg0', 'leg1', 'leg2', 'leg3']) {
    const f = named(boxOf(m, name));
    for (const r of [f.front, f.back, f.right, f.left]) skin.noise(r.x, r.y + 9, r.w, 3, [30, 26, 24], 0.1, 162);
  }

  const head = named(boxOf(m, 'head'));
  skin.noise(head.front.x, head.front.y, head.front.w, head.front.h, C.cowWhite, 0.07, 163);
  eyes(skin, head.front, 2, 1, C.black, null);
  skin.rect(head.front.x + 1, head.front.y + 2, 1, 1, C.cowDark);
  skin.rect(head.front.x + 6, head.front.y + 2, 1, 1, C.cowDark);

  const snout = skin.paintBox(boxOf(m, 'snout'), [212, 168, 160], { seed: 164, noise: 0.06 });
  skin.rect(snout.front.x + 1, snout.front.y + 1, 1, 1, [120, 84, 80]);
  skin.rect(snout.front.x + 4, snout.front.y + 1, 1, 1, [120, 84, 80]);

  for (const n of ['horn_r', 'horn_l']) skin.paintBox(boxOf(m, n), [226, 220, 196], { seed: 165, noise: 0.05 });
  skin.paintBox(boxOf(m, 'udder'), [232, 160, 158], { seed: 166, noise: 0.05 });
}

function paintSheep(skin) {
  const m = MODELS.sheep;
  const C = SKIN_COL;
  for (const name of ['body', 'leg0', 'leg1', 'leg2', 'leg3']) {
    skin.paintBox(boxOf(m, name), C.sheepFace, { seed: 171, noise: 0.06 });
  }
  const head = skin.paintBox(boxOf(m, 'head'), C.sheepFace, { seed: 172, noise: 0.06 });
  eyes(skin, head.front, 2, 1, C.black, null);
  skin.rect(head.front.x + 2, head.front.y + 4, 2, 1, [186, 148, 138]);

  /* The fleece: white, but with enough clumped shading to have a surface. A
   * flat white box is the single most plastic-looking thing in the game. */
  const fleece = (b, seed) => {
    const f = skin.paintBox(b, C.wool, { seed, noise: 0.05 });
    for (const r of [f.right, f.front, f.left, f.back, f.top, f.bottom]) {
      for (let y = 0; y < r.h; y++) {
        for (let x = 0; x < r.w; x++) {
          const n = hash2((r.x + x) >> 1, (r.y + y) >> 1, seed) / 4294967296;
          if (n > 0.42) continue;
          skin.shade(r.x + x, r.y + y, 1, 1, 0.84 + n * 0.2);
        }
      }
    }
    skin.shade(f.bottom.x, f.bottom.y, f.bottom.w, f.bottom.h, 0.82);
    return f;
  };
  fleece(boxOf(m, 'wool_body'), 181);
  fleece(boxOf(m, 'wool_head'), 182);
  /* The fleece stops short of the face, or the sheep has no face. */
  const wh = named(boxOf(m, 'wool_head'));
  skin.rect(wh.front.x, wh.front.y, wh.front.w, wh.front.h, C.sheepFace, 0);
}

function paintChicken(skin) {
  const m = MODELS.chicken;
  const C = SKIN_COL;
  for (const name of ['body', 'head', 'right_wing', 'left_wing']) {
    const f = skin.paintBox(boxOf(m, name), C.chicken, { seed: 191, noise: 0.05 });
    skin.speck(f.top.x, f.top.y, f.top.w, f.top.h, [220, 220, 214], 0.25, 192);
  }
  /* Feather ribs along the wings. */
  for (const n of ['right_wing', 'left_wing']) {
    const f = named(boxOf(m, n));
    for (const r of [f.right, f.left]) {
      for (let y = 1; y < r.h; y += 2) skin.shade(r.x, r.y + y, r.w, 1, 0.88);
    }
  }
  const head = named(boxOf(m, 'head'));
  eyes(skin, head.front, 2, 1, C.black, null);
  skin.paintBox(boxOf(m, 'bill'), C.beak, { seed: 193, noise: 0.05 });
  skin.paintBox(boxOf(m, 'wattle'), C.wattle, { seed: 194, noise: 0.07 });
  for (const n of ['right_leg', 'left_leg']) {
    skin.paintBox(boxOf(m, n), C.beak, { seed: 195, noise: 0.07 });
  }
  /* A comb of red on top of the head. */
  skin.rect(head.top.x + 1, head.top.y, 2, 3, C.wattle);
}

const PAINTERS = {
  player: paintPlayer,
  zombie: paintZombie,
  skeleton: paintSkeleton,
  creeper: paintCreeper,
  spider: paintSpider,
  pig: paintPig,
  cow: paintCow,
  sheep: paintSheep,
  chicken: paintChicken,
};

/*
 * One mob's skin, RGBA, `size` square, ready for texImage2D or for one layer
 * of the entity array texture. Deterministic: the same kind always paints the
 * same sheet, so a mob that walks out of view and back does not change coat.
 */
export function skinTexture(kind, size = 64) {
  const skin = new Skin();
  const paint = PAINTERS[kind] || PAINTERS.player;
  paint(skin);
  return skin.toRGBA(size | 0 || 64);
}

/* Every skin the entity layer has to upload, in a stable order, so the layer
 * index of a kind is the same in every session. */
export const SKIN_KINDS = Object.keys(PAINTERS);
export function skinIndex(kind) {
  const i = SKIN_KINDS.indexOf(kind);
  return i < 0 ? 0 : i;
}

/* ------------------------------------------------------------------ *
 * Posing
 *
 * A bone matrix takes a vertex in model pixels and lands it in world space
 * relative to the entity's feet: rotate about the pivot, walk up the parent
 * chain, then turn the whole thing by the body yaw and divide by sixteen.
 * The renderer's uModel supplies only the translation to the mob's position,
 * so the yaw has to live here.
 * ------------------------------------------------------------------ */

const localScratch = new Float32Array(16);
const parentScratch = [];

/*
 * out = T(pivot) * Ry * Rx * Rz * S * T(-pivot), written directly rather than
 * composed from five multiplies — this runs per bone per mob per frame.
 */
function limbMatrix(out, pivot, rx, ry, rz, sx, sy, sz) {
  const cx = Math.cos(rx), sn = Math.sin(rx);
  const cy = Math.cos(ry), sy2 = Math.sin(ry);
  const cz = Math.cos(rz), sz2 = Math.sin(rz);

  /* Ry * Rx * Rz, as a 3x3 in column-major slots. */
  const m00 = cy * cz + sy2 * sn * sz2;
  const m01 = cx * sz2;
  const m02 = -sy2 * cz + cy * sn * sz2;
  const m10 = -cy * sz2 + sy2 * sn * cz;
  const m11 = cx * cz;
  const m12 = sy2 * sz2 + cy * sn * cz;
  const m20 = sy2 * cx;
  const m21 = -sn;
  const m22 = cy * cx;

  out[0] = m00 * sx; out[1] = m01 * sx; out[2] = m02 * sx; out[3] = 0;
  out[4] = m10 * sy; out[5] = m11 * sy; out[6] = m12 * sy; out[7] = 0;
  out[8] = m20 * sz; out[9] = m21 * sz; out[10] = m22 * sz; out[11] = 0;

  const px = pivot[0], py = pivot[1], pz = pivot[2];
  out[12] = px - (out[0] * px + out[4] * py + out[8] * pz);
  out[13] = py - (out[1] * px + out[5] * py + out[9] * pz);
  out[14] = pz - (out[2] * px + out[6] * py + out[10] * pz);
  out[15] = 1;
  return out;
}

/* The bone's pivot, which for a bone with several boxes is the first one's. */
function pivotOf(model, bone) {
  for (const b of model.boxes) if (b.bone === bone) return b.pivot;
  return [0, 0, 0];
}

/* Per-bone rotation, scale and translation, filled by the animators below and
 * consumed once per bone. One object per bone, reused. */
function blankPose(n) {
  const list = [];
  for (let i = 0; i < n; i++) list.push({ rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1, tx: 0, ty: 0, tz: 0 });
  return list;
}

const poseCache = new Map();
function posesFor(model) {
  let p = poseCache.get(model.name);
  if (!p || p.length !== model.bones.length) {
    p = blankPose(model.bones.length);
    poseCache.set(model.name, p);
  }
  for (const b of p) {
    b.rx = b.ry = b.rz = 0; b.tx = b.ty = b.tz = 0; b.sx = b.sy = b.sz = 1;
  }
  return p;
}

const HEAD_YAW_LIMIT = 1.3;
const HEAD_PITCH_LIMIT = 1.2;

/*
 * Fill the matrix palette for one mob.
 *
 * `state` carries only what an animator can use:
 *   yaw        body facing, radians
 *   headYaw    where it is looking, absolute; clamped against the body
 *   headPitch  positive is up, matching forwardFromEuler
 *   walk       gait phase in radians, advanced by the mob's own speed
 *   speed      0..1 swing amplitude, so a mob easing to a stop settles
 *   attack     0..1 through one swing
 *   idle       seconds, for breathing and the small constant sway
 *   armsUp     0..1, a zombie's outstretched arms or a skeleton drawing
 *   sneak      0..1
 *   swell      0..1, a creeper about to go off
 *   flap       0..1, a chicken's wings when it is not on the ground
 *   climb      0..1, a spider on a wall
 *   dead       0..1 through the death roll
 */
export function poseModel(kind, state, out) {
  const model = modelOf(kind);
  const bones = model.bones;
  const n = bones.length;
  const pal = (out && out.length >= n * 16) ? out : new Float32Array(MAX_BONES * 16);

  const s = state || {};
  const yaw = s.yaw || 0;
  const walk = s.walk || 0;
  const speed = clamp(s.speed === undefined ? 0 : s.speed, 0, 1);
  const attack = clamp(s.attack || 0, 0, 1);
  const idle = s.idle || 0;
  const sneak = clamp(s.sneak || 0, 0, 1);
  const dead = clamp(s.dead || 0, 0, 1);
  const armsUp = clamp(s.armsUp || 0, 0, 1);
  const swell = clamp(s.swell || 0, 0, 1);
  const flap = clamp(s.flap || 0, 0, 1);
  const climb = clamp(s.climb || 0, 0, 1);

  let hy = (s.headYaw === undefined ? yaw : s.headYaw) - yaw;
  while (hy > Math.PI) hy -= Math.PI * 2;
  while (hy < -Math.PI) hy += Math.PI * 2;
  hy = clamp(hy, -HEAD_YAW_LIMIT, HEAD_YAW_LIMIT);
  const hp = clamp(s.headPitch || 0, -HEAD_PITCH_LIMIT, HEAD_PITCH_LIMIT);

  const p = posesFor(model);
  const swing = Math.sin(walk) * 0.95 * speed;
  const swing2 = Math.cos(walk) * 0.95 * speed;

  /* The root carries the facing, the death roll and any whole-body scale. */
  const root = p[0];
  root.ry = yaw;
  root.rz = dead * Math.PI * 0.5;

  const idxOf = (name) => bones.indexOf(name);
  const bone = (name) => {
    const i = idxOf(name);
    return i < 0 ? null : p[i];
  };

  const head = bone('head');
  if (head) { head.ry = hy; head.rx = -hp; }

  if (kind === 'player' || kind === 'zombie' || kind === 'skeleton') {
    const rl = bone('right_leg'), ll = bone('left_leg');
    const ra = bone('right_arm'), la = bone('left_arm');
    rl.rx = swing; ll.rx = -swing;
    /* Arms opposite the legs, plus the slow sway that stops a standing mob
     * from looking like a statue. */
    const sway = Math.sin(idle * 0.9) * 0.06;
    ra.rx = -swing * 0.72; ra.rz = 0.07 + sway;
    la.rx = swing * 0.72; la.rz = -0.07 - sway;

    if (armsUp > 0) {
      const reach = -Math.PI * 0.5 + Math.sin(idle * 2.4) * 0.05;
      const spread = Math.sin(idle * 1.7) * 0.06;
      ra.rx += (reach - ra.rx) * armsUp;
      la.rx += (reach - la.rx) * armsUp;
      ra.ry = -0.12 * armsUp + spread * armsUp;
      la.ry = 0.12 * armsUp - spread * armsUp;
      ra.rz *= 1 - armsUp; la.rz *= 1 - armsUp;
    }
    if (attack > 0) {
      /* One overhead swing: down and through, with the body twisting after
       * it, which is what makes a hit read from behind as well as in front. */
      const t = Math.sin(attack * Math.PI);
      ra.rx = -t * 2.1 - (1 - t) * ra.rx * 0;
      ra.rz = 0.2 * t;
      const body = bone('body');
      if (body) body.ry = -t * 0.35;
      if (head) head.ry += t * 0.35;
    }
    const body = bone('body');
    if (body && sneak > 0) {
      body.rx = 0.5 * sneak;
      body.ty = -1.2 * sneak;
    }
    if (body) body.rx += 0.02 * Math.sin(idle * 1.4);
  } else if (kind === 'creeper') {
    /* Diagonal gait: the front pair with one phase, the back pair against it. */
    bone('leg0').rx = swing;
    bone('leg1').rx = -swing;
    bone('leg2').rx = -swing;
    bone('leg3').rx = swing;
    if (swell > 0) {
      /* Puffing up, with a shudder on top of it that gets faster as the fuse
       * runs out. This plus the white flash the renderer does through uTint is
       * the whole warning the player gets. */
      const wobble = 1 + Math.sin(swell * 34) * swell * 0.06;
      root.sx = (1 + swell * 0.26) * wobble;
      root.sz = (1 + swell * 0.26) * wobble;
      root.sy = 1 + swell * 0.12;
    }
  } else if (kind === 'spider') {
    const spread = [0.62, 0.2, -0.2, -0.62];
    for (let i = 0; i < 8; i++) {
      const leg = bone('leg' + i);
      if (!leg) continue;
      const right = i < 4;
      const slot = i % 4;
      /* Two groups of four, alternating: legs 0 and 2 on one side move with
       * legs 1 and 3 on the other, which is how a real spider walks and how
       * the original animates it. */
      const group = (slot + (right ? 0 : 1)) % 2;
      const phase = walk + (group ? Math.PI : 0);
      const lift = Math.max(0, Math.sin(phase)) * 0.5 * speed;
      const reach = Math.cos(phase) * 0.42 * speed;
      leg.ry = spread[slot] + (right ? reach : -reach);
      leg.rz = (right ? 0.55 : -0.55) + (right ? -lift : lift);
    }
    const body = bone('body');
    if (body) body.rx = -0.5 * climb + Math.sin(idle * 2) * 0.02;
    if (head) head.rx -= 0.5 * climb;
  } else if (kind === 'chicken') {
    bone('right_leg').rx = swing;
    bone('left_leg').rx = -swing;
    /* Wings are held in and only open when there is air under the bird. */
    const beat = Math.sin(idle * 22) * 0.6 + 0.6;
    const open = 0.15 + beat * flap;
    bone('right_wing').rz = -open;
    bone('left_wing').rz = open;
    const body = bone('body');
    if (body) body.rx = 0.08 + Math.sin(idle * 1.6) * 0.03;
    /* The head bob: forward on the down beat, which is most of what makes a
     * chicken look like a chicken when it walks. */
    if (head) head.rx += swing2 * 0.12;
  } else if (kind === 'pig' || kind === 'cow' || kind === 'sheep') {
    bone('leg0').rx = swing;
    bone('leg1').rx = -swing;
    bone('leg2').rx = -swing;
    bone('leg3').rx = swing;
    const body = bone('body');
    if (body) body.ty = Math.abs(Math.sin(walk)) * 0.35 * speed;
    if (head && s.graze) head.rx = clamp(s.graze, 0, 1) * 0.9;
  }

  /* Compose: local matrices, then down the parent chain, then the root's
   * pixels-to-blocks scale on the outside of everything. */
  while (parentScratch.length < n) parentScratch.push(mat4());
  for (let i = 0; i < n; i++) {
    const b = p[i];
    const pv = pivotOf(model, bones[i]);
    limbMatrix(localScratch, pv, b.rx, b.ry, b.rz, b.sx, b.sy, b.sz);
    localScratch[12] += b.tx;
    localScratch[13] += b.ty;
    localScratch[14] += b.tz;

    const parent = model.parents[i];
    const m = parentScratch[i];
    if (parent < 0 || parent >= i) m.set(localScratch);
    else multiply(m, parentScratch[parent], localScratch);
  }

  const scaleUp = PIXEL;
  for (let i = 0; i < n; i++) {
    const m = parentScratch[i];
    const o = i * 16;
    for (let k = 0; k < 16; k++) pal[o + k] = m[k] * (k % 4 === 3 ? 1 : scaleUp);
    pal[o + 15] = 1;
  }
  /* Anything the model does not use is left as identity rather than stale. */
  for (let i = n; i < MAX_BONES && (i + 1) * 16 <= pal.length; i++) {
    identity(pal.subarray(i * 16, i * 16 + 16));
  }
  return pal;
}

/* The palette a caller should allocate once and hand back to `poseModel`. */
export function makePalette() { return new Float32Array(MAX_BONES * 16); }
