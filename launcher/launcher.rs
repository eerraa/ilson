// Starts a program inside a Windows job object that is closed when this process ends.
// The launcher puts ITSELF into the job before it starts the program, so the program is a member from its
// first instruction. Usage: launcher.exe [options] [--] <program> [args...]
#![allow(non_snake_case, non_camel_case_types, clippy::upper_case_acronyms)]
// Build a second entry point for Explorer. A console subsystem image can flash before main runs.
#![cfg_attr(logon, windows_subsystem = "windows")]
use std::ffi::{c_void, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{exit, Command};

type HANDLE = *mut c_void;

#[repr(C)]
struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    PerProcessUserTimeLimit: i64,
    PerJobUserTimeLimit: i64,
    LimitFlags: u32,
    MinimumWorkingSetSize: usize,
    MaximumWorkingSetSize: usize,
    ActiveProcessLimit: u32,
    Affinity: usize,
    PriorityClass: u32,
    SchedulingClass: u32,
}

#[repr(C)]
struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
    IoInfo: [u64; 6],
    ProcessMemoryLimit: usize,
    JobMemoryLimit: usize,
    PeakProcessMemoryUsed: usize,
    PeakJobMemoryUsed: usize,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> HANDLE;
    fn OpenJobObjectW(access: u32, inherit: i32, name: *const u16) -> HANDLE;
    fn TerminateJobObject(job: HANDLE, code: u32) -> i32;
    fn QueryInformationJobObject(job: HANDLE, class: i32, info: *mut c_void, length: u32, used: *mut u32) -> i32;
    fn SetInformationJobObject(job: HANDLE, class: i32, info: *const c_void, length: u32) -> i32;
    fn AssignProcessToJobObject(job: HANDLE, process: HANDLE) -> i32;
    fn GetCurrentProcess() -> HANDLE;
    fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    fn GetFileAttributesW(path: *const u16) -> u32;
    fn SetFileAttributesW(path: *const u16, attributes: u32) -> i32;
    fn WaitForSingleObject(handle: HANDLE, milliseconds: u32) -> u32;
    fn GetLastError() -> u32;
}

#[link(name = "advapi32")]
extern "system" {
    fn GetFileSecurityW(path: *const u16, what: u32, descriptor: *mut c_void, length: u32, needed: *mut u32) -> i32;
    fn SetFileSecurityW(path: *const u16, what: u32, descriptor: *const c_void) -> i32;
}

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x800;
const LAUNCHER_FAILED: i32 = 125;

fn fail(step: &str) -> ! {
    let code = unsafe { GetLastError() };
    eprintln!("launcher: {step} failed, Windows error {code}");
    exit(LAUNCHER_FAILED);
}

fn start_failed() -> ! {
    eprintln!("launcher: cannot start program");
    exit(126);
}

fn invalid() -> ! {
    eprintln!("launcher: invalid arguments");
    exit(LAUNCHER_FAILED);
}

fn move_new(from: OsString, to: OsString) -> ! {
    let wide = |s: OsString| s.encode_wide().chain([0]).collect::<Vec<_>>();
    let (from, to) = (wide(from), wide(to));
    unsafe {
        if MoveFileExW(from.as_ptr(), to.as_ptr(), 0) != 0 {
            exit(0);
        }
        match GetLastError() {
            80 | 183 => exit(17), // ERROR_FILE_EXISTS or ERROR_ALREADY_EXISTS
            _ => exit(LAUNCHER_FAILED),
        }
    }
}

