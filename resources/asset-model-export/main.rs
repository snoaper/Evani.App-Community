//! Evani.App's model export for a finished Evani.commons column (src/main/finishedModelsCore.ts, src/shared/modelParts.ts).
//!
//! A code-built Evani.dev asset (a procedural library recipe: `register` and `FEATURE`, as every "My items" crate has them)
//! is generated once at its default values, on the CPU, and its coloured parts are written as plain numbers to the file
//! named by the first argument. Evani.App turns that file into a .glb for the chat's 3D viewer. Nothing in the asset's own
//! folder is written, built or changed: Evani.App builds this in its own work folder, with the asset as a dependency.
//!
//! The parts file ("EVPRT001", little-endian): the magic, the part count (u32), then per part its linear RGBA colour
//! (4 x f32), its look material's name (u32 length, UTF-8), its vertices (u32 count, then px py pz nx ny nz as f32 each)
//! and its triangle indices (u32 count, then u32 each).

use std::io::Write;

use evani_procedural::{Output, REALISM, Registry, Values};

fn put_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn put_f32(out: &mut Vec<u8>, v: f32) {
    out.extend_from_slice(&(if v.is_finite() { v } else { 0.0 }).to_le_bytes());
}

fn run() -> Result<usize, String> {
    let out_path = std::env::args().nth(1).ok_or_else(|| "usage: export <out.parts>".to_owned())?;
    let mut registry = Registry::new();
    if !asset::register(&mut registry) {
        return Err("the asset did not register".to_owned());
    }
    let a = registry.get(asset::FEATURE).ok_or_else(|| format!("{} is not in its own registry", asset::FEATURE))?;
    let values = Values::defaults(&Registry::specs(a)).with_density(1.0);
    let seed = values.f("seed").max(0.0) as u64;
    let parts: Vec<_> = match a.generate(&values, seed, REALISM) {
        Output::Parts(ps) => ps.into_iter().map(|p| (p.mesh, p.color, p.material.to_owned())).collect(),
        Output::Mesh(m) => vec![(m, [0.8, 0.8, 0.8, 1.0], String::new())],
        Output::Module => return Err("the asset is drawn on the graphics card only, so it has no parts to export".to_owned()),
    };
    let mut out = Vec::new();
    out.extend_from_slice(b"EVPRT001");
    put_u32(&mut out, parts.len() as u32);
    for (mesh, color, material) in &parts {
        for c in color {
            put_f32(&mut out, *c);
        }
        put_u32(&mut out, material.len() as u32);
        out.extend_from_slice(material.as_bytes());
        put_u32(&mut out, mesh.vertices.len() as u32);
        for v in &mesh.vertices {
            for x in v {
                put_f32(&mut out, *x);
            }
        }
        put_u32(&mut out, mesh.indices.len() as u32);
        for i in &mesh.indices {
            put_u32(&mut out, *i);
        }
    }
    let mut f = std::fs::File::create(&out_path).map_err(|e| format!("couldn't write {out_path}: {e}"))?;
    f.write_all(&out).map_err(|e| format!("couldn't write {out_path}: {e}"))?;
    Ok(parts.len())
}

fn main() -> std::process::ExitCode {
    match run() {
        Ok(n) => {
            println!("evani-model-export: ok {n} parts");
            std::process::ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("evani-model-export: {e}");
            std::process::ExitCode::FAILURE
        }
    }
}
