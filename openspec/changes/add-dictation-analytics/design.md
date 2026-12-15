# Design

## Decisions

### 1. One append-only stats file
`$XDG_DATA_HOME/earful/stats.jsonl`, 0600, each line encrypted like history (ADR 0005). One line per dictation, about 100 bytes; 12 months of heavy use
stays under 2 MB, so Earful reads it whole and aggregates in memory. Pruning rewrites the file once a day on
session start.

### 2. Aggregation in Earful
`earful stats --json --range week` returns buckets (`start`, `speaking_ms`, `words`) and totals (`wpm`,
`saved_ms`, `typing_wpm`). The mod only draws. Buckets use the local time zone; weeks start on Monday (follow the
locale later if asked).

### 3. Words
Count whitespace-separated tokens of the final text (cleaned when cleanup ran). Simple, the same for every language
that uses spaces; note the limitation for languages that don't.

### 4. Time saved formula
`saved = words / typing_wpm − speaking − processing`, only for `inserted` or `copied` outcomes. Editing time
afterwards is unknown and not counted; the view says "estimate". `copied` is recorded when the person copies the
last result or a history entry for the first time.

### 5. Drawing
Bars are `div()`s with heights proportional to the largest bucket, theme accent colour, labels below. No chart
library.

## Risks / Trade-offs

- [The estimate flatters dictation] → Show the formula and the typing speed beside the number; let the person set
  their real speed.
