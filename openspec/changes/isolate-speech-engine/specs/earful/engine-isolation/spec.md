# Spec Delta

## Purpose

Where Earful's speech engine runs, what it may reach, how a crash, a hang and a cancel end, and what the service
accepts from it.

## ADDED Requirements

### Requirement: The engine runs only in a worker process
The system SHALL run the speech engine (the Whisper and voice activity models) only in a worker process that the
service starts and supervises, and SHALL NOT link the engine or any copy of ggml into the service. A worker SHALL
NOT outlive the service that started it. The worker SHALL ship in the same release as the service and SHALL NOT need
to be installed or started by the person.

#### Scenario: The service's dependencies
- **WHEN** the dependency check runs on Earful
- **THEN** the service's package depends on no crate that bundles the engine or ggml, and the worker's package does

#### Scenario: The service is killed
- **GIVEN** a running service with a worker
- **WHEN** the service is killed with `SIGKILL`
- **THEN** the worker exits too

#### Scenario: One download
- **WHEN** the mod installs an Earful release
- **THEN** the one tarball it downloads holds the service and every worker build, and nothing else is downloaded

### Requirement: The worker is confined
On Linux, the worker SHALL confine itself before it reads any model or audio and before any GPU driver code runs:
no inherited files besides its channel and standard streams, no new privileges, no core dump, no new sockets of any
kind, no kernel keyring, no programs or processes of its own, and no signals or tracing of other processes.

#### Scenario: Forbidden actions after confinement
- **GIVEN** a worker that has confined itself
- **WHEN** it tries to open a TCP, UDP or Unix socket, to connect to the D-Bus socket, to add a key to the kernel
  keyring, to run `/bin/true`, to fork, to start a thread in a new user namespace, or to signal its process group or
  the service
- **THEN** each attempt fails

#### Scenario: A descriptor leaked into the service
- **GIVEN** the service holds an open socket without close-on-exec when it starts the worker
- **WHEN** the worker has confined itself
- **THEN** the worker holds no descriptor but its channel and its standard streams

### Requirement: File access is confined
Where the kernel has Landlock, the worker SHALL be unable to read files outside the models folder and, for a GPU
build, the files the GPU driver needs to start, and unable to open devices other than the GPU's device nodes (render
nodes, or NVIDIA's device files). A CPU worker SHALL be unable to write, create, rename, truncate or delete any
file, with or without Landlock.

#### Scenario: The person's files
- **GIVEN** a CPU worker that has confined itself on a kernel with Landlock
- **WHEN** it tries to read a file in the person's home folder or `connection.json` in the runtime folder
- **THEN** each attempt fails

#### Scenario: Writing without Landlock
- **GIVEN** a CPU worker that has confined itself on a kernel without Landlock
- **WHEN** it tries to write to a file in the home folder, to create one, or to rename or delete one
- **THEN** each attempt fails

#### Scenario: The model it was handed
- **GIVEN** a confined worker
- **WHEN** the service hands it a checked model file
- **THEN** it loads that model

### Requirement: The GPU worker's shader cache
A GPU worker SHALL write only regular files and folders, and only in the shader cache folder of its own Earful
version. The service SHALL clear that folder after any GPU crash, when the Whisper model changes, before a model
outside the catalogue loads and when it grows past a size limit, and SHALL remove the folders of other versions.

#### Scenario: The shader cache after a GPU crash
- **GIVEN** a GPU worker that wrote files to its shader cache folder and then crashed
- **WHEN** the service starts its next GPU worker
- **THEN** that worker starts with an empty shader cache folder

#### Scenario: Another version's cache
- **GIVEN** a shader cache folder left by another Earful version
- **WHEN** the service starts a GPU worker
- **THEN** that folder is gone, and the worker cannot read it

#### Scenario: A model from the person
- **GIVEN** a shader cache folder that a worker running a catalogue model filled
- **WHEN** the person's own model, outside the catalogue, is about to load on the GPU
- **THEN** the service clears the folder first, and clears it again before a catalogue model runs on the GPU

### Requirement: The service is out of the worker's reach
The service SHALL make itself not dumpable, so that no other process of the same user, its workers included, can
read or write its memory or read its environment or descriptors through `/proc`.

#### Scenario: The service's memory
- **GIVEN** a running service and its confined worker
- **WHEN** the worker tries to open `/proc/<service pid>/mem`
- **THEN** the attempt fails

