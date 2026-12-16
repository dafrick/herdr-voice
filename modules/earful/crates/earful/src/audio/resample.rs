//! Streaming resampling to 16 kHz with rubato, done on the capture worker, never on the audio thread.

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Indexing, Resampler};

use super::SAMPLE_RATE;

/// Input frames per resampler call.
const CHUNK: usize = 1024;

/// Resamples a mono stream from the device rate to 16 kHz, chunk by chunk.
///
/// The output has the resampler's start-up delay trimmed, so it lines up with the input, and [`finish`]
/// flushes the tail, so `n` input samples give `ceil(n * 16000 / rate)` output samples.
///
/// [`finish`]: StreamResampler::finish
pub struct StreamResampler {
    inner: Option<Inner>,
    /// Input not yet resampled (less than one chunk).
    pending: Vec<f32>,
    input_len: usize,
    output_len: usize,
}

struct Inner {
    rb: Fft<f32>,
    out: Vec<f32>,
    /// Output samples still to drop from the start (the resampler delay).
    to_trim: usize,
    rate_in: u32,
}

impl StreamResampler {
    /// A resampler from `rate_in` Hz to 16 kHz; at 16 kHz it passes samples through.
    pub fn new(rate_in: u32) -> Result<Self, String> {
        let inner = if rate_in == SAMPLE_RATE {
            None
        } else {
            let rb = Fft::<f32>::new(
                rate_in as usize,
                SAMPLE_RATE as usize,
                CHUNK,
                1,
                FixedSync::Input,
            )
            .map_err(|e| format!("cannot resample from {rate_in} Hz: {e}"))?;
            let to_trim = rb.output_delay();
            let out = vec![0.0; rb.output_frames_max()];
            Some(Inner {
                rb,
                out,
                to_trim,
                rate_in,
            })
        };
        Ok(Self {
            inner,
            pending: Vec::with_capacity(CHUNK),
            input_len: 0,
            output_len: 0,
        })
    }

    /// Feeds input samples; appends the 16 kHz samples that are ready to `out`.
    pub fn push(&mut self, input: &[f32], out: &mut Vec<f32>) -> Result<(), String> {
        self.input_len += input.len();
        let Some(inner) = &mut self.inner else {
            out.extend_from_slice(input);
            self.output_len += input.len();
            return Ok(());
        };
        let mut rest = input;
        while !rest.is_empty() {
            let need = inner.rb.input_frames_next() - self.pending.len();
            let take = need.min(rest.len());
            self.pending.extend_from_slice(&rest[..take]);
            rest = &rest[take..];
            if self.pending.len() == inner.rb.input_frames_next() {
                self.output_len += inner.process(&self.pending, None, out)?;
                self.pending.clear();
            }
        }
        Ok(())
    }

    /// Flushes what is left; afterwards the output holds `ceil(n * 16000 / rate)` samples for `n` input samples.
    pub fn finish(mut self, out: &mut Vec<f32>) -> Result<(), String> {
        let Some(inner) = &mut self.inner else {
            return Ok(());
        };
        let expected = (self.input_len as u64 * u64::from(SAMPLE_RATE))
            .div_ceil(u64::from(inner.rate_in)) as usize;
        let partial = std::mem::take(&mut self.pending);
        let mut partial_len = partial.len();
        let mut chunk = partial;
        chunk.resize(inner.rb.input_frames_next(), 0.0);
        // The last partial chunk, then zeros until the delayed tail is out.
        while self.output_len < expected {
            let produced = inner.process(&chunk, Some(partial_len), out)?;
            self.output_len += produced;
            partial_len = 0;
            if produced == 0 && inner.to_trim == 0 {
                break;
            }
        }
        out.truncate(out.len() - (self.output_len - expected.min(self.output_len)));
        Ok(())
    }
}

