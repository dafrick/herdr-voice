# Fixture sources

Where each recorded fixture comes from and under what terms. Every fixture is 16 kHz mono 16-bit PCM WAV. Only
synthetic audio, or recordings whose *recording* (not only the text) is in the public domain or under CC0, may be
added, never anyone's private voice ([CONTRIBUTING](../../../../../CONTRIBUTING.md#conventions)).

## `speech.wav`

- Content: the first 5.0 s of LibriVox's recording of Edgar Allan Poe's "The Raven", which opens with LibriVox's
  preamble: "This is a LibriVox recording. All LibriVox recordings are in the public domain…".
- Reader: Chris Goringe, for LibriVox (catalogue entry 397, https://librivox.org/the-raven-by-edgar-allan-poe/).
- Source file: https://www.archive.org/download/raven/raven_poe_64kb.mp3 (archive.org item `raven`), SHA-256
  `d14e9c116ee822b2876254b040c7f0dd26fc324ca809bc08a7b7cbb6b77aaed9`.
- Licence: the recording is dedicated to the public domain by LibriVox; the archive.org item states CC0 1.0
  (`licenseurl` http://creativecommons.org/publicdomain/zero/1.0/). The poem (1845) is in the public domain.
- Made with: `ffmpeg -i raven_poe_64kb.mp3 -t 5.0 -ac 1 -ar 16000 -c:a pcm_s16le -map_metadata -1 -fflags +bitexact speech.wav`
