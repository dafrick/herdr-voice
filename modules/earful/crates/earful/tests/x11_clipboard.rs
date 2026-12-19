//! The clipboard on a real X server (Xvfb from the dev shell): a copy; a copy after another X client sent arboard's
//! window a synthetic `DestroyNotify` and after the X server went away and came back (each stops arboard's serving
//! thread for good, and Earful must reconnect, text-out A1); and the timed clear (harden-dependency-use design 8 and
//! 10). It fails when an arboard bump turns Earful's reset into a no-op. One test in its own file, so it owns the
//! process's `DISPLAY`.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use earful::sink::{Clipboard, SystemClipboard};

/// An Xvfb on `display` (`None`: a free one it picks); dropped, it is stopped.
struct Xvfb {
    child: Child,
    display: u32,
}

impl Xvfb {
    fn start(display: Option<u32>) -> Xvfb {
        let mut command = Command::new("Xvfb");
        match display {
            Some(n) => command.arg(format!(":{n}")),
            None => command.args(["-displayfd", "1"]),
        };
        let mut child = command
            // `-noreset`: a real display always has clients; this one would otherwise reset when the last one leaves.
            .args(["-nolisten", "tcp", "-noreset", "-screen", "0", "64x64x24"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("Xvfb, from the dev shell (`nix develop`)");
        let display = match display {
            Some(n) => n,
            None => {
                let mut line = String::new();
                BufReader::new(child.stdout.take().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                line.trim().parse().expect("Xvfb printed no display number")
            }
        };
        let xvfb = Xvfb { child, display };
        xvfb.wait_ready();
        xvfb
    }

    /// Until the display's socket accepts connections.
    fn wait_ready(&self) {
        let socket = format!("/tmp/.X11-unix/X{}", self.display);
        let deadline = Instant::now() + Duration::from_secs(10);
        while std::os::unix::net::UnixStream::connect(&socket).is_err() {
            assert!(
                Instant::now() < deadline,
                "Xvfb :{} did not start",
                self.display
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Xvfb {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Sends the owner of the CLIPBOARD selection (arboard's window) a `DestroyNotify` it did not ask for, as any X
/// client can.
fn send_destroy_notify() {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{
        ConnectionExt, DESTROY_NOTIFY_EVENT, DestroyNotifyEvent, EventMask,
    };
    use x11rb::wrapper::ConnectionExt as _;
    let (conn, _) = x11rb::connect(None).unwrap();
    let clipboard = conn
        .intern_atom(false, b"CLIPBOARD")
        .unwrap()
        .reply()
        .unwrap()
        .atom;
    let owner = conn
        .get_selection_owner(clipboard)
        .unwrap()
        .reply()
        .unwrap()
        .owner;
    assert_ne!(owner, x11rb::NONE, "nobody owns the clipboard");
    let event = DestroyNotifyEvent {
        response_type: DESTROY_NOTIFY_EVENT,
        sequence: 0,
        event: owner,
        window: owner,
    };
    conn.send_event(false, owner, EventMask::STRUCTURE_NOTIFY, event)
        .unwrap();
    conn.flush().unwrap();
    conn.sync().unwrap();
    // arboard's thread reads it and stops.
    std::thread::sleep(Duration::from_millis(200));
}

/// What the clipboard holds, read the way another program would (a fresh arboard connection; `None` when empty).
fn clipboard_text() -> Option<String> {
    arboard::Clipboard::new().ok()?.get_text().ok()
}

#[test]
fn the_x11_clipboard_copies_reconnects_and_clears() {
    let first = Xvfb::start(None);
    // SAFETY: this file's only test, and nothing else in the process reads the environment yet.
    unsafe {
        std::env::set_var("DISPLAY", format!(":{}", first.display));
        std::env::remove_var("WAYLAND_DISPLAY");
    }
    let clipboard = SystemClipboard::default();
    clipboard.set_clear_after(None);
    assert_eq!(clipboard.set_text("first"), Ok(()));
    assert_eq!(clipboard_text().as_deref(), Some("first"));

    // Another X client stops arboard's serving thread.
    send_destroy_notify();
    assert_eq!(clipboard.set_text("after destroy"), Ok(()));
    assert_eq!(clipboard_text().as_deref(), Some("after destroy"));

    // The X server goes away and comes back on the same display: arboard's connection and its serving thread are
    // gone, and the next copy must still work.
    let display = first.display;
    drop(first);
    let _second = Xvfb::start(Some(display));
    assert_eq!(clipboard.set_text("second"), Ok(()));
    assert_eq!(clipboard_text().as_deref(), Some("second"));

    // A timed clear empties the clipboard while Earful still owns it.
    clipboard.set_clear_after(Some(Duration::from_millis(500)));
    assert_eq!(clipboard.set_text("third"), Ok(()));
    assert_eq!(clipboard_text().as_deref(), Some("third"));
    let deadline = Instant::now() + Duration::from_secs(5);
    while clipboard_text().as_deref() == Some("third") {
        assert!(Instant::now() < deadline, "the clipboard was not cleared");
        std::thread::sleep(Duration::from_millis(100));
    }
}
