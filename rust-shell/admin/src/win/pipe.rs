// The session's one pipe. The un-elevated broker makes it first (one instance, never a second), with a random
// name holding the 256-bit session secret and a security descriptor that lets in only the owner's own account,
// labelled Medium with no write-up or read-up (so Low processes, like Evani.Link's jobs and sandboxed browsers,
// can't open it), denies the network logon SID and rejects remote clients. The elevated helper dials out to
// it at identification level only, so the broker can never act as the helper (the Docker Desktop lesson,
// CVE-2020-11492); each side then checks the process at the other end (gsudo's NamedPipeServer.cs and
// Microsoft sudo's rpc_bindings_server.rs check_client, ideas only).
//
// Overlapped I/O throughout: one thread can read while another writes, and every wait can also end when a
// process ends or the time is up.

use std::io;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{GetLastError, HANDLE};
use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, ReadFile, WriteFile};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, GetNamedPipeServerProcessId, WaitNamedPipeW};
use windows_sys::Win32::System::Threading::CreateEventW;

use super::process::{wait_any, Waited};
use super::{check, wide, Handle, Local};

const PIPE_ACCESS_DUPLEX: u32 = 0x3;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x8; // byte type, byte read mode, blocking: all 0
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const OPEN_EXISTING: u32 = 3;
const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
const SECURITY_IDENTIFICATION: u32 = 1 << 16;

const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_BROKEN_PIPE: u32 = 109;
const ERROR_PIPE_BUSY: u32 = 231;
const ERROR_NO_DATA: u32 = 232;
const ERROR_PIPE_NOT_CONNECTED: u32 = 233;
const ERROR_PIPE_CONNECTED: u32 = 535;
const ERROR_IO_PENDING: u32 = 997;

/// The pipe's security descriptor, for the owner's own account (SID string): Medium, no write-up or read-up, the
/// network logon SID (NU) denied, nobody else let in.
pub fn pipe_sddl(user_sid: &str) -> String {
    format!("O:{user_sid}G:{user_sid}D:P(D;;GA;;;NU)(A;;GRGW;;;{user_sid})S:(ML;;NWNR;;;ME)")
}

/// A security descriptor made from SDDL, freed on drop.
pub struct Descriptor(Local);
impl Descriptor {
    pub fn from_sddl(sddl: &str) -> io::Result<Descriptor> {
        let mut sd: *mut core::ffi::c_void = null_mut();
        check(unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl).as_ptr(), 1, &mut sd, null_mut()) })?;
        Ok(Descriptor(Local(sd)))
    }
    pub fn ptr(&self) -> *mut core::ffi::c_void {
        (self.0).0
    }
    pub fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES { nLength: size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: self.ptr(), bInheritHandle: 0 }
    }
}

struct Event(Handle);
impl Event {
    fn new() -> io::Result<Event> {
        Ok(Event(Handle::new(unsafe { CreateEventW(null(), 1, 0, null()) }).ok_or_else(io::Error::last_os_error)?))
    }
}

pub enum Outcome {
    Done(usize), // bytes moved (a connect: 0)
    Eof,         // the other end closed
    Timeout,
    Signalled(usize), // one of `also` (its index there) was signalled first
}

pub struct Pipe {
    h: Handle,
}

impl Pipe {
    /// The broker's end: the first and only instance of this name.
    pub fn create_server(name: &str, user_sid: &str) -> io::Result<Pipe> {
        let sd = Descriptor::from_sddl(&pipe_sddl(user_sid))?;
        let sa = sd.attributes();
        let h = unsafe {
            CreateNamedPipeW(
                wide(name).as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                PIPE_REJECT_REMOTE_CLIENTS,
                1,
                64 * 1024,
                64 * 1024,
                0,
                &sa,
            )
        };
        Ok(Pipe { h: Handle::new(h).ok_or_else(io::Error::last_os_error)? })
    }

