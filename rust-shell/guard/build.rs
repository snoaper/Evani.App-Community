// The emergency window uses the system's modern buttons (Common Controls 6):
// the program's embedded manifest asks for them. Windows (MSVC) only.
include!("../procown/exe-details.rs");
include!("../procown/static-vcruntime.rs");

fn main() {
    println!("cargo:rerun-if-changed=../procown/exe-details.rs");
    println!("cargo:rerun-if-changed=../procown/static-vcruntime.rs");
    static_vcruntime();
    exe_details("evani-guard", "Evani.App safety net", "Evani.App");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if os == "windows" && env == "msvc" {
        println!("cargo:rustc-link-arg-bins=/MANIFEST:EMBED");
        let controls = ["type='win32'", "name='Microsoft.Windows.Common-Controls'", "version='6.0.0.0'", "processorArchitecture='*'", concat!("public", "KeyToken='6595b64144ccf1df'"), "language='*'"];
        println!("cargo:rustc-link-arg-bins=/MANIFESTDEPENDENCY:{}", controls.join(" "));
    }
}
