// The renderer's files, served from disk over the shell's own protocol:
// evani://localhost/... on macOS and Linux, http://evani.localhost/... on
// Windows (WebView2 needs an http(s) origin for custom schemes). Tauri treats
// a protocol the app registers as local, so the main page may use IPC; web
// pages never can (they aren't on it).
//
// Files only from the renderer folder: no "..", nothing outside it. The page's
// own Content-Security-Policy is served as it is.

use std::borrow::Cow;
use std::path::{Component, Path, PathBuf};

use tauri::http::{Request, Response, StatusCode};

pub const SCHEME: &str = "evani";

/// The address of a renderer file (with an optional query).
pub fn url_of(file: &str, query: &str) -> tauri::Url {
    let base = if cfg!(any(windows, target_os = "android")) { format!("http://{SCHEME}.localhost/") } else { format!("{SCHEME}://localhost/") };
    let mut u = tauri::Url::parse(&base).unwrap().join(file.trim_start_matches('/')).unwrap();
    if !query.is_empty() {
        u.set_query(Some(query));
    }
    u
}

/// Whether an address is on the shell's own protocol (the main page's origin).
pub fn is_own(url: &tauri::Url) -> bool {
    if cfg!(any(windows, target_os = "android")) {
        matches!(url.scheme(), "http" | "https") && url.host_str() == Some(&format!("{SCHEME}.localhost"))
    } else {
        url.scheme() == SCHEME
    }
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn status(code: StatusCode, text: &'static str) -> Response<Cow<'static, [u8]>> {
    Response::builder().status(code).header("content-type", "text/plain").body(Cow::Borrowed(text.as_bytes())).unwrap()
}

pub fn serve(root: &Path, request: &Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let raw = request.uri().path();
    let decoded = percent_decode(raw);
    let rel = decoded.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    let mut file = PathBuf::from(root);
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(part) => file.push(part),
            Component::CurDir => {}
            _ => return status(StatusCode::FORBIDDEN, "not allowed"),
        }
    }
    match std::fs::read(&file) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("content-type", content_type(&file))
            .header("cache-control", "no-cache")
            .body(Cow::Owned(bytes))
            .unwrap(),
        Err(_) => status(StatusCode::NOT_FOUND, "not found"),
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b.get(i + 1).copied()), hex(b.get(i + 2).copied())) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(c: Option<u8>) -> Option<u8> {
    match c? {
        c @ b'0'..=b'9' => Some(c - b'0'),
        c @ b'a'..=b'f' => Some(c - b'a' + 10),
        c @ b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_and_origin() {
        let u = url_of("index.html", "tours=off");
        assert!(is_own(&u));
        assert!(u.as_str().ends_with("/index.html?tours=off"));
        assert!(!is_own(&tauri::Url::parse("https://example.com/").unwrap()));
        assert!(!is_own(&tauri::Url::parse("http://evani.localhost.example.com/").unwrap()));
    }

    #[test]
    fn serves_only_inside_the_folder() {
        let dir = std::env::temp_dir().join(format!("evani-assets-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("index.html"), "<p>hi</p>").unwrap();
        std::fs::write(dir.join("assets").join("a b.js"), "1").unwrap();
        let get = |p: &str| serve(&dir, &Request::builder().uri(format!("http://evani.localhost{p}")).body(Vec::new()).unwrap());
        assert_eq!(get("/").status(), StatusCode::OK);
        assert_eq!(get("/index.html").headers()["content-type"], "text/html; charset=utf-8");
        assert_eq!(get("/assets/a%20b.js").status(), StatusCode::OK);
        assert_eq!(get("/../Cargo.toml").status(), StatusCode::FORBIDDEN);
        assert_eq!(get("/%2e%2e/x").status(), StatusCode::FORBIDDEN);
        assert_eq!(get("/missing.js").status(), StatusCode::NOT_FOUND);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