    /// The helper's end: dials out, at identification level only (the broker can read who it is, never act as it).
    pub fn open_client(name: &str, ms: u32) -> io::Result<Pipe> {
        let w = wide(name);
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms as u64);
        loop {
            let h = unsafe { CreateFileW(w.as_ptr(), GENERIC_READ | GENERIC_WRITE, 0, null(), OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, null_mut()) };
            if let Some(h) = Handle::new(h) {
                return Ok(Pipe { h });
            }
            let e = unsafe { GetLastError() };
            if std::time::Instant::now() >= deadline || (e != ERROR_PIPE_BUSY && e != ERROR_FILE_NOT_FOUND) {
                return Err(io::Error::from_raw_os_error(e as i32));
            }
            if e == ERROR_PIPE_BUSY {
                unsafe { WaitNamedPipeW(w.as_ptr(), 500) };
            } else {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
    }

    pub fn raw(&self) -> HANDLE {
        self.h.raw()
    }

    /// The broker waits for one client, or until one of `also` ends, or the time is up.
    pub fn connect(&self, also: &[HANDLE], ms: u32) -> io::Result<Outcome> {
        let ev = Event::new()?;
        let mut ov: OVERLAPPED = unsafe { zeroed() };
        ov.hEvent = ev.0.raw();
        if unsafe { ConnectNamedPipe(self.raw(), &mut ov) } != 0 {
            return Ok(Outcome::Done(0));
        }
        match unsafe { GetLastError() } {
            ERROR_PIPE_CONNECTED => Ok(Outcome::Done(0)),
            ERROR_IO_PENDING => self.finish(&mut ov, also, ms),
            e => Err(io::Error::from_raw_os_error(e as i32)),
        }
    }

    pub fn client_pid(&self) -> io::Result<u32> {
        let mut pid = 0u32;
        check(unsafe { GetNamedPipeClientProcessId(self.raw(), &mut pid) })?;
        Ok(pid)
    }

    pub fn server_pid(&self) -> io::Result<u32> {
        let mut pid = 0u32;
        check(unsafe { GetNamedPipeServerProcessId(self.raw(), &mut pid) })?;
        Ok(pid)
    }

    pub fn write_all(&self, mut data: &[u8]) -> io::Result<()> {
        while !data.is_empty() {
            let ev = Event::new()?;
            let mut ov: OVERLAPPED = unsafe { zeroed() };
            ov.hEvent = ev.0.raw();
            let chunk = data.len().min(64 * 1024);
            let ok = unsafe { WriteFile(self.raw(), data.as_ptr(), chunk as u32, null_mut(), &mut ov) };
            let n = if ok != 0 {
                self.result(&mut ov, false)?
            } else {
                match unsafe { GetLastError() } {
                    ERROR_IO_PENDING => match self.finish(&mut ov, &[], u32::MAX)? {
                        Outcome::Done(n) => n,
                        _ => return Err(io::Error::from(io::ErrorKind::BrokenPipe)),
                    },
                    ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED => return Err(io::Error::from(io::ErrorKind::BrokenPipe)),
                    e => return Err(io::Error::from_raw_os_error(e as i32)),
                }
            };
            data = &data[n..];
        }
        Ok(())
    }

    /// Reads what has come, waiting until something comes, the other end closes, one of `also` ends, or the time is up.
    pub fn read(&self, buf: &mut [u8], also: &[HANDLE], ms: u32) -> io::Result<Outcome> {
        let ev = Event::new()?;
        let mut ov: OVERLAPPED = unsafe { zeroed() };
        ov.hEvent = ev.0.raw();
        if unsafe { ReadFile(self.raw(), buf.as_mut_ptr(), buf.len() as u32, null_mut(), &mut ov) } != 0 {
            return Ok(match self.result(&mut ov, false) {
                Ok(0) => Outcome::Done(0),
                Ok(n) => Outcome::Done(n),
                Err(e) if is_closed(&e) => Outcome::Eof,
                Err(e) => return Err(e),
            });
        }
        match unsafe { GetLastError() } {
            ERROR_IO_PENDING => self.finish(&mut ov, also, ms),
            ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED => Ok(Outcome::Eof),
            e => Err(io::Error::from_raw_os_error(e as i32)),
        }
    }

    fn result(&self, ov: &mut OVERLAPPED, wait: bool) -> io::Result<usize> {
        let mut n = 0u32;
        check(unsafe { GetOverlappedResult(self.raw(), ov, &mut n, wait as i32) })?;
        Ok(n as usize)
    }

    // A pending operation: wait for it (or for `also`, or the time), and never return while it is still pending.
    fn finish(&self, ov: &mut OVERLAPPED, also: &[HANDLE], ms: u32) -> io::Result<Outcome> {
        let mut handles = vec![ov.hEvent];
        handles.extend_from_slice(also);
        let early = match wait_any(&handles, ms)? {
            Waited::Signalled(0) => None,
            Waited::Signalled(i) => Some(Outcome::Signalled(i - 1)),
            Waited::Timeout => Some(Outcome::Timeout),
        };
        if early.is_some() {
            unsafe { CancelIoEx(self.raw(), ov) };
        }
        // Wait for it to settle (done, or cancelled): its buffer and OVERLAPPED must outlive it.
        match self.result(ov, true) {
            Ok(n) if early.is_none() || n > 0 => Ok(Outcome::Done(n)),
            Ok(_) => Ok(early.unwrap_or(Outcome::Timeout)),
            Err(e) if is_closed(&e) => Ok(Outcome::Eof),
            Err(_) if early.is_some() => Ok(early.unwrap()),
            Err(e) => Err(e),
        }
    }
}

fn is_closed(e: &io::Error) -> bool {
    matches!(e.raw_os_error().map(|c| c as u32), Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED))
}

