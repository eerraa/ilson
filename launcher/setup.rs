// Ilson-Setup.exe, the self-contained installer bootstrap.
// manager/build-setup.mjs embeds three files at compile time, together with their SHA-256 digests:
//   node.exe     the Node runtime of the staged application
//   setup.mjs    the install, update, repair and removal backend
//   payload.gz   the compressed application payload
// At run time they are written to a new private folder under the user's temporary directory, reopened read-only
// with writes and deletion denied to everyone, verified against the compiled-in digests, and only then run as
//   node.exe <temp>\setup.mjs <action> <absolute target>     (working directory: the temporary folder)
// The folder is removed afterwards, also after errors.
//
//   Ilson-Setup.exe                      native dialogs; nothing changes without an explicit choice
//   Ilson-Setup.exe --probe|--check|--install|--update|--repair|--remove [--to ABSOLUTE_TARGET]
//                                        no UI; the backend's exit code is returned, its output is inherited
// Default target: %LOCALAPPDATA%\Programs\Ilson.
// Backend codes: probe 10 absent, 11 same version, 12 older installed, 13 newer installed, 14 unmanaged or conflict;
// actions 0 success, 20 running or locked, 21 unsafe path or version, 22 payload or other failure,
// 23 stopped before replacing a folder containing unexpected files.
// Codes of the bootstrap itself: 2 invalid arguments, 125 internal failure (temporary folder, target folder),
// 126 node.exe could not start, 127 an embedded file failed verification.
#![windows_subsystem = "windows"]
#![allow(non_snake_case, clippy::upper_case_acronyms)]

use std::ffi::{c_void, OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{exit, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};

const VERSION: &str = env!("ILSON_SETUP_VERSION");

struct Embedded {
    name: &'static str,
    bytes: &'static [u8],
    sha256: &'static str,
}

const FILES: [Embedded; 3] = [
    Embedded {
        name: "node.exe",
        bytes: include_bytes!(concat!(env!("ILSON_SETUP_FILES"), "\\node.exe")),
        sha256: env!("ILSON_SETUP_NODE_SHA256"),
    },
    Embedded {
        name: "setup.mjs",
        bytes: include_bytes!(concat!(env!("ILSON_SETUP_FILES"), "\\setup.mjs")),
        sha256: env!("ILSON_SETUP_SCRIPT_SHA256"),
    },
    Embedded {
        name: "payload.gz",
        bytes: include_bytes!(concat!(env!("ILSON_SETUP_FILES"), "\\payload.gz")),
        sha256: env!("ILSON_SETUP_PAYLOAD_SHA256"),
    },
];

// ---------------------------------------------------------------------------------------------------------------
// Windows API

type HANDLE = *mut c_void;

#[repr(C)]
struct GUID(u32, u16, u16, [u8; 8]);

// commctrl.h declares the task dialog structures inside pshpack1.h.
#[repr(C, packed(1))]
struct TaskButton {
    id: i32,
    text: *const u16,
}

#[repr(C, packed(1))]
struct TaskDialogConfig {
    size: u32,
    parent: HANDLE,
    instance: HANDLE,
    flags: u32,
    common_buttons: u32,
    title: *const u16,
    icon: *const u16,
    instruction: *const u16,
    content: *const u16,
    button_count: u32,
    buttons: *const TaskButton,
    default_button: i32,
    radio_count: u32,
    radios: *const TaskButton,
    default_radio: i32,
    verification: *const u16,
    expanded: *const u16,
    expanded_control: *const u16,
    collapsed_control: *const u16,
    footer_icon: *const u16,
    footer: *const u16,
    callback: Option<unsafe extern "system" fn(HANDLE, u32, usize, isize, isize) -> i32>,
    callback_data: isize,
    width: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetUserDefaultUILanguage() -> u16;
}

#[link(name = "user32")]
extern "system" {
    fn SendMessageW(window: HANDLE, message: u32, wparam: usize, lparam: isize) -> isize;
}

#[link(name = "comctl32")]
extern "system" {
    fn TaskDialogIndirect(config: *const TaskDialogConfig, button: *mut i32, radio: *mut i32, checked: *mut i32) -> i32;
}

#[link(name = "shell32")]
extern "system" {
    fn SHGetKnownFolderPath(id: *const GUID, flags: u32, token: HANDLE, path: *mut *mut u16) -> i32;
}

#[link(name = "ole32")]
extern "system" {
    fn CoTaskMemFree(memory: *mut c_void);
}

#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(algorithm: HANDLE, buffer: *mut u8, length: u32, flags: u32) -> i32;
    fn BCryptCreateHash(algorithm: HANDLE, hash: *mut HANDLE, object: *mut u8, object_length: u32,
        secret: *const u8, secret_length: u32, flags: u32) -> i32;
    fn BCryptHashData(hash: HANDLE, input: *const u8, length: u32, flags: u32) -> i32;
    fn BCryptFinishHash(hash: HANDLE, output: *mut u8, length: u32, flags: u32) -> i32;
    fn BCryptDestroyHash(hash: HANDLE) -> i32;
}

