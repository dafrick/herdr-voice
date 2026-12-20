# Spec Delta

## Purpose

Which engine runs Earful's speech models, what it may read from the environment and from disk, which GPU it runs
on, and how text the model invents from silence or noise is kept out.

## ADDED Requirements

### Requirement: One speech engine
Earful SHALL run its Whisper and voice activity models with transcribe.cpp through `transcribe-cpp`, pinned to one
exact version with its default features off. It SHALL NOT link whisper-rs, whisper-rs-sys or any other crate that
bundles its own ggml; the dependency check SHALL fail when one is added.

#### Scenario: whisper-rs is added back
- **GIVEN** a change that adds `whisper-rs` to Earful's dependencies
- **WHEN** the dependency check runs
- **THEN** it fails, naming `whisper-rs` as banned

#### Scenario: The dependency graph
- **WHEN** `cargo tree -i whisper-rs-sys` runs in `modules/earful`
- **THEN** no package matches, and `transcribe-cpp` is required with an exact version

### Requirement: The engine's environment variables do not reach the service
The service SHALL run without any environment variable whose name starts with `TRANSCRIBE_`, however it is
started: by a client, by the CLI, or by hand.

#### Scenario: A dump folder in the person's environment
- **GIVEN** `TRANSCRIBE_DUMP_DIR` names a folder in the shell that starts the service
- **WHEN** a dictation is transcribed
- **THEN** the service's environment holds no `TRANSCRIBE_` variable, and nothing is written to that folder

### Requirement: Only catalogue models in the formats Earful loads today
The engine SHALL load only the catalogue's `.bin` Whisper and voice activity models, after their SHA-256 check,
with memory mapping off. Earful SHALL refuse to hand a GGUF file to the engine, and the catalogue SHALL hold no GGUF
model until a transcribe.cpp release closes a GGUF hparam validation gap found in our audit (upstream report
pending), that release has been audited again, and the engine runs in a process of its own.

#### Scenario: A GGUF file under a catalogue model's name
- **GIVEN** the selected model's file has been replaced by a GGUF file
- **WHEN** a dictation starts
- **THEN** the engine does not load it and the dictation ends with `error_model`

#### Scenario: The catalogue
- **WHEN** the catalogue's entries are listed
- **THEN** every Whisper and voice activity entry is a `.bin` file

### Requirement: Earful chooses the GPU
In a build with Vulkan, Earful SHALL load the Whisper model on the first Vulkan device the engine lists that is not
a software renderer, and SHALL NOT use the engine's automatic choice. With no such device, or when the load on it
fails, it SHALL load the model on the CPU.

#### Scenario: An integrated GPU listed before a discrete one
- **GIVEN** the engine lists an integrated GPU first and a discrete GPU second
- **WHEN** the Whisper model is loaded
- **THEN** it runs on the integrated GPU

#### Scenario: Only a software renderer
- **GIVEN** the only Vulkan device is a software renderer such as llvmpipe
- **WHEN** the Whisper model is loaded
- **THEN** it runs on the CPU

### Requirement: Text invented from silence is dropped
Earful SHALL drop a segment whose part of the recording holds no sound by the energy gate's measure, however sure
its text (the engine gives no token probabilities for Whisper), and segments that are only an annotation or punctuation, in addition to the engine's
own no-speech rule, the energy gate and the voice activity model. Silence and noise SHALL end as `no_speech` at
least as often as recorded in the no-speech baseline, and speech SHALL give the words recorded there.

#### Scenario: Noise and silence straight to the model
- **GIVEN** digital silence, synthetic noise, the recorded noise fixtures, and each speech fixture followed by
  silence or by recorded fan noise
- **WHEN** each is transcribed by the model directly, past the energy gate and the voice activity model
- **THEN** every case the no-speech baseline records as `no_speech` ends `no_speech`, and every speech case gives
  the words the baseline records

#### Scenario: Text over silence
- **GIVEN** a segment "Thank you." whose span holds no sound
- **WHEN** the segments are joined into the transcript
- **THEN** that segment is dropped

#### Scenario: A quiet word
- **GIVEN** a segment "Yes." over a word spoken at -40 dBFS in an otherwise silent recording
- **WHEN** the segments are joined into the transcript
- **THEN** the transcript is "Yes."

#### Scenario: Quiet speech
- **GIVEN** the English and German speech fixtures played 20, 25 and 30 dB quieter
- **WHEN** each is transcribed
- **THEN** its word error rate stays within the limit it has at full level
