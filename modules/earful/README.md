# Earful

Earful is a local dictation service with no UI of its own. It records from your microphone, transcribes on your
machine with Whisper, and delivers the text where the client asks: a herdr terminal, the clipboard, or the client
itself. Any app can use it through its local WebSocket protocol or its `earful` command.

Status: planning. There is no working service yet; the plan is in
[`openspec/changes/add-voice-dictation/`](../../openspec/changes/add-voice-dictation/).

## What it is for

- Dictating into herdr-app through the [herdr-voice mod](../herdr-voice/README.md), its first UI.
- Dictating from any other tool that speaks its protocol or runs its CLI.

## Privacy

Audio never leaves your machine and is never stored. Text leaves your machine only if you turn on a remote cleanup
provider yourself.

## More

- How Earful fits with its UIs: [`docs/architecture.md`](../../docs/architecture.md).
- The whole project: the [root README](../../README.md).
