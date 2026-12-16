//! Sample conversion done on the audio thread: any sample format and channel count to mono f32.

use cpal::{FromSample, Sample};

/// Mixes interleaved `data` with `channels` channels down to mono f32 and hands it to `out` in blocks, without
/// allocating (it runs in the device callback). A trailing partial frame is ignored.
pub fn downmix<T, F>(data: &[T], channels: usize, mut out: F)
where
    T: Sample,
    f32: FromSample<T>,
    F: FnMut(&[f32]),
{
    const BLOCK: usize = 256;
    let channels = channels.max(1);
    let mut block = [0.0f32; BLOCK];
    let mut n = 0;
    let scale = 1.0 / channels as f32;
    for frame in data.chunks_exact(channels) {
        let sum: f32 = frame.iter().map(|&s| f32::from_sample(s)).sum();
        block[n] = sum * scale;
        n += 1;
        if n == BLOCK {
            out(&block);
            n = 0;
        }
    }
    if n > 0 {
        out(&block[..n]);
    }
}

/// Converts a mono f32 sample to 16-bit, clamping to the valid range.
pub fn to_i16(x: f32) -> i16 {
    // Clamped to [-1, 1] first, so the product fits i16 and the cast cannot truncate.
    (x.clamp(-1.0, 1.0) * f32::from(i16::MAX)).round() as i16
}

/// Converts a 16-bit sample to f32 in [-1, 1].
pub fn from_i16(x: i16) -> f32 {
    f32::from(x) / f32::from(i16::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collect<T>(data: &[T], channels: usize) -> Vec<f32>
    where
        T: Sample,
        f32: FromSample<T>,
    {
        let mut v = Vec::new();
        downmix(data, channels, |b| v.extend_from_slice(b));
        v
    }

    #[test]
    fn f32_stereo_is_averaged() {
        assert_eq!(collect(&[0.5f32, -0.5, 1.0, 0.0], 2), vec![0.0, 0.5]);
    }

    #[test]
    fn i16_is_scaled() {
        let v = collect(&[i16::MAX, 0, i16::MIN / 2], 1);
        assert!((v[0] - 1.0).abs() < 1e-4);
        assert_eq!(v[1], 0.0);
        assert!((v[2] + 0.5).abs() < 1e-4);
    }

    #[test]
    fn unsigned_and_wide_formats() {
        let v = collect(&[u16::MAX / 2 + 1, u16::MAX], 1);
        assert!(v[0].abs() < 1e-4);
        assert!((v[1] - 1.0).abs() < 1e-3);
        let v = collect(&[i32::MIN / 4], 1);
        assert!((v[0] + 0.25).abs() < 1e-4);
    }

    #[test]
    fn many_channels_and_long_buffers() {
        let data: Vec<f32> = (0..6 * 1000)
            .map(|i| if i % 6 == 0 { 0.6 } else { 0.0 })
            .collect();
        let v = collect(&data, 6);
        assert_eq!(v.len(), 1000);
        assert!(v.iter().all(|&x| (x - 0.1).abs() < 1e-6));
        // A trailing partial frame is dropped.
        assert_eq!(collect(&[0.1f32, 0.2, 0.3], 2).len(), 1);
    }

    #[test]
    fn i16_round_trip() {
        assert_eq!(to_i16(2.0), i16::MAX);
        assert_eq!(to_i16(-2.0), -i16::MAX);
        assert_eq!(to_i16(0.0), 0);
        assert!((from_i16(to_i16(0.25)) - 0.25).abs() < 1e-4);
    }
}
