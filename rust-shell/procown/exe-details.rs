// The name and icon Windows shows for one of Evani's own helper programs (Task Manager, file
// properties). Shared by the build scripts of procown and evani-guard with include!.
// Why every program needs it: docs/task-manager-names.md. Windows builds only: elsewhere nothing happens.

fn exe_details(bin: &str, description: &str, product: &str) {
    if std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default() != "windows" {
        return;
    }
    let dir = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let icon = dir.join("..").join("shell").join("icons").join("icon.ico");
    println!("cargo:rerun-if-changed={}", icon.display());
    let version = std::env::var("CARGO_PKG_VERSION").unwrap_or_default();
    let mut numbers: Vec<String> = version.split('.').map(|n| n.chars().take_while(char::is_ascii_digit).collect::<String>()).filter(|n| !n.is_empty()).collect();
    numbers.resize(4, "0".to_string());
    let numbers = numbers.join(",");
    let icon = icon.display().to_string().replace('\\', "/");
    let rc = format!(
        r#"#include <winver.h>
1 ICON "{icon}"
VS_VERSION_INFO VERSIONINFO
FILEVERSION {numbers}
PRODUCTVERSION {numbers}
FILETYPE VFT_APP
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "CompanyName", "Snoaper"
      VALUE "FileDescription", "{description}"
      VALUE "FileVersion", "{version}"
      VALUE "InternalName", "{bin}"
      VALUE "LegalCopyright", "Copyright (c) 2026 @Snoaper"
      VALUE "OriginalFilename", "{bin}.exe"
      VALUE "ProductName", "{product}"
      VALUE "ProductVersion", "{version}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0409, 1200
  END
END
"#
    );
    let file = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join(format!("{bin}.rc"));
    std::fs::write(&file, rc).expect("couldn't write the program's details");
    embed_resource::compile_for(&file, [bin], embed_resource::NONE).manifest_optional().expect("couldn't compile the program's details");
}
