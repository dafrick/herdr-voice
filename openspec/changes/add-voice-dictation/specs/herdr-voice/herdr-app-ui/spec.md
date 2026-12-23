# Spec Delta

## Purpose

Defines the herdr-voice mod: what the person sees and uses inside herdr-app to dictate. The mod is a client of
the Earful service and uses only its public protocol and CLI. It covers the inline mic, the key and palette
commands, notifications, the popup, first-run setup and how the mic gets into the layout.

Control sizes used below:

| Size | States |
|---|---|
| minimal | idle, inserted (check), no microphone, needs setup |
| small | starting, transcribing, cleaning up (change 3), paused (change 2), discarded, busy |
| expanded | recording, recording in its last 30 seconds |

## ADDED Requirements

### Requirement: Inline mic control in three sizes
The system SHALL show one mic control floating at the bottom edge of the terminal area, near where agents draw
their input box, in one of three sizes: minimal (an icon only), small (an icon and a short word or two) and
expanded (× cancel, the live level meter and ■ finish), and a notification form for messages. Moving between sizes SHALL animate the width and
content smoothly with herdr-app's native transitions, never with a timer.

#### Scenario: Idle
- **GIVEN** no dictation is active
- **THEN** the control is minimal and shows only the mic icon, and clicking it starts a dictation in the focused terminal

#### Scenario: Recording
- **GIVEN** a dictation is recording
- **THEN** the control is expanded with × on the left, the level meter in the middle and ■ on the right
- **AND** clicking × cancels and clicking ■ finishes the dictation

#### Scenario: Last 30 seconds
- **GIVEN** a dictation has 30 seconds or less before its recording limit
- **THEN** the expanded control also shows the remaining seconds in the warning colour

#### Scenario: Transcribing
- **WHEN** recording has stopped and the text is being transcribed or delivered
- **THEN** the control shrinks to small with a native spinner and "Transcribing", and × appears on hover to cancel

#### Scenario: Inserted
- **WHEN** text has been inserted
- **THEN** the control shrinks to minimal with a check mark for about 2 seconds and then shows the mic again

#### Scenario: Smooth size change
- **WHEN** the control moves from expanded to small to minimal
- **THEN** each change animates the width over about 200 ms and the content cross-fades

### Requirement: Starting state
The system SHALL show a distinct small "Starting" state from the start request until Earful reports that audio
is flowing, so the person knows not to speak yet, and SHALL expand to recording only then.

#### Scenario: Cold start
- **GIVEN** Earful is not running
- **WHEN** the person presses the key
- **THEN** the control shows "Starting" with a pulsing mic until audio flows, then expands to recording

#### Scenario: Start fails
- **WHEN** Earful cannot open a microphone
- **THEN** the control leaves "Starting" for the no-microphone state and never shows the meter

### Requirement: Discarded and no-microphone states
The system SHALL show "Discarded" in the small size for about 1.5 seconds after a cancel or a dictation without
speech, and SHALL show a crossed-out mic in the minimal size while the last start found no usable microphone,
until the next attempt.

#### Scenario: Cancel
- **WHEN** the person clicks × during a dictation
- **THEN** the control shows "Discarded" briefly and returns to the mic, with no notification

#### Scenario: No microphone
- **GIVEN** the last start failed because no input device exists
- **THEN** the control shows the crossed-out mic, and clicking it shows the microphone notice with "Choose microphone"

### Requirement: Notifications in the control
The system SHALL show outcome messages as a notification form of the control itself: it widens to one line of
text and at most one action, stays about 6 seconds (longer while hovered), and then returns to minimal. A cancel SHALL NOT notify, nor
SHALL a successful insert, unless its line breaks were joined into one line.

#### Scenario: Target gone
- **WHEN** a dictation finishes after its terminal exited
- **THEN** the control widens to the warning "Copied to clipboard" with an "Insert" action that inserts into the focused
  terminal

#### Scenario: Any clipboard fallback
- **WHEN** a dictation ends with outcome `fallback_copied`, whatever its reason (target gone, insert failed, too
  large)
