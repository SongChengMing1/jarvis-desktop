use std::sync::{Arc, Condvar, Mutex};
#[cfg(target_os = "windows")]
use std::{
    ptr::null_mut,
    thread,
    time::{Duration, Instant},
};

#[cfg(target_os = "windows")]
use tauri::{AppHandle, Emitter, WebviewWindow};
#[cfg(target_os = "windows")]
use zeroize::{Zeroize, Zeroizing};

use super::{sha256, vault_crypto::ct_eq_32};

#[cfg(target_os = "windows")]
pub(crate) const DEFAULT_CLIPBOARD_CLEAR_SECS: u64 = 30;

/// Maximum UTF-16 code units read by `read_clipboard_text` (524,288 units = 1 MiB).
pub(crate) const MAX_CLIPBOARD_READ_UTF16_UNITS: usize = 512 * 1024;

/// Decodes a Windows `CF_UNICODETEXT` UTF-16 buffer up to the first NUL terminator,
/// capped at `MAX_CLIPBOARD_READ_UTF16_UNITS` (1 MiB of UTF-16). If truncation splits
/// a UTF-16 surrogate pair right at the limit, the dangling lead surrogate is dropped.
pub(crate) fn decode_clipboard_utf16(units: &[u16], truncated_at_limit: bool) -> String {
    let capped_len = units.len().min(MAX_CLIPBOARD_READ_UTF16_UNITS);
    let capped = &units[..capped_len];
    let end = capped.iter().position(|&c| c == 0).unwrap_or(capped.len());
    let mut slice = &capped[..end];
    let was_truncated = truncated_at_limit || units.len() > MAX_CLIPBOARD_READ_UTF16_UNITS;
    if was_truncated
        && end == MAX_CLIPBOARD_READ_UTF16_UNITS
        && let Some(&last) = slice.last()
        && (0xD800..=0xDBFF).contains(&last)
    {
        slice = &slice[..slice.len() - 1];
    }
    String::from_utf16_lossy(slice)
}

#[cfg(target_os = "windows")]
mod win32_clip {
    use std::ffi::c_void;

    pub(super) const CF_UNICODETEXT: u32 = 13;
    pub(super) const GMEM_MOVEABLE: u32 = 0x0002;

    #[link(name = "user32")]
    unsafe extern "system" {
        pub(super) fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
        pub(super) fn CloseClipboard() -> i32;
        pub(super) fn EmptyClipboard() -> i32;
        pub(super) fn SetClipboardData(u_format: u32, h_mem: *mut c_void) -> *mut c_void;
        pub(super) fn GetClipboardData(u_format: u32) -> *mut c_void;
        pub(super) fn RegisterClipboardFormatW(lpsz_format: *const u16) -> u32;
        pub(super) fn GetClipboardSequenceNumber() -> u32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub(super) fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> *mut c_void;
        pub(super) fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
        pub(super) fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        pub(super) fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
        pub(super) fn GlobalSize(h_mem: *mut c_void) -> usize;
    }
}

/// Pure verification gate: clipboard is cleared ONLY when both the OS sequence
/// number and the constant-time SHA-256 digest of the current text match.
pub(crate) fn should_clear_clipboard(
    expected_seq: u32,
    actual_seq: u32,
    expected_hash: &[u8; 32],
    current_text: &str,
) -> bool {
    if expected_seq != actual_seq {
        return false;
    }
    let actual_hash = sha256(current_text.as_bytes());
    ct_eq_32(expected_hash, &actual_hash)
}

#[derive(Default)]
struct ClipboardGuardState {
    expected_seq: u32,
    expected_sha256: Option<[u8; 32]>,
    generation: u64,
    #[cfg(target_os = "windows")]
    deadline: Option<Instant>,
    #[cfg(target_os = "windows")]
    pending_app: Option<AppHandle>,
    #[cfg(target_os = "windows")]
    worker_started: bool,
    #[cfg(target_os = "windows")]
    stopped: bool,
}

#[derive(Clone, Default)]
pub(crate) struct SecretClipboardManager {
    inner: Arc<(Mutex<ClipboardGuardState>, Condvar)>,
}