const BCRYPT_SHA256_ALG_HANDLE: HANDLE = 0x41 as HANDLE;
const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
const FOLDERID_LOCAL_APP_DATA: GUID =
    GUID(0xF1B32785, 0x6FBA, 0x4FCF, [0x9D, 0x55, 0x7B, 0x8E, 0x7F, 0x15, 0x70, 0x91]);

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const FILE_SHARE_READ: u32 = 1;
const LANG_KOREAN: u16 = 0x12;

const TDF_ALLOW_DIALOG_CANCELLATION: u32 = 0x8;
const TDF_USE_COMMAND_LINKS: u32 = 0x10;
const TDF_SHOW_MARQUEE_PROGRESS_BAR: u32 = 0x400;
const TDF_CALLBACK_TIMER: u32 = 0x800;
const TDCBF_YES: u32 = 0x2;
const TDCBF_NO: u32 = 0x4;
const TDCBF_CANCEL: u32 = 0x8;
const TDCBF_CLOSE: u32 = 0x20;
const TDN_CREATED: u32 = 0;
const TDN_BUTTON_CLICKED: u32 = 2;
const TDN_TIMER: u32 = 4;
const TDM_CLICK_BUTTON: u32 = 0x400 + 102;
const TDM_SET_PROGRESS_BAR_MARQUEE: u32 = 0x400 + 107;
const TDM_ENABLE_BUTTON: u32 = 0x400 + 111;
const IDCANCEL: i32 = 2;
const IDYES: i32 = 6;
const IDNO: i32 = 7;

#[derive(Clone, Copy)]
enum Icon { None, Warning, Error, Information }

impl Icon {
    fn resource(self) -> *const u16 {
        // TD_WARNING_ICON, TD_ERROR_ICON and TD_INFORMATION_ICON are MAKEINTRESOURCEW(-1), (-2) and (-3).
        match self {
            Icon::None => std::ptr::null(),
            Icon::Warning => 0xFFFF as *const u16,
            Icon::Error => 0xFFFE as *const u16,
            Icon::Information => 0xFFFD as *const u16,
        }
    }
}

fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

// ---------------------------------------------------------------------------------------------------------------
// Exit codes

const EXIT_USAGE: i32 = 2;
const EXIT_INTERNAL: i32 = 125;
const EXIT_START: i32 = 126;
const EXIT_DAMAGED: i32 = 127;

const PROBE_ABSENT: i32 = 10;
const PROBE_SAME: i32 = 11;
const PROBE_OLDER: i32 = 12;
const PROBE_NEWER: i32 = 13;
const PROBE_CONFLICT: i32 = 14;
const DONE: i32 = 0;
const BUSY: i32 = 20;
const UNSAFE: i32 = 21;
// 22 (payload or other failure) and any unknown code fall into the generic failure message.
const LEFT_FILES: i32 = 23;

