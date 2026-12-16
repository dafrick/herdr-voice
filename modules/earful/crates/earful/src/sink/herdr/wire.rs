//! herdr-core's framed mode (herdr-core `schema/README.md`, "Framed mode"): every frame is
//! `[channel u32 LE][kind u8][len u32 LE][payload]`. Channel 0 carries JSON-RPC; an attach gets a channel of its
//! own for the terminal's bytes.
//!
//! Earful only ever sends DATA, CREDIT and CLOSE: [`Outgoing`] has no other kind, so FOCUS, RESIZE, FACTS and
//! AUTOMATIC_INPUT cannot be sent by mistake (design 7).

use std::io::{self, Read};

/// Bytes in a frame header.
pub const HEADER: usize = 9;
/// The largest payload herdr-core accepts.
pub const MAX_PAYLOAD: usize = 16 * 1024 * 1024;

/// Kind 0: on channel 0 one JSON-RPC message, on other channels stream bytes.
pub const DATA: u8 = 0;
/// Kind 1: u32 LE, bytes the receiver consumed.
pub const CREDIT: u8 = 1;
/// Kind 2: the channel is over; from the core, a JSON reason.
pub const CLOSE: u8 = 2;
/// Kind 3, which Earful never sends: it would resize the terminal.
pub const RESIZE: u8 = 3;
/// Kind 4, which Earful never sends: it would take focus.
pub const FOCUS: u8 = 4;

/// A frame Earful sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outgoing {
    /// Bytes on a channel: a JSON-RPC message on channel 0, typed input on an attach channel.
    Data { channel: u32, payload: Vec<u8> },
    /// Bytes of a stream this side has consumed (flow control).
    Credit { channel: u32, bytes: u32 },
    /// Detach from a stream.
    Close { channel: u32 },
}

impl Outgoing {
    /// The frame's kind byte.
    pub fn kind(&self) -> u8 {
        match self {
            Outgoing::Data { .. } => DATA,
            Outgoing::Credit { .. } => CREDIT,
            Outgoing::Close { .. } => CLOSE,
        }
    }

    /// The frame on the wire. Fails for a payload over [`MAX_PAYLOAD`].
    pub fn encode(&self) -> io::Result<Vec<u8>> {
        let (channel, payload): (u32, &[u8]) = match self {
            Outgoing::Data { channel, payload } => (*channel, payload),
            Outgoing::Credit { channel, bytes } => {
                return Ok(frame(*channel, CREDIT, &bytes.to_le_bytes()));
            }
            Outgoing::Close { channel } => (*channel, &[]),
        };
        if payload.len() > MAX_PAYLOAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "frame payload over 16 MiB",
            ));
        }
        Ok(frame(channel, self.kind(), payload))
    }
}

fn frame(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.extend_from_slice(&channel.to_le_bytes());
    out.push(kind);
    out.extend_from_slice(
        &u32::try_from(payload.len())
            .unwrap_or(u32::MAX)
            .to_le_bytes(),
    );
    out.extend_from_slice(payload);
    out
}

/// A frame herdr-core sent, of any kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Incoming {
    /// Its channel.
    pub channel: u32,
    /// Its kind byte.
    pub kind: u8,
    /// Its payload.
    pub payload: Vec<u8>,
}

/// Parse a header into channel, kind and payload length.
pub fn decode_header(header: &[u8; HEADER]) -> io::Result<(u32, u8, usize)> {
    let channel = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let kind = header[4];
    let len = u32::from_le_bytes([header[5], header[6], header[7], header[8]]) as usize;
    if len > MAX_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame payload over 16 MiB",
        ));
    }
    Ok((channel, kind, len))
}

