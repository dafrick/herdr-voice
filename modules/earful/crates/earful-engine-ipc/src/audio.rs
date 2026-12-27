//! Audio frames (design 5): a job id (`u64`), a sequence number (`u32`) and 16-bit little-endian samples at 16 kHz.

use crate::MessageError;
use crate::frame::MAX_AUDIO;

/// Samples per second.
pub const SAMPLE_RATE: u64 = 16_000;
/// The job id and the sequence number.
pub const AUDIO_HEADER: usize = 12;
/// The most samples one frame holds.
pub const MAX_SAMPLES: usize = (MAX_AUDIO - AUDIO_HEADER) / 2;
/// Samples charged for each audio frame on top of its own, for what holding a frame costs, so that empty frames
/// count too. The caps below count charged samples.
pub const FRAME_CHARGE: u64 = 64;
/// The most audio one job may have, charged: the longest recording (`limit_s` is at most 30 minutes) and a minute
/// more. Past it the service has broken the protocol (isolate-speech-engine design 6).
pub const MAX_JOB_SAMPLES: u64 = 31 * 60 * SAMPLE_RATE;
/// The most audio the worker holds at once, charged, over every job it has not ended: one job transcribing while
/// the next records (design 6). The service counts a closed segment held until its reply comes, the worker until it
/// has run. The worker allows one job's cap more, for the frames of a job it ended early that the service sent before
/// reading the reply, so a service within this cap never pushes the worker past its own.
pub const MAX_HELD_SAMPLES: u64 = 2 * MAX_JOB_SAMPLES;
/// Samples charged for each control frame, on top of the bytes of its strings (one sample each), so that control
/// frames count against the caps above too: see [`ToWorker::charge`](crate::ToWorker::charge).
pub const CONTROL_CHARGE: u64 = 64;
/// The most `load` frames, each with a descriptor, that wait for their reply at once. Past it the service has broken
/// the protocol.
pub const MAX_LOADS_WAITING: usize = 4;

/// One audio frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Audio {
    pub job: u64,
    /// Counts from 0 within a job, one up per frame.
    pub seq: u32,
    pub samples: Vec<i16>,
}

impl Audio {
    /// The frame's body. Refuses more than [`MAX_SAMPLES`]; split longer audio over several frames.
    pub fn encode(&self) -> Result<Vec<u8>, MessageError> {
        if self.samples.len() > MAX_SAMPLES {
            return Err(MessageError::TooLong("audio samples"));
        }
        let mut out = Vec::with_capacity(AUDIO_HEADER + 2 * self.samples.len());
        out.extend_from_slice(&self.job.to_le_bytes());
        out.extend_from_slice(&self.seq.to_le_bytes());
        for s in &self.samples {
            out.extend_from_slice(&s.to_le_bytes());
        }
        Ok(out)
    }

    /// The frame in `body`.
    pub fn decode(body: &[u8]) -> Result<Audio, MessageError> {
        if body.len() > MAX_AUDIO {
            return Err(MessageError::TooLong("audio frame"));
        }
        let (Some(head), Some(rest)) = (body.get(..AUDIO_HEADER), body.get(AUDIO_HEADER..)) else {
            return Err(MessageError::Malformed(
                "an audio frame shorter than its header".into(),
            ));
        };
        if rest.len() % 2 != 0 {
            return Err(MessageError::Malformed(
                "an audio frame with half a sample".into(),
            ));
        }
        let mut job = [0u8; 8];
        job.copy_from_slice(&head[..8]);
        let mut seq = [0u8; 4];
        seq.copy_from_slice(&head[8..]);
        Ok(Audio {
            job: u64::from_le_bytes(job),
            seq: u32::from_le_bytes(seq),
            samples: rest
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&c| i16::from_le_bytes(c))
                .collect(),
        })
    }
}

/// Samples as the engine takes them: floats in -1.0..1.0.
pub fn to_f32(samples: &[i16]) -> Vec<f32> {
    samples.iter().map(|&s| f32::from(s) / 32768.0).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_round_trips_little_endian() {
        let audio = Audio {
            job: 7,
            seq: 2,
            samples: vec![1, -1, i16::MAX, i16::MIN],
        };
        let body = audio.encode().unwrap();
        assert_eq!(&body[..12], &[7, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0]);
        assert_eq!(&body[12..14], &[1, 0]);
        assert_eq!(&body[14..16], &[0xff, 0xff]);
        assert_eq!(Audio::decode(&body).unwrap(), audio);
    }

    #[test]
    fn a_frame_holds_at_most_max_samples() {
        let at = Audio {
            job: 1,
            seq: 0,
            samples: vec![0; MAX_SAMPLES],
        };
        let body = at.encode().unwrap();
        assert!(body.len() <= MAX_AUDIO);
        assert_eq!(Audio::decode(&body).unwrap().samples.len(), MAX_SAMPLES);
        let past = Audio {
            job: 1,
            seq: 0,
            samples: vec![0; MAX_SAMPLES + 1],
        };
        assert!(matches!(past.encode(), Err(MessageError::TooLong(_))));
        assert!(matches!(
            Audio::decode(&vec![0; MAX_AUDIO + 2]),
            Err(MessageError::TooLong(_))
        ));
    }

    #[test]
    fn short_and_odd_frames_are_refused() {
        assert!(matches!(
            Audio::decode(&[0; 11]),
            Err(MessageError::Malformed(_))
        ));
        assert!(matches!(
            Audio::decode(&[0; 13]),
            Err(MessageError::Malformed(_))
        ));
        assert_eq!(Audio::decode(&[0; 12]).unwrap().samples, Vec::<i16>::new());
    }

    #[test]
    fn samples_become_floats_as_today() {
        assert_eq!(to_f32(&[0, 16384, -32768]), vec![0.0, 0.5, -1.0]);
    }
}