pub enum Line {
    Text(String),
    Eof,
    Timeout,
    Signalled(usize),
    TooLong,
}

/// Lines from a pipe, one JSON object each.
pub struct LineReader {
    buf: Vec<u8>,
    max: usize,
}

impl LineReader {
    pub fn new(max: usize) -> LineReader {
        LineReader { buf: Vec::new(), max }
    }

    pub fn next(&mut self, pipe: &Pipe, also: &[HANDLE], ms: u32) -> io::Result<Line> {
        let start = std::time::Instant::now();
        loop {
            if let Some(i) = self.buf.iter().position(|b| *b == b'\n') {
                let rest = self.buf.split_off(i + 1);
                let line = std::mem::replace(&mut self.buf, rest);
                return Ok(Line::Text(String::from_utf8_lossy(&line[..i]).trim_end_matches('\r').to_string()));
            }
            if self.buf.len() > self.max {
                return Ok(Line::TooLong);
            }
            let left = if ms == u32::MAX { u32::MAX } else { ms.saturating_sub(start.elapsed().as_millis() as u32) };
            let mut chunk = vec![0u8; 64 * 1024];
            match pipe.read(&mut chunk, also, left)? {
                Outcome::Done(n) => self.buf.extend_from_slice(&chunk[..n]),
                Outcome::Eof => return Ok(Line::Eof),
                Outcome::Timeout => return Ok(Line::Timeout),
                Outcome::Signalled(i) => return Ok(Line::Signalled(i)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sddl_lets_in_only_the_owner() {
        let s = pipe_sddl("S-1-5-21-1-2-3-1001");
        assert!(s.contains("D:P(D;;GA;;;NU)(A;;GRGW;;;S-1-5-21-1-2-3-1001)"), "{s}");
        assert!(s.ends_with("S:(ML;;NWNR;;;ME)"), "{s}");
        assert!(!s.contains(";;;WD)") && !s.contains(";;;AU)") && !s.contains(";;;BU)"), "{s}");
        assert!(Descriptor::from_sddl(&s).is_ok());
    }

    // A real pipe, as the broker makes it: each end learns the other's process from Windows itself (not from what it
    // says), a hello with the wrong secret is refused, the name can't be taken by a second server (no squatting), and a
    // process that isn't this program is told apart from it.
    #[test]
    fn a_live_pipe_knows_its_peers_and_refuses_a_wrong_hello() {
        use crate::proto::{check_hello, line, pipe_name, Hello, MAX_LINE};
        let me = std::process::id();
        let user = crate::win::token::user_sid().unwrap();
        let secret = "ab".repeat(32);
        let name = pipe_name(me, &format!("{}{}", &secret[..60], "0001"));
        let server = Pipe::create_server(&name, &user).unwrap();
        assert!(Pipe::create_server(&name, &user).is_err(), "a second server on the same name must fail");
        let n2 = name.clone();
        let client = std::thread::spawn(move || {
            let c = Pipe::open_client(&n2, 5_000).unwrap();
            let server_pid = c.server_pid().unwrap();
            c.write_all(line(&Hello { hello: 1, secret: "cd".repeat(32), pid: std::process::id() }).as_bytes()).unwrap();
            c.write_all(b"{\"hello\":1,\"pid\":1}\n").unwrap();
            std::thread::sleep(std::time::Duration::from_millis(300));
            server_pid
        });
        assert!(matches!(server.connect(&[], 5_000).unwrap(), Outcome::Done(_)));
        assert_eq!(server.client_pid().unwrap(), me);
        let mut r = LineReader::new(MAX_LINE);
        let Line::Text(first) = r.next(&server, &[], 5_000).unwrap() else { panic!("no hello") };
        assert_eq!(check_hello(&first, &secret, me), Err("wrong secret"));
        let Line::Text(second) = r.next(&server, &[], 5_000).unwrap() else { panic!("no second line") };
        assert_eq!(check_hello(&second, &secret, me), Err("no hello"));
        assert_eq!(client.join().unwrap(), me);
        // Another program isn't this one: the broker's and the helper's "same program" check.
        let exe = std::env::current_exe().unwrap();
        assert!(crate::win::process::same_file(&exe, &exe));
        assert!(!crate::win::process::same_file(&exe, &crate::win::run::powershell()));
        // Nothing to wait on is a pause, never Windows' refusal.
        assert!(matches!(crate::win::process::wait_any(&[], 10), Ok(crate::win::process::Waited::Timeout)));
    }
}
