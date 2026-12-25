# Spec Delta

## Purpose

Defines Earful as a service any app can use: how it starts and stops, how clients reach it (a local
WebSocket and the CLI), the versioned contract, and that it works without herdr installed.

## MODIFIED Requirements

### Requirement: Started on demand, one per user
The system SHALL run as at most one service process per user, plus the speech engine worker processes that service
starts, which SHALL NOT outlive it. A client that finds no running service SHALL be able to start it, and the
service SHALL accept requests within 2 seconds of being started. A second start SHALL find the running instance
and exit.

#### Scenario: First request
- **GIVEN** Earful is installed and not running
- **WHEN** a client runs `earful service connect --json`
- **THEN** the service is started, the command prints its address and token, and one service process is running

#### Scenario: Two starts at once
- **WHEN** two clients start the service at the same moment
- **THEN** exactly one service process keeps running and both clients reach it

#### Scenario: The worker goes with the service
- **GIVEN** a running service with a speech engine worker
- **WHEN** the service exits, whether stopped, idle or killed
- **THEN** no worker process of that service is left running