#[cfg(target_os = "windows")]
impl SecretClipboardManager {
    pub(crate) fn copy_secret_with_privacy(
        &self,
        secret: &str,
        owner_hwnd: Option<usize>,
        app: AppHandle,
        clear_after_secs: u64,
    ) -> Result<u64, String> {
        let digest = sha256(secret.as_bytes());
        let seq = write_private_clipboard_utf16(secret, owner_hwnd)?;
        let clear_secs = clear_after_secs.clamp(5, 300);

        let should_spawn = {
            let (lock, cvar) = &*self.inner;
            let mut guard = lock.lock().map_err(|_| "剪贴板保护锁异常")?;
            guard.expected_seq = seq;
            guard.expected_sha256 = Some(digest);
            guard.generation = guard.generation.wrapping_add(1);
            guard.deadline = Some(Instant::now() + Duration::from_secs(clear_secs));
            guard.pending_app = Some(app);
            guard.stopped = false;
            let spawn = !guard.worker_started;
            if spawn {
                guard.worker_started = true;
            }
            cvar.notify_all();
            spawn
        };

        if should_spawn {
            let manager = self.clone();
            let _ = thread::Builder::new()
                .name("trove-clip-guard".into())
                .spawn(move || manager.timer_loop());
        }

        Ok(clear_secs)
    }

    fn timer_loop(&self) {
        let (lock, cvar) = &*self.inner;
        loop {
            let (target_gen, app_opt) = {
                let Ok(mut guard) = lock.lock() else {
                    break;
                };
                loop {
                    if guard.stopped {
                        return;
                    }
                    let Some(deadline) = guard.deadline else {
                        guard = match cvar.wait(guard) {
                            Ok(g) => g,
                            Err(_) => return,
                        };
                        continue;
                    };
                    let now = Instant::now();
                    if now >= deadline {
                        let gen_id = guard.generation;
                        let app = guard.pending_app.clone();
                        guard.deadline = None;
                        break (gen_id, app);
                    }
                    let wait_for = deadline.saturating_duration_since(now);
                    guard = match cvar.wait_timeout(guard, wait_for) {
                        Ok((g, _)) => g,
                        Err(_) => return,
                    };
                }
            };

            self.clear_if_owned_for_generation(Some(target_gen), app_opt.as_ref());
        }
    }

    pub(crate) fn clear_if_owned(&self, app: Option<&AppHandle>) -> bool {
        self.clear_if_owned_for_generation(None, app)
    }

    fn clear_if_owned_for_generation(
        &self,
        only_if_gen: Option<u64>,
        app: Option<&AppHandle>,
    ) -> bool {
        let (expected_seq, expected_hash, target_gen) = {
            let (lock, cvar) = &*self.inner;
            let Ok(mut guard) = lock.lock() else {
                return false;
            };
            if let Some(req_gen) = only_if_gen
                && guard.generation != req_gen
            {
                return false;
            }
            let Some(hash) = guard.expected_sha256 else {
                return false;
            };
            let seq = guard.expected_seq;
            let gen_id = guard.generation;
            guard.deadline = None;
            cvar.notify_all();
            (seq, hash, gen_id)
        };

        let cleared = clear_clipboard_if_matching(expected_seq, &expected_hash);

        {
            let (lock, _) = &*self.inner;
            if let Ok(mut guard) = lock.lock()
                && guard.generation == target_gen
            {
                guard.expected_sha256 = None;
                guard.deadline = None;
            }
        }

        if cleared && let Some(app_handle) = app {
            let _ = app_handle.emit(
                "trove:clipboard-cleared",
                serde_json::json!({ "cleared": true }),
            );
        }
        cleared
    }

    pub(crate) fn shutdown(&self) {
        self.clear_if_owned(None);
        let (lock, cvar) = &*self.inner;
        if let Ok(mut guard) = lock.lock() {
            guard.stopped = true;
            guard.deadline = None;
            guard.expected_sha256 = None;
            guard.pending_app = None;
            cvar.notify_all();
        }
    }
}

#[cfg(target_os = "windows")]
fn open_clipboard_with_retry(owner_hwnd: Option<usize>) -> Result<(), String> {
    let preferred = owner_hwnd.map_or(null_mut(), |h| h as *mut std::ffi::c_void);
    for attempt in 0..4 {
        if unsafe { win32_clip::OpenClipboard(preferred) } != 0 {
            return Ok(());
        }
        if !preferred.is_null() && unsafe { win32_clip::OpenClipboard(null_mut()) } != 0 {
            return Ok(());
        }
        if attempt < 3 {
            thread::sleep(Duration::from_millis(25));
        }
    }
    Err("无法访问系统剪贴板，请稍后重试".into())
}

