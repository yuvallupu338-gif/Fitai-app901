# Cubecraft — Minecraft, in a browser tab

<div dir="rtl">

שכפול של מיינקראפט שרץ בדפדפן: עולם קוביות אינסופי שנבנה סביבך תוך כדי הליכה,
עם כרייה, בנייה, יצירה, הישרדות ומפלצות בלילה — ומנוע גרפי מודרני מעליו. אותו
משחק, תאורה אחרת: שמש עם צללים אמיתיים, מים ששוברים ומשקפים אור, טקסטורות עם
עומק, שמיים שמשתנים לאורך היום ועננים נפחיים. בלי ספריות, בלי קבצי מדיה, בלי
שרת — הכול מחושב בזמן ריצה.

</div>

Open `minecraft/index.html` over http (ES modules do not load from `file://`):

```bash
npx http-server -p 8080 .      # or: python3 -m http.server 8080
open http://localhost:8080/minecraft/
```

**Controls** — `WASD` move, mouse look, left-click mine, right-click place,
`Space` jump, `Shift` sneak, `Ctrl` sprint, `E` inventory, `1`–`9` hotbar,
`F` fly (creative), `F3` debug, `Esc` pause.

## What it actually is

A voxel game written from scratch, with no dependencies and no assets.
Everything you see is computed at load or at runtime.

**The world.** Twenty-one biomes placed by continent, temperature and humidity
noise, with Minecraft's own grass and water colours — which is most of what
decides whether a voxel game reads as Minecraft or as a voxel game. Terrain
height is biome-weighted and smoothed over a coarse grid, so a desert meeting a
mountain range is a slope and not a wall. Caves are two ridged 3D fields
intersecting, which makes tunnels rather than swiss cheese; below y=10 the
carved space fills with lava. Ores sit in their own depth bands with
Minecraft's rarities. Six tree shapes that are actually different shapes, not
one blob with different leaves. Chunks are 16×128×16, generated as a pure
function of `(seed, cx, cz)`, so walking away and back gives the same hills.

**The light.** Both of Minecraft's channels, done properly: sky light pours
down a column for free and floods sideways at a cost, block light floods from
every torch and lava pool, and removing a light source runs the two-pass
removal that stops it leaving lit ghosts behind. The mesher turns those levels
into smooth per-vertex lighting with Minecraft's ambient-occlusion rule,
including the quad-flip that stops every corner growing a dark seam across it.

**The renderer.** A hand-written WebGL2 pipeline:

| pass | what it does |
| --- | --- |
| shadow | three cascades fitted to slices of the view frustum, texel-snapped so the edges do not crawl |
| scene | HDR with two attachments: colour, and view-space normal plus linear depth |
| water | refraction sampled from a copy of the scene behind it, screen-space reflection over the top, depth-based absorption |
| clouds | a raymarched slab, lit by Beer's law toward the sun with a powder term |
| ssao | contact shadows in the corners the cascades are far too coarse for |
| bloom | a real mip chain — karis bright pass, 13-tap down, 9-tap tent up |
| godrays | a radial march from the sun, because a sunbeam through a cave mouth is the money shot |
| composite | exposure, ACES, vignette, grain, then FXAA |

Blocks are lit by a Cook-Torrance term against a real directional sun, gated by
the sky light the mesher already computed — which is why a cave is black at
noon without the shadow map having to be fine enough to say so. Torchlight is
warm and flickers; the sky ambient is a hemisphere, so a normal map still reads
when the sun goes behind something.

**The textures.** 163 materials, computed at load in about 180 ms, each with a
colour map, a tangent-space normal derived from a height field, and a packed
metallic/emissive/roughness. They are drawn on a logical 16×16 grid — the
original's own resolution — with each texel rendered as a 4×4 block of real
pixels and the detail added *inside* the texel. That is what a good HD resource
pack does, and it is why these still read as Minecraft rather than as
photographs. Grass and leaves bake greyscale and take their colour from the
biome tint in the vertex, exactly as the original does, which is how one leaf
texture serves a jungle and a swamp.

**The game.** Survival and creative. 113 blocks, 187 items, and Minecraft's
mining formula constant for constant — stone by hand is 7.5 seconds, with a
wooden pickaxe 1.13, obsidian with a diamond one 9.4. 78 crafting recipes that
match anywhere in the grid and mirrored, smelting with fuel values derived from
the block table, health and hunger and fall damage and drowning, eight mobs
with Minecraft's actual spawn rules — block light under eight, between 24 and
44 blocks away, capped, burning in daylight — and an inventory whose four click
gestures are the ones your hands already know.

## On a phone

The left half of the screen is a joystick that appears wherever your thumb
lands; the right half turns the view. Mining, placing, jumping, sneaking,
sprinting, flying and the inventory are all on-screen buttons, because every
one of them is otherwise bound to a key and a phone has none.

The first run picks its own quality from the device. All of it is adjustable in
settings, and there are low and high presets for when it is not worth thinking
about.

## Testing a renderer

Three of the four bugs that stood between "everything compiles" and "there is a
picture" were invisible to any assertion that could be written in Node: a view
matrix quietly full of NaN, a sky rejected by a depth comparison, and a biome
tint applied on the wrong side of the gamma curve. So the tests come in two
kinds.

```bash
node minecraft/tools/worldtest.mjs 1337 3     # generate, light and mesh, and assert
node minecraft/tools/texsheet.mjs albedo      # every baked texture, as a PNG
NODE_PATH=/opt/node22/lib/node_modules \
  node minecraft/tools/shot.mjs --time 6000   # drive the real game and photograph it
NODE_PATH=/opt/node22/lib/node_modules \
  node minecraft/tools/smoke.mjs --shots      # walk four worlds and check the pixels
```

`worldtest.mjs` asserts on things that are true or false: that caves connect,
that every ore appears, that sky light is 15 at the top of the world and 0 in a
deep cave, that a placed glowstone lights its neighbour and that removing it
takes the light away again, that a vertex is twenty bytes. `shot.mjs` takes the
picture, with the time of day, the weather, the view distance and every effect
as arguments — because for anything to do with light, a screenshot is the only
test that means anything.

## Layout

```
minecraft/
  CONTRACTS.md        every module's shape, written before the code
  index.html          CSP-locked, no inline anything, no fetches
  src/core/           maths, noise, the WebGL2 layer, save storage
  src/world/          blocks, chunks, biomes, generation, lighting, meshing
  src/render/         the procedural atlas, mob skins, shaders, the pipeline
  src/game/           player, physics, input, interaction, items, crafting, mobs, time, audio
  src/ui/             HUD, windows, item icons
  tools/              the four tests above
```

`CONTRACTS.md` is the single source of truth for module shapes. It was written
first, and the parts of this that were built in parallel agree with each other
because of it.
