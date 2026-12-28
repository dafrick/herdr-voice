//! The worker's end of the channel, with the descriptor rules of design 5: exactly one descriptor with each `load`
//! frame, attached to its first byte; none with any other frame; received with `MSG_CMSG_CLOEXEC`; a truncated
//! control message refused. The service sends a `load` with [`send_load`]; everything else goes with plain writes,
//! and the service reads replies with plain reads, so a descriptor the worker attached would be dropped unread.

use std::fmt;
use std::io::{self, IoSlice, IoSliceMut};
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};

use rustix::io::Errno;
use rustix::net::{
    RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, ReturnFlags, SendAncillaryBuffer,
    SendAncillaryMessage, SendFlags, recvmsg, sendmsg,
};

use crate::MessageError;
use crate::audio::Audio;
use crate::frame::{FrameError, HEADER, Kind, Reader, encode, parse_header};
use crate::message::ToWorker;

/// Room for two descriptors: one more than a frame may carry, so a second one is seen and refused rather than
/// only truncated. More than that sets `MSG_CTRUNC`.
const ANCILLARY: usize = rustix::cmsg_space!(ScmRights(2));

/// What the worker receives.
#[derive(Debug)]
pub enum Incoming {
    /// A control message; the open model file for a `load`, `None` for anything else.
    Control(ToWorker, Option<OwnedFd>),
    Audio(Audio),
}

/// Why the worker stops reading. A malformed frame from the service is a bug, and the worker exits.
#[derive(Debug)]
pub enum ReceiveError {
    Frame(FrameError),
    Message(MessageError),
    /// The kernel cut the control message (`MSG_CTRUNC`): more descriptors than there was room for.
    Truncated,
    /// A descriptor that came with a byte other than a frame's first.
    InsideFrame,
    /// A `load` without exactly one descriptor, or another frame with any.
    Descriptors {
        load: bool,
        count: usize,
    },
    /// Ancillary data other than descriptors.
    Ancillary,
    Io(io::Error),
}

impl fmt::Display for ReceiveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ReceiveError::Frame(e) => write!(f, "{e}"),
            ReceiveError::Message(e) => write!(f, "{e}"),
            ReceiveError::Truncated => write!(f, "a truncated control message"),
            ReceiveError::InsideFrame => write!(f, "a descriptor inside a frame"),
            ReceiveError::Descriptors { load: true, count } => {
                write!(f, "a load with {count} descriptors, not one")
            }
            ReceiveError::Descriptors { load: false, count } => {
                write!(f, "{count} descriptors with a frame that is not a load")
            }
            ReceiveError::Ancillary => write!(f, "ancillary data that is not a descriptor"),
            ReceiveError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for ReceiveError {}

/// Reads frames from the worker's end of the socket pair.
pub struct Channel<S: AsFd> {
    socket: S,
}

impl<S: AsFd> Channel<S> {
    pub fn new(socket: S) -> Self {
        Channel { socket }
    }

    /// The next frame. A clean end of the channel between frames is `Frame(Closed)`.
    pub fn receive(&mut self) -> Result<Incoming, ReceiveError> {
        let mut header = [0u8; HEADER];
        let mut fds = Vec::new();
        let got = self.fill(&mut header, Some(&mut fds))?;
        if got == 0 {
            return Err(ReceiveError::Frame(FrameError::Closed));
        }
        if got < HEADER {
            return Err(ReceiveError::Frame(FrameError::Truncated));
        }
        let (kind, len) = parse_header(header, Reader::Worker).map_err(ReceiveError::Frame)?;
        let mut body = vec![0u8; len];
        if self.fill(&mut body, None)? < len {
            return Err(ReceiveError::Frame(FrameError::Truncated));
        }
        match kind {
            Kind::Audio => {
                if !fds.is_empty() {
                    return Err(ReceiveError::Descriptors {
                        load: false,
                        count: fds.len(),
                    });
                }
                Ok(Incoming::Audio(
                    Audio::decode(&body).map_err(ReceiveError::Message)?,
                ))
            }
            Kind::Control => {
                let message = ToWorker::parse(&body).map_err(ReceiveError::Message)?;
                let load = matches!(message, ToWorker::Load(_));
                if fds.len() != usize::from(load) {
                    return Err(ReceiveError::Descriptors {
                        load,
                        count: fds.len(),
                    });
                }
                Ok(Incoming::Control(message, fds.pop()))
            }
            // `parse_header` lets the worker read only control and audio frames.
            Kind::Reply => Err(ReceiveError::Frame(FrameError::WrongKind(Kind::Reply))),
        }
    }