impl Inner {
    /// Resamples one chunk; appends the output past the start-up delay and returns how many samples it appended.
    fn process(
        &mut self,
        chunk: &[f32],
        partial: Option<usize>,
        out: &mut Vec<f32>,
    ) -> Result<usize, String> {
        let frames = self.rb.input_frames_next();
        let input =
            InterleavedSlice::new(&chunk[..frames], 1, frames).map_err(|e| e.to_string())?;
        let len = self.out.len();
        let mut output =
            InterleavedSlice::new_mut(&mut self.out, 1, len).map_err(|e| e.to_string())?;
        let indexing = partial.map(|p| Indexing {
            partial_len: Some(p),
            ..Indexing::default()
        });
        let (_, produced) = self
            .rb
            .process_into_buffer(&input, &mut output, indexing.as_ref())
            .map_err(|e| e.to_string())?;
        let skip = self.to_trim.min(produced);
        self.to_trim -= skip;
        out.extend_from_slice(&self.out[skip..produced]);
        Ok(produced - skip)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    fn sine(freq: f32, rate: u32, n: usize) -> Vec<f32> {
        (0..n)
            .map(|i| 0.5 * (TAU * freq * i as f32 / rate as f32).sin())
            .collect()
    }

    /// Resamples `input` in pieces of `piece` samples, as the capture worker does.
    fn run(rate: u32, input: &[f32], piece: usize) -> Vec<f32> {
        let mut r = StreamResampler::new(rate).unwrap();
        let mut out = Vec::new();
        for p in input.chunks(piece) {
            r.push(p, &mut out).unwrap();
        }
        r.finish(&mut out).unwrap();
        out
    }

    #[test]
    fn passes_16k_through() {
        let input = sine(440.0, 16_000, 3000);
        assert_eq!(run(16_000, &input, 333), input);
    }

    #[test]
    fn length_is_exact() {
        for rate in [44_100, 48_000, 22_050, 8_000, 96_000] {
            for n in [0, 1, 999, 1024, 48_000, 48_001] {
                let input = sine(300.0, rate, n);
                let out = run(rate, &input, 480);
                let expected = (n as u64 * 16_000).div_ceil(u64::from(rate)) as usize;
                assert_eq!(out.len(), expected, "rate {rate}, n {n}");
            }
        }
    }

    #[test]
    fn sine_is_accurate_and_aligned() {
        for rate in [44_100, 48_000, 8_000] {
            let input = sine(1000.0, rate, rate as usize); // 1 s
            let out = run(rate, &input, 441);
            // The best fit within half a sample: rubato's delay is whole samples, so at 44.1 kHz a fraction of a
            // sample (microseconds) remains.
            let (lag, err) = (-10..=10)
                .map(|l| {
                    let lag = l as f32 * 0.05;
                    // Skip the edges, where the resampler sees the cut.
                    let err = (400..out.len() - 400)
                        .map(|i| {
                            (out[i] - 0.5 * (TAU * 1000.0 * (i as f32 + lag) / 16_000.0).sin())
                                .abs()
                        })
                        .fold(0.0f32, f32::max);
                    (lag, err)
                })
                .min_by(|a, b| a.1.total_cmp(&b.1))
                .unwrap();
            assert!(err < 0.01, "rate {rate}: max error {err} at lag {lag}");
        }
    }

    #[test]
    fn removes_content_above_8k() {
        // A 12 kHz tone at 48 kHz cannot exist at 16 kHz; it must be filtered, not aliased to 4 kHz.
        let input = sine(12_000.0, 48_000, 48_000);
        let out = run(48_000, &input, 1000);
        let rms = super::super::level::rms(&out[400..out.len() - 400]);
        assert!(rms < 0.01, "aliased energy {rms}");
    }

    #[test]
    fn piece_size_does_not_matter() {
        let input = sine(700.0, 44_100, 20_000);
        let a = run(44_100, &input, 1);
        let b = run(44_100, &input, 20_000);
        assert_eq!(a.len(), b.len());
        assert!(a.iter().zip(&b).all(|(x, y)| (x - y).abs() < 1e-5));
    }
}
