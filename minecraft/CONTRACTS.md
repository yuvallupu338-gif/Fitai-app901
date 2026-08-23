# Cubecraft — module contracts

Single source of truth for every module in `minecraft/`. **Read this fully
before writing code.** If a module violates a shape here, integration breaks.
When in doubt, follow this document over your own judgement.

## Ground rules

- **Vanilla ES modules.** No build step, no npm packages, no framework. Files
  are loaded directly by the browser via `<script type="module">`.
- **WebGL2 required**, not polyfilled.
- **No asset files.** Every texture, every sound, every model is computed at
  runtime. Nothing is fetched. `connect-src` is `'none'` in the page CSP.
- **Every file must parse under `node --check`** and must be importable by
  Node 22 with no DOM access at module top level. Modules that need the DOM or
  a GL context take them as constructor/function arguments.
- **Hebrew UI copy, RTL.** All user-facing strings are Hebrew. Code
  identifiers, comments and object keys are English.
- No `innerHTML` with interpolated data. Build DOM with `document.createElement`
  or set `textContent`.
- `export const NAME` / `export function NAME` named exports exactly as
  specified below. No default exports.
- Nothing calls `Math.random()` in world generation. Generation is a pure
  function of `(seed, x, y, z)` so that walking away and back gives the same
  world.

---

## 0. Coordinate system and constants

Right-handed, Y up, exactly like Minecraft.

- `+X` = east, `+Z` = south, `+Y` = up.
- Yaw 0 looks toward `+Z`; yaw increases turning left (toward `+X` at 90°).
- A block at integer `(x, y, z)` occupies the AABB `[x, x+1] × [y, y+1] × [z, z+1]`.

From `src/world/chunk.js`:

```js
export const CHUNK_SIZE    = 16;     // x and z extent of a chunk column
export const WORLD_HEIGHT  = 128;    // y in [0, 127]
export const SECTION_H     = 16;     // vertical extent of one mesh section
export const SECTIONS      = 8;      // WORLD_HEIGHT / SECTION_H
export const SEA_LEVEL     = 62;
export const MAX_LIGHT     = 15;
```

Block index inside a chunk column: `idx = (y << 8) | (z << 4) | x`, with
`x, z` in `[0, 15]` and `y` in `[0, 127]`. This packing is assumed everywhere;
do not change it.

---

## 1. `src/world/blocks.js` — the block registry

The centre of the whole program. Every other module reads it.

```js
export const BLOCK = { AIR: 0, STONE: 1, ... };   // NAME -> numeric id
export const BLOCKS = [ def, def, ... ];          // indexed by id, dense
export function blockDef(id)                      // BLOCKS[id] or BLOCKS[0]
export const BLOCK_COUNT
export function isSolid(id)        // full-cube collision
export function isOpaque(id)       // blocks light completely
export function isLiquid(id)
export function isReplaceable(id)  // air, water, lava, grass, snow layer
export function lightOf(id)        // emitted block light 0..15
export function opacityOf(id)      // light absorbed when passing through, >=1
export function byName(name)       // id or 0
```

Each entry of `BLOCKS` is:

```js
{
  id: Number,
  name: 'grass_block',            // lowercase snake, Minecraft's own name
  he: 'בלוק דשא',                 // Hebrew display name
  render: 'cube'|'cross'|'liquid'|'torch'|'none'|'layer'|'cactus'|'pane',
  solid: Boolean,                 // collides
  opaque: Boolean,                // occludes neighbouring faces AND blocks skylight
  opacity: Number,                // light cost 1..15 (water 2, leaves 1, opaque 15)
  light: Number,                  // 0..15 emitted
  hardness: Number,               // seconds at hand speed 1; -1 = unbreakable
  tool: 'none'|'pickaxe'|'axe'|'shovel'|'hoe'|'shears'|'sword',
  tier: 0,                        // minimum tool tier that drops anything
  tex: { top: t, bottom: t, side: t,  north?, south?, east?, west? },
  tint: 'none'|'grass'|'foliage'|'water',   // biome tint channel
  drop: 'cobblestone'|null,       // null = drops itself; '' = drops nothing
  dropCount: [min, max],          // default [1, 1]
  gravity: Boolean,               // falls when unsupported (sand, gravel)
  flammable: Boolean,
  wave: 0|1|2,                    // vertex wind animation: 0 none, 1 top-anchored, 2 whole
  sound: 'stone'|'wood'|'gravel'|'grass'|'sand'|'glass'|'cloth'|'snow'|'liquid',
  fuel: Number,                   // furnace burn seconds, 0 if not fuel
}
```

