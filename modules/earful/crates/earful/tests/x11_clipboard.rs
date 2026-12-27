//! The clipboard on a real X server (Xvfb from the dev shell): a copy; a copy after another X client sent arboard's
//! window a synthetic `DestroyNotify` and after the X server went away and came back (each stops arboard's serving
//! thread for good, and Earful must reconnect, text-out A1); and the timed clear (harden-dependency-use design 8 and
//! 10). It fails when an arboard bump turns Earful's reset into a no-op. One test in its own file, so it owns the
//! process's `DISPLAY`.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// The hang ceiling, shared with the other tests.
#[path = "common/hang.rs"]
#[expect(dead_code, reason = "this test uses only part of the hang helpers")]
mod hang;
/// The watchdog that stops an Xvfb whatever ends the test (#158).
#[path = "common/reaper.rs"]
mod reaper;

use earful::sink::{Clipboard, SystemClipboard};

/// An Xvfb on `display` (`None`: a free one it picks); dropped, it is stopped. Its watchdog stops it when the test
/// process dies with no Drop run (#158).
struct Xvfb {
    child: Child,
    display: u32,
    _reaper: reaper::Reaper,
}

impl Xvfb {
    fn start(display: Option<u32>) -> Xvfb {
        let reaper = reaper::Reaper::marked(None);
        let mut command = Command::new("Xvfb");
        command.env(reaper::VAR, reaper.mark().1);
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
        let xvfb = Xvfb {
            child,
            display,
            _reaper: reaper,
        };
        xvfb.wait_ready();
        xvfb
    }

    /// Until the display's socket accepts connections.
    fn wait_ready(&self) {
        let socket = format!("/tmp/.X11-unix/X{}", self.display);
        assert!(
            hang::wait(|| std::os::unix::net::UnixStream::connect(&socket).is_ok()),
            "Xvfb :{} did not start",
            self.display
        );
    }
}

impl Drop for Xvfb {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A separate X client, as another program on the display would be.
struct XClient {
    conn: x11rb::rust_connection::RustConnection,
    window: u32,
    clipboard: u32,
}

impl XClient {
    fn connect() -> XClient {
        use x11rb::connection::Connection;
        use x11rb::protocol::xproto::{ConnectionExt, CreateWindowAux, WindowClass};
        let (conn, screen) = x11rb::connect(None).unwrap();
        let root = conn.setup().roots[screen].root;
        let window = conn.generate_id().unwrap();
        conn.create_window(
            x11rb::COPY_DEPTH_FROM_PARENT,
            window,
            root,
            0,
            0,
            1,
            1,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &CreateWindowAux::new(),
        )
        .unwrap();
        let clipboard = XClient::atom(&conn, b"CLIPBOARD");
        XClient {
            conn,
            window,
            clipboard,
        }
    }

    fn atom(conn: &x11rb::rust_connection::RustConnection, name: &[u8]) -> u32 {
        use x11rb::protocol::xproto::ConnectionExt;
        conn.intern_atom(false, name).unwrap().reply().unwrap().atom
    }

    /// The window that owns CLIPBOARD (`x11rb::NONE` when nobody does).
    fn owner(&self) -> u32 {
        use x11rb::protocol::xproto::ConnectionExt;
        self.conn
            .get_selection_owner(self.clipboard)
            .unwrap()
            .reply()
            .unwrap()
            .owner
    }

    /// What the clipboard's owner serves as UTF-8 text; `None` when nobody owns it or the owner does not answer
    /// within `HANG`. Each read asks for a property of its own, so a late answer to an earlier read that timed out
    /// is not taken for this one's.
    fn text(&self) -> Option<String> {
        self.text_within(hang::HANG)
    }

    /// [`XClient::text`], waiting up to `wait` for the answer.
    fn text_within(&self, wait: Duration) -> Option<String> {
        use x11rb::connection::Connection;
        use x11rb::protocol::Event;
        use x11rb::protocol::xproto::{AtomEnum, ConnectionExt};
        static READS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let read = READS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (utf8, property) = (
            XClient::atom(&self.conn, b"UTF8_STRING"),
            XClient::atom(&self.conn, format!("EARFUL_TEST_READ_{read}").as_bytes()),
        );
        self.conn
            .convert_selection(
                self.window,
                self.clipboard,
                utf8,
                property,
                x11rb::CURRENT_TIME,
            )
            .unwrap();
        self.conn.flush().unwrap();
        let deadline = Instant::now() + wait;
        while Instant::now() < deadline {
            match self.conn.poll_for_event().unwrap() {
                Some(Event::SelectionNotify(e))
                    if e.requestor == self.window
                        && (e.property == property || e.property == x11rb::NONE)
                        && e.target == utf8 =>
                {
                    if e.property == x11rb::NONE {
                        return None;
                    }
                    let reply = self
                        .conn
                        .get_property(true, self.window, property, AtomEnum::ANY, 0, u32::MAX)
                        .unwrap()
                        .reply()
                        .unwrap();
                    return String::from_utf8(reply.value).ok();
                }
                Some(_) => {}
                None => std::thread::sleep(Duration::from_millis(10)),
            }
        }
        None
    }

