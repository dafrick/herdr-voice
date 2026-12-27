# Proposal

## Why

A model download whose server sends no length (no `Content-Length`, or a chunked body) and more bytes than the
catalogue's size is sometimes installed and sometimes refused (#180, #87). Since an attempt stopped reading once it
held the file's size, the outcome depends on how the bytes are split across reads: when the read that reaches the
size ends exactly there, the extra bytes are never seen and the first part of the body is installed. A body larger
than the catalogue's size must always be refused.

## What Changes

- Once an attempt holds the whole file, it reads once more: any byte of the body after the file fails the install
  with "the server sent more data than the model's size", and the partial file is deleted.
- A body whose end never comes after the whole file is installed once that read ends, no longer at once: a response
  that goes silent is ended by the read timeout (30 s), one that keeps sending trailers by the stall watchdog (up to
  about two minutes). A server that sends a length, as Hugging Face does, is not affected: that read ends at once.
- Extra bytes that come only after that read has ended are not seen, and the file is installed. That is harmless:
  the installed bytes are exactly the model's size and match its SHA-256.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `earful/download-control`: a body larger than the model fails however it is split; a whole file whose response
  never ends is installed once the read times out or the watchdog ends it.

## Impact

- Earful: the end of an attempt in `models/download.rs`; the download tests and their fixture server; change log.
- Protocol, config and the mod: unchanged.
