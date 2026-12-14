// What Task Manager calls Evani's helper programs (docs/task-manager-names.md).
include!("exe-details.rs");
include!("static-vcruntime.rs");

fn main() {
    println!("cargo:rerun-if-changed=exe-details.rs");
    println!("cargo:rerun-if-changed=static-vcruntime.rs");
    static_vcruntime();
    exe_details("evani-inference", "Evani Inference", "Evani Inference");
    exe_details("evani-launch", "Evani.App process starter", "Evani.App");
    exe_details("evani-owner", "Evani.App process owner", "Evani.App");
    exe_details("evani-ptree", "Evani.App process list", "Evani.App");
}
