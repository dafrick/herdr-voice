# Design

## Context

ureq gives no way to see whether more of a body is coming without reading it: for a response without a length, the
end of the body is only known when a read returns it. The read after the whole file is what tells "more data" from
"the end", and for a server whose end never comes, that read waits.

## Decisions

- **The read after the file ends only by the body's end, the read timeout or the stall watchdog, never by a timer
  of its own.** A shorter timer would end the read while extra bytes may still be on their way, so whether an
  oversized body is refused would again depend on timing, the race this change removes. The read timeout (30 s)
  and the watchdog (up to about two minutes) already bound every read; only a broken server, one without a length
  whose end never comes after a complete file, waits for them.
- **Only bytes of the body refuse it.** A read that ends in an error, a timeout or a watchdog shutdown installs the
  file, whose SHA-256 has already matched, so a correct file is never refused. Extra bytes that come after that
  read has ended are not seen; the installed file is still exactly the model.
- **Responses with a length are unchanged.** ureq ends a length-delimited body once the length is reached, so the
  extra read returns at once and Hugging Face downloads do not wait.
