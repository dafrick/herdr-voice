//! What a measurement records: one JSON line per metric, `{"metric": …, "value": …, "unit": …}`, appended to the
//! file `EARFUL_PERF_OUT` names. Only the metrics in `metrics.json` may be recorded, with a finite value within
//! their bounds, so a typo fails here and not in the nightly comparison.

use std::io::Write;

use serde_json::{Value, json};

/// The fixed list of metrics (nightly-performance design 5), shared with `scripts/perf.ts`.
const METRICS_JSON: &str = include_str!("metrics.json");

/// Whether measurements are on (`EARFUL_PERF=1`); says why not when they are off.
pub fn enabled() -> bool {
    if std::env::var_os("EARFUL_PERF").is_some_and(|v| v == "1") {
        return true;
    }
    eprintln!(
        "skipped: set EARFUL_PERF=1 (and EARFUL_PERF_OUT) to measure; `just perf-run` does both"
    );
    false
}

/// The entry of `metrics.json` for `name`.
fn entry(name: &str) -> Value {
    let list: Value = serde_json::from_str(METRICS_JSON).expect("metrics.json is JSON");
    list["metrics"]
        .as_array()
        .expect("metrics.json lists metrics")
        .iter()
        .find(|m| m["name"] == name)
        .cloned()
        .unwrap_or_else(|| panic!("{name} is not in tests/perf/metrics.json"))
}

/// The line recorded for `name` with `value`; panics on an unknown metric or a value it cannot have.
pub fn line(name: &str, value: f64) -> String {
    let m = entry(name);
    let max = m["max"].as_f64().expect("every metric has a max");
    assert!(
        value.is_finite() && (0.0..=max).contains(&value),
        "{name} = {value} is outside 0..={max}"
    );
    json!({"metric": name, "value": value, "unit": m["unit"]}).to_string()
}

/// Appends the line for `name` to the file `EARFUL_PERF_OUT` names.
pub fn record(name: &str, value: f64) {
    let line = line(name, value);
    let path =
        std::env::var_os("EARFUL_PERF_OUT").expect("EARFUL_PERF_OUT names the file a run writes");
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .expect("the run's output file opens");
    writeln!(file, "{line}").expect("the line is written");
}

/// The median of `samples` (the mean of the middle two for an even count).
pub fn median(mut samples: Vec<f64>) -> f64 {
    assert!(!samples.is_empty(), "no samples");
    samples.sort_by(f64::total_cmp);
    let mid = samples.len() / 2;
    if samples.len().is_multiple_of(2) {
        f64::midpoint(samples[mid - 1], samples[mid])
    } else {
        samples[mid]
    }
}

/// Whether the median of `samples` lies at `interval` or up to 5% above it: then a measure that should be shorter
/// is held back by the interval instead.
pub fn clusters_at(samples: &[f64], interval: f64) -> bool {
    let m = median(samples.to_vec());
    (interval..=interval * 1.05).contains(&m)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_names_the_metric_its_value_and_its_unit() {
        let line: Value = serde_json::from_str(&line("state_publish_ms", 12.5)).unwrap();
        assert_eq!(
            line,
            json!({"metric": "state_publish_ms", "value": 12.5, "unit": "ms"})
        );
    }

    #[test]
    #[should_panic(expected = "is not in tests/perf/metrics.json")]
    fn an_unknown_metric_is_refused() {
        line("state_publish_msec", 1.0);
    }

    #[test]
    #[should_panic(expected = "outside")]
    fn a_value_that_is_not_finite_is_refused() {
        line("state_publish_ms", f64::NAN);
    }

    #[test]
    #[should_panic(expected = "outside")]
    fn a_value_out_of_bounds_is_refused() {
        line("rtf.tiny", 101.0);
    }

    #[test]
    fn every_listed_metric_has_a_unit_a_bound_a_direction_and_a_kind() {
        let list: Value = serde_json::from_str(METRICS_JSON).unwrap();
        for m in list["metrics"].as_array().unwrap() {
            let name = m["name"].as_str().unwrap();
            assert!(
                ["ms", "hz", "ratio", "mib", "bytes"].contains(&m["unit"].as_str().unwrap()),
                "{name}"
            );
            assert!(m["max"].as_f64().unwrap() > 0.0, "{name}");
            assert!(
                ["lower", "higher"].contains(&m["better"].as_str().unwrap()),
                "{name}"
            );
            assert!(
                ["time", "rate", "ratio", "memory", "size", "calibration"]
                    .contains(&m["kind"].as_str().unwrap()),
                "{name}"
            );
        }
    }

    #[test]
    fn samples_held_back_by_the_interval_cluster_at_it_and_shorter_ones_do_not() {
        assert!(clusters_at(&[251.5, 251.4, 251.6], 250.0));
        assert!(clusters_at(&[250.0, 262.0, 255.0], 250.0));
        assert!(!clusters_at(&[3.1, 2.8, 251.0], 250.0));
        assert!(!clusters_at(&[270.0, 280.0, 290.0], 250.0));
    }

    #[test]
    fn the_median_of_an_odd_and_an_even_count() {
        assert_eq!(median(vec![3.0, 1.0, 2.0]), 2.0);
        assert_eq!(median(vec![4.0, 1.0, 3.0, 2.0]), 2.5);
    }
}
