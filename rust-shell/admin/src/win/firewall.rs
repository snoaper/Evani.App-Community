// The one-time set-up's firewall rules (SAFE-33): for each program jobs use (Node, Python: the list comes from
// Evani.App, each checked here), one inbound allow rule by its exact path, on private networks only and only
// from the local subnet, in the group "Evani.App jobs" so they can be found and removed together. Never a port
// rule, never "any program", never a block rule (a block would override the owner's own rules).
// A rule for a program in a folder the owner's account can write (a per-user Node or Python) lets whatever program
// sits at that path accept connections from the local network on private networks: the owner's chosen trade-off,
// said in the set-up's words (N6).

use std::path::Path;

use crate::proto::{Program, MAX_PROGRAMS};

pub const GROUP: &str = "Evani.App jobs";

/// A program the set-up will take: an absolute path to an existing .exe, not in a temporary folder, with no quote.
pub fn program_ok(p: &Program) -> Result<(), String> {
    let path = Path::new(&p.path);
    let lower = p.path.to_lowercase();
    if p.path.contains(['"', '\'', '\n', '\r', '`', '$']) || p.name.contains(['"', '\'', '\n', '\r', '`', '$']) {
        return Err("odd characters".into());
    }
    if !path.is_absolute() || !lower.ends_with(".exe") {
        return Err("not a full path to a program".into());
    }
    if lower.contains(r"\temp\") || lower.contains(r"\tmp\") || lower.contains(r"\appdata\local\temp") {
        return Err("in a temporary folder".into());
    }
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && !m.file_type().is_symlink() => Ok(()),
        _ => Err("not found".into()),
    }
}

fn q(s: &str) -> String {
    super::run::ps_quote(s)
}

/// How every fixed script starts (M3): the module path set to the system's own folders, then the firewall cmdlets'
/// module imported from System32 by its full path (never one a job left in the owner's module folder).
pub fn preamble() -> String {
    let netsec = super::run::system_dir().join(r"WindowsPowerShell\v1.0\Modules\NetSecurity\NetSecurity.psd1");
    format!("{}\nImport-Module -Name {} -ErrorAction Stop\n", super::run::module_path_line(), q(&netsec.display().to_string()))
}

/// The PowerShell the helper runs for the set-up: the group's old rules removed, one new rule per program.
pub fn setup_script(programs: &[Program]) -> Result<String, String> {
    if programs.is_empty() || programs.len() > MAX_PROGRAMS {
        return Err(format!("between 1 and {MAX_PROGRAMS} programs"));
    }
    let mut s = format!("{}$g={};Get-NetFirewallRule -Group $g -ErrorAction SilentlyContinue | Remove-NetFirewallRule\n", preamble(), q(GROUP));
    for p in programs {
        program_ok(p).map_err(|e| format!("{}: {e}", p.path))?;
        s.push_str(&format!(
            "New-NetFirewallRule -DisplayName {} -Group $g -Direction Inbound -Action Allow -Program {} -Profile Private -RemoteAddress LocalSubnet | Out-Null\n",
            q(&format!("{GROUP}: {}", p.name)),
            q(&p.path)
        ));
    }
    s.push_str("Write-Output \"rules: $((Get-NetFirewallRule -Group $g).Count)\"");
    Ok(s)
}

pub fn remove_script() -> String {
    format!("{}Get-NetFirewallRule -Group {} -ErrorAction SilentlyContinue | Remove-NetFirewallRule", preamble(), q(GROUP))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn narrow_rules_only() {
        let ps = crate::win::run::powershell();
        let s = setup_script(&[Program { path: ps.to_string_lossy().into(), name: "powershell.exe".into() }]).unwrap();
        assert!(s.contains("-Profile Private -RemoteAddress LocalSubnet"), "{s}");
        assert!(s.contains("-Program 'C:\\"), "{s}");
        assert!(!s.contains("-LocalPort") && !s.contains("-Action Block"), "{s}");
        assert!(setup_script(&[]).is_err());
        assert!(program_ok(&Program { path: r"C:\Users\x\AppData\Local\Temp\a.exe".into(), name: "a".into() }).is_err());
        assert!(program_ok(&Program { path: "node.exe".into(), name: "node".into() }).is_err());
        assert!(program_ok(&Program { path: format!("{}'", ps.display()), name: "x".into() }).is_err());
    }

    // M3: the fixed scripts start by setting the module path to the system's folders, then import NetSecurity from
    // System32 by its full path, before any firewall cmdlet.
    #[test]
    fn fixed_scripts_load_modules_from_system_folders_only() {
        let ps = crate::win::run::powershell();
        let s = setup_script(&[Program { path: ps.to_string_lossy().into(), name: "powershell.exe".into() }]).unwrap();
        for script in [s, remove_script()] {
            let mut lines = script.lines();
            assert_eq!(lines.next().unwrap(), crate::win::run::module_path_line());
            let import = lines.next().unwrap();
            assert!(import.starts_with("Import-Module -Name '") && import.to_lowercase().contains(r"\system32\windowspowershell\v1.0\modules\netsecurity\netsecurity.psd1'"), "{import}");
            assert!(script.find("Get-NetFirewallRule").unwrap() > script.find("Import-Module").unwrap());
        }
        assert!(crate::win::run::system_dir().join(r"WindowsPowerShell\v1.0\Modules\NetSecurity\NetSecurity.psd1").is_file());
    }
}
