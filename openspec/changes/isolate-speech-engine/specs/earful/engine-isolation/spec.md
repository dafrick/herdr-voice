# Spec Delta

## Purpose

Where Earful's speech engine runs, what it may reach, how a crash, a hang and a cancel end, and what the service
accepts from it.

## ADDED Requirements

### Requirement: The engine runs only in a worker process
The system SHALL run the speech engine (the Whisper and voice activity models) only in a worker process that the
service starts, and SHALL NOT link the engine or any copy of ggml into the service. A worker SHALL NOT outlive the
service that started it.

#### Scenario: The service's dependencies
- **WHEN** the dependency check runs on Earful
- **THEN** the service's package depends on no crate that bundles the engine or ggml, and the worker's package does

#### Scenario: The service is killed
- **GIVEN** a running service with a worker
- **WHEN** the service is killed with `SIGKILL`
- **THEN** the worker exits too

### Requirement: The worker is confined
On Linux, the worker SHALL confine itself before it reads any model or audio: no new privileges, no core dump, no
new sockets of any kind, no kernel keyring, no starting of programs and no tracing of other processes. Where the
kernel has Landlock, the worker SHALL also be unable to read files outside the models folder or, on a GPU build,
to open devices other than the GPU's render nodes.

#### Scenario: Forbidden actions after confinement
- **GIVEN** a worker that has confined itself on a kernel with Landlock
- **WHEN** it tries to read a file in the person's home folder or `connection.json` in the runtime folder, to
  write to the models folder, to open a TCP or UDP socket, to connect to the D-Bus socket, to add a key to the
  kernel keyring, or to run `/bin/true`
- **THEN** each attempt fails

#### Scenario: The model it was handed
- **GIVEN** a confined worker
- **WHEN** the service hands it a checked model file
- **THEN** it loads that model

### Requirement: The worker starts with a clean environment
The worker SHALL start with none of the service's environment variables except those the GPU driver needs to be
found and the person's GPU device filter.

#### Scenario: The person's environment
- **GIVEN** the service was started with `TRANSCRIBE_DUMP_DIR`, `LD_PRELOAD` and `DBUS_SESSION_BUS_ADDRESS` set
- **WHEN** the worker starts
- **THEN** none of them is in the worker's environment

### Requirement: Older kernels confine as far as they can
The worker SHALL apply every confinement the kernel offers and report what it achieved. It SHALL refuse to run
without no-new-privileges and system call filtering. Without Landlock it SHALL run with the rest, the service SHALL
warn once when it starts, and `earful version --json` SHALL report the sandbox state. A model outside Earful's
catalogue, or in a format the catalogue does not ship, SHALL NOT be loaded by a worker without Landlock filesystem
rules.

#### Scenario: A kernel without Landlock
- **GIVEN** a kernel without Landlock
- **WHEN** a dictation of a catalogue model is transcribed
- **THEN** the text is delivered, the worker could open no socket, and the service's log and `earful version
  --json` say that file access is not confined

#### Scenario: No system call filtering
- **GIVEN** a worker that cannot install its system call filter
- **WHEN** a dictation is transcribed
- **THEN** the dictation ends with `error_model` and a message naming what is missing

### Requirement: Models reach the worker as checked open files
The service SHALL hand the worker each model as the open file it checked, and the worker SHALL load that file and
no other. The worker SHALL keep a loaded model across dictations until another file is handed over, the service
stops, or the worker ends.

#### Scenario: The file is replaced after the check
- **GIVEN** a model checked and handed to the worker
- **WHEN** another file is renamed over the model's path before the load
- **THEN** the worker loads the file that was checked

#### Scenario: Two dictations in a row
- **GIVEN** a dictation has been transcribed with a model
- **WHEN** the next dictation uses the same model
- **THEN** the model is not loaded again

### Requirement: A worker crash costs one dictation
When the worker crashes, exits, or sends a reply that breaks the protocol's limits while it transcribes a
dictation, the system SHALL end that dictation with `error_model` and a message that the speech engine stopped,
SHALL keep every other session and connection, and SHALL start a new worker for the next dictation. When the
worker crashed on the GPU, the system SHALL use the CPU from then on, and MAY transcribe that dictation again on the
CPU once.

#### Scenario: The engine aborts while transcribing
- **GIVEN** a worker that aborts while it transcribes a dictation
- **WHEN** that dictation is finished
- **THEN** it ends with `error_model`, the service keeps running and its connections stay open, and the next
  dictation is transcribed and delivered

#### Scenario: A reply too large
- **GIVEN** a worker that replies with more text than the protocol's limit
- **WHEN** the service reads the reply
- **THEN** it does not use the text, stops that worker, and ends the dictation with `error_model`

### Requirement: Repeated crashes back off
The system SHALL wait longer between starts of a worker that keeps crashing, and SHALL refuse, with `error_model`
and a request to reinstall it, a model whose file crashed the engine three times in a row, until that file
changes. A dictation SHALL NOT wait for the backoff longer than its transcription would take; it ends with
`error_model` instead.

#### Scenario: A model file that crashes the engine
- **GIVEN** a model file on which the engine has crashed three times in a row
- **WHEN** a dictation starts with that model
- **THEN** it ends with `error_model` asking to reinstall the model, and no worker loads it

#### Scenario: A reinstall
- **GIVEN** a model refused after three crashes
- **WHEN** the model is reinstalled
- **THEN** the next dictation loads it

### Requirement: Cancel and stop do not wait for the engine
A cancel SHALL end the dictation at once, whatever the worker is doing. A worker that does not answer a cancel or
a stop within a grace period SHALL be killed.

#### Scenario: A worker that hangs
- **GIVEN** a worker that stops answering while it transcribes
- **WHEN** a client cancels the dictation
- **THEN** the dictation ends `cancelled` at once, the worker is killed after the grace period, and the next
  dictation is transcribed by a new worker

#### Scenario: Stopping the service
- **GIVEN** a worker that stops answering
- **WHEN** the service is asked to stop
- **THEN** the service and the worker have both exited within the grace period plus the service's own stop

### Requirement: Worker and service come from one release
The system SHALL use only the worker builds in its own release folder, never one found through `PATH` or an
environment variable, and SHALL refuse a worker whose version differs from its own, ending the dictation with
`error_model` and a message to reinstall Earful.

#### Scenario: A mismatched worker
- **GIVEN** a release folder whose worker reports another version than the service
- **WHEN** a dictation is transcribed
- **THEN** it ends with `error_model` and a message to reinstall Earful