    /// Fills `buf` from the socket; the bytes read (fewer only at the end of the channel). Descriptors may come
    /// only with the first byte, and only when `first` collects them.
    fn fill(
        &mut self,
        buf: &mut [u8],
        mut first: Option<&mut Vec<OwnedFd>>,
    ) -> Result<usize, ReceiveError> {
        let mut done = 0;
        while done < buf.len() {
            let mut space = [MaybeUninit::uninit(); ANCILLARY];
            let mut control = RecvAncillaryBuffer::new(&mut space);
            let mut iov = [IoSliceMut::new(&mut buf[done..])];
            let msg = match recvmsg(
                &self.socket,
                &mut iov,
                &mut control,
                RecvFlags::CMSG_CLOEXEC,
            ) {
                Ok(msg) => msg,
                Err(Errno::INTR) => continue,
                Err(e) => return Err(ReceiveError::Io(e.into())),
            };
            // Received descriptors are owned here, so every return below closes them.
            let mut fds = Vec::new();
            let mut other = false;
            for message in control.drain() {
                match message {
                    RecvAncillaryMessage::ScmRights(received) => fds.extend(received),
                    _ => other = true,
                }
            }
            if msg.flags.contains(ReturnFlags::CTRUNC) {
                return Err(ReceiveError::Truncated);
            }
            if other {
                return Err(ReceiveError::Ancillary);
            }
            if !fds.is_empty() {
                match first.as_deref_mut() {
                    Some(collected) if done == 0 => collected.append(&mut fds),
                    _ => return Err(ReceiveError::InsideFrame),
                }
            }
            if msg.bytes == 0 {
                break;
            }
            done += msg.bytes;
        }
        Ok(done)
    }
}

/// Sends a `load` frame with `file` attached to its first byte (service side).
pub fn send_load<S: AsFd>(socket: S, load: &ToWorker, file: BorrowedFd<'_>) -> io::Result<()> {
    if !matches!(load, ToWorker::Load(_)) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "only a load carries a file",
        ));
    }
    let bytes =
        encode(Kind::Control, &load.to_body()).map_err(|e| io::Error::other(e.to_string()))?;
    send_with(socket.as_fd(), &bytes, &[file])
}

