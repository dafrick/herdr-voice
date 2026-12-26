# Spec Delta

## Purpose

Earful's protocol parser and the service's reader of the engine worker's replies are fuzzed, as ADR 0005 asks.

## MODIFIED Requirements

### Requirement: The protocol parser has fuzz targets
The repo SHALL have fuzz targets for Earful's JSON-RPC request parser, its `hello` parser and the service's reader
of the speech engine worker's replies, a recipe that runs them briefly from a committed seed corpus, and a
scheduled CI run that fails on a crash.

#### Scenario: A short run
- **WHEN** the fuzz recipe runs
- **THEN** each target runs for a bounded time from the seed corpus and fails on any panic or crash
