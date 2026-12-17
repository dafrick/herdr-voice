# Design

## Decisions

### 1. The demo is a journey, with one more output
The demo is an ordinary journey file: it asserts what the person sees and gets a storyboard like the others. The
option `test.use({ journeyOptions: { demo: { crop } } })` marks it; a module has at most one, with exactly one path.
Its GIF goes to `modules/<module>/docs/demo.gif`, where READMEs can link it, and is checked by `journey-check` like
the files in `docs/journeys/`. The storyboard GIF of its path stays as for every journey (one second per step).

### 2. Smooth enough without video
The runner only takes screenshots of a settled window, so animations are never captured half-way, and that keeps
frames deterministic. Smoothness comes from more settled frames and per-frame times instead:
`journey.frame({caption?, hold?})` takes a screenshot inside a step (for example after each typed word), and
the step option `hold` says how long the step's own screenshot shows. Frames are saved as
`docs/journeys/<journey>/<step>.<n>.png` (a dot cannot appear in a step id) and kept within the screenshot tolerance
like step screenshots, so a rerun on another machine gives the same GIF bytes. Both are refused outside a demo
journey, where nothing would show them.

### 3. The GIF
ffmpeg with the storyboard GIFs' palette settings, each frame shown for its own time (`-fps_mode passthrough`), the
window cropped as the journey says (herdr-voice's shows the terminal area: the sidebar says nothing about
dictation), scaled to 800 px wide, with the step's title as its caption. The demo GIF is rendered on every run and written only when its bytes differ, so a change of
the look also shows up in `journey-check`.

### 4. What stays still
The level meter follows a steady tone, so its bars are even and still; levels that move would make every frame
depend on timing. Starting and Transcribing are held by Earful's gates (`open_until`, `until`), the check mark by
the mod's journey hold.

## Risks / Trade-offs

- [Kept frames make the repo heavier, and every change of the look rewrites them] → Only the demo has extra frames,
  and typing shows a word at a time: 10 screenshots, about 0.6 MB, for a GIF of 65 KB.
- [The meter does not move like speech] → Acceptable for a still-settled demo; moving levels would need scripted
  levels in Earful's test mode, a separate change.