- **THEN** the control shows the same warning "Copied to clipboard" with "Insert", and the reason is shown only on
  request, with the last result in the popup

#### Scenario: Lines joined
- **WHEN** text is inserted with its line breaks joined because the terminal had no bracketed paste
- **THEN** the control shows the info note "Joined into one line" with no action and then returns to the mic

#### Scenario: Fallback without a clipboard
- **WHEN** a dictation ends with outcome `kept`
- **THEN** the control widens to "Couldn't copy · text kept" with a "Show" action that opens the popup

#### Scenario: No speech
- **WHEN** a dictation ends with outcome `no_speech`
- **THEN** the control shows "Didn't hear anything" and then returns to the mic

#### Scenario: Microphone lost before any speech
- **WHEN** a dictation ends with outcome `no_speech` and note `mic_lost`
- **THEN** the control shows the warning "Lost the microphone" with "Choose microphone", not "Didn't hear anything"


### Requirement: Readable words on the control
The system SHALL draw the control's words (Starting, Transcribing, Discarded, Busy, notes, their actions and the
countdown) at 14 px, so they read at a glance on the 32 px control in light and dark themes.

#### Scenario: Transcribing
- **WHEN** the control shows "Transcribing"
- **THEN** the word is 14 px beside an 18 px spinner, on the 32 px control

### Requirement: Control without the mic
The mic SHALL stay optional. In whatever layout herdr shows after setup, except a layout the person said "Not
here" to, the toggle key SHALL dictate and the control SHALL show at the mic's usual spot while it has something
to say (starting, recording, transcribing, the check mark, "Discarded", notes), then hide again; on herdr's
"Herdr", which has no spot, as herdr notifications. At rest the spot SHALL show nothing.

#### Scenario: Mic not in the layout
- **GIVEN** the person removed the mic, or skipped adding it in setup
- **WHEN** they dictate with the key
- **THEN** the control appears at the bottom right of the terminal area while the dictation starts, records and
  transcribes, and shows the check mark or the message that ends it
- **AND** then it disappears again; no herdr-app notification is posted

#### Scenario: A layout switched to has no mic
- **GIVEN** setup has ended and herdr shows a layout with the mic or its hidden copy
- **WHEN** the person switches to a layout that has neither
- **THEN** that layout gets the hidden copy: in its file on a layout the person owns, or, on herdr's "Terminals"
  and "Herdr 98", in our copy of it ("Terminals + key"), which herdr then shows; our copy that already has the mic
  (shown or hidden) is shown instead, as the person left it
- **AND** the spot says "This layout has no mic · the key still dictates" with "Add the mic", which adds the mic
  to the layout shown (on our copy, in place: its title becomes "+ mic"), and "Not here"
- **AND** dictating with the key there shows every state at the spot

#### Scenario: Herdr's "Herdr" layout
- **GIVEN** setup has ended and herdr shows a layout with the mic or its hidden copy
- **WHEN** the person switches to herdr's "Herdr" layout
- **THEN** herdr keeps showing "Herdr"; a herdr notification says once "This layout has no mic · the key still
  dictates", and a click on it adds the mic
- **AND** dictating with the key there posts one notification at a time: "Starting", "Recording" (the key again
  finishes) and "Transcribing", each cancelled by a click, then "Inserted" with "This layout has no mic · click to
  add it", which opens the settings, "Discarded" or the note; no level meter or countdown shows
- **AND** a click on a notification no longer shown, or on one that ended its dictation, starts nothing
- **AND** after a restart of herdr on "Herdr", the key dictates again; a dictation herdr closed is finished there

#### Scenario: Not here
- **GIVEN** the spot says "This layout has no mic · the key still dictates"
- **WHEN** the person chooses "Not here", or "Voice: no mic spot in this layout" from the palette
- **THEN** the spot leaves that layout (our copy of herdr's layout gives way to herdr's own) and does not come back
  to it until they add the mic there

### Requirement: Saying once why there is no mic
When the mic is left out (skipped in setup, removed, or missing from a layout herdr switched to), the spot SHALL
say so once, briefly, with the button the person most likely wants, which SHALL also work from the keyboard.

