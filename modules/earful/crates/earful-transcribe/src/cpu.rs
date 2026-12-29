//! The CPU features this build's ggml was built for, as `ready` names them (design 13), so the service and
//! `earful version --json` tell the builds apart by what they were built for, not by a file name.
//!
//! transcribe.cpp has no system-info call, so they are the switches the build passed (`TRANSCRIBE_CMAKE_ARGS`,
//! recorded when the worker is compiled): what was asked for, not what ggml did, which the release proves by
//! scanning the built libraries (switch-to-transcribe-cpp design 3).

/// The CPU features of this build ([`from_cmake_args`] on its `TRANSCRIBE_CMAKE_ARGS`).
pub fn built_for() -> Vec<String> {
    from_cmake_args(
        option_env!("TRANSCRIBE_CMAKE_ARGS").unwrap_or_default(),
        std::env::consts::ARCH,
    )
}

/// The CPU features `-DGGML_<NAME>=ON` switches in `args` turn on for `arch` (the last switch of a name wins), named
/// as ggml names them; AVX brings SSE3 and SSSE3 with it. On aarch64 the x86 switches do nothing and NEON is always
/// on.
pub fn from_cmake_args(args: &str, arch: &str) -> Vec<String> {
    const X86: &[&str] = &[
        "SSE42", "AVX", "AVX2", "FMA", "F16C", "BMI2", "AVX_VNNI", "AVX512",
    ];
    if arch == "aarch64" {
        return vec!["NEON".into()];
    }
    if arch != "x86_64" {
        return Vec::new();
    }
    let mut on: Vec<&str> = Vec::new();
    for arg in args.split_whitespace() {
        let Some((name, value)) = arg.strip_prefix("-DGGML_").and_then(|a| a.split_once('='))
        else {
            continue;
        };
        if !X86.contains(&name) {
            continue;
        }
        on.retain(|n| *n != name);
        if value == "ON" {
            on.push(name);
        }
    }
    let mut out = Vec::new();
    if on.contains(&"AVX") {
        out.extend(["SSE3".to_owned(), "SSSE3".to_owned()]);
    }
    out.extend(
        X86.iter()
            .filter(|n| on.contains(n))
            .map(|n| (*n).to_owned()),
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_cpu_features_from_the_build_settings() {
        let common = "-DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_CCACHE=OFF";
        let v3 = format!(
            "{common} -DGGML_SSE42=ON -DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_BMI2=ON"
        );
        assert_eq!(
            from_cmake_args(&v3, "x86_64"),
            [
                "SSE3", "SSSE3", "SSE42", "AVX", "AVX2", "FMA", "F16C", "BMI2"
            ]
        );
        let baseline = format!(
            "{common} -DTRANSCRIBE_X86_CONSERVATIVE=ON -DGGML_SSE42=OFF -DGGML_AVX=OFF -DGGML_AVX2=OFF \
             -DGGML_FMA=OFF -DGGML_F16C=OFF -DGGML_BMI2=OFF"
        );
        assert!(from_cmake_args(&baseline, "x86_64").is_empty());
        assert!(from_cmake_args("", "x86_64").is_empty());
        // The Vulkan switch is a backend, not a CPU feature; aarch64 always has NEON.
        assert!(from_cmake_args(&format!("{common} -DGGML_VULKAN=ON"), "x86_64").is_empty());
        assert_eq!(from_cmake_args(common, "aarch64"), ["NEON"]);
        // A switch turned on, then off again, is off.
        assert!(from_cmake_args("-DGGML_AVX2=ON -DGGML_AVX2=OFF", "x86_64").is_empty());
    }

    #[test]
    fn this_build_names_what_it_was_built_for_within_what_ready_allows() {
        let features = built_for();
        if cfg!(target_arch = "aarch64") {
            assert_eq!(features, ["NEON"]);
        }
        assert!(features.len() <= earful_engine_ipc::message::MAX_CPU_FEATURES);
    }
}