`tex.*` values are **texture keys** (strings) resolved against
`src/render/textures.js`'s `TEXTURE_KEYS` array to array-texture layer indices.
`blocks.js` must not import the renderer; it names textures, nothing more.

The registry covers, at minimum, these ids in this order (contiguous, no gaps):

air, stone, granite, diorite, andesite, cobblestone, mossy_cobblestone,
stone_bricks, cracked_stone_bricks, mossy_stone_bricks, chiseled_stone_bricks,
dirt, coarse_dirt, grass_block, podzol, mycelium, farmland, sand, red_sand,
sandstone, red_sandstone, gravel, clay, terracotta, bedrock, water, lava,
oak_log, birch_log, spruce_log, jungle_log, acacia_log, dark_oak_log,
oak_leaves, birch_leaves, spruce_leaves, jungle_leaves, acacia_leaves,
dark_oak_leaves, oak_planks, birch_planks, spruce_planks, jungle_planks,
acacia_planks, dark_oak_planks, glass, glowstone, sea_lantern, torch,
crafting_table, furnace, chest, bookshelf, coal_ore, iron_ore, copper_ore,
gold_ore, redstone_ore, lapis_ore, diamond_ore, emerald_ore, coal_block,
iron_block, gold_block, diamond_block, emerald_block, lapis_block,
redstone_block, obsidian, snow_block, snow_layer, ice, packed_ice, cactus,
pumpkin, carved_pumpkin, jack_o_lantern, melon, hay_block, bricks, tnt, sponge,
white_wool … black_wool (16 colours, Minecraft's dye order), grass, tall_fern,
dead_bush, dandelion, poppy, blue_orchid, allium, azure_bluet, red_tulip,
oxeye_daisy, cornflower, lily_of_the_valley, sugar_cane, red_mushroom,
brown_mushroom.

---

## 2. `src/render/textures.js` — the procedural atlas

Everything is drawn into a **2D array texture**: one 64×64 layer per texture
key, three parallel arrays (albedo, normal, MER). Array textures are used
instead of a packed atlas so mipmapping and 16× anisotropy work without any
bleeding between tiles.

```js
export const TEX_SIZE = 64;
export const TEXTURE_KEYS = ['stone', 'dirt', 'grass_top', ...];  // stable order
export function texLayer(key)                  // index into TEXTURE_KEYS, 0 if unknown
export function bakeAtlas(size = TEX_SIZE)     // -> { albedo, normal, mer, layers }
```

`bakeAtlas` returns three `Uint8Array`s of `layers * size * size * 4` bytes,
laid out layer after layer, ready for `texImage3D`:

- `albedo` — RGBA, A is the alpha mask (0 for cutout holes in leaves/plants/glass).
- `normal` — RGB is a tangent-space normal in `[0,1]` encoding, A is height for
  parallax (0..255, 128 = flat).
- `mer`    — R metallic, G emissive, B roughness, A subsurface/translucency.

Every texture is generated from `src/core/rng.js` noise — no bitmaps, no
`fetch`, no canvas text. Textures must read as Minecraft's at a glance (same
palette, same motifs: the grass fringe on `grass_side`, the four-dot pattern of
`sand`, ore blobs on a stone field) but at 64× the pixel budget, with real
per-pixel normals so the lighting has something to bite into.

`bakeAtlas` may be called from a Worker-less async generator; it must not touch
the DOM or GL.

---

## 3. `src/world/chunk.js` — storage

```js
export class Chunk {
  constructor(cx, cz)
  cx, cz                       // chunk coordinates
  blocks    : Uint8Array(32768)   // idx -> block id
  light     : Uint8Array(32768)   // low nibble = block light, high nibble = sky
  biome     : Uint8Array(256)     // (z << 4) | x -> biome id
  height    : Uint8Array(256)     // highest non-air y per column
  state     : 'empty'|'generated'|'lit'|'ready'
  dirty     : Uint8Array(8)       // per-section: 1 = mesh needs rebuilding
  meshes    : Array(8)            // renderer-owned handles, null until built
  edits     : Map<Number, Number> // idx -> id, player changes only (for saving)

  get(x, y, z)                 // block id, 0 outside the vertical range
  set(x, y, z, id, record)     // record=true also writes to `edits`
  getSky(x, y, z) / setSky(x, y, z, v)
  getBlockLight(x, y, z) / setBlockLight(x, y, z, v)
  markDirty(y)                 // flags the section containing y, plus a neighbour
                               // section when y sits on a boundary
  serialize() / static deserialize(cx, cz, obj)   // `edits` only, JSON-safe
}
export function blockIndex(x, y, z)
```

