# Spec Delta

## Purpose

Defines the life of one dictation: how it starts, stops, gets cancelled or times out, which states it
moves through, and how the person gets the last result back.

## ADDED Requirements

### Requirement: Toggle starts and stops a dictation
The system SHALL start recording when a client requests a start while idle, and stop recording and begin
transcription when a client requests finish while recording. A client's toggle command maps to start when idle
and to finish when active.

#### Scenario: Start from idle
- **GIVEN** no dictation is active
- **WHEN** a client requests a start with a valid sink and target
- **THEN** the state becomes `starting` at once and `recording` as soon as audio frames arrive, within 500 ms
  when the service is running

#### Scenario: Audio is kept from the first frame
- **GIVEN** the model is still loading when audio starts flowing
- **THEN** the state is `recording` and the audio is kept; the model load does not delay recording

#### Scenario: Stop while recording
- **GIVEN** a dictation is `recording`
- **WHEN** a client requests finish
- **THEN** recording stops and the state becomes `transcribing`

### Requirement: Only one dictation at a time
The system SHALL run at most one dictation per user, across all clients, in this change; the protocol SHALL
already describe dictations as a list of sessions with ids so later changes can run one recording alongside
others that are still processing. A start request while one is active
SHALL be rejected with error `busy`, naming the client that started the active dictation. Any client of the same
user SHALL be able to finish or cancel the active dictation.

#### Scenario: Second start while transcribing
- **GIVEN** a dictation is `transcribing`
- **WHEN** a start is requested
- **THEN** no new recording starts and the request fails with `busy`

#### Scenario: Another app is dictating
- **GIVEN** T3 Code started a dictation
- **WHEN** the herdr-voice mod requests a start
- **THEN** the request fails with `busy` and names T3 Code as the owner

### Requirement: Cancel discards a dictation
The system SHALL let the person cancel a dictation while it is recording or transcribing. A cancelled
dictation SHALL insert nothing, even if transcription finishes afterwards. A cancel while recording, or while
recording stops, SHALL end the session within a second, however long the microphone takes to close.

#### Scenario: Cancel during transcription
- **GIVEN** a dictation is `transcribing`
- **WHEN** the person cancels
- **THEN** the session ends, nothing is inserted and no result is kept

#### Scenario: Cancel while recording stops
- **GIVEN** a dictation has stopped recording and the microphone is still being released
- **WHEN** the person cancels
- **THEN** the session ends with `cancelled` within a second

### Requirement: Microphone released after a cancel
The system SHALL release the microphone of a cancelled dictation in the background and never open it twice: the
next dictation or device test SHALL wait for that release, up to 5 seconds. Past that, a dictation SHALL end with
`error_mic` and a device test SHALL fail with `busy`, each saying the microphone is still being released.

#### Scenario: Start right after a cancel
- **GIVEN** a cancelled dictation's microphone takes 1 second to close
- **WHEN** a client starts a dictation at once
- **THEN** the dictation stays `starting` until the microphone is closed, then records

#### Scenario: Microphone that does not close
- **GIVEN** a cancelled dictation's microphone is still closing after 5 seconds
- **WHEN** a client starts a dictation or a device test
- **THEN** the dictation ends with `error_mic`, or the test fails with `busy`, saying the microphone is still being
  released

### Requirement: Recording limit
The system SHALL stop recording automatically at the configured limit (default 5 minutes) and
transcribe what was captured. It SHALL publish the remaining time so clients can warn in the last 30 seconds.

#### Scenario: Limit reached
- **GIVEN** a dictation has been recording for the configured limit
- **THEN** recording stops, the captured audio is transcribed and inserted as for a manual stop

#### Scenario: Warning before the limit
- **GIVEN** a dictation is recording
- **WHEN** 30 seconds remain before the limit
- **THEN** the state events carry the remaining seconds

### Requirement: Observable session state
The system SHALL expose its state as a list of sessions, each with its id, state (`starting`, `recording`,
`transcribing`, `delivering`), owning client, recorded time, limit and target label, plus the last outcome, without
transcript text, so clients need no timer polling. Idle is an empty list.

#### Scenario: Service crash
- **GIVEN** a client is connected while a dictation is recording
- **WHEN** the service process dies
- **THEN** the client's connection closes and the client reports the dictation as lost

#### Scenario: State change is published
- **WHEN** a session moves from `recording` to `transcribing`
- **THEN** subscribed clients receive a state event showing `transcribing` within 250 ms

### Requirement: Input level is published
The system SHALL publish the microphone input level while recording, as a short series of normalised samples
between 0 and 1, at no more than 12 updates per second, separately from the session state. It SHALL publish
nothing while not recording, apart from a device test a client asks for (Device test), and SHALL NOT include
audio content.

#### Scenario: Level while recording
- **GIVEN** a dictation is recording
- **THEN** a new level sample set is published at least 8 times per second

#### Scenario: Recording stopped
- **WHEN** recording stops
- **THEN** level events stop within 250 ms