/// Sends `bytes` with `fds` attached to the first byte, then the rest with plain sends.
pub(crate) fn send_with(
    socket: BorrowedFd<'_>,
    bytes: &[u8],
    fds: &[BorrowedFd<'_>],
) -> io::Result<()> {
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(8))];
    let mut control = SendAncillaryBuffer::new(&mut space);
    if !fds.is_empty() && !control.push(SendAncillaryMessage::ScmRights(fds)) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "too many descriptors",
        ));
    }
    let mut sent = loop {
        match sendmsg(
            socket,
            &[IoSlice::new(bytes)],
            &mut control,
            SendFlags::NOSIGNAL,
        ) {
            Ok(0) if !bytes.is_empty() => return Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => break n,
            Err(Errno::INTR) => continue,
            Err(e) => return Err(e.into()),
        }
    };
    while sent < bytes.len() {
        let mut none = SendAncillaryBuffer::default();
        match sendmsg(
            socket,
            &[IoSlice::new(&bytes[sent..])],
            &mut none,
            SendFlags::NOSIGNAL,
        ) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => sent += n,
            Err(Errno::INTR) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::write_frame;
    use crate::message::{FileKey, Load, Role};
    use std::fs::File;
    use std::io::{Read, Seek, Write};
    use std::os::unix::net::UnixStream;

    fn load() -> ToWorker {
        ToWorker::Load(Load {
            role: Role::Whisper,
            file: FileKey {
                dev: 1,
                ino: 2,
                size: 3,
                ctime: 4,
                ctime_nsec: 5,
                mtime: 6,
                mtime_nsec: 7,
            },
            device: None,
            threads: 2,
        })
    }

    fn model() -> File {
        let mut f = tempfile();
        f.write_all(b"lmgg model").unwrap();
        f
    }

    /// An open file with no name left: its folder of its own (one per test thread) is gone too (#219).
    fn tempfile() -> File {
        let thread = format!("{:?}", std::thread::current().id()).replace(['(', ')'], "");
        let dir =
            std::env::temp_dir().join(format!("earful-engine-ipc-{}-{thread}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("model");
        let f = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        f
    }

    fn control(message: &ToWorker) -> Vec<u8> {
        encode(Kind::Control, &message.to_body()).unwrap()
    }

    #[test]
    fn a_load_brings_its_file_and_it_is_close_on_exec() {
        let (service, worker) = UnixStream::pair().unwrap();
        let file = model();
        send_load(&service, &load(), file.as_fd()).unwrap();
        let Incoming::Control(message, Some(fd)) = Channel::new(&worker).receive().unwrap() else {
            panic!("no file");
        };
        assert_eq!(message, load());
        let flags = rustix::io::fcntl_getfd(&fd).unwrap();
        assert!(flags.contains(rustix::io::FdFlags::CLOEXEC));
        let mut received = File::from(fd);
        received.rewind().unwrap();
        let mut text = String::new();
        received.read_to_string(&mut text).unwrap();
        assert_eq!(text, "lmgg model");
    }

    #[test]
    fn frames_without_descriptors_come_through() {
        let (mut service, worker) = UnixStream::pair().unwrap();
        write_frame(
            &mut service,
            Kind::Control,
            &ToWorker::Finish { job: 3 }.to_body(),
        )
        .unwrap();
        let audio = Audio {
            job: 3,
            seq: 0,
            samples: vec![1, 2, 3],
        };
        write_frame(&mut service, Kind::Audio, &audio.encode().unwrap()).unwrap();
        drop(service);
        let mut channel = Channel::new(&worker);
        assert!(matches!(
            channel.receive().unwrap(),
            Incoming::Control(ToWorker::Finish { job: 3 }, None)
        ));
        assert!(matches!(channel.receive().unwrap(), Incoming::Audio(a) if a == audio));
        assert!(matches!(
            channel.receive(),
            Err(ReceiveError::Frame(FrameError::Closed))
        ));
    }

    #[test]
    fn a_load_without_a_descriptor_is_refused() {
        let (mut service, worker) = UnixStream::pair().unwrap();
        service.write_all(&control(&load())).unwrap();
        assert!(matches!(
            Channel::new(&worker).receive(),
            Err(ReceiveError::Descriptors {
                load: true,
                count: 0
            })
        ));
    }

    #[test]
    fn a_load_with_two_descriptors_is_refused() {
        let (service, worker) = UnixStream::pair().unwrap();
        let (a, b) = (model(), model());
        send_with(service.as_fd(), &control(&load()), &[a.as_fd(), b.as_fd()]).unwrap();
        assert!(matches!(
            Channel::new(&worker).receive(),
            Err(ReceiveError::Descriptors {
                load: true,
                count: 2
            })
        ));
    }

    #[test]
    fn a_descriptor_on_another_frame_is_refused() {
        let file = model();
        for message in [ToWorker::Finish { job: 1 }, ToWorker::Shutdown {}] {
            let (service, worker) = UnixStream::pair().unwrap();
            send_with(service.as_fd(), &control(&message), &[file.as_fd()]).unwrap();
            assert!(matches!(
                Channel::new(&worker).receive(),
                Err(ReceiveError::Descriptors {
                    load: false,
                    count: 1
                })
            ));
        }
        let (service, worker) = UnixStream::pair().unwrap();
        let audio = encode(
            Kind::Audio,
            &Audio {
                job: 1,
                seq: 0,
                samples: vec![0; 4],
            }
            .encode()
            .unwrap(),
        )
        .unwrap();
        send_with(service.as_fd(), &audio, &[file.as_fd()]).unwrap();
        assert!(matches!(
            Channel::new(&worker).receive(),
            Err(ReceiveError::Descriptors {
                load: false,
                count: 1
            })
        ));
    }

    #[test]
    fn a_descriptor_inside_a_frame_is_refused() {
        let (service, worker) = UnixStream::pair().unwrap();
        let bytes = control(&load());
        // The header goes alone; the descriptor comes with the body's first byte.
        send_with(service.as_fd(), &bytes[..HEADER], &[]).unwrap();
        let file = model();
        send_with(service.as_fd(), &bytes[HEADER..], &[file.as_fd()]).unwrap();
        assert!(matches!(
            Channel::new(&worker).receive(),
            Err(ReceiveError::InsideFrame)
        ));
    }

    #[test]
    fn a_truncated_control_message_is_refused() {
        let (service, worker) = UnixStream::pair().unwrap();
        let files: Vec<File> = (0..8).map(|_| model()).collect();
        let fds: Vec<BorrowedFd<'_>> = files.iter().map(|f| f.as_fd()).collect();
        send_with(service.as_fd(), &control(&load()), &fds).unwrap();
        assert!(matches!(
            Channel::new(&worker).receive(),
            Err(ReceiveError::Truncated)
        ));
    }

    #[test]
    fn a_frame_cut_short_is_a_truncation() {
        let (mut service, worker) = UnixStream::pair().unwrap();
        let bytes = control(&ToWorker::Shutdown {});
        service.write_all(&bytes[..bytes.len() - 1]).unwrap();
        drop(service);
        assert!(matches!(
            Channel::new(&worker).receive(),
            Err(ReceiveError::Frame(FrameError::Truncated))
        ));
    }

    #[test]
    fn the_worker_refuses_reply_frames_and_oversized_ones() {
        let (mut service, worker) = UnixStream::pair().unwrap();
        service
            .write_all(&encode(Kind::Reply, b"{}").unwrap())
            .unwrap();
        assert!(matches!(
            Channel::new(&worker).receive(),
            Err(ReceiveError::Frame(FrameError::WrongKind(Kind::Reply)))
        ));
        let (mut service, worker) = UnixStream::pair().unwrap();
        let mut header = ((crate::frame::MAX_CONTROL + 2) as u32)
            .to_le_bytes()
            .to_vec();
        header.push(Kind::Control.byte());
        service.write_all(&header).unwrap();
        assert!(matches!(
            Channel::new(&worker).receive(),
            Err(ReceiveError::Frame(FrameError::TooLong { .. }))
        ));
    }

    #[test]
    fn only_a_load_is_sent_with_a_file() {
        let (service, _worker) = UnixStream::pair().unwrap();
        let file = model();
        assert!(send_load(&service, &ToWorker::Shutdown {}, file.as_fd()).is_err());
    }
}