---

## 4. `src/world/biomes.js`

```js
export const BIOME = { OCEAN: 0, PLAINS: 1, ... };
export const BIOMES = [ { id, name, he, temp, rain, grass:[r,g,b], foliage:[r,g,b],
                          water:[r,g,b], surface, filler, treeKind, treeDensity,
                          grassDensity, flowerDensity, heightBase, heightVar,
                          skyTint:[r,g,b], fogTint:[r,g,b] }, ... ];
export function biomeAt(x, z, seed)      // biome id from continent/temp/rain noise
export function biomeDef(id)
export function grassColor(id)           // [r,g,b] 0..255
export function foliageColor(id)
export function waterColor(id)
```

Biomes: ocean, deep_ocean, beach, plains, sunflower_plains, forest,
birch_forest, dark_forest, taiga, snowy_taiga, snowy_plains, mountains,
snowy_mountains, desert, savanna, jungle, swamp, badlands, stony_shore,
river, mushroom_fields.

Blending: `grassColor` etc. are per-biome; the mesher blends a 3×3 neighbourhood
so biome borders are gradients, not seams — exactly as Minecraft does it.

---

## 5. `src/world/generator.js`

```js
export function generateChunk(chunk, seed)   // fills blocks, biome, height; state -> 'generated'
export function terrainHeight(x, z, seed)    // surface y, used by spawn finding
export function populate(chunk, world, seed) // trees, plants, ores already placed in generateChunk
```

Shape of the world, in order:
1. **Continents** — low-frequency fbm decides land vs ocean.
2. **Height** — biome-weighted base + erosion/ridged noise for mountains, with
   the biome's `heightBase`/`heightVar`, smoothed over a 5×5 biome window so
   biome borders do not produce cliffs.
3. **Stone fill** to the height, water fill to `SEA_LEVEL`.
4. **Surface layers** — biome `surface` (grass/sand/snow) + 3 of `filler`.
5. **Caves** — two systems: 3D ridged worm caves (`|noise3| < t`) and cheese
   caverns; plus ravines. Caves stop at y ≤ 4 and are flooded with lava below y = 10.
6. **Ores** — coal, iron, copper, gold, redstone, lapis, diamond, emerald, each
   with its own y band, vein size and rarity, matching Minecraft's distribution
   closely enough to feel right (diamond y<16, coal everywhere, etc.).
7. **Bedrock** — y=0 solid, y=1..3 noisy.
8. **Decoration** — trees per biome (`treeKind`: oak/birch/spruce/jungle/acacia/
   dark_oak/cactus/none), tall grass, flowers, sugar cane by water, mushrooms in
   dark places, snow layers above the snow line, lily-less ponds and lava pools.

Decoration writes across chunk borders through `world.setBlockGen()` so trees at
a chunk edge are not sliced in half.

---

## 6. `src/world/lighting.js`

Minecraft's two light channels, done properly with BFS queues.

```js
export function initSkyLight(chunk, world)       // column flood from y=127 down
export function propagate(world, queue)          // generic BFS increase
export function removeLight(world, x, y, z, channel)
export function relightColumn(world, x, z)
export function onBlockChanged(world, x, y, z, oldId, newId)  // incremental relight
```

Sky light: 15 at the top, unattenuated straight down through transparent blocks,
spreading sideways at cost `opacity`. Block light: sources push `light(id)` and
decay by `opacity` per step. Both are stored in the nibbles of `chunk.light`.
Any chunk whose light changes gets its affected sections marked dirty.

---

## 7. `src/world/world.js`