// ---------------------------------------------------------------------------------------------------------------
// Private extraction

struct Extracted {
    dir: PathBuf,
    // Read-only handles that deny writing and deletion to every other opener while the backend runs.
    locks: Vec<File>,
}

impl Extracted {
    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }
}

impl Drop for Extracted {
    fn drop(&mut self) {
        self.locks.clear();
        // A just-ended node.exe can keep its image mapped for a moment.
        for attempt in 0..20 {
            match std::fs::remove_dir_all(&self.dir) {
                Ok(()) => return,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
                Err(_) if attempt < 19 => std::thread::sleep(std::time::Duration::from_millis(150)),
                Err(_) => return,
            }
        }
    }
}

enum ExtractError {
    Internal,
    Damaged,
}

fn random_hex() -> Option<String> {
    let mut bytes = [0u8; 16];
    let status = unsafe {
        BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), bytes.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
    };
    (status == 0).then(|| bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn sha256(file: &mut File) -> Option<String> {
    let mut hash: HANDLE = std::ptr::null_mut();
    if unsafe { BCryptCreateHash(BCRYPT_SHA256_ALG_HANDLE, &mut hash, std::ptr::null_mut(), 0, std::ptr::null(), 0, 0) } != 0 {
        return None;
    }
    let mut buffer = vec![0u8; 1 << 20];
    let mut digest = [0u8; 32];
    let ok = loop {
        match file.read(&mut buffer) {
            Ok(0) => break unsafe { BCryptFinishHash(hash, digest.as_mut_ptr(), 32, 0) } == 0,
            Ok(n) => {
                if unsafe { BCryptHashData(hash, buffer.as_ptr(), n as u32, 0) } != 0 {
                    break false;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break false,
        }
    };
    unsafe { BCryptDestroyHash(hash) };
    ok.then(|| digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn extract() -> Result<Extracted, ExtractError> {
    let base = plain(&std::env::temp_dir());
    if !base.is_absolute() {
        return Err(ExtractError::Internal);
    }
    // create_dir fails on an existing name, so the folder is always new and only this process knows it.
    let mut created = None;
    for _ in 0..8 {
        let dir = base.join(format!("ilson-setup-{}", random_hex().ok_or(ExtractError::Internal)?));
        if std::fs::create_dir(&dir).is_ok() {
            created = Some(dir);
            break;
        }
    }
    let mut extracted = Extracted { dir: created.ok_or(ExtractError::Internal)?, locks: Vec::new() };
    for file in &FILES {
        let path = extracted.path(file.name);
        let mut out = OpenOptions::new().write(true).create_new(true).share_mode(0).open(&path)
            .map_err(|_| ExtractError::Internal)?;
        out.write_all(file.bytes).map_err(|_| ExtractError::Internal)?;
        drop(out);
        // Verify what is on disk through a handle that keeps it that way until the backend has finished.
        let mut lock = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(&path)
            .map_err(|_| ExtractError::Damaged)?;
        if sha256(&mut lock).as_deref() != Some(file.sha256) {
            return Err(ExtractError::Damaged);
        }
        extracted.locks.push(lock);
    }
    Ok(extracted)
}

// ---------------------------------------------------------------------------------------------------------------
// Paths and processes

// GetModuleFileNameW and friends can return a \\?\ path. Node's module loader expects the ordinary form.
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

fn default_target() -> Option<PathBuf> {
    let mut raw: *mut u16 = std::ptr::null_mut();
    let status = unsafe { SHGetKnownFolderPath(&FOLDERID_LOCAL_APP_DATA, 0, std::ptr::null_mut(), &mut raw) };
    let path = if status == 0 && !raw.is_null() {
        let length = (0..).take_while(|&i| unsafe { *raw.add(i) } != 0).count();
        Some(PathBuf::from(OsString::from_wide(unsafe { std::slice::from_raw_parts(raw, length) })))
    } else {
        None
    };
    unsafe { CoTaskMemFree(raw.cast()) };
    path.filter(|p| p.is_absolute()).map(|p| p.join("Programs").join("Ilson"))
}

// Variables through which Node, libuv or OpenSSL would load code, options or configuration from outside the setup.
fn injects(key: &OsStr) -> bool {
    let key = key.to_string_lossy().to_ascii_uppercase();
    key.starts_with("NODE_") || key.starts_with("UV_") || key.starts_with("OPENSSL_")
        || key == "SSL_CERT_FILE" || key == "SSL_CERT_DIR"
}

fn filtered(command: &mut Command) -> &mut Command {
    for (key, _) in std::env::vars_os() {
        if injects(&key) {
            command.env_remove(&key);
        }
    }
    command
}

// Runs the backend. Err carries the Windows error of a failed start.
fn backend(files: &Extracted, action: &str, target: &Path, quiet: bool) -> Result<i32, i32> {
    let mut command = Command::new(files.path("node.exe"));
    command.arg(files.path("setup.mjs")).arg(action).arg(target)
        .current_dir(&files.dir).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null());
    if quiet {
        command.stdout(Stdio::null()).stderr(Stdio::null());
    }
    let mut child = filtered(&mut command).spawn().map_err(|e| e.raw_os_error().unwrap_or(0))?;
    let status = child.wait().map_err(|e| e.raw_os_error().unwrap_or(0))?;
    Ok(status.code().unwrap_or(EXIT_INTERNAL))
}

// ---------------------------------------------------------------------------------------------------------------
// Command mode: no UI at all

const ACTIONS: [&str; 6] = ["probe", "check", "install", "update", "repair", "remove"];

fn command_mode(args: &[OsString]) -> i32 {
    let mut action = None;
    let mut target = None;
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let text = arg.to_str().unwrap_or("");
        if text == "--to" && target.is_none() {
            match rest.next().map(PathBuf::from) {
                Some(path) if path.is_absolute() => target = Some(path),
                _ => return usage(),
            }
        } else if let Some(name) = text.strip_prefix("--").filter(|n| ACTIONS.contains(n)) {
            if action.replace(name).is_some() {
                return usage();
            }
        } else {
            return usage();
        }
    }
    let Some(action) = action else { return usage() };
    let Some(target) = target.or_else(default_target) else {
        let _ = writeln!(std::io::stderr(), "ilson-setup: the default target folder could not be determined");
        return EXIT_INTERNAL;
    };
    let files = match extract() {
        Ok(files) => files,
        Err(ExtractError::Internal) => {
            let _ = writeln!(std::io::stderr(), "ilson-setup: the temporary setup files could not be written");
            return EXIT_INTERNAL;
        }
        Err(ExtractError::Damaged) => {
            let _ = writeln!(std::io::stderr(), "ilson-setup: an embedded file failed verification");
            return EXIT_DAMAGED;
        }
    };
    match backend(&files, action, &target, false) {
        Ok(code) => code,
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "ilson-setup: node.exe could not start (Windows error {error})");
            EXIT_START
        }
    }
}

fn usage() -> i32 {
    let _ = writeln!(std::io::stderr(),
        "usage: Ilson-Setup.exe [--probe|--check|--install|--update|--repair|--remove] [--to ABSOLUTE_TARGET]");
    EXIT_USAGE
}

// ---------------------------------------------------------------------------------------------------------------
// Dialogs

struct Ui {
    korean: bool,
}

struct Choice<'a> {
    icon: Icon,
    instruction: String,
    content: String,
    buttons: &'a [(i32, String)],
    common: u32,
    default: i32,
}

