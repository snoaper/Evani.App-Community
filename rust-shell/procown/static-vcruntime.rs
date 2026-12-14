// Links Microsoft's Visual C++ runtime (vcruntime140.dll) into a crate's programs, so they start on a Windows that
// never installed it (a clean PC has only the Universal C runtime, which is part of Windows and stays a DLL). The
// installer doesn't carry the runtime: without this, each helper exits 0xC0000135 on such a PC. The same "hybrid"
// setup Tauri uses for evani-shell.exe (tauri-build's static_vcruntime.rs, from github.com/ChrisDenton/static_vcruntime),
// applied with link-arg-bins so it reaches only this crate's programs, never its tests or the crates that depend on it.
// Evani.Link's programs get the same through +crt-static (rust-shell/scripts/linkBuild.mjs); package.mjs checks every
// shipped program (rust-shell/scripts/peImports.mjs). Included by procown, guard and strip's build.rs.
#[allow(dead_code)]
fn static_vcruntime() {
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if os != "windows" || env != "msvc" {
        return;
    }
    // Rust names msvcrt.lib itself (it brings vcruntime140.dll): an all-but-empty library of that name in a folder
    // the linker searches first stands in for it.
    let machine: &[u8] = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("x86_64") => &[0x64, 0x86],
        Ok("x86") => &[0x4C, 0x01],
        _ => return,
    };
    let bytes: &[u8] = &[
        1, 0, 94, 3, 96, 98, 60, 0, 0, 0, 1, 0, 0, 0, 0, 0, 132, 1, 46, 100, 114, 101, 99, 116, 118, 101, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 60, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        10, 16, 0, 46, 100, 114, 101, 99, 116, 118, 101, 0, 0, 0, 0, 1, 0, 0, 0, 3, 0, 4, 0, 0, 0,
    ];
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR")).join("static-vcruntime");
    std::fs::create_dir_all(&out).expect("static-vcruntime folder");
    std::fs::write(out.join("msvcrt.lib"), [machine, bytes].concat()).expect("static-vcruntime msvcrt.lib");
    println!("cargo:rustc-link-arg-bins=/LIBPATH:{}", out.display());
    // Leave out the libraries that would bring the runtime DLL back, then name the ones we want: the C++ runtime
    // and startup code built in (libvcruntime, libcmt), the Universal C runtime from Windows (ucrt).
    for lib in ["libvcruntimed.lib", "vcruntime.lib", "vcruntimed.lib", "libcmtd.lib", "msvcrt.lib", "msvcrtd.lib", "libucrt.lib", "libucrtd.lib"] {
        println!("cargo:rustc-link-arg-bins=/NODEFAULTLIB:{lib}");
    }
    for lib in ["libcmt.lib", "libvcruntime.lib", "ucrt.lib"] {
        println!("cargo:rustc-link-arg-bins=/DEFAULTLIB:{lib}");
    }
}
