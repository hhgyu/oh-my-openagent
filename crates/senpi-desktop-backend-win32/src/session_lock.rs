//! Whether the interactive session is behind the lock screen, as the session
//! manager reports it. The answer covers the engine's own session only.

use std::io;

use senpi_desktop_core::backend::ScreenProbe;
use senpi_desktop_core::error::{CoreResult, DesktopError};
use senpi_desktop_core::protocol_results::PictureState;
use senpi_desktop_core::types::{DisplaySelector, ScreenLockState, ScreenState};
use windows_sys::Win32::System::RemoteDesktop::{
    WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW, WTS_CURRENT_SERVER_HANDLE,
    WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK, WTS_SESSIONSTATE_UNLOCK,
};

/// The only level `WTSSessionInfoEx` answers with.
const INFO_LEVEL: u32 = 1;

/// Reads the lock state of the session the engine runs in.
pub(crate) struct Win32Screen;

impl Win32Screen {
    pub(crate) fn lock_state() -> ScreenLockState {
        match screen_locked() {
            Ok(true) => ScreenLockState::Locked,
            Ok(false) => ScreenLockState::Unlocked,
            Err(_) => ScreenLockState::Unknown,
        }
    }
}

impl ScreenProbe for Win32Screen {
    /// Only the lock is known here, so an unlocked session does not permit a picture.
    fn picture_state(&self) -> PictureState {
        match Self::lock_state() {
            ScreenLockState::Locked => PictureState::Locked,
            ScreenLockState::Unlocked | ScreenLockState::Unknown => PictureState::Unknown,
        }
    }

    fn display_status(&self) -> (Option<ScreenLockState>, bool) {
        (Some(Self::lock_state()), false)
    }

    fn screen_state(&self, _display: Option<&DisplaySelector>) -> ScreenState {
        ScreenState {
            locked: Self::lock_state() == ScreenLockState::Locked,
            display_asleep: false,
        }
    }
}

/// # Errors
/// `Internal` when Windows does not say whether the session is locked.
pub(crate) fn screen_locked() -> CoreResult<bool> {
    let flags = session_flags()
        .map_err(|error| DesktopError::internal(format!("Win32 session lock query failed: {error}")))?;
    locked(flags)
}

fn locked(flags: u32) -> CoreResult<bool> {
    match flags {
        WTS_SESSIONSTATE_LOCK => Ok(true),
        WTS_SESSIONSTATE_UNLOCK => Ok(false),
        _ => Err(DesktopError::internal(format!(
            "Windows does not know whether the session is locked (state {flags:#x})"
        ))),
    }
}

fn session_flags() -> io::Result<u32> {
    let mut buffer = std::ptr::null_mut();
    let mut bytes = 0u32;
    // SAFETY: [FFI] the current-server and current-session constants are valid
    // arguments, and both out slots live across the call.
    let queried = unsafe {
        WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &raw mut buffer,
            &raw mut bytes,
        )
    };
    if queried == 0 {
        return Err(io::Error::last_os_error());
    }
    let complete = usize::try_from(bytes).is_ok_and(|bytes| bytes >= size_of::<WTSINFOEXW>());
    // SAFETY: [Out-of-bounds] the call succeeded and `complete` proves the
    // buffer holds one `WTSINFOEXW`; the read does not rely on its alignment.
    let info = complete.then(|| unsafe { buffer.cast::<WTSINFOEXW>().read_unaligned() });
    // SAFETY: [Double free] the call allocated `buffer`; it is freed once and not used again.
    unsafe { WTSFreeMemory(buffer.cast()) };
    let info = info
        .filter(|info| info.Level == INFO_LEVEL)
        .ok_or_else(|| io::Error::other("unexpected session information"))?;
    // SAFETY: [Union] level 1 is the variant the level field just named.
    Ok(unsafe { info.Data.WTSInfoExLevel1 }.SessionFlags.cast_unsigned())
}

#[cfg(test)]
mod tests {
    use windows_sys::Win32::System::RemoteDesktop::WTS_SESSIONSTATE_UNKNOWN;

    use super::*;

    #[test]
    fn a_state_windows_does_not_know_is_an_error_and_not_unlocked() {
        assert!(locked(WTS_SESSIONSTATE_LOCK).unwrap());
        assert!(!locked(WTS_SESSIONSTATE_UNLOCK).unwrap());
        assert!(locked(WTS_SESSIONSTATE_UNKNOWN).is_err());
        assert!(locked(2).is_err());
    }
}
