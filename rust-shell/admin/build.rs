// The names Windows shows for the admin helper's two programs: Task Manager, file properties, and Windows' own admin
// prompt. The session's is "Evani.App admin helper"; the one for a single risky command (M1) has a name of its own,
// so its prompt never looks like the routine one. The embedded manifest says asInvoker: the broker half runs as the
// user, and only the one ShellExecuteExW "runas" asks Windows to elevate (never Windows' installer guess).
// /DEPENDENTLOADFLAG:0x800 (LOAD_LIBRARY_SEARCH_SYSTEM32): the DLLs either program imports are resolved from System32
// only, never from the folder it runs from (M3; win/harden.rs does the same for DLLs loaded later). Windows (MSVC) only.
// static_vcruntime() (procown/static-vcruntime.rs) links the Visual C++ runtime in, as for the other helpers; peImports checks it.
include!("../procown/exe-details.rs");
include!("../procown/static-vcruntime.rs");

fn main() {
    println!("cargo:rerun-if-changed=../procown/exe-details.rs");
    println!("cargo:rerun-if-changed=../procown/static-vcruntime.rs");
    println!("cargo:rerun-if-changed=../../src/shared/adminDenyList.json");
    // Both programs link the Visual C++ runtime in, like every other shipped helper (a clean PC has no vcruntime140.dll).
    static_vcruntime();
    exe_details("evani-admin", "Evani.App admin helper", "Evani.App");
    exe_details("evani-admin-risky-command", "Evani.App: ONE risky admin command (check it in Show more details)", "Evani.App");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if os == "windows" && env == "msvc" {
        println!("cargo:rustc-link-arg-bins=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-bins=/MANIFESTUAC:level='asInvoker' uiAccess='false'");
        println!("cargo:rustc-link-arg-bins=/DEPENDENTLOADFLAG:0x800");
    }
}
