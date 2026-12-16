//! Input levels for `event.level`: the RMS of each 100 ms of 16 kHz audio, as a level between 0 and 1, kept as a
//! rolling series of the last eight windows (oldest first), published once per window, so 10 times a second.

use super::SAMPLE_RATE;

/// Samples per level window: 100 ms at 16 kHz.
pub const WINDOW: usize = SAMPLE_RATE as usize / 10;
/// Levels per `event.level`.
pub const LEVELS: usize = 8;
/// The level that maps to 0; quieter audio shows as silence.
pub const FLOOR_DBFS: f32 = -60.0;

/// Turns 16 kHz mono audio into level series, one per complete 100 ms window.
#[derive(Debug, Clone)]
pub struct LevelMeter {
    sum_sq: f64,
    count: usize,
    series: [f32; LEVELS],
}

impl Default for LevelMeter {
    fn default() -> Self {
        Self {
            sum_sq: 0.0,
            count: 0,
            series: [0.0; LEVELS],
        }
    }
}

impl LevelMeter {
    /// Feeds samples; calls `emit` with the current series each time a window completes.
    pub fn push(&mut self, samples: &[f32], mut emit: impl FnMut([f32; LEVELS])) {
        for &s in samples {
            self.sum_sq += f64::from(s) * f64::from(s);
            self.count += 1;
            if self.count == WINDOW {
                let rms = (self.sum_sq / WINDOW as f64).sqrt() as f32;
                self.series.rotate_left(1);
                self.series[LEVELS - 1] = level(rms);
                self.sum_sq = 0.0;
                self.count = 0;
                emit(self.series);
            }
        }
    }
}

/// Maps an RMS amplitude (full scale 1.0) to 0..1 on a decibel scale from [`FLOOR_DBFS`] to 0 dBFS.
pub fn level(rms: f32) -> f32 {
    if rms <= 0.0 {
        return 0.0;
    }
    let db = 20.0 * rms.log10();
    ((db - FLOOR_DBFS) / -FLOOR_DBFS).clamp(0.0, 1.0)
}

/// The RMS of `samples`, 0 for none.
pub fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f64 = samples.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
    (sum / samples.len() as f64).sqrt() as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_scale() {
        assert_eq!(level(0.0), 0.0);
        assert_eq!(level(1.0), 1.0);
        assert_eq!(level(2.0), 1.0);
        assert!((level(0.001) - 0.0).abs() < 1e-6); // -60 dBFS
        assert!((level(0.031_622_8) - 0.5).abs() < 1e-3); // -30 dBFS
        assert_eq!(level(1e-5), 0.0);
    }

    #[test]
    fn one_series_per_window_oldest_first() {
        let mut m = LevelMeter::default();
        let mut out = Vec::new();
        // 250 ms: two complete windows, the second louder.
        let quiet = vec![0.001f32; WINDOW];
        let loud = vec![0.5f32; WINDOW];
        m.push(&quiet, |s| out.push(s));
        m.push(&loud[..WINDOW / 2], |s| out.push(s));
        assert_eq!(out.len(), 1);
        m.push(&loud[WINDOW / 2..], |s| out.push(s));
        m.push(&loud[..WINDOW / 2], |s| out.push(s));
        assert_eq!(out.len(), 2);
        let last = out[1];
        assert_eq!(&last[..6], &[0.0; 6]);
        assert!(last[6].abs() < 1e-3);
        assert!((last[7] - level(0.5)).abs() < 1e-4);
        assert!(last.iter().all(|&l| (0.0..=1.0).contains(&l)));
    }

    #[test]
    fn sine_rms() {
        let s: Vec<f32> = (0..16_000).map(|i| (i as f32 * 0.1).sin()).collect();
        assert!((rms(&s) - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-2);
        assert_eq!(rms(&[]), 0.0);
    }
}