```js
export class World {
  constructor(seed, opts)
  seed, chunks: Map<string, Chunk>, entities: Array
  key(cx, cz)
  getChunk(cx, cz, create = false)
  getBlock(x, y, z)                 // world coords, 0 outside
  setBlock(x, y, z, id, record = true)   // relights, marks dirty, schedules ticks
  setBlockGen(x, y, z, id)          // generation-time, no relight, no record
  getBiome(x, z)
  getLight(x, y, z)                 // {sky, block}
  highestBlock(x, z)
  ensureAround(cx, cz, radius)      // queue generation; returns how many are pending
  update(dt, playerPos)             // runs the generation queue, fluid + random ticks
  raycast(origin, dir, maxDist)     // -> {x,y,z, face:[nx,ny,nz], id, dist} | null
  save() / load(data)               // block edits + player, JSON-safe
}
```

Chunk generation is time-sliced: `update` spends at most a few milliseconds per
frame generating, meshing and lighting so the frame rate never falls off a cliff
when the player runs into fresh terrain.

---

## 8. `src/world/mesher.js` — geometry

```js
export const VERTEX_BYTES = 20;
export const ATTRIBS = [ ... ];   // consumed by core/gl.js `createChunkVAO`
export function meshSection(world, chunk, sy)  // -> { opaque, cutout, water } | null
```

Each of the three buckets is `{ vertices: ArrayBuffer, indices: Uint16Array|Uint32Array, count }`
or `null` when empty.

**Vertex layout — 20 bytes, and every shader and VAO must agree with it:**

| offset | attribute | type | meaning |
| --- | --- | --- | --- |
| 0 | `aPos` | 3 × `UNSIGNED_SHORT` (unnormalized) | position in 1/256 block units, relative to the section origin; divide by 256 in the vertex shader |
| 6 | `aLayer` | 1 × `UNSIGNED_SHORT` | array-texture layer |
| 8 | `aUV` | 2 × `UNSIGNED_BYTE` (unnormalized) | 0..16, tiles across a merged quad |
| 10 | `aLight` | 2 × `UNSIGNED_BYTE` (unnormalized) | sky 0..15, block 0..15, already smoothed |
| 12 | `aFlags` | 2 × `UNSIGNED_BYTE` (unnormalized) | `[normalIndex 0..5, ao 0..3 \| wave << 2]` |
| 14 | `aTint` | 4 × `UNSIGNED_BYTE` (normalized) | biome tint RGB, A unused |
| 18 | — | 2 bytes | padding to a 4-byte stride multiple |

`normalIndex` order is fixed: `0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z`.

Faces are emitted only where the neighbour is not opaque (and, for water, not
water). Smooth lighting and ambient occlusion follow Minecraft's rule: each
vertex averages the light of the three blocks diagonally around it plus its own
face neighbour, and AO is `3 - (side1 + side2 + corner)` with the classic
`side1 && side2 -> 0` special case. Quads are flipped along the shorter AO
diagonal to avoid the anisotropy artefact.

Runs of identical faces on the same plane are merged (greedy meshing) when their
light, AO and tint match exactly, which is what keeps flat terrain cheap.

---

## 9. `src/core/gl.js`

```js
export function createContext(canvas)      // -> { gl, caps } | null
export function createProgram(gl, vs, fs, label)   // -> { prog, u }  (uniform map)
export function createArrayTexture(gl, caps, size, layers, pixels, opts)
export function createTexture2D(gl, w, h, pixels, opts)
export function createTarget(gl, caps, w, h, opts)   // opts.attachments, .depth, .float
export function destroyTarget(gl, t)
export function createFullscreenVAO(gl)
export function createChunkVAO(gl, prog, vertexBuffer, indexBuffer, count)
export function destroyVAO(gl, m)
export function createDepthTarget(gl, size)   // shadow map: DEPTH_COMPONENT32F
```

`caps` carries `colorFloat`, `floatLinear`, `aniso`, `maxAniso`, `maxTexSize`,
`maxLayers`, `depthTexture`.

---

## 10. `src/render/shaders.js`

Exports GLSL 3.00 ES source strings only — no GL calls.

```js
export const CHUNK_VERT, CHUNK_FRAG      // terrain: opaque + cutout
export const WATER_VERT, WATER_FRAG      // animated, refractive, reflective
export const SHADOW_VERT, SHADOW_FRAG    // depth-only, alpha-tested
export const SKY_VERT, SKY_FRAG          // atmosphere, sun, moon, stars, clouds
export const ENTITY_VERT, ENTITY_FRAG    // mobs, dropped items, held item
export const PARTICLE_VERT, PARTICLE_FRAG
export const POST_VERT                   // shared fullscreen triangle
export const SSAO_FRAG, BLUR_FRAG, BRIGHT_FRAG, BLOOM_UP_FRAG
export const GODRAY_FRAG, COMPOSITE_FRAG, FXAA_FRAG
export const OUTLINE_VERT, OUTLINE_FRAG  // block selection wireframe
export const CLOUD_VERT, CLOUD_FRAG
```