// launcher.exe --copy-access <from> <to>: who may open the file, and whether it is hidden, for a file that is to take its place.
fn copy_access(from: OsString, to: OsString) -> ! {
    let wide = |s: OsString| s.encode_wide().chain([0]).collect::<Vec<_>>();
    let (from, to) = (wide(from), wide(to));
    // A file system without permissions or without this call has nothing to lose.
    let refused = || !matches!(unsafe { GetLastError() }, 1 | 50 | 87 | 120);
    unsafe {
        let mut needed = 0;
        GetFileSecurityW(from.as_ptr(), 4, std::ptr::null_mut(), 0, &mut needed); // DACL_SECURITY_INFORMATION
        let mut descriptor = vec![0u32; (needed as usize).div_ceil(4).max(5)];
        let length = (descriptor.len() * 4) as u32;
        if GetFileSecurityW(from.as_ptr(), 4, descriptor.as_mut_ptr() as *mut c_void, length, &mut needed) == 0 {
            if refused() { exit(LAUNCHER_FAILED) }
        } else {
            // The control word is the upper half of the first field. Windows keeps SE_DACL_AUTO_INHERITED (0x0400), which tells
            // inherited entries from own ones, only when SE_DACL_AUTO_INHERIT_REQ (0x0100) asks for it.
            if descriptor[0] & 0x0400_0000 != 0 { descriptor[0] |= 0x0100_0000 }
            if SetFileSecurityW(to.as_ptr(), 4, descriptor.as_ptr() as *const c_void) == 0 && refused() { exit(LAUNCHER_FAILED) }
        }
        let attributes = GetFileAttributesW(from.as_ptr());
        // HIDDEN, SYSTEM, ARCHIVE and NOT_CONTENT_INDEXED. A file without any of them is NORMAL.
        let kept = attributes & (0x2 | 0x4 | 0x20 | 0x2000);
        if attributes == u32::MAX || SetFileAttributesW(to.as_ptr(), if kept == 0 { 0x80 } else { kept }) == 0 { exit(LAUNCHER_FAILED) }
    }
    exit(0)
}

#[repr(C)]
#[derive(Default)]
struct BasicAccounting {
    times: [i64; 4],
    page_faults: u32,
    total: u32,
    active: u32,
    terminated: u32,
}

fn job_name(value: Option<OsString>) -> Vec<u16> {
    value.filter(|s| !s.is_empty()).unwrap_or_else(|| invalid()).encode_wide().chain([0]).collect()
}

