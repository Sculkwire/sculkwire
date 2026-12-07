//! `sculkwire-agent.log`, written next to the DLL.
//!
//! The log is the only channel that survives a crash or an attach that resolved nothing, so it is
//! opened per line and never held open: a game that dies mid-write still leaves the earlier lines.
//! Lines carry the process tick count, which is what makes a frozen attach readable afterwards.
//!
//! The log path lives in a lock-free static UTF-16 buffer published once during [`init`], and short
//! lines format on the stack with no heap allocation or lock, so the vectored fault handler can log
//! safely even after heap corruption or while another thread holds a spin lock.

use alloc::vec::Vec;
use core::cell::UnsafeCell;
use core::fmt::{self, Write};
use core::sync::atomic::{AtomicUsize, Ordering};

use crate::win;

const LOG_NAME: &str = "sculkwire-agent.log";
const PATH_CAP: usize = 1024;
const STACK_LINE_MAX: usize = 512;

struct PathStorage(UnsafeCell<[u16; PATH_CAP]>);

// SAFETY: written once in `init` while `PATH_LEN == PATH_WRITING`, before `PATH_LEN` is published
// with Release ordering; readers only read `&[..len]` after Acquire-loading a valid `PATH_LEN`.
unsafe impl Sync for PathStorage {}

const PATH_WRITING: usize = usize::MAX;
static PATH_BUF: PathStorage = PathStorage(UnsafeCell::new([0u16; PATH_CAP]));
/// Number of UTF-16 units in `PATH_BUF` (including trailing NUL), 0 until initialized.
static PATH_LEN: AtomicUsize = AtomicUsize::new(0);

/// Points the log at `sculkwire-agent.log` beside `module` (this DLL).
pub fn init(module: win::Hmodule) {
    let mut path = win::module_path(module);
    if path.is_empty() {
        return;
    }
    // Replace the file name after the last separator with the log's.
    let cut = path
        .iter()
        .rposition(|c| *c == u16::from(b'\\') || *c == u16::from(b'/'))
        .map(|index| index + 1)
        .unwrap_or(0);
    path.truncate(cut);
    path.extend(LOG_NAME.encode_utf16());
    path.push(0);
    if path.len() > PATH_CAP {
        return;
    }
    if PATH_LEN.compare_exchange(0, PATH_WRITING, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return;
    }
    // SAFETY: exclusive ownership while `PATH_LEN == PATH_WRITING`.
    unsafe {
        let dst = &mut *PATH_BUF.0.get();
        dst[..path.len()].copy_from_slice(&path);
    }
    PATH_LEN.store(path.len(), Ordering::Release);
}

/// Lock-free pointer to the NUL-terminated UTF-16 log path, or `None` before [`init`].
fn path_ptr() -> Option<*const u16> {
    let len = PATH_LEN.load(Ordering::Acquire);
    if len == 0 || len == PATH_WRITING {
        return None;
    }
    // SAFETY: `PATH_BUF` is immutable once `PATH_LEN` is published.
    Some(unsafe { (*PATH_BUF.0.get()).as_ptr() })
}

fn write_file_bytes(path: *const u16, bytes: &[u8]) {
    // SAFETY: `path` is NUL-terminated and static for the lifetime of the DLL; handle is closed below.
    unsafe {
        let handle = win::CreateFileW(
            path,
            win::FILE_APPEND_DATA,
            win::FILE_SHARE_READ_WRITE,
            core::ptr::null_mut(),
            win::OPEN_ALWAYS,
            win::FILE_ATTRIBUTE_NORMAL,
            0,
        );
        if handle == win::INVALID_HANDLE_VALUE || handle == 0 {
            return;
        }
        let mut wrote = 0u32;
        win::SetFilePointer(handle, 0, core::ptr::null_mut(), win::FILE_END);
        win::WriteFile(handle, bytes.as_ptr().cast(), bytes.len() as u32, &mut wrote, core::ptr::null_mut());
        win::CloseHandle(handle);
    }
}

/// Lock-free, heap-free line append for crash/fault contexts: truncates long text on the stack.
pub(crate) fn raw_line(text: &str) {
    let Some(path) = path_ptr() else {
        return;
    };
    let mut buf = [0u8; STACK_LINE_MAX + 32];
    let mut len = write_u64(&mut buf, win::tick_ms());
    buf[len] = b' ';
    len += 1;
    let room = buf.len() - len - 1;
    let mut take = text.len().min(room);
    while take > 0 && !text.is_char_boundary(take) {
        take -= 1;
    }
    buf[len..len + take].copy_from_slice(&text.as_bytes()[..take]);
    len += take;
    buf[len] = b'\n';
    len += 1;
    write_file_bytes(path, &buf[..len]);
}

/// Appends one line, with a trailing newline.
pub fn line(text: &str) {
    let Some(path) = path_ptr() else {
        return;
    };
    if text.len() <= STACK_LINE_MAX {
        raw_line(text);
        return;
    }
    let mut bytes = Vec::with_capacity(text.len() + 32);
    let mut num = [0u8; 20];
    let n = write_u64(&mut num, win::tick_ms());
    bytes.extend_from_slice(&num[..n]);
    bytes.push(b' ');
    bytes.extend_from_slice(text.as_bytes());
    bytes.push(b'\n');
    write_file_bytes(path, &bytes);
}

/// Appends one formatted line. Arguments are truncated at 480 bytes on a valid UTF-8 boundary: a log
/// line is diagnostic, not a data channel.
pub fn fmt(args: fmt::Arguments<'_>) {
    let mut buffer = Line::default();
    let _ = buffer.write_fmt(args);
    raw_line(buffer.as_str());
}

fn write_u64(out: &mut [u8], mut value: u64) -> usize {
    if value == 0 {
        out[0] = b'0';
        return 1;
    }
    let mut digits = [0u8; 20];
    let mut n = 0;
    while value > 0 {
        digits[n] = b'0' + (value % 10) as u8;
        value /= 10;
        n += 1;
    }
    for i in 0..n {
        out[i] = digits[n - 1 - i];
    }
    n
}

/// A fixed-size UTF-8 line buffer.
struct Line {
    bytes: [u8; 480],
    len: usize,
}

impl Default for Line {
    fn default() -> Self {
        Self { bytes: [0; 480], len: 0 }
    }
}

impl Line {
    fn as_str(&self) -> &str {
        core::str::from_utf8(&self.bytes[..self.len]).unwrap_or("<invalid utf-8>")
    }
}

impl Write for Line {
    fn write_str(&mut self, text: &str) -> fmt::Result {
        let room = self.bytes.len() - self.len;
        let mut take = text.len().min(room);
        while take > 0 && !text.is_char_boundary(take) {
            take -= 1;
        }
        self.bytes[self.len..self.len + take].copy_from_slice(&text.as_bytes()[..take]);
        self.len += take;
        Ok(())
    }
}