impl Ui {
    fn t(&self, en: &str, ko: &str) -> String {
        if self.korean { ko.into() } else { en.into() }
    }

    fn title(&self) -> Vec<u16> {
        wide(self.t("Ilson Setup", "일손 설치"))
    }

    fn ask(&self, choice: Choice) -> i32 {
        let title = self.title();
        let instruction = wide(&choice.instruction);
        let content = wide(&choice.content);
        let texts: Vec<Vec<u16>> = choice.buttons.iter().map(|(_, text)| wide(text)).collect();
        let buttons: Vec<TaskButton> = choice.buttons.iter().zip(&texts)
            .map(|((id, _), text)| TaskButton { id: *id, text: text.as_ptr() }).collect();
        let mut config = config(&title, choice.icon, &instruction, &content);
        config.flags = TDF_ALLOW_DIALOG_CANCELLATION | if buttons.is_empty() { 0 } else { TDF_USE_COMMAND_LINKS };
        config.common_buttons = choice.common;
        config.button_count = buttons.len() as u32;
        config.buttons = if buttons.is_empty() { std::ptr::null() } else { buttons.as_ptr() };
        config.default_button = choice.default;
        let mut pressed = IDCANCEL;
        if unsafe { TaskDialogIndirect(&config, &mut pressed, std::ptr::null_mut(), std::ptr::null_mut()) } != 0 {
            return IDCANCEL;
        }
        pressed
    }

