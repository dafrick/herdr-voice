//! Frames (design 5): a little-endian `u32` with the length of the rest, one kind byte, then the body. Every length
//! is checked against its kind's limit before anything is allocated.

use std::fmt;
use std::io::{self, Read, Write};

/// The length field and the kind byte.
pub const HEADER: usize = 5;
/// The largest control message body (JSON), service to worker.
pub const MAX_CONTROL: usize = 64 * 1024;
/// The largest audio frame body: a job id, a sequence number and samples (about 32 s).
pub const MAX_AUDIO: usize = 1024 * 1024;
/// The largest reply body (JSON), worker to service.
pub const MAX_REPLY: usize = 1024 * 1024;

/// What a frame's body holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A control message from the service (JSON, [`crate::ToWorker`]).
    Control,
    /// Audio from the service ([`crate::Audio`]).
    Audio,
    /// A reply from the worker (JSON, [`crate::FromWorker`]).
    Reply,
}

impl Kind {
    /// The kind byte.
    pub fn byte(self) -> u8 {
        match self {
            Kind::Control => 1,
            Kind::Audio => 2,
            Kind::Reply => 3,
        }
    }

    /// The kind a byte names, if any.
    pub fn from_byte(byte: u8) -> Option<Kind> {
        match byte {
            1 => Some(Kind::Control),
            2 => Some(Kind::Audio),
            3 => Some(Kind::Reply),
            _ => None,
        }
    }

    /// The largest body of this kind.
    pub fn max_body(self) -> usize {
        match self {
            Kind::Control => MAX_CONTROL,
            Kind::Audio => MAX_AUDIO,
            Kind::Reply => MAX_REPLY,
        }
    }
}

/// Who reads the frames: the kinds each side may receive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reader {
    /// The worker reads control messages and audio.
    Worker,
    /// The service reads replies.
    Service,
}

impl Reader {
    fn accepts(self, kind: Kind) -> bool {
        match self {
            Reader::Worker => matches!(kind, Kind::Control | Kind::Audio),
            Reader::Service => kind == Kind::Reply,
        }
    }
}

/// One frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: Kind,
    pub body: Vec<u8>,
}