#### Scenario: Mic removed
- **WHEN** the person removes the mic in the settings and closes them
- **THEN** the spot says "Mic removed · the key still dictates" with "Settings", which opens the settings

#### Scenario: Mic skipped in setup
- **WHEN** the person chose "Skip, use the key" and setup has ended
- **THEN** the spot says "No mic · the key dictates" with "Settings"

#### Scenario: Once
- **GIVEN** the spot said why the mic is not there in a layout
- **THEN** it does not say it again in that layout for the same reason

#### Scenario: The button by key
- **GIVEN** the control shows a note with a button
- **WHEN** the person runs "Voice: press the message's button" from the palette
- **THEN** the button's action runs, as a click on it does
- **AND** with no such note shown, the control says "No message with a button"

### Requirement: Busy states
The system SHALL show a small "Busy" state naming where the active dictation is, with × to cancel it, when the
person tries to start while a dictation is recording or transcribing elsewhere, and SHALL NOT finish or move that
dictation. A press while the mod's own dictation is still starting SHALL cancel it, in any pane, since nothing was
said yet.

#### Scenario: Key pressed in another pane
- **GIVEN** the mod started a dictation in pane A and it is recording
- **WHEN** the person presses the toggle key while pane B is focused
- **THEN** the control shows "Busy · in A" with ×, the dictation keeps recording for pane A
- **AND** clicking × cancels it, and pressing the key while pane A is focused finishes it

#### Scenario: Key pressed while pane A transcribes
- **GIVEN** the mod's dictation for pane A is transcribing
- **WHEN** the person presses the toggle key while pane B is focused
- **THEN** the control shows "Busy · in A", nothing starts in pane B, and the text still goes to pane A
- **AND** clicking × only closes the message; the text is not discarded

#### Scenario: Key pressed while pane A starts
- **GIVEN** the mod's dictation for pane A is still starting
- **WHEN** the person presses the toggle key while pane B is focused
- **THEN** the dictation is cancelled and the control shows "Discarded"; nothing is typed in either pane

#### Scenario: Another app is dictating
- **GIVEN** another app is dictating through Earful
- **WHEN** the person presses the toggle key
- **THEN** the control shows "Busy · in <pane>" (the pane it records for), or "Busy · <app name>" when it records
  for no pane, with × and starts nothing
- **AND** a name too long for the control is cut with "…", and × stays in view

### Requirement: Input level meter
The system SHALL show the microphone input level while recording, as a row of bars that follow the most
recent level samples, so the person can see the microphone is picking them up. The meter SHALL be driven by
level samples Earful publishes, at no more than 12 updates per second, and SHALL stop updating when
recording stops or the window is hidden.

#### Scenario: Speaking
- **GIVEN** a dictation is recording
- **WHEN** the person speaks
- **THEN** the bars rise with their voice within about 150 ms

#### Scenario: Muted microphone
- **GIVEN** a dictation is recording and the input is silent
- **THEN** the bars stay flat at their minimum height

#### Scenario: Window hidden
- **GIVEN** a dictation is recording and the herdr-app window is hidden
- **THEN** the mod stops redrawing the meter until the window is visible again

### Requirement: Choosing a microphone
The system SHALL use the system's default input device unless the person picks one, re-reading the default at
every start so a change of default is followed. The popup SHALL list the input devices with a live level to test
each, and right-clicking the mic SHALL offer the same list.

#### Scenario: Default changes
- **GIVEN** the setting is "System default" and the person plugs in a headset that becomes the default
- **WHEN** they start the next dictation
- **THEN** the headset is used

#### Scenario: Picked device missing
- **GIVEN** the person picked a USB mic that is unplugged
- **WHEN** they start a dictation
- **THEN** the system default is used and the control notes "Using <default name>"

### Requirement: Mod places the mic on request
The system SHALL offer a one-click action that adds the mic at the bottom right of the current layout's terminal
area: in place on a layout the person owns or on our copy, or, on a built-in layout, in a copy it makes and
switches to after saying why. It SHALL change no layout without that click, except to give a layout the mic's spot
(Control without the mic). The popup SHALL offer to remove the mic while it shows, and to add it when it does not.

