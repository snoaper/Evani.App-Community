// Can it work on this PC? Read-only: Windows' admin-prompt settings (HKLM Policies\System), this process's own
// token, and this program's signature. Printed as one JSON line for Evani.App (src/shared/adminPrompts.ts
// parseProbe, availabilityOf).

use std::mem::size_of;
use std::ptr::null_mut;

use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD};

use super::{token, trust, wide};

const POLICIES: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System";

pub fn dword(value: &str) -> Option<u32> {
    let mut data = 0u32;
    let mut size = size_of::<u32>() as u32;
    let r = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, wide(POLICIES).as_ptr(), wide(value).as_ptr(), RRF_RT_REG_DWORD, null_mut(), (&mut data as *mut u32).cast(), &mut size) };
    (r == 0).then_some(data)
}

pub fn probe() -> serde_json::Value {
    let elevation = match token::elevation_type() {
        Ok(token::Elevation::Limited) => "limited",
        Ok(token::Elevation::Full) => "full",
        Ok(token::Elevation::Default) => "default",
        Err(_) => "unknown",
    };
    let signed = std::env::current_exe().map(|p| trust::signature(&p).word()).unwrap_or("unsigned");
    serde_json::json!({
        "elevation": elevation,
        "adminGroup": token::in_administrators().unwrap_or(false),
        "lua": dword("EnableLUA"),
        "adminApprovalType": dword("TypeOfAdminApprovalMode"),
        "consentBehavior": dword("ConsentPromptBehaviorAdmin"),
        "signed": signed,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_this_pc() {
        let p = super::probe();
        assert!(p["elevation"].is_string(), "{p}");
        assert!(p["lua"].is_u64() || p["lua"].is_null(), "{p}");
    }
}
