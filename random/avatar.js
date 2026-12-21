// Avatar engine from "ID Avatars" 2.1.0 (https://rentry.org/aiscripts#id-avatars-by-llynkurinprotonme)
const generateAvatar = (() => {
  "use strict";

  // ANCHOR: Engine State & Constants
  const CANVAS_DIM = 24;
  const PREVIEW_DIM = 96;
  const MAX_CACHE_SIZE = 500;
  const VIEWPORT_ROOT_MARGIN = "400px 0px 400px 0px";
  const DEBUG_SPRITES = false;

  const canvas = document.createElement("canvas");
  canvas.width = CANVAS_DIM;
  canvas.height = CANVAS_DIM;

  const ctx = canvas.getContext("2d", { willReadFrequently: false });
  const imgData = ctx.createImageData(CANVAS_DIM, CANVAS_DIM);
  const pixelBuffer = new Uint32Array(imgData.data.buffer);
  const avatarCache = new Map();

  // ANCHOR: Primitive Utilities
  function packRGBA(r, g, b, a = 255) {
    return (
      ((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff)
    );
  }

  function clampChannel(val) {
    return Math.min(255, Math.max(0, Math.round(val)));
  }

  function getLuminance(r, g, b) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  function lumaPacked(c) {
    return getLuminance(c & 255, (c >>> 8) & 255, (c >>> 16) & 255);
  }

  function xorshift32(state) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }

  function lerpPacked(a, b, t) {
    const ch = (c, s) => (c >>> s) & 255;
    return packRGBA(
      clampChannel(ch(a, 0) + (ch(b, 0) - ch(a, 0)) * t),
      clampChannel(ch(a, 8) + (ch(b, 8) - ch(a, 8)) * t),
      clampChannel(ch(a, 16) + (ch(b, 16) - ch(a, 16)) * t),
    );
  }

  // ANCHOR: HSL / Ramp Utilities (must precede anything that builds a palette)
  const clamp01 = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

  function rgbToHsl(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;
    const mx = Math.max(r, g, b),
      mn = Math.min(r, g, b),
      d = mx - mn;
    const l = (mx + mn) / 2;
    let h = 0,
      s = 0;
    if (d) {
      s = d / (1 - Math.abs(2 * l - 1));
      h =
        mx === r
          ? ((g - b) / d + 6) % 6
          : mx === g
            ? (b - r) / d + 2
            : (r - g) / d + 4;
      h *= 60;
    }
    return [h, s, l];
  }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    const [r, g, b] =
      h < 60
        ? [c, x, 0]
        : h < 120
          ? [x, c, 0]
          : h < 180
            ? [0, c, x]
            : h < 240
              ? [0, x, c]
              : h < 300
                ? [x, 0, c]
                : [c, 0, x];
    return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
  }

  // HSL -> packed. `hi` lets neutrals (white) exceed the ramp ceiling.
  function hslPack(h, s, l, hi = 0.92) {
    const [r, g, b] = hslToRgb(h, clamp01(s), clamp01(l, 0.04, hi));
    return packRGBA(clampChannel(r), clampChannel(g), clampChannel(b));
  }

  // Shortest-arc nudge of hue h toward target t, capped at amt degrees
  const toward = (h, t, amt) =>
    h + clamp01(((t - h + 540) % 360) - 180, -amt, amt);

  // Nearest lightness (either direction) whose luma clears `ref` by `minD`
  function fitLightness(h, s, l, ref, minD) {
    const ok = (x) => {
      const [r, g, b] = hslToRgb(h, s, clamp01(x, 0.08, 0.92));
      return Math.abs(getLuminance(r, g, b) - ref) >= minD;
    };
    for (let d = 0; d <= 0.84; d += 0.02) {
      for (const o of ref > 128 ? [-d, d] : [d, -d]) {
        if (ok(l + o)) return clamp01(l + o, 0.08, 0.92);
      }
    }
    return clamp01(l, 0.08, 0.92);
  }

  // Same search, but against several [refLuma, minGap] pairs at once
  function fitMulti(h, s, l, refs) {
    const ok = (x) => {
      const [r, g, b] = hslToRgb(h, s, clamp01(x, 0.08, 0.92));
      const L = getLuminance(r, g, b);
      return refs.every(([ref, gap]) => Math.abs(L - ref) >= gap);
    };
    for (let d = 0; d <= 0.84; d += 0.02) {
      for (const o of [d, -d]) {
        if (ok(l + o)) return clamp01(l + o, 0.08, 0.92);
      }
    }
    return clamp01(l, 0.08, 0.92);
  }

  // One ramp rule for hair / eye / horn: constant lightness step, cool shadow,
  // warm highlight. The center is clamped so both steps always fit.
  function makeRamp(h, s, l, step = 0.15) {
    l = clamp01(l, step + 0.14, 0.9 - step);
    return {
      dark: hslPack(toward(h, 270, 10), s * 1.05, l - step),
      base: hslPack(h, s, l),
      light: hslPack(toward(h, 50, 8), s * 0.92, l + step),
    };
  }

  // ANCHOR: Sprite Key (palette-index order). MUST mirror KEY in ExportSpriteIndex.lua
  //  idx: 0 Transparent  1 Neutral.Black  2 Neutral.Dark  3 Neutral.Grey  4 Neutral.White
  //       5 Skin.Shadow  6 Skin.Base  7 Skin.Tween  8 Skin.Blush  9 Skin.Ear
  //       10 Hair.Dark  11 Hair.Base  12 Hair.Light
  //       13 Eye.Dark  14 Eye.Base  15 Eye.Light
  //       16 Horn.Dark  17 Horn.Base  18 Horn.Light  19 Horn.Accent
  //       20 Green  21 Red  22 Blue  23 Yellow
  const KEY = ".abcdefghijklmnopqrstuvw";

  // ANCHOR: Global (fixed) Colors - semantic, never hue-shifted
  const GREEN = packRGBA(165, 200, 73);
  const RED = packRGBA(200, 40, 40);
  const BLUE = packRGBA(80, 170, 230);
  const YELLOW = packRGBA(250, 215, 60);

  // ANCHOR: Palette Reg
  const SKIN_PALETTES = [
    {
      // Porcelain
      base: packRGBA(0xff, 0xf2, 0xeb),
      shadow: packRGBA(0xf5, 0xc2, 0xb0),
      blush: packRGBA(0xff, 0x9d, 0xb0),
      rawR: 0xff,
      rawG: 0xf2,
      rawB: 0xeb,
      luma: 244,
    },
    {
      // Fair
      base: packRGBA(0xff, 0xe5, 0xd4),
      shadow: packRGBA(0xf2, 0x9f, 0x7a),
      blush: packRGBA(0xfa, 0x7a, 0x8a),
      rawR: 0xff,
      rawG: 0xe5,
      rawB: 0xd4,
      luma: 232,
    },
    {
      // Warm
      base: packRGBA(0xfd, 0xd5, 0xb8),
      shadow: packRGBA(0xdf, 0x86, 0x5c),
      blush: packRGBA(0xf2, 0x6e, 0x78),
      rawR: 0xfd,
      rawG: 0xd5,
      rawB: 0xb8,
      luma: 217,
    },
    {
      // Tan
      base: packRGBA(0xe6, 0xa7, 0x7e),
      shadow: packRGBA(0xb8, 0x63, 0x3e),
      blush: packRGBA(0xd9, 0x54, 0x5a),
      rawR: 0xe6,
      rawG: 0xa7,
      rawB: 0x7e,
      luma: 173,
    },
    {
      // Deep
      base: packRGBA(0x9e, 0x61, 0x3d),
      shadow: packRGBA(0x73, 0x3b, 0x1e),
      blush: packRGBA(0xb5, 0x42, 0x42),
      rawR: 0x9e,
      rawG: 0x61,
      rawB: 0x3d,
      luma: 106,
    },
    {
      // Dark
      base: packRGBA(0x5e, 0x36, 0x24),
      shadow: packRGBA(0x3d, 0x1d, 0x10),
      blush: packRGBA(0x82, 0x26, 0x28),
      rawR: 0x5e,
      rawG: 0x36,
      rawB: 0x24,
      luma: 59,
    },
  ];

  // Skin derivations: blush rescue on dark skins, then tween + ear
  for (const s of SKIN_PALETTES) {
    if (s.luma < 120) {
      // Blush goes lighter and more saturated instead of vanishing into the base
      const [h, sat, l] = rgbToHsl(s.rawR, s.rawG, s.rawB);
      s.blush = hslPack(h - 8, Math.min(1, sat * 0.9 + 0.1), l + 0.16);
    }
    s.tween = lerpPacked(s.base, s.blush, 0.5);
    s.ear = lerpPacked(s.blush, s.base, 0.35);
  }

  const GENDERS = [
  ];
  const STATUS_EFFECTS = [
  ];

  // ANCHOR: Hair Palette
  function normalizeGamut(r, g, b) {
    const luma = getLuminance(r, g, b);
    if (luma < 45) {
      const boost = 45 - luma;
      return [
        clampChannel(r + boost * 1.15),
        clampChannel(g + boost * 1.15),
        clampChannel(b + boost * 1.15),
      ];
    }
    if (luma > 210) {
      const pull = (luma - 210) / luma;
      return [
        clampChannel(r * (1 - pull * 0.75)),
        clampChannel(g * (1 - pull * 0.75)),
        clampChannel(b * (1 - pull * 0.75)),
      ];
    }
    return [r, g, b];
  }

  function resolveHairPalette(r, g, b, skinLuma) {
    [r, g, b] = normalizeGamut(r, g, b);
    const hairLuma = getLuminance(r, g, b);
    if (Math.abs(hairLuma - skinLuma) < 55) {
      // Stay on the hair's own side of the skin; flip only if there's no room
      const target = (d) => Math.min(225, Math.max(25, skinLuma + d * 55));
      let dir = hairLuma <= skinLuma ? -1 : 1;
      if (Math.abs(target(dir) - skinLuma) < 45) dir = -dir;
      const scale = target(dir) / Math.max(1, hairLuma);
      r = clampChannel(r * scale);
      g = clampChannel(g * scale);
      b = clampChannel(b * scale);
    }
    const [h, s, l] = rgbToHsl(r, g, b);
    return { ...makeRamp(h, s, l), rawR: r, rawG: g, rawB: b };
  }

  // ANCHOR: Harmony (eyes / horns / accent / neutrals from hair hue)
  // hue offsets [eye, horn]: complementary, split-complementary, triadic
  const SCHEMES = [
    [180, 150],
    [120, 240],
    [240, 120],
    [150, 180],
  ];

  function resolveHarmony(hair, skin, scheme) {
    const hairLuma = getLuminance(hair.rawR, hair.rawG, hair.rawB);
    let [h, s] = rgbToHsl(hair.rawR, hair.rawG, hair.rawB);

    // Hueless shift: dark -> purple, light -> amber
    if (s < 0.18) h = hairLuma < 110 ? 270 : 40;

    const [eo, ho] = SCHEMES[scheme];

    // Eye.Dark is the dominant face pixel: fit IT against skin, derive the rest
    const eyeS = 0.5 + 0.4 * Math.min(1, s);
    const eyeDarkL = fitLightness(h + eo, eyeS, 0.3, skin.luma, 40);

    const hornL = fitLightness(
      h + ho,
      0.3,
      hairLuma < 128 ? 0.78 : 0.3,
      hairLuma,
      35,
    );
    const horn = makeRamp(h + ho, 0.3, hornL);

    // Neutrals take the hair hue at fixed lightness so contrast never moves
    const neutral = {
      black: hslPack(h, 0.35, 0.04),
      dark: hslPack(h, 0.14, 0.28),
      grey: hslPack(h, 0.11, 0.77),
      white: hslPack(h, 0.6, 0.985, 1),
    };

    // Accent: saturated pop on the horn hue, clear of hair / frame-grey / horn
    const accL = fitMulti(h + ho, 0.75, 0.58, [
      [hairLuma, 35],
      [lumaPacked(neutral.dark), 40],
      [lumaPacked(horn.base), 35],
    ]);

    return {
      eye: makeRamp(h + eo, eyeS, eyeDarkL + 0.2, 0.2),
      horn,
      accent: hslPack(h + ho, 0.75, accL),
      neutral,
    };
  }

  // ANCHOR: Base Face
  const BASE_SKIN = {
    y: 7,
    sym: true,
    data: "",
  };

  const BASE_FACE = {
    y: 5,
    sym: true,
    data:
      ".........kkk" +
      "......kkkkkk" +
      ".....lkkkkkk" +
      ".....llkkkkk" +
      ".....kkeffff" +
      ".....jefffff" +
      ".....jffejjf" +
      ".....jffffff" +
      ".....eaaaaff" +
      ".....ecmdmff" +
      ".....ecmmmff" +
      ".....hdnonfe" +
      ".....hhgffff" +
      "......hfffff" +
      ".......eefff",
  };

  // ANCHOR: Hair BACK
  const BACK_HAIR = [
    {
      name: "Straight",
      y: 9,
      sym: true,
      data:
        "....jjjjjjjj" +
        "...jjjjjjjjj" +
        "...jjjjjjjjj" +
        "...jjjjjjjjj" +
        "...jjjjjjjjj" +
        "...jjjjjjjjj" +
        "...jjjjjjjjj" +
        "..jjjjjjjjjj" +
        "..jjjjjjjjjj" +
        "..jjjjjjjjjj" +
        "..jjjjjjjjjj" +
        "..jjjjjjjjjj" +
        "..kjjjjjjjjj" +
        "..kkkkjjjjjj" +
        "..kkkkkkkkkk",
    },
    {
      name: "Shaggy",
      y: 10,
      sym: false,
      data:
        "....jjjjjjjjjjjjjjjj...." +
        "...jjjjjjjjjjjjjjjjjj..." +
        "..jjjjjjjjjjjjjjjjjjjj.." +
        ".jjjjjjjjjjjjjjjjjjjjj.." +
        ".jjjjjjjjjjjjjjjjjjjjjj." +
        ".jjjjjjjjjjjjjjjjjjjj.jj" +
        ".j.jjjjjjjjjjjjjjjjjj..." +
        "...jjjjjjjjjjjjjjjjjj..." +
        "..jjjjjjjjjjjjjjjjjjjj.." +
        "..jjjjjjjj...jjj...jjj.." +
        ".jjj.jjjj....jj.....jjj." +
        ".j...jjj......j.......j." +
        "....jj..j......j........",
    },
    {
      name: "Dango",
      y: 4,
      sym: true,
      data:
        ".jkkkj......" +
        ".klkkjj....." +
        "jkkkjjj....." +
        "jjjjjjj....." +
        "jjjjpjj....." +
        ".jjps......." +
        "....q......." +
        "...q........",
    },
    {
      name: "Twintails",
      y: 5,
      sym: true,
      data:
        ".jjj........" +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjjj......." +
        "jjjj........" +
        "jjj........." +
        "jjj........." +
        ".jj.j......." +
        "..jj........",
    },
    {
      name: "Twin Braids",
      y: 12,
      sym: true,
      data:
        "....j......." +
        "...jj......." +
        "..jjj......." +
        "..kkj......." +
        "...jj......." +
        "..jkk......." +
        ".kjj........" +
        ".kkk........" +
        "..jk........" +
        "..kjk......." +
        "..kkq......." +
        "...qkk......",
    },
    {
      name: "Topknot",
      y: 0,
      sym: false,
      data:
        "..........jjkk.........." +
        "..........jklk.........." +
        "..........jkkj.........." +
        "...........pp..........." +
        "...........qq...........",
    },
  ];

  // ANCHOR: Hair FRINGE/Front
  const FRONT_HAIR = [
    {
      name: "Hime",
      y: 9,
      sym: true,
      data:
        "....llkkkkkk" +
        "...lkkkkkkkk" +
        "...ljkkkkkkk" +
        "...ljkkkkkkk" +
        "...kjk...eee" +
        "...kjj....ee" +
        "...kkk......" +
        "...kkke....." +
        "...kkk......" +
        "...kkk......" +
        "...kkk......" +
        "...kkk......",
    },
    {
      name: "Blunt",
      y: 8,
      sym: false,
      data:
        "....k...l....l.l...k...." +
        "....klllkklkkklklllk...." +
        "....kkkkkkkkkekkkkkk...." +
        "....kkkkjkkkk.kkkekk...." +
        "....keeeeeeeeeeeeeek...." +
        "....k.e...e..e...e.k...." +
        "....k.a..........a.k...." +
        "...k................k...",
    },
    {
      name: "Heart",
      y: 9,
      sym: true,
      data:
        ".....kkkkkkk" +
        "....kkkkkjjk" +
        "....kkkkjkkk" +
        "...kkkkkeeek" +
        "...kkk...eee" +
        "...kkk.....e" +
        "..lklk......" +
        "..klkk.k...." +
        "..kkkkk....." +
        "...jjjjj...." +
        "....kjj.....",
    },
    {
      name: "Curtain",
      y: 5,
      sym: true,
      data:
        ".........ll." +
        "........llj." +
        ".....l.l.jj." +
        ".....lllkj.." +
        "....lllkje.." +
        "....llkkj..." +
        "....lkkj...." +
        "....lkkj...." +
        "....kkjefff." +
        "....kkjaaa.." +
        "....kj..d..." +
        "....kj......" +
        ".....k......",
    },
    {
      name: "Shy",
      y: 8,
      sym: true,
      data:
        "......lk.k.." +
        ".....lllkkkk" +
        ".....llllklk" +
        ".....klllklk" +
        ".....kkkkkkk" +
        ".....kkkkkkk" +
        ".....kkkkkkk" +
        ".....kkkkkkk" +
        ".....kkkkkkk" +
        ".....jjkjjjj" +
        ".......fefee" +
        "........f...",
    },
    {
      name: "Slicked Back",
      y: 4,
      sym: false,
      data:
        "..........j............." +
        ".........j.j............" +
        "..........j............." +
        "......kkkkkjkkkkkk......" +
        "......kkkkkjkkkkkk......" +
        ".....jj..........jj....." +
        ".....k............k....." +
        ".....j............j.....",
    },
    {
      name: "Swept",
      y: 7,
      sym: false,
      data:
        "...kk....j...lkl........" +
        "..kkkjkkjkjkklllkkkk...." +
        "kkkjjkkkjkkkkklklkkkk..." +
        "...kkkkkjkkkkkkkkkkkk..." +
        "...kkkkkkjkkkjkkjkkkk..." +
        "...kkkekkkjkeekkjkkkk..." +
        "..kkkj...kkjke.kkejkkk.." +
        ".kkkje....eeee..kk......",
    },
  ];

  // ANCHOR: Taxanomy/Kemonomimi/Horns/ears
  // TODO: Fae, bug, pig?, Wolf (might recycle assets), Harpy, angel
  const TAXA = [
    {
      name: "Cat",
      after: 0,
      order: 10,
      y: 2,
      sym: true,
      data:
        "....k......." +
        "...jikj....." +
        "...jiikj...." +
        "...jiiikj..." +
        "...kiii....." +
        "....ji......" +
        "....jil.....",
    },
    {
      name: "Fox",
      after: 0,
      order: 10,
      y: 1,
      sym: true,
      data:
        "...jjj......" +
        "...jij......" +
        "...jijj....." +
        "...kikkk...." +
        "...ddkkjj..." +
        "...kddj....." +
        "...dd......." +
        "...cc......." +
        "....i.......",
    },
    {
      name: "Dog",
      after: 3,
      order: 10,
      y: 5,
      sym: true,
      data: "..ljlkkj...." +
       "..kjkkji...." +
        ".lkkkj......" +
         ".lllj.......",
    },
    {
      name: "Oni",
      after: 3,
      order: 10,
      y: 5,
      sym: true,
      data: "......q....." +
       ".....qr....." +
        ".....rqp...." +
         ".....pqp....",
    },
    {
      name: "Cow",
      after: 0,
      order: 10,
      y: 5,
      sym: true,
      data:
        ".r.........." +
        "rq.........." +
        "qp.........." +
        "qqrrrr......" +
        ".qqqqpp.....",
    },
    {
      name: "Bunny",
      after: 0,
      order: 10,
      y: 0,
      sym: true,
      data:
        ".....kk....." +
        "....kiik...." +
        "....kiik...." +
        "....kiik...." +
        "....kiik...." +
        "....kidk...." +
        ".....ddk...." +
        ".....kdk....",
    },
    {
      name: "Deer",
      after: 0,
      order: 10,
      y: 0,
      sym: true,
      data:
        ".....p......" +
        "..p..q......" +
        "..pqqq......" +
        ".....q......" +
        "...pqq......" +
        ".....q......" +
        ".....q......" +
        ".....p......" +
        "............" +
        "jjkk........" +
        "jikkk......." +
        "..ihh.......",
    },
    {
      name: "Mouse",
      after: 0,
      order: 10,
      y: 1,
      sym: true,
      data:
        "..kkkkk....." +
        ".iikkkkk...." +
        "iiiiikkkk..." +
        "iiiiiiikk..." +
        "iiiiiiiik..." +
        ".iiiiiii...." +
        ".iiiiii....." +
        "...iii......",
    },
    {
      name: "Elf",
      after: 1,
      order: 10,
      y: 8,
      sym: true,
      data:
        ".e.........." +
        ".ee........." +
        ".feee......." +
        "..fee......." +
        "..fee......." +
        "...fe......." +
        "...fe.......",
    },
    {
      name: "Dwarf",
      after: 1,
      order: 10,
      y: 11,
      sym: true,
      data:
        "..ff........" +
        ".feee......." +
        "fefee......." +
        "ffffe......." +
        ".fffe......." +
        "..fee.......",
    },
    {
      name: "Tanuki",
      after: 3,
      order: 10,
      y: 3,
      sym: false,
      data:
        ".............t.........." +
        "....jjj....tt....jjj...." +
        "...jkggk..ttt...kggkj..." +
        "...kgggk........kgggk..." +
        "...kgggk........kgggk..." +
        "....kkkk........kkkk...."
    },
    {
      name: "Dragon",
      after: 0,
      order: 10,
      y: 3,
      sym: true,
      data:
        "....qqqqq..." +
        "...qqrp....." +
        "..qqrp......" +
        "..qrrq......" +
        "..qrrqq....." +
        "..qrrqq....." +
        "..pprpp....." +
        "...ppp......",
    },
              {
      name: "Fairy",
      after: 0,
      order: 10,
      y: 10,
      sym: true,
      data:
        "s..........." +
        "ssp........." +
        "sqqp........" +
        "ppep........" +
        "pppee......." +
        "pppee......." +
        "ppppe......." +
        "qppps......." +
        ".qqsss......" +
        ".....qp....." +
        "....qqppccuu" +
        "..rqqqpccpcu" +
        ".rqqqqfppbbb" +
        ".rqqqqqq..f."
    },
          {
      name: "Pig",
      after: 3,
      order: 10,
      y: 7,
      sym: true,
      data:
        "...fggh....." +
        "...gggii...." +
        "..gfgff....." +
        "..ffgff....." +
        "..ffff......" +
        "..fff......." +
        "............" +
        "............" +
        "..........gg" +
        ".........gei" +
        ".........ghi" +
        "..........gg"
    },
  ];

  // ANCHOR: Accessories/deres
  //TODO: Effects and genders like gyarufied might be better here
  const NONE_ACCESSORY = { name: "", after: -1, order: 20, data: "" };
  const ACCESSORIES = [
    {
      name: "Chuuni",
      after: 2,
      order: 20,
      y: 9,
      sym: false,
      data:
        "........eeeeeedd........" +
        ".......eeeeeddeee......." +
        "......eee..de..eee......" +
        "......dddedeeeeeee......" +
        ".....dcdcdeeee.........." +
        ".....dddddeeee.........." +
        ".....dcdcd.............." +
        "......ddde.............." +
        ".....d..................",
    },
    {
      name: "Megane",
      after: 3,
      order: 29,
      y: 12,
      sym: true,
      data:
        "......qqqq.." +
        ".....pdrrdq." +
        ".....qrddrq." +
        ".....qrddrqp" +
        ".....pqrrqp." +
        "......pppp..",
    },
    {
      name: "Fanged",
      after: 3,
      order: 20,
      y: 18,
      sym: true,
      data: "..........d.",
    },
    {
      name: "Dumbcutie",
      after: 0,
      order: 20,
      y: 0,
      sym: false,
      data:
        ".........lllk..........." +
        "........l....k.........." +
        ".............l.........." +
        "............l..........." +
        "...........k............" +
        "...........k............",
    },
    {
      name: "Anthro",
      after: 2,
      order: 20,
      y: 15,
      sym: true,
      data: ".......nan.e" +
      ".......onoee" +
      "...........i",
    },
        {
      name: "Gyaru",
      after: 2,
      order: 29,
      y: 12,
      sym: true,
      data:
        "......qqrq.." +
        ".........q.." +
        "............" +
        "....w......." +
        "...w........" +
        "...d........" +
        "...w.w.....u" +
        "...w.w......" +
        "....w......."
    },
  ];

  // ANCHOR: Sprite validation
  if (DEBUG_SPRITES) {
    for (const reg of [
      [BASE_SKIN, BASE_FACE],
      BACK_HAIR,
      FRONT_HAIR,
      TAXA,
      ACCESSORIES,
    ]) {
      for (const s of reg) {
        if (!s.data) continue;
        const w = s.sym ? 12 : 24;
        const rows = s.data.length / w;
        let badChar = false;
        for (let i = 0; i < s.data.length; i++) {
          if (KEY.indexOf(s.data[i]) < 0) {
            badChar = true;
            break;
          }
        }
        if (s.data.length % w || badChar || (s.y || 0) + rows > 24) {
          console.warn("[avatar] bad sprite:", s.name || "BASE");
        }
      }
    }
  }

  // ANCHOR: Bounded Symmetrical LUT Blitter
  const lut = new Uint32Array(128);

  function blitSprite(sprite) {
    if (!sprite || !sprite.data || sprite.data.length === 0) return;

    const { data, y = 0, sym = false } = sprite;
    const w = sym ? 12 : 24;
    const rows = (data.length / w) | 0;
    if (rows === 0) return;

    let ptr = 0;

    for (let r = 0; r < rows; r++) {
      const rowOffset = (y + r) * 24;

      for (let c = 0; c < w; c++) {
        const color = lut[data.charCodeAt(ptr++) & 127];

        if (color !== 0) {
          pixelBuffer[rowOffset + c] = color;
          if (sym) {
            pixelBuffer[rowOffset + (23 - c)] = color;
          }
        }
      }
    }
  }

  // ANCHOR: Avatar Gen Pipeline
  function generateAvatar(hex) {
    const cached = avatarCache.get(hex);
    if (cached) {
      // LRU touch
      avatarCache.delete(hex);
      avatarCache.set(hex, cached);
      return cached;
    }

    pixelBuffer.fill(0);

    const ch = (i) => {
      const v = parseInt(hex.substr(i, 2), 16);
      return v === v ? v : 128;
    };
    const r = ch(0),
      g = ch(2),
      b = ch(4);

    let rng = parseInt(hex, 16);
    rng = (rng === rng ? rng : 0x1a2b3c4d) >>> 0;
    rng ^= rng >>> 16;
    rng = Math.imul(rng, 0x21f0aaad);
    rng ^= rng >>> 15;
    rng = Math.imul(rng, 0x735a2d97);
    rng ^= rng >>> 15;
    rng = rng >>> 0 || 0x1a2b3c4d; // xorshift32 must never be seeded with 0

    // Upper-bit pick: xorshift low bits are the weakest
    const pick = (n) => ((rng = xorshift32(rng)) >>> 8) % n;

    // Stream order (unchanged: existing IDs keep their traits)
    const skin = SKIN_PALETTES[pick(SKIN_PALETTES.length)];
    const taxa = TAXA[pick(TAXA.length)];
    const gender = GENDERS[pick(GENDERS.length)];
    const backHair = BACK_HAIR[pick(BACK_HAIR.length)];
    const frontHair = FRONT_HAIR[pick(FRONT_HAIR.length)];
    const status = STATUS_EFFECTS[pick(STATUS_EFFECTS.length)];
    const accessory =
      ACCESSORIES[pick(ACCESSORIES.length * 2)] || NONE_ACCESSORY;
    const scheme = pick(SCHEMES.length);

    const hair = resolveHairPalette(r, g, b, skin.luma);
    const pal = resolveHarmony(hair, skin, scheme);

    // Tooltip: "{status} {accessory} {taxa} {gender}"
    const tooltip = [
      status === accessory.name ? "" : status,
      accessory.name,
      taxa.name,
      gender,
    ]
      .filter(Boolean)
      .join(" ");

    // ANCHOR: Sprite /index Look-Up Table (slot i <-> KEY[i])
    const slots = [
      0, // 0  '.'
      pal.neutral.black, // a
      pal.neutral.dark, // b
      pal.neutral.grey, // c
      pal.neutral.white, // d
      skin.shadow, // e
      skin.base, // f
      skin.tween, // g
      skin.blush, // h
      skin.ear, // i
      hair.dark, // j
      hair.base, // k
      hair.light, // l
      pal.eye.dark, // m
      pal.eye.base, // n
      pal.eye.light, // o
      pal.horn.dark, // p
      pal.horn.base, // q
      pal.horn.light, // r
      pal.accent, // s  Horn.Accent
      GREEN, // t
      RED, // u
      BLUE, // v
      YELLOW, // w
    ];
    lut.fill(0);
    for (let i = 1; i < slots.length; i++) lut[KEY.charCodeAt(i)] = slots[i];

    // ANCHOR: Hook Dispatcher with Sub-Priority Sorting
    const fireHooks = (coreStage) => {
      const queue = [];
      if (taxa.after === coreStage) queue.push(taxa);
      if (accessory.after === coreStage) queue.push(accessory);

      if (queue.length > 1) {
        queue.sort((a, b) => (a.order || 0) - (b.order || 0));
      }

      for (let i = 0; i < queue.length; i++) {
        blitSprite(queue[i]);
      }
    };

    // Core 0
    blitSprite(backHair);
    fireHooks(0);

    // Core 1
    blitSprite(BASE_SKIN);
    fireHooks(1);

    // Core 2
    blitSprite(BASE_FACE);
    fireHooks(2);

    // Core 3
    blitSprite(frontHair);
    fireHooks(3);

    ctx.putImageData(imgData, 0, 0);

    const payload = { url: canvas.toDataURL(), title: tooltip };

    if (avatarCache.size >= MAX_CACHE_SIZE) {
      avatarCache.delete(avatarCache.keys().next().value);
    }
    avatarCache.set(hex, payload);

    return payload;
  }

  return generateAvatar;
})();
