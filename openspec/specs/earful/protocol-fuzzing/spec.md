# earful/protocol-fuzzing Specification

## Purpose
Earful's protocol parser is fuzzed, as ADR 0005 asks.

## Requirements

### Requirement: The protocol parser has fuzz targets
The repo SHALL have fuzz targets for Earful's JSON-RPC request parser and its `hello` parser, a recipe that runs
them briefly from a committed seed corpus, and a scheduled CI run that fails on a crash.

#### Scenario: A short run
- **WHEN** the fuzz recipe runs
- **THEN** each target runs for a bounded time from the seed corpus and fails on any panic or crash