The look, stated plainly so the pieces agree: **Minecraft's geometry, a modern
renderer's light.** Sunlight is a real directional light with three shadow
cascades; sky light and block light out of the vertex data drive an ambient term
that is warm at the torch end and cool at the sky end; normal maps give every
block surface relief; water refracts what is behind it and reflects the sky;
and the whole thing lands in an HDR buffer that is bloomed, occluded, god-rayed
and ACES-tonemapped before it reaches the screen.

## 11. `src/render/renderer.js`

```js
export class Renderer {
  constructor(canvas, quality)
  setQuality(q)                        // {renderScale, shadows, ssao, bloom, ssr, clouds, fov, viewDistance}
  async setAtlas(onProgress)           // bakes and uploads the array textures
  uploadSection(chunk, sy, mesh)       // (re)creates the VAOs for one section
  dropSection(chunk, sy)
  resize()
  render(world, player, env, ui)       // one frame
  stats                                // {fps, chunks, tris, draws, ms}
}
```

`env` comes from `src/game/time.js` and carries sun direction, light colours,
fog, and the weather state. `ui` carries the block-selection hit result and the
held item, so the renderer can draw the outline, the break-crack overlay and the
first-person hand.

---

## 12. `src/game/*`

```js
// items.js
export const ITEM = {...}; export const ITEMS = [...];
export function itemDef(id); export function isBlockItem(id); export function blockOf(id)
export function toolPower(itemId, blockId)   // mining speed multiplier
export function canHarvest(itemId, blockId)
export const TOOL_TIERS = ['wood','stone','iron','gold','diamond','netherite']

// crafting.js
export const RECIPES = [...]           // shaped and shapeless
export function matchRecipe(grid, size) // -> {result, count} | null
export const SMELTING = Map            // input item id -> {result, count, time}

// inventory.js
export class Inventory { slots, hotbar, selected, add(item,count), take(...), swap(...) }

// player.js
export class Player {
  pos, vel, yaw, pitch, onGround, mode:'survival'|'creative', health, hunger,
  saturation, air, inventory, reach, sneaking, sprinting, flying
  update(dt, world, input, env)
  eyePos()
  damage(amount, cause)
  aabb()
}

// physics.js
export function moveAABB(world, aabb, vel, dt)   // swept AABB against block shapes
export function blockAABBs(world, minX..maxZ)    // collision boxes overlapping a region
export function raycastBlocks(world, ox,oy,oz, dx,dy,dz, maxDist)

// interact.js
export class Interaction { update(dt, world, player, input, hit) }  // break progress, place, drops

// mobs.js
export const MOB = {...}
export class Mob { kind, pos, vel, yaw, health, ai state, update(dt, world, player) }
export function spawnCycle(world, player, env, dt)
export function mobModel(kind)     // cuboid model description, Minecraft proportions

// time.js
export function makeEnv(); export function advance(env, dt)
// env = { time (0..24000), day, sunDir[3], moonDir[3], sunColor[3], skyColor[3],
//         fogColor[3], fogDensity, ambient[3], starAlpha, moonPhase, rain, thunder }

// audio.js
export class GameAudio { footstep(mat), dig(mat), place(mat), hurt(), mob(kind), ambient(env) }

// input.js
export class Input { keys, mouse, wheel, touch, bind(canvas), pointerLocked }
```

---

## 13. UI

`src/ui/hud.js` draws the hotbar, hearts, hunger haunches, air bubbles, XP bar,
crosshair, hand-held item and the F3 debug block — all DOM, sitting over the
canvas, so it stays crisp on a HiDPI screen. `src/ui/screens.js` owns the title
screen, world list, settings, pause, inventory/crafting/furnace windows and the
death screen. Both are Hebrew, RTL.

`src/styles/game.css` holds every style. No inline styles beyond dynamic
positioning values (`transform`, `width`), because the page CSP has no
`'unsafe-inline'` for style.

---

## 14. Entry

`minecraft/index.html` — CSP-locked, `<canvas id="view">`, HUD markup, one
`<script type="module" src="src/main.js">`. `src/main.js` boots the renderer,
world and player, owns the fixed-timestep loop (20 tps game ticks, uncapped
render), and wires the screens.

