# Spec Delta

## Purpose

How every build of Earful passes its settings to the speech engine's bundled ggml, and what a release proves about
the result before it ships.

## MODIFIED Requirements

### Requirement: The release proves each variant's CPU level
The variants are the speech engine worker builds; the service links no engine. A release build SHALL fail when the
engine's ggml in the baseline worker holds any AVX instruction, or when the v3 worker's holds none. `earful version
--json` SHALL report the CPU features each worker build in the release folder was built for.

#### Scenario: The baseline built with AVX
- **GIVEN** a baseline worker build whose engine was built with AVX enabled
- **WHEN** the release checks the variant
- **THEN** it fails, naming the variant and the instructions found

#### Scenario: The features of every worker build
- **GIVEN** an x86_64 release folder with the baseline, v3 and Vulkan workers
- **WHEN** `earful version --json` runs
- **THEN** it reports the CPU features of each of the three