    /// Copies, as another program would: this client's window becomes CLIPBOARD's owner.
    fn take_clipboard(&self) {
        use x11rb::connection::Connection;
        use x11rb::protocol::xproto::ConnectionExt;
        self.conn
            .set_selection_owner(self.window, self.clipboard, x11rb::CURRENT_TIME)
            .unwrap();
        self.conn.flush().unwrap();
        assert_eq!(self.owner(), self.window);
    }

    /// Sends the owner of the CLIPBOARD selection (arboard's window) a `DestroyNotify` it did not ask for, as any
    /// X client can, and waits until the owner stops answering: arboard's serving thread has stopped. A read that
    /// timed out on a busy machine could look the same, so the stop is confirmed: the window still owns the
    /// clipboard and does not answer for three seconds. Only a reconnect can serve the next copy.
    fn send_destroy_notify(&self) {
        use x11rb::connection::Connection;
        use x11rb::protocol::xproto::{
            ConnectionExt, DESTROY_NOTIFY_EVENT, DestroyNotifyEvent, EventMask,
        };
        let owner = self.owner();
        assert_ne!(owner, x11rb::NONE, "nobody owns the clipboard");
        let event = DestroyNotifyEvent {
            response_type: DESTROY_NOTIFY_EVENT,
            sequence: 0,
            event: owner,
            window: owner,
        };
        self.conn
            .send_event(false, owner, EventMask::STRUCTURE_NOTIFY, event)
            .unwrap();
        self.conn.flush().unwrap();
        // A stopped owner shows only as silence, so each read here waits a short window for its answer.
        assert!(
            hang::wait(|| {
                // timing: the stop shows only as silence: a window, not a limit
                self.text_within(Duration::from_millis(500)).is_none()
            }),
            "arboard still serves after the DestroyNotify"
        );
        assert_eq!(self.owner(), owner, "the owner changed instead of stopping");
        assert_eq!(
            // timing: the stop shows only as silence: a window, not a limit
            self.text_within(Duration::from_secs(3)),
            None,
            "arboard still serves after the DestroyNotify"
        );
    }
}

/// Points `DISPLAY` at `xvfb`.
fn use_display(xvfb: &Xvfb) {
    // SAFETY: this file's only test; the other threads (arboard's, Earful's timer) read no environment.
    unsafe {
        std::env::set_var("DISPLAY", format!(":{}", xvfb.display));
    }
}

/// Polls `check` until it holds, up to `HANG`.
fn eventually(what: &str, check: impl FnMut() -> bool) {
    assert!(hang::wait(check), "{what}");
}

#[test]
fn the_x11_clipboard_copies_reconnects_and_clears() {
    let first = Xvfb::start(None);
    use_display(&first);
    // SAFETY: as in `use_display`.
    unsafe {
        std::env::remove_var("WAYLAND_DISPLAY");
    }
    let clipboard = SystemClipboard::default();
    clipboard.set_clear_after(None);
    assert_eq!(clipboard.set_text("first"), Ok(()));
    let reader = XClient::connect();
    assert_eq!(reader.text().as_deref(), Some("first"));

    // Another X client stops arboard's serving thread (confirmed), so only a reconnect can serve the next copy.
    reader.send_destroy_notify();
    assert_eq!(clipboard.set_text("after destroy"), Ok(()));
    assert_eq!(reader.text().as_deref(), Some("after destroy"));

    // The X server goes away and another comes up: arboard's connection and its serving thread are gone, and the
    // next copy must still work. A new display number, so no other Xvfb on the machine can take the old one.
    drop(reader);
    drop(first);
    let second = Xvfb::start(None);
    use_display(&second);
    assert_eq!(clipboard.set_text("second"), Ok(()));
    let reader = XClient::connect();
    assert_eq!(reader.text().as_deref(), Some("second"));

    // A timed clear empties the clipboard while Earful still owns it.
    clipboard.set_clear_after(Some(Duration::from_millis(500)));
    assert_eq!(clipboard.set_text("third"), Ok(()));
    assert_eq!(reader.text().as_deref(), Some("third"));
    eventually("the clipboard was not cleared", || {
        reader.owner() == x11rb::NONE
    });

    // The person copies something else before the delay is over: the clear leaves it alone.
    assert_eq!(clipboard.set_text("fourth"), Ok(()));
    assert_eq!(reader.text().as_deref(), Some("fourth"));
    let other = XClient::connect();
    other.take_clipboard();
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(
        reader.owner(),
        other.window,
        "the clear took another program's copy"
    );
}
