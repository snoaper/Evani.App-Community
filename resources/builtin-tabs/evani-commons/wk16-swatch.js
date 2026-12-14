"use strict";

// Draw a swatch using the same Evani recipe WGSL and 32-byte block used by
// the engine, lit the chosen style's way (its `render` treatment in the
// style table: light bands, shadow hue, a hard highlight, ink outline,
// ink-and-paper dither, cubes; palette_styles.json carries it). The colour
// treatment is already in the style's block. A family compiles once, and
// changing a material, a style or a slider updates the uniforms.
const wk16Swatch = (() => {
  const dir = "crates/evani-material-recipes/shaders/";
  const pieces = {
    wood: ["wood_layouts"],
    plaster: ["plaster_concrete"],
    stone: ["stone_granular", "stone_crystalline", "stone_worn", "stone_broken", "stone_foam", "stone_ink"]
  };
  const files = new Map(), pipelines = new Map();
  let gpu;

  function read(path) {
    if (!files.has(path)) {
      const request = Promise.resolve().then(async () => {
        const r = await window.evani.files.read(path, "text");
        if (typeof r?.text !== "string" || !r.text.length) throw new Error("Missing material source " + path);
        return r.text;
      }).catch(e => { files.delete(path); throw e; });
      files.set(path, request);
    }
    return files.get(path);
  }

  const swatchStage = `
struct SwatchLight {
  eye: vec4<f32>,
  light_color: vec4<f32>,
  light_dir: vec4<f32>,
};
const frame = SwatchLight(vec4<f32>(0.12, 1.25, 3.45, 0.0),
    vec4<f32>(0.91, 0.94, 1.0, 0.0), vec4<f32>(0.48, -0.78, -0.47, 0.0));
// The neutral light uses the renderer's identity toon-ramp slot.
fn slot_toon_ramp(x: f32) -> f32 { return x; }
fn lit_hemi(n: vec3<f32>) -> vec3<f32> {
  return mix(vec3<f32>(0.12, 0.13, 0.16), vec3<f32>(0.31, 0.37, 0.46), n.y * 0.5 + 0.5);
}
// metres per UV unit, renderer family (0 solid, 1 pane, 2 water)
@group(0) @binding(14) var<uniform> swatch: vec4<f32>;
// The style's light: (bands, shadow, highlight, outline), (shadow hue, dither),
// (outline colour, glow), (paper, cube size). All zero: the neutral light.
@group(0) @binding(15) var<uniform> look: array<vec4<f32>, 4>;
fn look_bayer(q: vec2<f32>) -> f32 {
  let m = array<f32, 16>(0., 8., 2., 10., 12., 4., 14., 6., 3., 11., 1., 9., 15., 7., 13., 5.);
  let i = u32(q.x) % 4u + (u32(q.y) % 4u) * 4u;
  return (m[i] + 0.5) / 16.0;
}

struct SwatchVertex {
  @builtin(position) clip: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex fn swatch_vertex(@builtin(vertex_index) n: u32) -> SwatchVertex {
  let coords = array<vec2<f32>, 3>(vec2<f32>(-1, -1), vec2<f32>(3, -1), vec2<f32>(-1, 3));
  let p = coords[n];
  return SwatchVertex(vec4<f32>(p, 0, 1), p);
}
fn swatch_back(p: vec2<f32>) -> vec3<f32> {
  let tile = floor((p + 1.0) * 5.0);
  let checker = fract((tile.x + tile.y) * 0.5) * 2.0;
  return mix(vec3<f32>(0.043, 0.049, 0.070), vec3<f32>(0.105, 0.117, 0.153), checker);
}
fn swatch_display(c: vec3<f32>) -> vec3<f32> {
  return pow(clamp(1.0 - exp(-max(c, vec3<f32>(0.0)) * 1.35), vec3<f32>(0), vec3<f32>(1)), vec3<f32>(1.0 / 2.2));
}
@fragment fn swatch_fragment(v: SwatchVertex) -> @location(0) vec4<f32> {
  let cube = look[3].w * 0.86;
  let p = select(v.uv, (floor(v.uv / max(cube, 1e-4)) + 0.5) * cube, cube > 0.0);
  let ball = p / 0.86;
  let depth = sqrt(max(0.0001, 1.0 - dot(ball, ball)));
  let optical = swatch.y > 0.0;
  let water = swatch.y == 2.0;
  let xyz = select(vec3<f32>(ball, depth), vec3<f32>(p, 0.0), optical);
  let world = select(xyz, vec3<f32>(p.x * 1.6, 0.0, -p.y * 1.15), water);
  let ng = select(select(normalize(xyz), vec3<f32>(0, 0, 1), optical), vec3<f32>(0, 1, 0), water);
  let uv = select(vec2<f32>(p.x, p.y) / swatch.x + 0.5, world.xz / swatch.x, water);
  let f = mat_frame(world, world, uv, ng);
  let i = MatIn(vec4<f32>(1), vec4<f32>(1), vec3<f32>(1), ng, ng, world, world, ng, uv, 0.55, 0.0, 1.0);
  let o = mat_surface(f, i);
  let l = normalize(vec3<f32>(-0.42, 0.72, 0.61));
  let h = normalize(l + f.v);
  let ndl = max(dot(o.n, l), 0.0);
  let rough = clamp(mat_saa(f, o.rough), 0.025, 1.0);
  let spec = pow(max(dot(o.n, h), 0.0), mix(165.0, 4.0, rough));
  let reflectance = mix(vec3<f32>(0.045), o.base.rgb * 0.93, o.metal);
  let bands = look[0].x;
  let band = select(clamp(floor(ndl * bands) / max(bands - 1.0, 1.0), 0.0, 1.0), 1.0, bands < 1.5);
  let toon = mix(look[1].rgb * look[0].y, vec3<f32>(1.0), band);
  let light = select(vec3<f32>(0.26 + 0.91 * ndl), toon, bands > 0.5);
  let diffuse = o.base.rgb * light * ((1.0 - 0.62 * o.metal) * o.occ);
  let shine = select(reflectance * spec * 1.48, vec3<f32>(step(0.94, dot(o.n, h)) * look[0].z), bands > 0.5);
  var colour = mat_extra(diffuse + shine, o, o.n, ng, f.v, l, frame.light_color.rgb, 1.0);
  var bg = vec3<f32>(0.030, 0.035, 0.053) * (1.0 - 0.32 * min(dot(p, p), 1.0));
  let edge = length(ball);
  var cover = 1.0 - smoothstep(0.995, 1.005, edge);
  if (optical) {
    bg = swatch_back(p);
    let refraction = swatch_back(p + select(o.n.xy, o.n.xz, water) * (0.12 + rough * 0.16));
    let behind = mix(refraction, vec3<f32>(0.074, 0.083, 0.113), rough * rough * 0.72);
    colour = mix(behind, colour, clamp(o.base.a, 0.0, 1.0)) + o.emit * 0.37 + reflectance * spec * 0.21;
    cover = 1.0 - smoothstep(0.83, 0.85, max(abs(p.x) - 0.03, abs(p.y)));
  } else {
    colour *= 1.0 - smoothstep(0.93, 1.0, edge) * select(0.68, 0.0, bands > 0.5);
  }
  var shown = swatch_display(mix(bg, colour, cover));
  if (look[1].w > 0.5) {
    let dark = dot(shown, vec3<f32>(0.2126, 0.7152, 0.0722)) < look_bayer(v.clip.xy * 0.5);
    shown = select(look[3].rgb, look[2].rgb, dark);
  }
  let ring = select(edge, max(abs(p.x) - 0.03, abs(p.y)) / 0.84, optical);
  if (look[0].w > 0.0 && ring > 1.0 - look[0].w && ring < 1.0) {
    shown = select(look[2].rgb, min(look[2].rgb * 1.6, vec3<f32>(1.0)), look[2].w > 0.5);
  }
  return vec4<f32>(shown, 1.0);
}
`;

  async function stage(recipe) {
    const family = recipe.id;
    if (!/^(metal|wood|bark|stone|masonry|plaster|ground|cloth|foliage|ceramic|glass)$/.test(family)) {
      throw new Error("Unknown swatch recipe");
    }
    const paths = ["core", "rc_shared", "rc_layout", "rc_" + family,
      ...(pieces[family] || []).map(part => "rc_" + part)];
    const source = await Promise.all(paths.map(file => read(dir + file + ".wgsl")));
    source[0] = source[0].replaceAll("@group(1)", "@group(0)");
    const group = family === "glass" ? 3 : family === "foliage" ? 5 : 0;
    const post = family === "cloth" ? "rc_cloth_post(c, o, v, l, sun, vis)" : "c";
    return source.join("\n") + `
const RC_X_${family.toUpperCase()}: u32 = 0u;
fn mat_conditions(b: RecBlock, f: MatFrame, i: MatIn, o: MatOut) -> MatOut { return o; }
fn rc_dispatch(b: RecBlock, f: MatFrame, i: MatIn, o: MatOut) -> MatOut {
  return rc_${family}(b, f, i, rc_q(${group}u));
}
fn rc_post(c: vec3<f32>, o: MatOut, g: vec3<f32>, v: vec3<f32>, l: vec3<f32>, sun: vec3<f32>, vis: f32) -> vec3<f32> {
  return ${post};
}
` + swatchStage;
  }

  function adapter() {
    if (!gpu) {
      gpu = Promise.resolve().then(async () => {
        if (!navigator.gpu) throw new Error("This window has no WebGPU support.");
        const a = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
        if (!a) throw new Error("No WebGPU device is available for the swatch.");
        const device = await a.requestDevice();
        device.lost.then(() => { gpu = undefined; pipelines.clear(); });
        return device;
      }).catch(e => { gpu = undefined; throw e; });
    }
    return gpu;
  }

  async function pipeline(recipe, format) {
    const key = recipe.id + "/" + format;
    if (!pipelines.has(key)) {
      pipelines.set(key, Promise.all([adapter(), stage(recipe)]).then(async ([device, code]) => {
        const module = device.createShaderModule({ code });
        const info = await module.getCompilationInfo();
        const errors = [...info.messages].filter(m => m.type === "error");
        if (errors.length) throw new Error(errors.map(e => e.lineNum + ": " + e.message).join("\n"));
        return device.createRenderPipelineAsync({
          layout: "auto",
          vertex: { module, entryPoint: "swatch_vertex" },
          fragment: { module, entryPoint: "swatch_fragment", targets: [{ format }] }
        });
      }).catch(e => { pipelines.delete(key); throw e; }));
    }
    return pipelines.get(key);
  }

  // The style's `render` treatment as the shader's four words (none: neutral).
  function lookWords(r) {
    const n = (name, d) => (typeof r?.[name] === "number" ? r[name] : d);
    const c = (name, d) => (Array.isArray(r?.[name]) ? r[name] : d);
    const hue = c("shadow_hue", [1, 1, 1]), line = c("outline_color", [0.03, 0.025, 0.03]), paper = c("paper", [0.92, 0.88, 0.78]);
    return new Float32Array([
      n("bands", 0), n("shadow", 0.45), n("highlight", 0), n("outline", 0),
      hue[0], hue[1], hue[2], r?.dither ? 1 : 0,
      line[0], line[1], line[2], r?.outline_glow ? 1 : 0,
      paper[0], paper[1], paper[2], n("voxel", 0)
    ]);
  }

  async function draw(canvas, material, block, stillCurrent = () => true, render = null) {
    const device = await adapter();
    const format = navigator.gpu.getPreferredCanvasFormat();
    const program = await pipeline(material.recipe, format);
    if (!stillCurrent()) return;
    const ctx = canvas.getContext("webgpu");
    if (!ctx) throw new Error("Could not start the material swatch canvas.");
    if (canvas.wk16Device !== device) {
      ctx.configure({ device, format, alphaMode: "opaque" });
      canvas.wk16Device = device;
    }
    const usage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    device.pushErrorScope("validation");
    const params = device.createBuffer({ size: 32, usage });
    const frame = device.createBuffer({ size: 128, usage });
    const sample = device.createBuffer({ size: 16, usage });
    const lookBuffer = device.createBuffer({ size: 64, usage });
    device.queue.writeBuffer(lookBuffer, 0, lookWords(render));
    const frameWords = new Uint32Array(32);
    frameWords[8] = 0x33333333;
    new Float32Array(frameWords.buffer)[9] = 1.25;
    new Float32Array(frameWords.buffer)[24] = 1;
    device.queue.writeBuffer(params, 0, block);
    device.queue.writeBuffer(frame, 0, frameWords);
    device.queue.writeBuffer(sample, 0, new Float32Array([
      material.scale, material.family === "water" ? 2 : material.family === "glass" ? 1 : 0, 0, 0
    ]));
    const bindGroup = device.createBindGroup({
      layout: program.getBindGroupLayout(0),
      entries: [params, frame, sample, lookBuffer].map((buffer, i) => ({ binding: 12 + i, resource: { buffer } }))
    });
    const commands = device.createCommandEncoder();
    const pass = commands.beginRenderPass({
      colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: "clear", clearValue: [0.04, 0.04, 0.06, 1], storeOp: "store" }]
    });
    pass.setPipeline(program);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    device.queue.submit([commands.finish()]);
    try {
      const error = await device.popErrorScope();
      await device.queue.onSubmittedWorkDone();
      if (error) throw new Error(error.message);
    }
    finally { params.destroy(); frame.destroy(); sample.destroy(); lookBuffer.destroy(); }
    if (stillCurrent()) canvas.dataset.wk16Rendered = material.id;
  }

  return { read, draw };
})();
