fn main() {
    // The Community checkout has no installer popup assets. Use the existing
    // no-card path there. A tree with the popup directory still checks every
    // embedded file at compile time, including on an incomplete release build.
    println!("cargo:rustc-check-cfg=cfg(update_card_assets)");
    println!("cargo:rerun-if-changed=../../scripts");
    if std::path::Path::new("../../scripts/update-popup").is_dir() {
        println!("cargo:rustc-cfg=update_card_assets");
    }
    // The pinned Node's file name is per target (config.rs, Tauri's externalBin naming).
    println!("cargo:rustc-env=EVANI_TARGET_TRIPLE={}", std::env::var("TARGET").unwrap_or_default());
    println!("cargo:rerun-if-changed=../node-pin.json");
    // A side-by-side copy's own data folder and taskbar id (config.rs, package.mjs).
    println!("cargo:rerun-if-env-changed=EVANI_SHELL_DATA_FOLDER");
    println!("cargo:rerun-if-env-changed=EVANI_SHELL_AUMID");
    // A test build's throwaway tab bundle key (tab_sign.rs, package.mjs --test); a release is built without it.
    println!("cargo:rerun-if-env-changed=EVANI_TAB_TEST_PUBKEY");
    println!("cargo:rerun-if-changed=windows-app-manifest.xml");
    // What Task Manager calls the app (docs/task-manager-names.md). Tauri writes the product name into the
    // program's details; this changes it for this build step alone (TAURI_CONFIG here doesn't reach the app's
    // own compile, so its window titles and folders keep "Evani.App"), on top of what the bundler's --config passes.
    let mut config = std::env::var("TAURI_CONFIG").ok().and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok()).filter(|c| c.is_object()).unwrap_or_else(|| serde_json::json!({}));
    config["productName"] = serde_json::json!("Evani UI");
    std::env::set_var("TAURI_CONFIG", config.to_string());
    let windows = tauri_build::WindowsAttributes::new().app_manifest(include_str!("windows-app-manifest.xml"));
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows)).expect("the Tauri build step failed")
}
