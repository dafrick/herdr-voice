# Fixture sources

Where each recorded fixture comes from and under what terms. Every fixture is 16 kHz mono 16-bit PCM WAV.

| File | Content | Source | Licence |
|---|---|---|---|
| `jfk.wav` | The first 4.0 s of President John F. Kennedy's inaugural address (20 January 1961): "And so my fellow Americans, ask…". | `samples/jfk.wav` in [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (SHA-256 of the 11 s original `59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e`), cut with `ffmpeg -t 4.0 -c:a pcm_s16le -map_metadata -1 -fflags +bitexact`. | Public domain: a work of the US federal government, made by the President in his official duties (17 U.S.C. § 105). |
