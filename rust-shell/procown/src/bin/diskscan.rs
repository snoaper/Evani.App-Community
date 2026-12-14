//! Disk clean-up's fast scanner on its own: the same as `evani-shell.exe --disk-scan`
//! (src/diskscan.rs), for tests and timings. One job on stdin, JSON lines on stdout.

fn main() {
    procown::diskscan::run_if_asked();
    std::process::exit(procown::diskscan::run_stdio());
}