---

## 15. The frame, in order

`shaders.js` and `renderer.js` are one interface split across two files, so the
pass order, the uniform names and the texture units are pinned here and neither
file gets to invent its own.

```
 1  shadow      3 cascades, depth only, opaque + cutout sections, front-face culled
 2  scene       HDR MRT: 0 = RGBA16F colour, 1 = RGBA16F (normal.xyz, linearDepth)
      2a  sky        fullscreen, depth test LEQUAL at w=1, no depth write
      2b  opaque     terrain sections, CHUNK program
      2c  entities   mobs and dropped items, ENTITY program
      2d  cutout     leaves/plants/glass, CHUNK program, uAlphaTest = 0.5
      2e  outline    selected block wireframe + break cracks
 3  copy        scene colour -> refraction texture (what water sees behind it)
 4  water       WATER program, blended, reads refraction + sky reflection
 5  particles   additive/alpha sprites
 6  ssao        half-res from MRT1, then a 4×4 blur
 7  bloom       bright pass, 5-level downsample, upsample with a tent filter
 8  godrays     radial occlusion march from the sun's screen position
 9  composite   ssao × colour + bloom + godrays, exposure, ACES, vignette, grain
10  fxaa        to the default framebuffer
11  hand        first-person held item, depth cleared, drawn over everything
```

**Texture units, fixed:** 0 albedo array, 1 normal array, 2 MER array,
3 shadow map, 4 refraction, 5 scene colour, 6 MRT1, 7 SSAO, 8 bloom, 9 noise,
10 sky LUT.

**Uniform names, fixed** (a program uses the subset it needs):

`uProj uView uViewProj uModel uInvViewProj uCamPos uTime uResolution`
`uSunDir uMoonDir uSunColor uMoonColor uSkyTop uSkyHorizon uFogColor uFogDensity`
`uAmbient uRain uStarAlpha uMoonPhase uDayT uExposure`
`uAtlas uNormalAtlas uMerAtlas uShadowMap uRefraction uScene uNormalDepth uSSAO uBloom uNoise`
`uShadowMats uCascadeSplits uShadowTexel uSectionOrigin uAlphaTest uBreakStage`
`uViewDistance uUnderwater uNear uFar uTint uLightUV uPixel`

**Vertex attribute locations, fixed** — every chunk program binds:
`0 aPos, 1 aLayer, 2 aUV, 3 aLight, 4 aFlags, 5 aTint`. Entity/particle programs
use their own layout starting at 0 and never mix with chunk VAOs.

**Light model.** The vertex carries `sky` and `block` in 0..15. The fragment
turns them into:

```
skyTerm   = pow(sky/15, 1.4) * uSunColor  * shadow   +  pow(sky/15, 2.0) * uAmbient
blockTerm = pow(block/15, 1.6) * vec3(1.00, 0.62, 0.28) * 1.7
```

so a torch is warm and directional-looking against a cool ambient, which is the
single biggest reason a shader pack reads better than vanilla. AO from the
vertex multiplies both. The sun's own directional term is `max(dot(N, L), 0)`
gated by the cascade shadow lookup, and never lights a face the sky cannot
reach — `sky` gates it, so caves stay black at noon.

**Fog** is exponential-squared on distance, tinted by `uFogColor`, and switches
to a dense blue-green underwater with `uUnderwater`.

---

## 16. Testability

A renderer cannot be unit tested into correctness — its failure modes are "the
screen is black", "everything is inside out" and "the water is a mirror of
nothing", none of which a headless assertion notices. So the build exposes just
enough of itself for a real browser to be driven at it:

- `src/main.js` sets `window.cubecraft = { state, world, player, renderer, env, ui, input, newWorld(seed, mode), teleport(x, y, z), setTime(t) }`.
  `state` is one of `'menu' | 'loading' | 'play' | 'pause' | 'inventory' | 'dead'`.
- `Renderer` carries `frames` (a monotonically increasing count), `stats`, and
  `requestCapture()` / `lastCapture`. `lastCapture` is filled in **inside** the
  render frame, before the buffer is composited away, and reports
  `{ mean:[r,g,b], min, max, stdev, black, sky, lost }` — reading the canvas
  from outside is undefined without `preserveDrawingBuffer`, and an unreliable
  pixel check is worse than none because it fails on frames that are fine.
