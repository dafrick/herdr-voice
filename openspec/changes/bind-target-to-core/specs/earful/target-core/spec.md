# Spec Delta

## ADDED Requirements

### Requirement: A herdr target names its core
A `herdr-terminal` target MAY name the herdr-core its terminal belongs to (`core: {socket}`). When it does, Earful
SHALL check the target and deliver to it only through that core, and SHALL use that core only when its socket is
owned by Earful's user in a folder no other user can write. A target without `core` SHALL be delivered as before.

#### Scenario: Two herdr sessions
- **GIVEN** Earful started from herdr session A, and session B with its own core, both with a live terminal `t7`
- **WHEN** the mod in session B dictates into its `t7`, naming B's core
- **THEN** the text lands in session B's `t7`, and session A's `t7` gets nothing

#### Scenario: The core is gone at delivery
- **GIVEN** a dictation started with a target whose core was usable at the start
- **WHEN** that core cannot be used at delivery (stopped, or its socket no longer passes the check)
- **THEN** the text goes to the clipboard with `target_gone`, and no other core gets it

#### Scenario: A target without core
- **GIVEN** a client of protocol 1.4 that sends `{terminal: "t7"}`
- **WHEN** it dictates
- **THEN** the text is delivered through the core Earful's own environment names, as before

#### Scenario: Another user's socket
- **GIVEN** a target whose `core.socket` is owned by another user
- **WHEN** a client starts a dictation with it
- **THEN** the start is refused with `target_not_found` and nothing is delivered
