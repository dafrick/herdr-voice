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

## `en-raven.wav`

- Content: 15.1 s of the same recording as `speech.wav` (Chris Goringe's "The Raven", archive.org item `raven`,
  CC0 1.0, same source file and checksum), from 19.9 s: the poem's first lines, "Once upon a midnight dreary, while
  I pondered, weak and weary, Over many a quaint and curious volume of forgotten lore, While I nodded, nearly
  napping, suddenly there came a tapping". That text, Poe's, is the reference for the word error rate.
- Made with: `ffmpeg -ss 19.9 -t 15.1 -i raven_poe_64kb.mp3 -ac 1 -ar 16000 -c:a pcm_s16le -map_metadata -1 -fflags +bitexact en-raven.wav`

## `de-erlkoenig.wav`

- Content: 9.55 s of LibriVox's recording of Goethe's "Erlkönig", from 7.4 s: the first verse, "Wer reitet so spät
  durch Nacht und Wind? Es ist der Vater mit seinem Kind; Er hat den Knaben wohl in dem Arm, Er faßt ihn sicher, er
  hält ihn warm." That text, Goethe's (1782), is the reference for the word error rate; `base` and `small` both
  hear "zu spät doch" and "hält den warm", but `base` hears "so spät durch" when given the line as a hint.
- Reader: a LibriVox volunteer ("elli" in the file name), in "Sammlung deutscher Gedichte 012"
  (http://librivox.org/sammlung-deutscher-gedichte-012-by-various/).
- Source file: https://archive.org/download/sammlung_gedicht_012_librivox/deutschegedichte012_04_erlkoenig_elli_64kb.mp3
  (archive.org item `sammlung_gedicht_012_librivox`), SHA-256
  `d4c149c27ea7749faa16b9d74b457838e35aacf9707958f90f94042f02d042ff`.
- Licence: the archive.org item states CC0 1.0 (`licenseurl` http://creativecommons.org/publicdomain/zero/1.0/);
  LibriVox dedicates its recordings to the public domain. The poem is in the public domain.
- Made with: `ffmpeg -ss 7.4 -t 9.55 -i deutschegedichte012_04_erlkoenig_elli_64kb.mp3 -ac 1 -ar 16000 -c:a pcm_s16le -map_metadata -1 -fflags +bitexact de-erlkoenig.wav`

## Noise

All from Wikimedia Commons; the SHA-1 is the one Commons lists for the file. Each was made with `ffmpeg [-ss S -t T]
-i <file> -ac 1 -ar 16000 -c:a pcm_s16le -map_metadata -1 -fflags +bitexact <fixture>` (ffmpeg 8.1).

| Fixture | Commons file | Cut | Recording | Licence | SHA-1 |
| --- | --- | --- | --- | --- | --- |
| `noise-keyboard.wav` | [Computer keyboard.ogg](https://commons.wikimedia.org/wiki/File:Computer_keyboard.ogg): fast copy-typing on a wireless PC keyboard | `-ss 20 -t 5` | russiandoll, pdsounds.org #555, 2008 | Public domain (PD-author) | `74eabd77565132444bb40b408f55d95e4f602fe7` |
| `noise-cough.wav` | [Man coughing.ogg](https://commons.wikimedia.org/wiki/File:Man_coughing.ogg) | whole (4.8 s) | stilgar, pdsounds.org #625, 2008 | Public domain (PD-author) | `a2757926cfef471aeb4267c015f75261a179c510` |
| `noise-lip-smack.wav` | [Lip smack.ogg](https://commons.wikimedia.org/wiki/File:Lip_smack.ogg) | whole (2.6 s) | mastermesh, pdsounds.org #481, 2008 | Public domain (PD-author) | `cab65efd27b72e64792dfea93aa776c7fc07b108` |
| `noise-room-fan.wav` | [Table ventilator.ogg](https://commons.wikimedia.org/wiki/File:Table_ventilator.ogg): a room, then a table fan switched on | `-ss 4 -t 8` | stephan, pdsounds.org, 2008 | Public domain (PD-author) | `33769fdf1d9cc0cb31eae1572136e21079626ab4` |
