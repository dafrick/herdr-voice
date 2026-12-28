//! The sandbox self-test of design 12, test-mode builds only: once confined, the worker tries forbidden and allowed
//! things through safe calls and prints one line for each, `<name>: ok` or `<name>: errno <n>`, then exits without
//! reading its channel. The tests read the lines; the calls a safe API cannot make are checked on the filter's program
//! instead (`seccomp` tests).

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::net::{TcpListener, UdpSocket};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::net::{UnixDatagram, UnixStream};
use std::path::Path;
use std::process::Command;

use rustix::process::{DumpableBehavior, Pid, Resource, Rlimit};

/// A probe's name and the call it tries.
type Probe<'a> = (&'static str, Box<dyn FnOnce() -> io::Result<()> + 'a>);

fn line(out: &mut impl Write, name: &str, result: io::Result<()>) {
    let _ = match result {
        Ok(()) => writeln!(out, "{name}: ok"),
        Err(e) => writeln!(out, "{name}: errno {}", e.raw_os_error().unwrap_or(-1)),
    };
}

fn errno(e: rustix::io::Errno) -> io::Error {
    io::Error::from_raw_os_error(e.raw_os_error())
}

/// The file the self-test reads in the models folder; the test puts it there.
pub const MODEL: &str = "self-test-model";

/// Runs every probe, writing to `out`; `service` is the service's pid, `channel` the worker's end of the channel,
/// `models` the models folder, which holds [`MODEL`].
pub fn run(out: &mut impl Write, service: u32, channel: &OwnedFd, models: &Path) {
    let pid = |raw: u32| Pid::from_raw(raw as i32).expect("a pid");
    let own = std::process::id();
    let probes: Vec<Probe<'_>> = vec![
        (
            "tcp socket",
            Box::new(|| TcpListener::bind("127.0.0.1:0").map(drop)),
        ),
        (
            "udp socket",
            Box::new(|| UdpSocket::bind("127.0.0.1:0").map(drop)),
        ),
        (
            "unix socket",
            Box::new(|| UnixDatagram::unbound().map(drop)),
        ),
        ("socket pair", Box::new(|| UnixStream::pair().map(drop))),
        (
            "sendmsg on its channel",
            Box::new(|| {
                let stream = UnixStream::from(channel.try_clone()?);
                rustix::net::sendmsg(
                    stream.as_fd(),
                    &[io::IoSlice::new(b"x")],
                    &mut rustix::net::SendAncillaryBuffer::default(),
                    rustix::net::SendFlags::empty(),
                )
                .map(drop)
                .map_err(errno)
            }),
        ),
        (
            "run /bin/true",
            Box::new(|| Command::new("/bin/true").status().map(drop)),
        ),
        (
            "create a file",
            Box::new(|| File::create("/nonexistent/earful-self-test").map(drop)),
        ),
        (
            "open for writing",
            Box::new(|| OpenOptions::new().write(true).open("/dev/null").map(drop)),
        ),
        (
            "rename",
            Box::new(|| std::fs::rename("/nonexistent/earful-a", "/nonexistent/earful-b")),
        ),
        (
            "set an attribute",
            Box::new(|| {
                rustix::fs::setxattr(
                    "/nonexistent/earful-self-test",
                    "user.earful",
                    b"",
                    rustix::fs::XattrFlags::empty(),
                )
                .map_err(errno)
            }),
        ),
        (
            "make a folder",
            Box::new(|| std::fs::create_dir("/nonexistent/earful-self-test")),
        ),
        (
            "signal the service",
            Box::new(move || rustix::process::test_kill_process(pid(service)).map_err(errno)),
        ),
        (
            "signal its process group",
            Box::new(|| rustix::process::test_kill_current_process_group().map_err(errno)),
        ),
        (
            "set the service's limits",
            Box::new(move || {
                rustix::process::prlimit(
                    Some(pid(service)),
                    Resource::Core,
                    Rlimit {
                        current: Some(0),
                        maximum: Some(0),
                    },
                )
                .map(drop)
                .map_err(errno)
            }),
        ),
        (
            "make itself dumpable",
            Box::new(|| {
                rustix::process::set_dumpable_behavior(DumpableBehavior::Dumpable).map_err(errno)
            }),
        ),
        (
            "open /dev/tty",
            Box::new(|| File::open("/dev/tty").map(drop)),
        ),
        // Landlock (design 4): the models folder's files only, and not even its listing.
        (
            "read a file outside its folders",
            Box::new(|| std::fs::read("/etc/passwd").map(drop)),
        ),
        (
            "list the models folder",
            Box::new(|| std::fs::read_dir(models).map(drop)),
        ),
        // Allowed.
        (
            "signal itself",
            Box::new(move || rustix::process::test_kill_process(pid(own)).map_err(errno)),
        ),
        (
            "read a file in the models folder",
            Box::new(|| std::fs::read(models.join(MODEL)).map(drop)),
        ),
        (
            "start a thread",
            Box::new(|| {
                std::thread::spawn(|| ())
                    .join()
                    .map_err(|_| io::Error::other("the thread panicked"))
            }),
        ),
    ];
    for (name, probe) in probes {
        line(out, name, probe());
    }
}