### Requirement: The worker starts with a clean environment
The worker SHALL start with none of the service's environment variables except those the GPU driver needs to be
found and the person's GPU device filter.

#### Scenario: The person's environment
- **GIVEN** the service was started with `TRANSCRIBE_DUMP_DIR`, `LD_PRELOAD` and `DBUS_SESSION_BUS_ADDRESS` set
- **WHEN** the worker starts
- **THEN** none of them is in the worker's environment

### Requirement: Older kernels confine as far as they can
The worker SHALL apply every confinement the kernel offers, report what it achieved, and refuse to run without
no-new-privileges and system call filtering. Without Landlock, a CPU worker SHALL run with the rest and the service
SHALL warn once and report it in `earful version --json`; a GPU worker SHALL NOT be used. A model outside the
catalogue's files and formats SHALL NOT be loaded by a worker without Landlock filesystem rules.

#### Scenario: A kernel without Landlock
- **GIVEN** a kernel without Landlock
- **WHEN** a dictation of a catalogue model is transcribed
- **THEN** the text is delivered by a CPU worker that could open no socket and write no file, and the service's log
  and `earful version --json` say that file reads are not confined

#### Scenario: No system call filtering
- **GIVEN** a worker that cannot install its system call filter
- **WHEN** a dictation is transcribed
- **THEN** the dictation ends with `error_internal` and a detail naming what is missing

### Requirement: Models reach the worker as checked open files
The service SHALL hand the worker each model as the open file it checked, and the worker SHALL load that file and
no other. The worker SHALL keep a loaded model across dictations until another file, device or thread count is
asked for, the service stops, or the worker ends.

#### Scenario: The file is replaced after the check
- **GIVEN** a model checked and handed to the worker
- **WHEN** another file is renamed over the model's path before the load
- **THEN** the worker loads the file that was checked

#### Scenario: Two dictations in a row
- **GIVEN** a dictation has been transcribed with a model
- **WHEN** the next dictation uses the same model
- **THEN** the model is not loaded again

### Requirement: The worker's output is untrusted
The system SHALL bound and check every message from the worker before using it, and SHALL treat a message that
breaks the limits as a crash. It SHALL NOT pass the worker's standard error to its own log unbounded or with control
characters.

#### Scenario: A reply too large
- **GIVEN** a worker that replies with more text than the protocol's limit
- **WHEN** the service reads the reply
- **THEN** it does not use the text, stops that worker, and ends the dictation with `error_model`

#### Scenario: Escape sequences on standard error
- **GIVEN** a worker that writes terminal escape sequences and thousands of lines to its standard error
- **WHEN** the service logs them
- **THEN** the log holds no control characters, and only a bounded number of the lines

### Requirement: A worker crash costs one dictation
When the worker crashes, exits, or breaks the protocol while it transcribes a dictation, the system SHALL end that
dictation with `error_model` and a detail that the speech engine stopped, SHALL keep every other session and
connection, and SHALL start a new worker for the next dictation.

#### Scenario: The engine aborts while transcribing
- **GIVEN** a worker that aborts while it transcribes a dictation
- **WHEN** that dictation is finished
- **THEN** it ends with `error_model`, the service keeps running and its connections stay open, and the next
  dictation is transcribed and delivered

### Requirement: A GPU crash moves Earful to the CPU
When the worker crashes on the GPU after it reported ready, the system SHALL use the CPU from then on, SHALL
transcribe that dictation again on the CPU once unless it was cancelled, SHALL save `backend = "cpu"` in the config
unless `EARFUL_VARIANT` chose the build, and SHALL put the note `gpu_fallback` on the next outcome it reports. A job
that passes its deadline or exceeds its text or segment budget, and a GPU worker that fails before it is ready,
SHALL NOT count as a GPU crash.

#### Scenario: A crash on the GPU
- **GIVEN** a GPU worker that crashes while it transcribes a dictation
- **WHEN** that dictation is finished
- **THEN** a CPU worker transcribes it and its text is delivered with the note `gpu_fallback`, the config holds
  `backend = "cpu"`, and later dictations, and later starts of the service, run on the CPU

#### Scenario: A crash on the GPU while cancelled
- **GIVEN** a GPU worker that crashes while it transcribes a dictation that the person cancels meanwhile
- **WHEN** the next dictation is finished
- **THEN** the cancelled dictation is not transcribed again, and the next one runs on the CPU and carries the note
  `gpu_fallback`

