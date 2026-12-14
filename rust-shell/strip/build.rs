// The Visual C++ runtime linked in, so the strip starts on a PC that never installed it (procown/static-vcruntime.rs).
include!("../procown/static-vcruntime.rs");

fn main() {
    println!("cargo:rerun-if-changed=../procown/static-vcruntime.rs");
    static_vcruntime();
}