fn end_job(name: Vec<u16>, wait: u32) -> ! {
    use std::time::{Duration, Instant};
    unsafe {
        let job = OpenJobObjectW(0x0004 | 0x0008, 0, name.as_ptr()); // QUERY | TERMINATE
        if job.is_null() {
            if GetLastError() == 2 {
                exit(2);
            }
            fail("OpenJobObjectW");
        }
        if TerminateJobObject(job, 1) == 0 {
            fail("TerminateJobObject");
        }
        let until = Instant::now() + Duration::from_millis(wait.into());
        loop {
            let mut info = BasicAccounting::default();
            if QueryInformationJobObject(job, 1, &mut info as *mut _ as *mut c_void,
                std::mem::size_of_val(&info) as u32, std::ptr::null_mut()) == 0 {
                fail("QueryInformationJobObject");
            }
            if info.active == 0 {
                exit(0);
            }
            if Instant::now() >= until {
                exit(3);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

// logon.exe --apart -- <program> [args...]: starts it outside the job of the supervisor that asks, and ends at once.
// The web manager runs this way. It can shut the server down and start the next one, so neither may end the other.
#[cfg(logon)]
fn apart(mut args: impl Iterator<Item = OsString>) -> ! {
    use std::process::Stdio;
    if args.next().is_none_or(|arg| arg != "--") {
        invalid();
    }
    let program = args.next().unwrap_or_else(|| invalid());
    // CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW
    match Command::new(program).args(args).creation_flags(0x0900_0000)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() {
        Ok(_) => exit(0),
        Err(_) => start_failed(),
    }
}

fn main() {
    let mut args = std::env::args_os().skip(1).peekable();
    #[cfg(logon)]
    if args.next_if_eq("--apart").is_some() {
        apart(args);
    }
    if args.next_if_eq("--move-new").is_some() {
        let (Some(from), Some(to), None) = (args.next(), args.next(), args.next()) else { invalid() };
        move_new(from, to);
    }
    if args.next_if_eq("--copy-access").is_some() {
        let (Some(from), Some(to), None) = (args.next(), args.next(), args.next()) else { invalid() };
        copy_access(from, to);
    }
    if args.next_if_eq("--end-job").is_some() {
        let name = job_name(args.next());
        let wait = if args.next_if_eq("--wait-ms").is_some() {
            args.next().and_then(|s| s.to_str()?.parse().ok()).unwrap_or_else(|| invalid())
        } else { 5000 };
        if args.next().is_some() {
            invalid();
        }
        end_job(name, wait);
    }
    let mut name = None;
    let mut clear = false;
    let mut env = Vec::new();
    let mut timeout = None;
    let mut started = None;
    let program = loop {
        let arg = args.next().unwrap_or_else(|| invalid());
        if arg == "--" {
            break args.next().unwrap_or_else(|| invalid());
        } else if arg == "--job-name" {
            name = Some(job_name(args.next()));
        } else if arg == "--started" {
            started = Some(args.next().unwrap_or_else(|| invalid()));
        } else if arg == "--clear-env" {
            clear = true;
        } else if arg == "--set" {
            let pair = args.next().unwrap_or_else(|| invalid());
            let wide: Vec<_> = pair.encode_wide().collect();
            let at = wide.iter().position(|&c| c == b'=' as u16).filter(|&n| n > 0)
                .unwrap_or_else(|| invalid());
            env.push((OsString::from_wide(&wide[..at]), OsString::from_wide(&wide[at + 1..])));
        } else if arg == "--timeout-ms" {
            timeout = Some(args.next().and_then(|s| s.to_str()?.parse::<u32>().ok())
                .filter(|&ms| ms != u32::MAX).unwrap_or_else(|| invalid()));
        } else {
            break arg;
        }
    };
    unsafe {
        // Null attributes: the handle is not inheritable, so this process holds the only one.
        let ptr = name.as_ref().map_or(std::ptr::null(), |s| s.as_ptr());
        let job = CreateJobObjectW(std::ptr::null_mut(), ptr);
        if job.is_null() || (name.is_some() && GetLastError() == 183) {
            fail("CreateJobObjectW");
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        // Only the supervisor's own job lets a child leave, for --apart. The router and every command run in a launcher.exe
        // job inside it, which does not.
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | if cfg!(logon) { JOB_OBJECT_LIMIT_BREAKAWAY_OK } else { 0 };
        let length = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
        if SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            &info as *const _ as *const c_void,
            length,
        ) == 0
        {
            fail("SetInformationJobObject");
        }
        if AssignProcessToJobObject(job, GetCurrentProcess()) == 0 {
            fail("AssignProcessToJobObject");
        }
    }
    let mut command = Command::new(&program);
    // CREATE_NO_WINDOW. A console-less parent alone does not suppress its child's console.
    command.creation_flags(0x08000000);
    if clear {
        command.env_clear();
    }
    let mut child = command.envs(env).args(args).spawn().unwrap_or_else(|_| {
        // A child can itself exit 126. Only a spawn error can certify that it never ran.
        if let Some(mut path) = started.clone() {
            path.push(".failed");
            let _ = std::fs::File::create_new(path);
        }
        start_failed()
    });
    if let Some(path) = started {
        if std::fs::File::create_new(path).is_err() {
            let _ = child.kill();
            start_failed();
        }
    }
    // Exiting closes the job handle and ends every remaining member.
    if let Some(ms) = timeout {
        match unsafe { WaitForSingleObject(child.as_raw_handle(), ms) } {
            0 => (),
            258 => exit(124), // WAIT_TIMEOUT
            _ => fail("WaitForSingleObject"),
        }
    }
    exit(child.wait().ok().and_then(|s| s.code()).unwrap_or(LAUNCHER_FAILED));
}