#[cfg(target_os = "windows")]
unsafe fn alloc_and_set_clipboard_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
    let hmem = unsafe { win32_clip::GlobalAlloc(win32_clip::GMEM_MOVEABLE, bytes.len()) };
    if hmem.is_null() {
        return Err("分配剪贴板内存失败".into());
    }
    let ptr = unsafe { win32_clip::GlobalLock(hmem) };
    if ptr.is_null() {
        unsafe { win32_clip::GlobalFree(hmem) };
        return Err("锁定剪贴板内存失败".into());
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
        win32_clip::GlobalUnlock(hmem);
        if win32_clip::SetClipboardData(format, hmem).is_null() {
            win32_clip::GlobalFree(hmem);
            return Err("写入剪贴板数据失败".into());
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
unsafe fn set_named_clipboard_format(name: &str, bytes: &[u8]) {
    let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
    let fmt = unsafe { win32_clip::RegisterClipboardFormatW(wide.as_ptr()) };
    if fmt != 0 {
        let _ = unsafe { alloc_and_set_clipboard_bytes(fmt, bytes) };
    }
}

#[cfg(target_os = "windows")]
fn write_private_clipboard_utf16(secret: &str, owner_hwnd: Option<usize>) -> Result<u32, String> {
    let mut wide: Vec<u16> = secret.encode_utf16().chain([0]).collect();
    let mut raw_bytes = Vec::with_capacity(wide.len() * 2);
    for unit in &wide {
        raw_bytes.extend_from_slice(&unit.to_le_bytes());
    }
    wide.zeroize();

    open_clipboard_with_retry(owner_hwnd)?;
    let write_res: Result<u32, String> = (|| unsafe {
        if win32_clip::EmptyClipboard() == 0 {
            return Err("清空剪贴板失败".into());
        }
        alloc_and_set_clipboard_bytes(win32_clip::CF_UNICODETEXT, &raw_bytes)?;
        // Instruct Windows Clipboard History, Cloud Clipboard, and clipboard monitors to ignore.
        set_named_clipboard_format(
            "ExcludeClipboardContentFromMonitorProcessing",
            &1u32.to_ne_bytes(),
        );
        set_named_clipboard_format("CanIncludeInClipboardHistory", &0u32.to_ne_bytes());
        set_named_clipboard_format("CanUploadToCloudClipboard", &0u32.to_ne_bytes());
        set_named_clipboard_format("Clipboard Viewer Ignore", &[0u8]);
        // Read sequence number while still holding clipboard ownership to eliminate races.
        Ok(win32_clip::GetClipboardSequenceNumber())
    })();
    raw_bytes.zeroize();
    unsafe {
        win32_clip::CloseClipboard();
    }
    write_res
}

#[cfg(target_os = "windows")]
fn clear_clipboard_if_matching(expected_seq: u32, expected_hash: &[u8; 32]) -> bool {
    let actual_seq = unsafe { win32_clip::GetClipboardSequenceNumber() };
    if actual_seq != expected_seq {
        return false;
    }
    if open_clipboard_with_retry(None).is_err() {
        return false;
    }
    let cleared = (|| unsafe {
        let handle = win32_clip::GetClipboardData(win32_clip::CF_UNICODETEXT);
        if handle.is_null() {
            return false;
        }
        let byte_size = win32_clip::GlobalSize(handle);
        if byte_size < 2 {
            return false;
        }
        let ptr = win32_clip::GlobalLock(handle);
        if ptr.is_null() {
            return false;
        }
        let max_u16 = (byte_size / 2).min(1024 * 1024);
        let slice = std::slice::from_raw_parts(ptr.cast::<u16>(), max_u16);
        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        let text = Zeroizing::new(String::from_utf16_lossy(&slice[..end]));
        win32_clip::GlobalUnlock(handle);

        let recheck_seq = win32_clip::GetClipboardSequenceNumber();
        if should_clear_clipboard(expected_seq, recheck_seq, expected_hash, &text) {
            win32_clip::EmptyClipboard() != 0
        } else {
            false
        }
    })();
    unsafe {
        win32_clip::CloseClipboard();
    }
    cleared
}

#[cfg(target_os = "windows")]
struct ClipboardOpenGuard;

#[cfg(target_os = "windows")]
impl Drop for ClipboardOpenGuard {
    fn drop(&mut self) {
        unsafe {
            win32_clip::CloseClipboard();
        }
    }
}

#[cfg(target_os = "windows")]
struct GlobalLockGuard(*mut std::ffi::c_void);

#[cfg(target_os = "windows")]
impl Drop for GlobalLockGuard {
    fn drop(&mut self) {
        unsafe {
            win32_clip::GlobalUnlock(self.0);
        }
    }
}

/// Pure read-only Windows clipboard text read. Never calls `EmptyClipboard` or
/// `SetClipboardData`, never modifies the OS clipboard sequence number or
/// `SecretClipboardManager` state, and never logs clipboard content.
#[cfg(target_os = "windows")]
fn read_clipboard_text_readonly() -> Result<String, String> {
    open_clipboard_with_retry(None)?;
    let _clip_guard = ClipboardOpenGuard;

    let handle = unsafe { win32_clip::GetClipboardData(win32_clip::CF_UNICODETEXT) };
    if handle.is_null() {
        return Ok(String::new());
    }
    let byte_size = unsafe { win32_clip::GlobalSize(handle) };
    if byte_size < 2 {
        return Ok(String::new());
    }
    let ptr = unsafe { win32_clip::GlobalLock(handle) };
    if ptr.is_null() {
        return Err("读取系统剪贴板失败".into());
    }
    let _lock_guard = GlobalLockGuard(handle);

    let total_u16 = byte_size / 2;
    let max_u16 = total_u16.min(MAX_CLIPBOARD_READ_UTF16_UNITS);
    let slice = unsafe { std::slice::from_raw_parts(ptr.cast::<u16>(), max_u16) };
    Ok(decode_clipboard_utf16(
        slice,
        total_u16 > MAX_CLIPBOARD_READ_UTF16_UNITS,
    ))
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn read_clipboard_text(window: WebviewWindow) -> Result<String, String> {
    crate::desktop::ensure_chat_window(&window)?;
    tauri::async_runtime::spawn_blocking(read_clipboard_text_readonly)
        .await
        .map_err(|_| "读取系统剪贴板任务意外中断".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_clear_clipboard_verifies_both_sequence_and_sha256_hash() {
        let secret = "S3cr3t!Passw0rd#2026";
        let digest = sha256(secret.as_bytes());

        assert!(should_clear_clipboard(42, 42, &digest, secret));
        // User copied something else (sequence number changed): never clear!
        assert!(!should_clear_clipboard(42, 43, &digest, secret));
        // Sequence same but content altered: never clear!
        assert!(!should_clear_clipboard(42, 42, &digest, "hello"));
        assert!(!should_clear_clipboard(42, 42, &digest, ""));
    }

    #[test]
    fn decode_clipboard_utf16_handles_empty_nul_unicode_and_cap() {
        assert_eq!(decode_clipboard_utf16(&[], false), "");
        assert_eq!(decode_clipboard_utf16(&[0], false), "");

        let sample = "案匣 Trove 🚀\r\n第二行";
        let mut units: Vec<u16> = sample.encode_utf16().collect();
        units.push(0);
        units.extend("trailing-garbage".encode_utf16());
        assert_eq!(decode_clipboard_utf16(&units, false), sample);

        // Buffer without NUL terminator decodes completely when under limit.
        let no_nul: Vec<u16> = "plain text".encode_utf16().collect();
        assert_eq!(decode_clipboard_utf16(&no_nul, false), "plain text");

        // Exceeding 1 MiB (524,288 UTF-16 code units) truncates cleanly at the cap.
        let oversized = vec![b'a' as u16; MAX_CLIPBOARD_READ_UTF16_UNITS + 64];
        let decoded = decode_clipboard_utf16(&oversized, false);
        assert_eq!(decoded.len(), MAX_CLIPBOARD_READ_UTF16_UNITS);

        // Truncating mid-surrogate-pair right at the limit strips the dangling high surrogate.
        let mut split_surrogate = vec![b'x' as u16; MAX_CLIPBOARD_READ_UTF16_UNITS - 1];
        split_surrogate.push(0xD83D); // lead surrogate of 🚀
        let decoded_split = decode_clipboard_utf16(&split_surrogate, true);
        assert_eq!(decoded_split.len(), MAX_CLIPBOARD_READ_UTF16_UNITS - 1);
        assert!(!decoded_split.contains('\u{FFFD}'));
    }
}