/// Read one frame; `Ok(None)` at a clean end of stream (between frames).
pub fn read_frame(reader: &mut impl Read) -> io::Result<Option<Incoming>> {
    let mut header = [0u8; HEADER];
    let mut got = 0;
    while got < HEADER {
        match reader.read(&mut header[got..]) {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "stream ended inside a frame",
                ));
            }
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    let (channel, kind, len) = decode_header(&header)?;
    let mut payload = vec![0; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(Incoming {
        channel,
        kind,
        payload,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_frame_layout() {
        let bytes = Outgoing::Data {
            channel: 7,
            payload: b"hi".to_vec(),
        }
        .encode()
        .unwrap();
        assert_eq!(bytes, [7, 0, 0, 0, DATA, 2, 0, 0, 0, b'h', b'i']);
    }

    #[test]
    fn credit_and_close_layout() {
        let credit = Outgoing::Credit {
            channel: 1,
            bytes: 0x0102_0304,
        }
        .encode()
        .unwrap();
        assert_eq!(credit, [1, 0, 0, 0, CREDIT, 4, 0, 0, 0, 4, 3, 2, 1]);
        let close = Outgoing::Close { channel: 0x0100 }.encode().unwrap();
        assert_eq!(close, [0, 1, 0, 0, CLOSE, 0, 0, 0, 0]);
    }

    #[test]
    fn round_trip_through_the_reader() {
        let mut wire = Vec::new();
        wire.extend(
            Outgoing::Data {
                channel: 0,
                payload: br#"{"id":1}"#.to_vec(),
            }
            .encode()
            .unwrap(),
        );
        wire.extend(Outgoing::Close { channel: 3 }.encode().unwrap());
        let mut reader = wire.as_slice();
        assert_eq!(
            read_frame(&mut reader).unwrap(),
            Some(Incoming {
                channel: 0,
                kind: DATA,
                payload: br#"{"id":1}"#.to_vec()
            })
        );
        assert_eq!(
            read_frame(&mut reader).unwrap(),
            Some(Incoming {
                channel: 3,
                kind: CLOSE,
                payload: vec![]
            })
        );
        assert_eq!(read_frame(&mut reader).unwrap(), None, "clean end");
    }

    #[test]
    fn reader_takes_frames_in_pieces() {
        // A reader that returns one byte at a time, like a slow pipe.
        struct Trickle<'a>(&'a [u8]);
        impl Read for Trickle<'_> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                let Some((first, rest)) = self.0.split_first() else {
                    return Ok(0);
                };
                buf[0] = *first;
                self.0 = rest;
                Ok(1)
            }
        }
        let wire = Outgoing::Data {
            channel: 2,
            payload: b"abc".to_vec(),
        }
        .encode()
        .unwrap();
        let frame = read_frame(&mut Trickle(&wire)).unwrap().unwrap();
        assert_eq!((frame.channel, frame.payload), (2, b"abc".to_vec()));
    }

    #[test]
    fn truncated_and_oversized_frames_fail() {
        let wire = Outgoing::Data {
            channel: 2,
            payload: b"abc".to_vec(),
        }
        .encode()
        .unwrap();
        assert!(read_frame(&mut &wire[..5]).is_err(), "cut in the header");
        assert!(read_frame(&mut &wire[..10]).is_err(), "cut in the payload");
        let mut huge = [0u8; HEADER];
        huge[5..9].copy_from_slice(&(MAX_PAYLOAD as u32 + 1).to_le_bytes());
        assert!(decode_header(&huge).is_err());
        let big = Outgoing::Data {
            channel: 1,
            payload: vec![0; MAX_PAYLOAD + 1],
        };
        assert!(big.encode().is_err());
    }

    #[test]
    fn outgoing_frames_are_never_focus_or_resize() {
        for frame in [
            Outgoing::Data {
                channel: 1,
                payload: vec![],
            },
            Outgoing::Credit {
                channel: 1,
                bytes: 1,
            },
            Outgoing::Close { channel: 1 },
        ] {
            assert!(![RESIZE, FOCUS].contains(&frame.kind()));
            assert_eq!(frame.encode().unwrap()[4], frame.kind());
        }
    }
}