    fn tell(&self, icon: Icon, instruction: String, content: String) {
        self.ask(Choice { icon, instruction, content, buttons: &[], common: TDCBF_CLOSE, default: 0 });
    }

    fn confirm(&self, icon: Icon, instruction: String, content: String, default_yes: bool) -> bool {
        let default = if default_yes { IDYES } else { IDNO };
        self.ask(Choice { icon, instruction, content, buttons: &[], common: TDCBF_YES | TDCBF_NO, default }) == IDYES
    }

    // Shows a marquee while `work` runs on another thread. The dialog cannot be closed before the work ends.
    fn busy<T: Send>(&self, instruction: String, work: impl FnOnce() -> T + Send) -> T {
        let finished = AtomicBool::new(false);
        let flag = &finished;
        std::thread::scope(|scope| {
            let worker = scope.spawn(move || {
                let result = work();
                flag.store(true, Ordering::Release);
                result
            });
            let title = self.title();
            let instruction = wide(&instruction);
            let content = wide(self.t("Please wait.", "잠시 기다려 주세요."));
            let mut config = config(&title, Icon::None, &instruction, &content);
            config.flags = TDF_SHOW_MARQUEE_PROGRESS_BAR | TDF_CALLBACK_TIMER;
            config.common_buttons = TDCBF_CANCEL;
            config.callback = Some(busy_callback);
            config.callback_data = &finished as *const AtomicBool as isize;
            unsafe { TaskDialogIndirect(&config, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) };
            worker.join().unwrap_or_else(|_| exit(EXIT_INTERNAL))
        })
    }
}

fn config(title: &[u16], icon: Icon, instruction: &[u16], content: &[u16]) -> TaskDialogConfig {
    TaskDialogConfig {
        size: std::mem::size_of::<TaskDialogConfig>() as u32,
        parent: std::ptr::null_mut(),
        instance: std::ptr::null_mut(),
        flags: 0,
        common_buttons: 0,
        title: title.as_ptr(),
        icon: icon.resource(),
        instruction: instruction.as_ptr(),
        content: content.as_ptr(),
        button_count: 0,
        buttons: std::ptr::null(),
        default_button: 0,
        radio_count: 0,
        radios: std::ptr::null(),
        default_radio: 0,
        verification: std::ptr::null(),
        expanded: std::ptr::null(),
        expanded_control: std::ptr::null(),
        collapsed_control: std::ptr::null(),
        footer_icon: std::ptr::null(),
        footer: std::ptr::null(),
        callback: None,
        callback_data: 0,
        width: 0,
    }
}

