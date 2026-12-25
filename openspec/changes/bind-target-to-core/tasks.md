# Tasks

## 1. Protocol and Earful

- [ ] 1.1 Failing tests first: a target with `core` is delivered through that core only; a socket of another user,
  in a writable folder, or a link is refused at start and falls back at delivery; a target without `core` works
  as today
- [ ] 1.2 `Target.core`, protocol 1.5.0, the schema and clients (design 1, 5)
- [ ] 1.3 The socket check and a connector per target in the sink; start and delivery use the same core (design 2,
  3)

## 2. The mod and the CLI

- [ ] 2.1 The mod finds its core and sends it to services of 1.5 or newer (design 4)
- [ ] 2.2 The CLI's `--terminal` sends its own environment's core
- [ ] 2.3 A journey with two cores: a dictation in the second session lands there, never in the first

## 3. Archive

- [ ] 3.1 Archive the change
