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
- A body whose end never comes after the whole file (chunked trailers for ever, a close that never comes) is
  installed when the stall window ends that read, no longer at once. A server that sends a length, as Hugging Face
  does, is not affected: that read ends at once.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `earful/download-control`: a body larger than the model fails however it is split; a whole file whose response
  never ends is installed after the stall window.

## Impact

- Earful: the end of an attempt in `models/download.rs`; the download tests and their fixture server; change log.
- Protocol, config and the mod: unchanged.