#### Scenario: Own layout
- **GIVEN** the current layout is one the person made
- **WHEN** they click "Add the mic"
- **THEN** the mic appears at the bottom right of the terminal area and no other part of the layout changes

#### Scenario: Built-in layout
- **GIVEN** the current layout is herdr-app's built-in "Herdr" layout
- **WHEN** they click "Make my copy with the mic"
- **THEN** a copy named "Herdr + mic" is created with the mic and becomes the current layout

#### Scenario: Skipped
- **WHEN** the person chooses "Skip, use the key"
- **THEN** no mic appears (a hidden copy that draws nothing while idle is placed, so the key has a copy to answer
  it) and the toggle key still starts dictation

#### Scenario: Remove the mic
- **GIVEN** the mic shows, on a layout the person owns or on the copy of a built-in layout setup made
- **WHEN** they click "Remove the mic" in the popup
- **THEN** the mic is gone from that layout, the hidden copy takes its place, and the key still dictates
- **AND** the popup says "Mic removed ✓ · the key still dictates" for a few seconds; Save stays off, since the
  change is already made

#### Scenario: Add the mic again
- **GIVEN** the mic is not in the shown layout
- **WHEN** the person clicks "Add the mic" in the popup
- **THEN** the mic appears at the bottom right, in place or, on a built-in layout, in our copy of it
- **AND** the popup says "Mic added ✓" for a few seconds