/// Why a frame could not be read or written.
#[derive(Debug)]
pub enum FrameError {
    /// The other end closed the channel between two frames.
    Closed,
    /// The channel ended inside a frame.
    Truncated,
    /// A length of 0: no kind byte.
    Empty,
    /// A kind byte that names no kind.
    UnknownKind(u8),
    /// A kind this side never receives (a reply sent to the worker, a control message sent to the service).
    WrongKind(Kind),
    /// A body longer than its kind allows.
    TooLong {
        kind: Kind,
        len: usize,
        max: usize,
    },
    Io(io::Error),
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FrameError::Closed => write!(f, "the channel closed"),
            FrameError::Truncated => write!(f, "the channel closed inside a frame"),
            FrameError::Empty => write!(f, "a frame without a kind"),
            FrameError::UnknownKind(byte) => write!(f, "a frame of unknown kind {byte}"),
            FrameError::WrongKind(kind) => write!(f, "a {kind:?} frame in the wrong direction"),
            FrameError::TooLong { kind, len, max } => {
                write!(f, "a {kind:?} frame of {len} bytes, more than {max}")
            }
            FrameError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for FrameError {}

/// The kind and body length in `header`, checked for `reader`.
pub fn parse_header(header: [u8; HEADER], reader: Reader) -> Result<(Kind, usize), FrameError> {
    let len = u32::from_le_bytes([header[0], header[1], header[2], header[3]]) as usize;
    if len == 0 {
        return Err(FrameError::Empty);
    }
    let kind = Kind::from_byte(header[4]).ok_or(FrameError::UnknownKind(header[4]))?;
    if !reader.accepts(kind) {
        return Err(FrameError::WrongKind(kind));
    }
    let body = len - 1;
    if body > kind.max_body() {
        return Err(FrameError::TooLong {
            kind,
            len: body,
            max: kind.max_body(),
        });
    }
    Ok((kind, body))
}

/// `kind` and `body` as one frame's bytes.
pub fn encode(kind: Kind, body: &[u8]) -> Result<Vec<u8>, FrameError> {
    if body.len() > kind.max_body() {
        return Err(FrameError::TooLong {
            kind,
            len: body.len(),
            max: kind.max_body(),
        });
    }
    // The limits are far below `u32::MAX`, so the length always fits.
    let len = u32::try_from(body.len() + 1).map_err(|_| FrameError::TooLong {
        kind,
        len: body.len(),
        max: kind.max_body(),
    })?;
    let mut out = Vec::with_capacity(HEADER + body.len());
    out.extend_from_slice(&len.to_le_bytes());
    out.push(kind.byte());
    out.extend_from_slice(body);
    Ok(out)
}

/// Writes one frame.
pub fn write_frame<W: Write>(w: &mut W, kind: Kind, body: &[u8]) -> Result<(), FrameError> {
    w.write_all(&encode(kind, body)?).map_err(FrameError::Io)
}

/// Reads one frame for `reader`, checking its length against its kind before reading the body.
pub fn read_frame<R: Read>(r: &mut R, reader: Reader) -> Result<Frame, FrameError> {
    let mut header = [0u8; HEADER];
    match fill(r, &mut header)? {
        0 => return Err(FrameError::Closed),
        n if n < HEADER => return Err(FrameError::Truncated),
        _ => {}
    }
    let (kind, len) = parse_header(header, reader)?;
    let mut body = vec![0u8; len];
    if fill(r, &mut body)? < len {
        return Err(FrameError::Truncated);
    }
    Ok(Frame { kind, body })
}

/// Reads until `buf` is full or the channel ends; the bytes read.
fn fill<R: Read>(r: &mut R, buf: &mut [u8]) -> Result<usize, FrameError> {
    let mut done = 0;
    while done < buf.len() {
        match r.read(&mut buf[done..]) {
            Ok(0) => break,
            Ok(n) => done += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(FrameError::Io(e)),
        }
    }
    Ok(done)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(len: u32, kind: u8) -> Vec<u8> {
        let mut h = len.to_le_bytes().to_vec();
        h.push(kind);
        h
    }

    #[test]
    fn a_frame_round_trips() {
        let bytes = encode(Kind::Reply, b"{}").unwrap();
        assert_eq!(bytes, [3, 0, 0, 0, 3, b'{', b'}']);
        let frame = read_frame(&mut &bytes[..], Reader::Service).unwrap();
        assert_eq!(
            frame,
            Frame {
                kind: Kind::Reply,
                body: b"{}".to_vec()
            }
        );
    }

    #[test]
    fn every_kind_is_read_at_its_limit_and_refused_past_it() {
        for (kind, reader) in [
            (Kind::Control, Reader::Worker),
            (Kind::Audio, Reader::Worker),
            (Kind::Reply, Reader::Service),
        ] {
            let max = kind.max_body();
            let at = encode(kind, &vec![0; max]).unwrap();
            assert_eq!(read_frame(&mut &at[..], reader).unwrap().body.len(), max);
            assert!(matches!(
                encode(kind, &vec![0; max + 1]),
                Err(FrameError::TooLong { len, .. }) if len == max + 1
            ));
            // A header that claims one byte more is refused before the body is read or allocated.
            let past = header(max as u32 + 2, kind.byte());
            assert!(matches!(
                read_frame(&mut &past[..], reader),
                Err(FrameError::TooLong { len, max: m, .. }) if len == max + 1 && m == max
            ));
        }
    }

    #[test]
    fn a_huge_length_is_refused_without_allocating() {
        let bytes = header(u32::MAX, Kind::Reply.byte());
        assert!(matches!(
            read_frame(&mut &bytes[..], Reader::Service),
            Err(FrameError::TooLong { .. })
        ));
    }

    #[test]
    fn unknown_kinds_are_refused() {
        for byte in [0u8, 4, 255] {
            let bytes = header(1, byte);
            assert!(matches!(
                read_frame(&mut &bytes[..], Reader::Service),
                Err(FrameError::UnknownKind(b)) if b == byte
            ));
        }
    }

    #[test]
    fn each_side_reads_only_its_own_kinds() {
        for kind in [Kind::Control, Kind::Audio] {
            let bytes = encode(kind, b"x").unwrap();
            assert!(matches!(
                read_frame(&mut &bytes[..], Reader::Service),
                Err(FrameError::WrongKind(k)) if k == kind
            ));
        }
        let bytes = encode(Kind::Reply, b"x").unwrap();
        assert!(matches!(
            read_frame(&mut &bytes[..], Reader::Worker),
            Err(FrameError::WrongKind(Kind::Reply))
        ));
    }

    #[test]
    fn a_frame_without_a_kind_is_refused() {
        let bytes = [0u8, 0, 0, 0, 3];
        assert!(matches!(
            read_frame(&mut &bytes[..], Reader::Service),
            Err(FrameError::Empty)
        ));
    }

    #[test]
    fn an_end_between_frames_is_a_close_and_inside_one_is_a_truncation() {
        assert!(matches!(
            read_frame(&mut &[][..], Reader::Service),
            Err(FrameError::Closed)
        ));
        assert!(matches!(
            read_frame(&mut &[3u8, 0][..], Reader::Service),
            Err(FrameError::Truncated)
        ));
        let mut bytes = encode(Kind::Reply, b"{}").unwrap();
        bytes.pop();
        assert!(matches!(
            read_frame(&mut &bytes[..], Reader::Service),
            Err(FrameError::Truncated)
        ));
    }

    #[test]
    fn frames_follow_each_other() {
        let mut bytes = encode(Kind::Reply, b"a").unwrap();
        bytes.extend(encode(Kind::Reply, b"bc").unwrap());
        let mut r = &bytes[..];
        assert_eq!(read_frame(&mut r, Reader::Service).unwrap().body, b"a");
        assert_eq!(read_frame(&mut r, Reader::Service).unwrap().body, b"bc");
        assert!(matches!(
            read_frame(&mut r, Reader::Service),
            Err(FrameError::Closed)
        ));
    }
}