unsafe extern "system" fn busy_callback(window: HANDLE, note: u32, _: usize, _: isize, data: isize) -> i32 {
    let finished = &*(data as *const AtomicBool);
    match note {
        TDN_CREATED => {
            SendMessageW(window, TDM_SET_PROGRESS_BAR_MARQUEE, 1, 0);
            SendMessageW(window, TDM_ENABLE_BUTTON, IDCANCEL as usize, 0);
            0
        }
        TDN_TIMER if finished.load(Ordering::Acquire) => {
            SendMessageW(window, TDM_ENABLE_BUTTON, IDCANCEL as usize, 1);
            SendMessageW(window, TDM_CLICK_BUTTON, IDCANCEL as usize, 0);
            0
        }
        // S_FALSE keeps the dialog open: Alt+F4 or Esc cannot leave the work running unseen.
        TDN_BUTTON_CLICKED if !finished.load(Ordering::Acquire) => 1,
        _ => 0,
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Interactive mode

const CHOOSE_INSTALL: i32 = 100;
const CHOOSE_UPDATE: i32 = 101;
const CHOOSE_REPAIR: i32 = 102;
const CHOOSE_REMOVE: i32 = 103;
const CHOOSE_OPEN: i32 = 104;

fn interactive() -> i32 {
    let ui = Ui { korean: unsafe { GetUserDefaultUILanguage() } & 0x3ff == LANG_KOREAN };
    let Some(target) = default_target() else {
        ui.tell(Icon::Error, ui.t("Ilson cannot be set up.", "일손을 설치할 수 없습니다."),
            ui.t("The local application data folder of this Windows account could not be found.",
                "이 Windows 계정의 로컬 앱 데이터 폴더를 찾지 못했습니다."));
        return EXIT_INTERNAL;
    };
    let shown = target.display().to_string();

    let (files, probe) = ui.busy(ui.t("Checking this PC…", "이 PC를 확인하고 있습니다…"), || {
        let files = extract()?;
        let probe = backend(&files, "probe", &target, true);
        Ok::<_, ExtractError>((files, probe))
    }).unwrap_or_else(|error| {
        let (code, en, ko) = match error {
            ExtractError::Damaged => (EXIT_DAMAGED,
                "This setup file is damaged. Download Ilson-Setup.exe again.",
                "설치 파일이 손상되었습니다. Ilson-Setup.exe를 다시 내려받으세요."),
            ExtractError::Internal => (EXIT_INTERNAL,
                "The temporary setup files could not be written. Check the free space of the system drive.",
                "임시 설치 파일을 쓰지 못했습니다. 시스템 드라이브의 여유 공간을 확인하세요."),
        };
        ui.tell(Icon::Error, ui.t("Ilson cannot be set up.", "일손을 설치할 수 없습니다."), ui.t(en, ko));
        exit(code)
    });
    let probe = match probe {
        Ok(code) => code,
        Err(error) => return start_failed(&ui, error),
    };

    let keep = ui.t("Your settings and data are kept.", "설정과 데이터는 그대로 남습니다.");
    let remove_button = (CHOOSE_REMOVE, ui.t(
        "Remove Ilson\nRemoves the program files only. Your settings and data are kept.",
        "일손 제거\n프로그램 파일만 지웁니다. 설정과 데이터는 남습니다."));
    let choice = match probe {
        PROBE_ABSENT => ui.ask(Choice {
            icon: Icon::None,
            instruction: ui.t(&format!("Install Ilson {VERSION}?"), &format!("일손 {VERSION}을 설치할까요?")),
            content: ui.t(&format!("Ilson will be installed for this Windows account in:\n{shown}"),
                &format!("이 Windows 계정용으로 다음 폴더에 설치합니다.\n{shown}")),
            buttons: &[(CHOOSE_INSTALL, ui.t("Install", "설치"))],
            common: TDCBF_CANCEL,
            default: CHOOSE_INSTALL,
        }),
        PROBE_SAME => ui.ask(Choice {
            icon: Icon::Information,
            instruction: ui.t(&format!("Ilson {VERSION} is already installed."), &format!("일손 {VERSION}이 이미 설치되어 있습니다.")),
            content: ui.t("Choose what to do. Nothing changes until you choose.", "할 일을 고르세요. 고르기 전에는 아무것도 바뀌지 않습니다."),
            buttons: &[
                (CHOOSE_OPEN, ui.t("Open Ilson", "일손 열기")),
                (CHOOSE_REPAIR, ui.t(&format!("Repair Ilson\nReplaces the program files with a fresh copy. {keep}"),
                    &format!("일손 복구\n프로그램 파일을 새로 덮어씁니다. {keep}"))),
                remove_button.clone(),
            ],
            common: TDCBF_CANCEL,
            default: CHOOSE_OPEN,
        }),
        PROBE_OLDER => ui.ask(Choice {
            icon: Icon::Information,
            instruction: ui.t("An older version of Ilson is installed.", "이전 버전의 일손이 설치되어 있습니다."),
            content: ui.t("Choose what to do. Nothing changes until you choose.", "할 일을 고르세요. 고르기 전에는 아무것도 바뀌지 않습니다."),
            buttons: &[
                (CHOOSE_UPDATE, ui.t(&format!("Update to {VERSION}\n{keep}"), &format!("{VERSION}(으)로 업데이트\n{keep}"))),
                remove_button.clone(),
            ],
            common: TDCBF_CANCEL,
            default: CHOOSE_UPDATE,
        }),
        PROBE_NEWER => {
            ui.tell(Icon::Information,
                ui.t("A newer version of Ilson is already installed.", "더 새 버전의 일손이 이미 설치되어 있습니다."),
                ui.t(&format!("This setup ({VERSION}) does not replace a newer version. Use the setup of the installed version to repair or remove it."),
                    &format!("이 설치 파일({VERSION})은 더 새 버전을 바꾸지 않습니다. 복구하거나 제거하려면 설치된 버전의 설치 파일을 쓰세요.")));
            return probe;
        }
        PROBE_CONFLICT => {
            ui.tell(Icon::Warning,
                ui.t("Ilson cannot be installed in its folder.", "일손 폴더에 설치할 수 없습니다."),
                ui.t(&format!("This folder holds files that this setup did not install, so it leaves them alone:\n{shown}"),
                    &format!("이 폴더에 이 설치 프로그램이 설치하지 않은 파일이 있어 건드리지 않습니다.\n{shown}")));
            return probe;
        }
        other => return report(&ui, &target, "probe", other),
    };

    let (action, doing) = match choice {
        CHOOSE_INSTALL => ("install", ui.t("Installing Ilson…", "일손을 설치하고 있습니다…")),
        CHOOSE_UPDATE => ("update", ui.t("Updating Ilson…", "일손을 업데이트하고 있습니다…")),
        CHOOSE_REPAIR => ("repair", ui.t("Repairing Ilson…", "일손을 복구하고 있습니다…")),
        CHOOSE_REMOVE => {
            if !ui.confirm(Icon::Warning, ui.t("Remove Ilson from this PC?", "이 PC에서 일손을 제거할까요?"),
                ui.t("The program files are removed. Your settings and data are kept, and installing Ilson again picks them up.",
                    "프로그램 파일을 지웁니다. 설정과 데이터는 남아 있어 다시 설치하면 그대로 이어집니다."), false) {
                return probe;
            }
            ("remove", ui.t("Removing Ilson…", "일손을 제거하고 있습니다…"))
        }
        CHOOSE_OPEN => {
            drop(files);
            open(&ui, &target);
            return DONE;
        }
        _ => return probe,
    };

    loop {
        match ui.busy(doing.clone(), || backend(&files, action, &target, true)) {
            Err(error) => return start_failed(&ui, error),
            Ok(BUSY) if ui.ask(Choice {
                icon: Icon::Warning,
                instruction: ui.t("Ilson is running or its files are in use.", "일손이 실행 중이거나 파일이 사용 중입니다."),
                content: ui.t("Close the Ilson manager and stop the Ilson server, then try again.",
                    "일손 관리자를 닫고 일손 서버를 멈춘 뒤 다시 시도하세요."),
                buttons: &[(CHOOSE_REPAIR, ui.t("Try again", "다시 시도"))],
                common: TDCBF_CANCEL,
                default: CHOOSE_REPAIR,
            }) == CHOOSE_REPAIR => continue,
            Ok(code) => {
                drop(files);
                return report(&ui, &target, action, code);
            }
        }
    }
}

fn start_failed(ui: &Ui, error: i32) -> i32 {
    ui.tell(Icon::Error, ui.t("Ilson cannot be set up.", "일손을 설치할 수 없습니다."),
        ui.t(&format!("The setup runtime could not start (Windows error {error})."),
            &format!("설치 실행 환경을 시작하지 못했습니다(Windows 오류 {error}).")));
    EXIT_START
}

fn report(ui: &Ui, target: &Path, action: &str, code: i32) -> i32 {
    match (action, code) {
        ("remove", DONE) => ui.tell(Icon::Information, ui.t("Ilson was removed.", "일손을 제거했습니다."),
            ui.t("Your settings and data were kept.", "설정과 데이터는 남겨 두었습니다.")),
        (_, LEFT_FILES) => ui.tell(Icon::Warning, ui.t("Setup stopped. Your files are unchanged.", "설치를 멈췄습니다. 기존 파일은 그대로입니다."),
            ui.t("There are files or links outside the installation list. Check the installation folder and move your own files elsewhere before retrying.",
                "설치 목록에 없는 파일이나 링크가 있습니다. 설치 폴더를 확인하고 직접 추가한 파일을 다른 곳에 보관한 다음 다시 시도하세요.")),
        (_, DONE) => {
            let (en, ko) = match action {
                "install" => ("Ilson was installed.", "일손을 설치했습니다."),
                "update" => ("Ilson was updated.", "일손을 업데이트했습니다."),
                _ => ("Ilson was repaired.", "일손을 복구했습니다."),
            };
            let content = ui.t(
                "Open Ilson now? It opens in your browser, where you can finish the first setup and sign in.",
                "지금 일손을 열까요? 브라우저에서 열리며, 처음 설정과 로그인을 마칠 수 있습니다.");
            if ui.confirm(Icon::Information, ui.t(en, ko), content, true) {
                open(ui, target);
            }
        }
        (_, BUSY) => ui.tell(Icon::Warning, ui.t("Nothing was changed.", "아무것도 바꾸지 않았습니다."),
            ui.t("Ilson is running or its files are in use.", "일손이 실행 중이거나 파일이 사용 중입니다.")),
        (_, UNSAFE) => ui.tell(Icon::Error, ui.t("Ilson cannot be set up here.", "여기에는 일손을 설치할 수 없습니다."),
            ui.t("The setup refused the target folder or the installed version as unsafe to change.",
                "설치 프로그램이 대상 폴더나 설치된 버전을 바꾸기에 안전하지 않다고 판단했습니다.")),
        (_, other) => ui.tell(Icon::Error, ui.t("Ilson setup failed.", "일손 설치에 실패했습니다."),
            ui.t(&format!("The setup stopped because of an error (exit code {}). Run Ilson-Setup.exe again to repair it.", code_text(other)),
                &format!("설치가 오류로 멈췄습니다(종료 코드 {}). Ilson-Setup.exe를 다시 실행해 복구하세요.", code_text(other)))),
    }
    code
}

fn code_text(code: i32) -> String {
    if code < 0 { format!("0x{:08X}", code as u32) } else { code.to_string() }
}

// Starts the installed Ilson.exe, which opens the web manager for the first configuration and sign-in.
fn open(ui: &Ui, target: &Path) {
    let exe = target.join("Ilson.exe");
    let started = exe.is_file() && filtered(Command::new(&exe).current_dir(target))
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().is_ok();
    if !started {
        ui.tell(Icon::Error, ui.t("Ilson could not be opened.", "일손을 열지 못했습니다."),
            ui.t("Start Ilson from the Start menu.", "시작 메뉴에서 일손을 실행하세요."));
    }
}

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    // Both modes return normally first so that the temporary folder is removed before the process exits.
    let code = if args.is_empty() { interactive() } else { command_mode(&args) };
    exit(code)
}