#### Scenario: Our copy is already there
- **GIVEN** herdr shows its built-in "Herdr" layout, and our copy of it from an earlier setup exists without the
  mic (as rc.1's "Remove the mic" left it)
- **WHEN** the person clicks "Add the mic"
- **THEN** herdr switches to that copy, the mic appears in it, and its title is "Herdr + mic"; no second copy is
  made and no error shows

### Requirement: Keyboard toggle
The system SHALL provide a toggle command bound by default to Ctrl+Space, which the person can change in the popup
or in `keys.json`. It SHALL NOT replace a binding the person already has for that key.

#### Scenario: Toggle by key
- **GIVEN** a terminal is focused
- **WHEN** the person presses it twice with speech in between
- **THEN** a dictation starts on the first press and stops on the second

#### Scenario: Pick the key in setup
- **GIVEN** setup is at the toggle key step
- **THEN** it lists every free key the popup offers, with Ctrl+Space suggested and picked first
- **AND** the person can pick another one with a click or the arrow keys, and Enter binds the picked key

#### Scenario: Key already taken
- **GIVEN** the person's `keys.json` already binds Ctrl+Space
- **WHEN** the mod is installed
- **THEN** their binding is kept and setup asks them to pick another key from the free ones

#### Scenario: Change the key
- **WHEN** the person picks another free key in the popup, from the keys setup offers
- **THEN** the toggle moves to that key and Ctrl+Space goes back to the terminal
- **AND** the popup offers only keys nothing else uses, in any spelling

#### Scenario: Key locked while active
- **GIVEN** a dictation is active
- **THEN** the popup does not change the toggle key and says it can change once the dictation ends

### Requirement: Palette entries
The system SHALL add palette entries, each titled with "Voice: " first: "Voice: start or finish", "Voice: cancel",
"Voice: settings", "Voice: press the message's button" (the button of the note shown) and "Voice: no mic spot in
this layout" (Not here). "Voice: start or finish" SHALL work without a copy of the mod in the layout, and SHALL
never show herdr's "unknown command" error (design 23).

#### Scenario: From the palette
- **GIVEN** setup has ended and the shown layout has the mic (or the hidden copy)
- **WHEN** the person opens the palette, types "voice" and runs "Voice: start or finish"
- **THEN** the three entries are offered, and dictation starts in the focused terminal, or finishes

#### Scenario: Before setup
- **GIVEN** setup has not ended (before it, no copy of the mod is in the layout)
- **WHEN** the person runs "Voice: start or finish"
- **THEN** setup opens, not an error

#### Scenario: A layout without the mic
- **GIVEN** setup has ended, but the shown layout has no copy of the mic
- **WHEN** the person runs "Voice: start or finish"
- **THEN** the settings open and say the layout has no mic, with "Add the mic"; on herdr's "Herdr", while the
  mod's window runs in this herdr window, the entry starts or finishes there instead
- **AND** a mic in another herdr window never takes it

### Requirement: Result and settings popup
The system SHALL provide a popup with the last result (copy, copy without replacements, insert again, clear),
microphone, model and language selection, the toggle key, the vocabulary list, replacement rules and the recording limit. Settings SHALL be
saved on request and apply to the next dictation. Copy, Copy without replacements, Insert again and Save SHALL say
on the button itself that they worked, for about 1.5 seconds. Save SHALL be disabled while nothing is unsaved.

#### Scenario: Edit vocabulary
- **WHEN** the person adds a term in the popup and saves
- **THEN** the next dictation uses the updated list

#### Scenario: Run setup again
- **GIVEN** setup has ended, so "Voice: settings" opens the settings
- **WHEN** the person clicks "Run setup again" (or presses S)
- **THEN** setup shows again from the start, its done steps ticked, and offers the practice; until it ends again
  "Voice: start or finish" opens setup

#### Scenario: Insert again after the pane closed
- **GIVEN** the last result's pane has closed
- **WHEN** the person clicks "Insert again"
- **THEN** the text goes into the focused terminal; with no terminal focused the popup says "Focus a terminal, then
  Insert again", never Earful's own error

#### Scenario: Earful unreachable
- **WHEN** the popup cannot connect to Earful, or Earful does not answer within 10 seconds, or the connection drops
  and connecting again fails
- **THEN** the popup says "Couldn't reach Earful" with "Retry", not "Loading…" for ever; Retry connects again, and
  the settings typed but not saved stay
- **AND** when a connection drops while the popup is open (herdr-app closes the connection of a mod that reads too
  slowly, which a busy machine can cause while the microphone list shows live levels), the popup connects again by
  itself after a wait that doubles with each drop in the last minute, from 250 ms up to 5 seconds; the settings typed
  but not saved stay, an open microphone list stays open with its levels live again, and the next action uses the
  new connection
- **AND** it says "Couldn't reach Earful: it stopped" with Retry instead when the connection dropped within 5
  seconds of being made and `earful status` finds no service (a status that does not answer in time is no proof),
  and "Couldn't reach Earful: the connection keeps closing" with Retry after five connections in a row dropped
  before they answered their first calls
- **AND** an action the dropped connection failed runs again on a new connection, up to three tries in all; Copy,
  Copy without replacements, Clear, the microphone pick and a model download's cancel do so freely; Insert again,
  Save and a model download only when their request was never sent (one sent may have pasted, saved or started);
  an action pressed while the popup connects again waits for it, saying "Connecting to Earful…"
- **AND** an action that failed keeps saying so when the popup connects again by itself; after a Save sent as the
  connection dropped, the popup says "Saved ✓" once the settings read back show it arrived, and otherwise "Couldn't
  confirm the save: check the settings and try again"; after Insert again, "Couldn't confirm the insert: check the
  pane before you insert again"; a model download under way when the connection dropped is asked for again on the
  new connection (Earful keeps no failure to read back; asked again, a running download goes on and an ended one
  starts again), so its progress or failure shows there, and its model list says when it is installed

#### Scenario: Button feedback
- **WHEN** the person clicks Copy
- **THEN** the button reads "Copied ✓" for about 1.5 seconds and then "Copy" again; Save reads "Saved ✓" the same
  way, and Insert again "Inserted ✓"
- **AND** the popup stays open after Save

#### Scenario: Save from the recording limit
- **GIVEN** the person typed a new recording limit and the keyboard is still in that field
- **WHEN** they press Enter
- **THEN** the settings are saved, as with Save

#### Scenario: Save fails
- **WHEN** Earful refuses the settings, or saving fails for another reason
- **THEN** the popup says why in plain words, naming the setting as the popup does ("The recording limit is 99999;
  it must be between 1 and 1800 seconds"), or "Couldn't save the settings; try again"; never the text of the
  protocol, Earful's parser or herdr

#### Scenario: Pick a language
- **WHEN** the person opens the language list
- **THEN** it offers "Auto-detect" and every language Whisper knows by its name ("German", not "de"), the common
  ones first

#### Scenario: Every model size
- **WHEN** the person opens the model list
- **THEN** it lists every model in Earful's catalogue with its download size, and which are installed
- **AND** picking one that is not installed downloads it with its progress and a Cancel, checks it as setup does,
  and switches to it once it is there; during a dictation it says the model can change once the dictation ends

#### Scenario: Leave with unsaved changes
- **GIVEN** the person changed a setting that waits for Save (model, language, vocabulary, rules, limit)
- **WHEN** they close the popup with Esc, its close button, a click beside it, or "Run setup again"
- **THEN** the popup asks "Save changes?" with "Save", "Discard" and "Keep editing", and nothing is lost unless
  they pick "Discard"
- **AND** "Save" and "Discard" go on to what they asked for: the popup closes, or setup runs again; only "Keep
  editing" stays
- **AND** when a model the popup started is still downloading, the question says that the download stops too
- **AND** a microphone or toggle key picked in the popup counts as saved, since those are saved at once

#### Scenario: Settings locked while active
- **GIVEN** a dictation is active
- **THEN** the save button is disabled and says settings apply once the dictation ends

### Requirement: Earful setup
The system SHALL detect a missing, unrunnable or too old Earful service, or a missing model, and SHALL show a
setup badge on the mic and a setup step in the popup instead of failing silently.

#### Scenario: Earful not installed
- **GIVEN** no `earful` is on PATH or in the mod's install folder
- **THEN** the mic shows a setup badge, and clicking it opens setup at "Install the dictation service"

#### Scenario: Earful installed but not running
- **GIVEN** Earful is installed, but setup cannot reach it (it stopped, or stops while setup is open)
- **THEN** setup shows the Earful step as "Start the dictation service" with "Start Earful", and setup's practice
  window names that step, not the model's

#### Scenario: Earful stops while setup is open
- **GIVEN** setup is open and connected
- **WHEN** Earful stops (its idle exit, or `pkill earful`)
- **THEN** setup connects again by itself, which starts Earful again, when the connection had worked for 5 seconds
  or more; only when that fails, or the connection dropped sooner, does it show "Start the dictation service"

#### Scenario: Model download fails
- **GIVEN** setup is at the model step
- **WHEN** the model download fails (offline, or the server refuses it)
- **THEN** setup says dictation is unavailable and what to do: check the connection and retry when it is offline,
  try again later or pick another model when the server refused it; the model list stays, and "Retry" downloads
  the same model again

#### Scenario: Earful too old
- **GIVEN** the installed Earful reports an older protocol than the mod needs
- **THEN** setup offers "Update Earful" and names the required version

#### Scenario: Earful in its data folder older than the pinned release
- **GIVEN** no fitting `earful` is on PATH, and the copy in Earful's data folder speaks a protocol that fits but is
  older than the version in the mod's lock file (0.1.0-rc.1 before 0.1.0-rc.2 before 0.1.0)
- **THEN** dictation keeps working with it and the mic shows no setup badge; setup's Earful step is done, and setup
  and the settings offer "Update Earful", naming the pinned version, without holding up any other step
- **WHEN** the person picks "Update Earful"
- **THEN** the pinned release is installed beside the old one, the old service is asked to stop once its
  dictations end, and the mod connects to the new one; until the new one serves, it says the new one takes over
  when the current dictation ends, or, when the old one did not stop, when it next goes idle
- **WHEN** the update fails (offline)
- **THEN** it says why and offers "Retry", and dictation still uses the installed copy

#### Scenario: Earful in its data folder newer than the pinned release
- **GIVEN** the copy in Earful's data folder fits the protocol and is newer than the lock file's version
- **THEN** the mod uses it as it is and installs nothing

### Requirement: One-click Earful install
The system SHALL install the Earful release named in the mod's lock file with one click: download the release for
this platform, verify its SHA-256, and place it in Earful's own data folder without root and without changing
PATH. It SHALL use an `earful` already on PATH instead when that one's protocol meets the mod's need.

#### Scenario: Why it is needed
- **GIVEN** setup offers to install Earful
- **THEN** it says in one or two short lines why: a separate local service turns speech into text on this machine,
  so no audio leaves it

#### Scenario: Install
- **WHEN** the person clicks "Install" in setup
- **THEN** the pinned release is downloaded, verified and installed, and setup moves to the model step

#### Scenario: Checksum mismatch
- **GIVEN** the downloaded file does not match the lock file's checksum
- **THEN** nothing is installed and setup says the download failed verification

#### Scenario: A library missing on NixOS
- **GIVEN** the machine runs NixOS (`/etc/NIXOS` exists) and the downloaded Earful cannot find `libasound.so.2`
- **THEN** setup names the library and gives the Nix install line from the README
  (`nix profile install github:dafrick/herdr-voice/earful-v<version>#earful`, which older and newer Nix both take),
  not a distribution package, and says that it builds from source and takes a few minutes

#### Scenario: Already on PATH
- **GIVEN** an `earful` installed with Nix is on PATH and its protocol is new enough
- **THEN** setup skips the install step and uses it, whatever its version: the person updates it themselves

### Requirement: Mod uses only Earful's public interface
The mod SHALL talk to Earful only through the documented protocol over the local WebSocket and the CLI, starting dictations with sink
`herdr-terminal` and the focused terminal as target. When no terminal is focused it SHALL say "Focus a terminal
to dictate" and start nothing.

#### Scenario: No terminal focused
- **GIVEN** the focused pane holds no terminal
- **WHEN** the person presses the toggle key
- **THEN** no dictation starts and the mod says "Focus a terminal to dictate"

#### Scenario: Service stops during a dictation
- **GIVEN** the mod is connected and a dictation it started is recording
- **WHEN** the connection closes because the service died, or was stopped (`pkill earful`), which cancels the
  dictation before it closes the connection
- **THEN** the control shows that the dictation was lost ("Dictation lost · Earful stopped"), never "Discarded",
  and the next press connects again

#### Scenario: Connection drops while Earful keeps running during a dictation
- **GIVEN** the mod is connected and a dictation it started is starting or recording
- **WHEN** herdr-app closes the connection (it reads too slowly on a busy machine) while Earful keeps running
- **THEN** the mod connects again by itself, while `earful status` does not show that the service stopped (a status
  that does not answer in time is no proof), and the control goes on showing the dictation
- **AND** a press of the key or × meanwhile shows "Reconnecting to Earful…" on the control at once, waits for the
  new connection and finishes or cancels the dictation; one the drop failed is sent again; when no connection can
  be made, `earful finish` or `earful cancel` does it, so the microphone never stays open because of a drop
- **AND** a dictation whose start was sent before the drop is the mod's when the new connection's state lists it,
  and the mod never says it couldn't start it; when no connection can be made, the control shows only that the
  dictation was lost, and `earful cancel` ends the session `earful status` lists for it
- **AND** only when the service is known to have stopped does the control say "Dictation lost · Earful stopped";
  when connecting again fails otherwise it says "Dictation lost · Couldn't reach Earful"

#### Scenario: Service exits when idle
- **GIVEN** the mod is connected and the service exits after its idle time
- **THEN** the control shows idle and the mod opens no connection until the person uses it

### Requirement: No idle polling
The system SHALL update the control from state events and SHALL NOT start a process on a fixed timer
while idle.

#### Scenario: Idle for an hour
- **GIVEN** no dictation is started for an hour
- **THEN** the mod has started no process during that hour

### Requirement: Guided first dictation
The system SHALL end first-run setup with a practice dictation made with the real mic and the real key: setup
steps aside beside the mic, the mic shows its real states, and the transcript comes back to setup instead of being
inserted anywhere. When the level stays flat it SHALL offer to choose another microphone, and when the person says
the text looks wrong it SHALL offer a larger model.

#### Scenario: Setup steps aside
- **GIVEN** setup has installed Earful and a model, bound the key and added the mic
- **WHEN** the person clicks "Try it"
- **THEN** the setup dialog closes and a small window at the bottom right, just above the mic, says "Press
  Ctrl+Space or click the mic, then read aloud" (with the key they bound) and shows the sentence and an arrow to the
  mic; herdr is not dimmed and the mic can be clicked

#### Scenario: Practice works
- **GIVEN** setup has stepped aside for the practice
- **WHEN** the person presses Ctrl+Space (or clicks the mic), reads the sentence and presses it again (or clicks ■)
- **THEN** the mic shows Starting, then expands to × and its live level bars and ■, then shows Transcribing and
  its check mark, as in any dictation
- **AND** setup shows "I heard: “<transcript>”" and "That's it", and nothing was typed into a terminal

#### Scenario: Key only
- **GIVEN** the person chose "Skip, use the key", so no mic shows
- **WHEN** they try it
- **THEN** setup says "Press Ctrl+Space, then read aloud" without mentioning the mic, and shows the live level bars
  itself while it records

#### Scenario: The key while setup is open
- **GIVEN** setup is open, as a dialog or as its window, at any step and while it hands over between them
- **WHEN** the person presses the toggle key
- **THEN** nothing is typed into a terminal: the key starts or finishes the practice while the window waits for it,
  does what "Try it" does in the dialog at the practice step, and otherwise does nothing
- **AND** a dictation already recording in a terminal when setup opens is not finished by the key while setup is
  open; ■ on the mic finishes it

#### Scenario: Esc or Skip during the practice
- **GIVEN** the mic is recording the practice dictation
- **WHEN** the person presses Esc or clicks "Skip"
- **THEN** the practice dictation is cancelled, the mic goes back to idle without "Discarded", and the key dictates
  as normal afterwards

#### Scenario: A step is missing again
- **GIVEN** setup's window waits for the practice
- **WHEN** an earlier step needs doing again (the mic was removed, Earful or the model is gone)
- **THEN** the window says which step and offers "Back to setup", which reopens the setup dialog at that step

#### Scenario: Can't hear the person
- **GIVEN** the practice dictation is recording
- **WHEN** the level stays at its floor for 4 seconds
- **THEN** setup stops the practice, says "We can't hear you" and lists the microphones with live levels
- **AND** the mic goes back to idle without "Discarded", since the person discarded nothing
- **AND** the toggle key and the mic start no practice while the list is shown

#### Scenario: Skip while the microphones are listed
- **GIVEN** setup lists the microphones with live levels
- **WHEN** the person clicks "Skip"
- **THEN** setup ends, no microphone stays open for the test, and the practice shows as skipped, not done

#### Scenario: Pick another microphone
- **GIVEN** setup lists the microphones with live levels
- **WHEN** the person picks the one whose level moves when they speak
- **THEN** setup uses that microphone and the practice starts over with it

#### Scenario: Text looks wrong
- **GIVEN** setup shows the practice transcript
- **WHEN** the person says the text looks wrong
- **THEN** setup offers the next larger model with its size, or to keep the current one, and after the download
  the practice starts over with the larger model

#### Scenario: Skip the practice
- **WHEN** the person clicks "Skip"
- **THEN** setup ends and dictation works as normal

### Requirement: A clear end to setup
The system SHALL end setup with a "Done" button that closes it, once every step is done or the practice was
skipped, besides Esc.

#### Scenario: Done after the practice
- **GIVEN** setup shows "I heard: “…”"
- **WHEN** the person clicks "Done" (or presses Enter)
- **THEN** setup is over and closes

#### Scenario: Done after skipping
- **GIVEN** the person skipped the practice
- **THEN** setup says "You're set. Press <key> in a terminal to dictate." with "Done", which closes it
- **AND** no note from a practice that failed stays above it
