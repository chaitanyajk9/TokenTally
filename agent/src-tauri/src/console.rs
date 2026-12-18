//! A GUI-subsystem program on Windows has no console, so `status` and
//! `setup` typed in a terminal would print nothing. Attaching to the parent's
//! console fixes that; elsewhere this does nothing.

#[cfg(windows)]
#[allow(unsafe_code)]
pub fn attach() {
    use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
    // SAFETY: AttachConsole takes a process id and has no memory effects; it
    // fails harmlessly when there is no parent console or one is attached.
    unsafe {
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

#[cfg(not(windows))]
pub fn attach() {}
