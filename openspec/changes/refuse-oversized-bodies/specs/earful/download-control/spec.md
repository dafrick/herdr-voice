## MODIFIED Requirements

### Requirement: Stalled downloads end
An attempt that receives less than 64 KiB of the file in 60 s SHALL be ended and retried like a cut transfer, also
while bytes that are not the file keep arriving, and name resolution SHALL time out after 30 s. An attempt SHALL end
once it holds the whole file and has seen whether the body goes on: the end of the body, or, when the end does not
come, the read timeout or the stall watchdog ending the read. One that brought at least 1 MiB SHALL not count against
the retries.

#### Scenario: A server that drips
- **GIVEN** a server that sends one byte every few seconds
- **WHEN** a download runs against it
- **THEN** each attempt ends after 60 s, and the download fails after its retries

#### Scenario: A body whose end never comes
- **GIVEN** a server that sends part of the file and then chunked trailers for ever
- **WHEN** a download runs against it
- **THEN** each attempt is cut after the stall window, and the download fails after its retries

#### Scenario: The whole file, then trailers
- **GIVEN** a server that sends the whole file and then chunked trailers for ever
- **WHEN** a download runs against it
- **THEN** the model is installed once the stall watchdog ends the read (up to about two minutes), after one attempt

#### Scenario: A link that drops now and then
- **GIVEN** a server that cuts every response after 1.5 MiB
- **WHEN** a download runs against it
- **THEN** it resumes until the file is complete, however many cuts that takes

#### Scenario: A resolver that never answers
- **GIVEN** a name lookup for the model's host that does not return
- **WHEN** a download starts
- **THEN** the attempt ends after 30 s and counts as a failed attempt

## ADDED Requirements

### Requirement: A body larger than the model is refused
A download whose body holds more bytes than the catalogue's size SHALL fail with "the server sent more data than the
model's size" and leave no partial file, whether the server says the length or not, and however the body's bytes are
split across reads, unless the rest comes only after the read has ended.

#### Scenario: A length larger than the model
- **GIVEN** a server whose `Content-Length` is larger than the model's size
- **WHEN** a download runs against it
- **THEN** it fails before any byte is kept

#### Scenario: A body without a length that goes on after the model
- **GIVEN** a server without `Content-Length` that sends the model's bytes, pauses until Earful holds them all,
  and then sends more
- **WHEN** a download runs against it
- **THEN** it fails, and no model file is left

#### Scenario: More bytes only after the read has ended
- **GIVEN** a server without `Content-Length` that sends the model's bytes and sends more only after the read
  timeout or the stall watchdog has ended the read
- **WHEN** a download runs against it
- **THEN** the late bytes are not seen and the model is installed, which is harmless: the installed bytes are
  exactly the model's size and match its SHA-256