### Requirement: Silence produces no result
The system SHALL end a dictation without delivering anything when the recording contains no speech, with
outcome `no_speech`.

#### Scenario: Silent recording
- **GIVEN** the person records only silence
- **WHEN** they stop
- **THEN** nothing is delivered and the outcome is `no_speech`

### Requirement: Last result is recoverable
The system SHALL keep the text of the last completed dictation, in memory or private runtime storage only,
until it is cleared or replaced. A client SHALL be able to copy it or deliver it again, to the original target
or to another one.

#### Scenario: Retry after a failed insert
- **GIVEN** the last dictation could not be inserted
- **WHEN** a client asks to deliver the last result to the original terminal
- **THEN** the kept text is inserted into that terminal

#### Scenario: Clear
- **WHEN** a client clears the last result
- **THEN** the kept text is deleted and later copy or deliver requests fail with `no_result`

### Requirement: Failures leave a clean state
The system SHALL end the session, leaving it idle, with an outcome code naming the problem when recording,
transcription or delivery fails, and SHALL release the microphone. After a service crash, clients that were
connected SHALL report the dictation as lost with `error_internal`, and the next start of the service SHALL show
no session.

#### Scenario: No microphone
- **GIVEN** the machine has no input device
- **WHEN** a client requests a start
- **THEN** no session remains, the last outcome is `error_no_mic`, and the next start can try again

#### Scenario: Microphone fails to open
- **GIVEN** an input device exists but cannot be opened
- **WHEN** a client requests a start
- **THEN** the session ends with outcome `error_mic` naming the device

#### Scenario: Crash while recording
- **GIVEN** the service crashed while `recording`
- **WHEN** the service starts again
- **THEN** its state lists no session, not a `recording` one

### Requirement: Input device
The system SHALL record from the system's default input device unless configured with a device name, resolving
the default at every start. It SHALL list the input devices on request. When the configured device is missing it
SHALL use the default and report which device it used. When the device disappears while recording it SHALL stop
recording, transcribe what it captured and deliver it as usual, with a note that the microphone was lost.

#### Scenario: List devices
- **WHEN** a client asks for the input devices
- **THEN** it gets each device's name and which one is the current default

#### Scenario: Mic unplugged while recording
- **GIVEN** a dictation is recording from a USB mic
- **WHEN** the mic is unplugged
- **THEN** the captured audio is transcribed and delivered, and the outcome notes `mic_lost`

### Requirement: Devices that record nothing or start slowly
The system SHALL neither list nor open pseudo-devices that record nothing, such as ALSA's `null`. A device that
sends nothing for 1 second after its first audio SHALL count as disappeared; one slow to send its first audio
SHALL NOT. A device that sends no audio within 8 seconds, or sends it much faster than real time in its first
seconds, SHALL end the session with `error_mic`; one that runs ahead later SHALL stop recording and keep what it
recorded.

#### Scenario: Pseudo-devices are left out
- **GIVEN** the system offers ALSA's `null` device, which discards or generates silence
- **WHEN** a client asks for the input devices
- **THEN** `null` is not listed or opened, also as the system's default, and a configured `null` falls back to the
  default

#### Scenario: Slow first audio
- **GIVEN** a Bluetooth headset takes 2 seconds to send its first audio
- **WHEN** a client requests a start
- **THEN** the dictation stays `starting` until the audio arrives, then records as usual, with no `mic_lost` note

#### Scenario: Microphone sends no audio
- **GIVEN** an input device opens but sends no audio within 8 seconds
- **WHEN** a client requests a start
- **THEN** the session ends with outcome `error_mic` naming the device and saying it sent no audio

#### Scenario: Microphone sends audio faster than real time
- **GIVEN** an input device sends audio much faster than real time
- **WHEN** a client requests a start
- **THEN** the session ends with outcome `error_mic` naming the device and saying it isn't a working microphone,
  before it reaches the recording limit

### Requirement: Device test
The system SHALL test input devices on request: send each one's live level, about ten times a second, to the
client that asked and no other, while no dictation is active, and stop when that client stops it or disconnects,
when any client starts another test or a dictation, or after 60 seconds. Each test SHALL carry an id in its level
events. A test SHALL keep no audio; only levels leave it.

#### Scenario: Test the devices
- **GIVEN** no dictation is active
- **WHEN** a client starts a device test
- **THEN** that client, and only it, receives each device's level about ten times a second, and a device that is
  missing or cannot be opened is reported as such

#### Scenario: Test ends
- **GIVEN** a client is testing the devices
- **WHEN** it stops the test, disconnects, any client starts another test or a dictation, or 60 seconds pass
- **THEN** the devices are closed and the client gets a last level event, with its test's id, that says the test
  ended; no event of that test comes after the first event of a test that replaced it

#### Scenario: Test while dictating
- **GIVEN** a dictation is active
- **WHEN** a client starts a device test
- **THEN** it is refused with `busy`