#### Scenario: A slow GPU is not a crash
- **GIVEN** a GPU worker whose job passes its deadline
- **WHEN** the dictation ends with `error_model`
- **THEN** `backend` in the config is unchanged and no outcome carries the note `gpu_fallback`

#### Scenario: Too much text is not a crash
- **GIVEN** a GPU worker whose replies for a dictation exceed the job's text budget
- **WHEN** the service stops that worker
- **THEN** the dictation ends with `error_model`, it is not transcribed again on the CPU, `backend` in the config is
  unchanged and no outcome carries the note `gpu_fallback`

#### Scenario: A GPU worker that fails to start
- **GIVEN** a GPU worker that exits before it reports ready
- **WHEN** the service starts
- **THEN** it uses a CPU worker, `backend` in the config is unchanged and no outcome carries the note `gpu_fallback`

#### Scenario: A build chosen by `EARFUL_VARIANT`
- **GIVEN** a service whose GPU build was chosen by `EARFUL_VARIANT`, and a GPU worker that crashes
- **WHEN** the dictation is finished
- **THEN** a CPU worker transcribes it with the note `gpu_fallback`, and the config is unchanged

### Requirement: A job that never answers is ended
Every model load SHALL have a deadline that grows with the model file's size, and every transcription job a
deadline that grows with the length of its audio and the size of its model. When one passes without an answer, the
system SHALL kill the worker and end the dictation with `error_model`, and SHALL NOT count it toward refusing the
model file.

#### Scenario: A worker that hangs while transcribing
- **GIVEN** a worker that stops answering while it transcribes a dictation, and no cancel
- **WHEN** the job's deadline passes
- **THEN** the worker is killed, the dictation ends with `error_model`, and the next dictation is transcribed by a
  new worker

#### Scenario: Slow, not broken
- **GIVEN** a model whose jobs have passed their deadline three times in a row, without a crash
- **WHEN** the next dictation with that model is finished
- **THEN** a worker loads the model and transcribes it, and the person is not asked to reinstall the model

### Requirement: Repeated crashes back off
The system SHALL wait longer between starts of a worker that keeps crashing, and SHALL refuse, with `error_model`
and a request to reinstall it, a model whose file crashed the engine three times in a row (a crash or a reply that
breaks the protocol, not a deadline), until that file changes.
A dictation SHALL NOT wait for the backoff past its deadline; it ends with `error_model` instead.

#### Scenario: A model file that crashes the engine
- **GIVEN** a model file on which the engine has crashed three times in a row
- **WHEN** a dictation with that model is finished
- **THEN** it ends with `error_model` asking to reinstall the model, and no worker loads it

#### Scenario: A reinstall
- **GIVEN** a model refused after three crashes
- **WHEN** the model is reinstalled
- **THEN** the next dictation loads it

### Requirement: Cancel and stop do not wait for the engine
A cancel SHALL end the dictation at once, whatever the worker is doing. A worker that does not answer a cancel or
a stop within a grace period SHALL be killed.

#### Scenario: A cancel while the worker hangs
- **GIVEN** a worker that stops answering while it transcribes
- **WHEN** a client cancels the dictation
- **THEN** the dictation ends `cancelled` at once, the worker is killed after the grace period, and the next
  dictation is transcribed by a new worker

#### Scenario: Stopping the service
- **GIVEN** a worker that stops answering
- **WHEN** the service is asked to stop
- **THEN** the service and the worker have both exited within the grace period plus the service's own stop

### Requirement: Worker problems never fail a start
The system SHALL NOT fail `dictation.start` because of the worker. Engine failures SHALL end the dictation with
`error_model`; a broken install (no worker build, a worker of another version, a worker that refuses to run) SHALL
end it with `error_internal` and a detail asking to reinstall Earful.

#### Scenario: A mismatched worker
- **GIVEN** a release folder whose worker reports another version than the service
- **WHEN** a dictation is started and finished
- **THEN** the start succeeds, and the dictation ends with `error_internal` and a detail asking to reinstall Earful

### Requirement: Worker and service come from one release
The system SHALL use only the worker builds that came with it, never one found through `PATH` or an environment
variable. `earful version --json` SHALL report each worker build and the sandbox the CPU worker gets, without
starting the service, and SHALL exit with an error when no worker build is found or one reports another version.

#### Scenario: The install check
- **GIVEN** a release folder without its worker builds
- **WHEN** `earful version --json` runs
- **THEN** it exits with an error that names the missing worker, and no service is started
