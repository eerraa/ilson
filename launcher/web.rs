// Ilson.exe, the thin Windows front end of the local web manager.
// It starts the bundled node.exe next to itself with the fixed entry point src\web-manager.ts and waits for it.
// The Node host opens the browser and exits when the page closes or stays idle.
//   Ilson.exe            open the manager; a failure is shown in a message box
//   Ilson.exe --connect [name]
//                        the same, with the window for a new connection open; a name that is not 1 to 40 of
//                        A-Z a-z 0-9 _ - is left out
//   Ilson.exe --check    run the same entry point with --check, without UI, and return its exit code
// Exit codes of the launcher itself: 2 invalid arguments, 125 internal failure, 126 the runtime could not start,
// 127 node.exe or the entry point is missing. Any other code comes from the Node host.
#![windows_subsystem = "windows"]

use std::ffi::{c_void, OsStr, OsString};
use std::io::Write;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{exit, Command, Stdio};

#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(owner: *mut c_void, text: *const u16, caption: *const u16, kind: u32) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetUserDefaultUILanguage() -> u16;
}

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MB_ICONERROR: u32 = 0x10;
const MB_SETFOREGROUND: u32 = 0x1_0000;
const LANG_KOREAN: u16 = 0x12;

const EXIT_USAGE: i32 = 2;
const EXIT_INTERNAL: i32 = 125;
const EXIT_START: i32 = 126;
const EXIT_MISSING: i32 = 127;

enum Problem {
    Usage,
    Missing,
    Start(i32),
    Failed(i32),
}

fn code_text(code: i32) -> String {
    // NTSTATUS values such as 0xC0000005 read better in hexadecimal.
    if code < 0 { format!("0x{:08X}", code as u32) } else { code.to_string() }
}

// Messages carry no paths, arguments or output of the Node host.
fn message(problem: &Problem, korean: bool) -> String {
    match (problem, korean) {
        (Problem::Usage, false) => "Ilson.exe accepts only the options --connect [name] and --check.".into(),
        (Problem::Usage, true) => "Ilson.exe는 --connect [이름]과 --check 옵션만 받습니다.".into(),
        (Problem::Missing, false) => "Ilson cannot start because files it needs are missing from its folder. Reinstall Ilson.".into(),
        (Problem::Missing, true) => "일손 폴더에 실행에 필요한 파일이 없어 시작할 수 없습니다. 일손을 다시 설치하세요.".into(),
        (Problem::Start(error), false) => format!("Ilson could not start its runtime (Windows error {error})."),
        (Problem::Start(error), true) => format!("일손 실행 환경을 시작하지 못했습니다(Windows 오류 {error})."),
        (Problem::Failed(code), false) => format!("The Ilson manager stopped because of an error (exit code {}).", code_text(*code)),
        (Problem::Failed(code), true) => format!("일손 관리자가 오류로 종료되었습니다(종료 코드 {}).", code_text(*code)),
    }
}

fn wide(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain([0]).collect()
}

// --check never shows UI. It writes one English line to an inherited stderr, if there is one.
fn fail(quiet: bool, problem: Problem, code: i32) -> ! {
    if quiet {
        let _ = writeln!(std::io::stderr(), "ilson: {}", message(&problem, false));
    } else {
        let korean = unsafe { GetUserDefaultUILanguage() } & 0x3ff == LANG_KOREAN;
        let text = wide(&message(&problem, korean));
        let caption = wide(if korean { "일손" } else { "Ilson" });
        unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), MB_ICONERROR | MB_SETFOREGROUND) };
    }
    exit(code)
}

// GetModuleFileNameW can return a \\?\ path. Node's module loader expects the ordinary form.
fn plain(path: &Path) -> PathBuf {
    let text: Vec<u16> = path.as_os_str().encode_wide().collect();
    let prefix: Vec<u16> = r"\\?\".encode_utf16().collect();
    let unc: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
    let rest = if text.starts_with(&unc) {
        [r"\\".encode_utf16().collect(), text[unc.len()..].to_vec()].concat()
    } else if text.starts_with(&prefix) && text.get(prefix.len() + 1) == Some(&(b':' as u16)) {
        text[prefix.len()..].to_vec()
    } else {
        return path.to_path_buf();
    };
    PathBuf::from(OsString::from_wide(&rest))
}

// Variables through which Node, libuv or OpenSSL would load code, options or configuration from outside the install.
fn injects(key: &OsStr) -> bool {
    let key = key.to_string_lossy().to_ascii_uppercase();
    key.starts_with("NODE_") || key.starts_with("UV_") || key.starts_with("OPENSSL_")
        || key == "SSL_CERT_FILE" || key == "SSL_CERT_DIR"
}

fn connection_name(value: &OsStr) -> bool {
    value.to_str().is_some_and(|s| (1..=40).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
}

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let check = match args.as_slice() {
        [] => false,
        [only] if only == "--check" => true,
        [first] | [first, _] if first == "--connect" => false,
        _ => fail(args.iter().any(|a| a == "--check"), Problem::Usage, EXIT_USAGE),
    };

    // Only the launcher's own location decides what runs; PATH and the environment play no part.
    let exe = std::env::current_exe()
        .unwrap_or_else(|e| fail(check, Problem::Start(e.raw_os_error().unwrap_or(0)), EXIT_INTERNAL));
    let Some(dir) = exe.parent().map(plain) else { fail(check, Problem::Missing, EXIT_MISSING) };
    let node = dir.join("node.exe");
    let entry = dir.join("src").join("web-manager.ts");
    if !node.is_file() || !entry.is_file() {
        fail(check, Problem::Missing, EXIT_MISSING);
    }

    // No shell: the arguments are quoted for the CRT parser and node.exe is passed as the application name.
    let mut command = Command::new(&node);
    command.arg(&entry).current_dir(&dir).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null());
    if check {
        command.arg("--check");
    } else {
        if !args.is_empty() {
            command.arg("--connect").args(args.iter().skip(1).filter(|name| connection_name(name)));
        }
        command.stdout(Stdio::null()).stderr(Stdio::null());
    }
    for (key, _) in std::env::vars_os() {
        if injects(&key) {
            command.env_remove(&key);
        }
    }
    let mut child = command
        .spawn()
        .unwrap_or_else(|e| fail(check, Problem::Start(e.raw_os_error().unwrap_or(0)), EXIT_START));
    let code = match child.wait() {
        Ok(status) => status.code().unwrap_or(EXIT_INTERNAL),
        Err(e) => fail(check, Problem::Start(e.raw_os_error().unwrap_or(0)), EXIT_INTERNAL),
    };
    if code != 0 && !check {
        fail(false, Problem::Failed(code), code);
    }
    exit(code)
}
