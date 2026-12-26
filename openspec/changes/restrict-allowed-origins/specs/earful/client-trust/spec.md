# Spec Delta

## ADDED Requirements

### Requirement: Allowed origins only from the config file
The service SHALL refuse a `config.set` whose patch names `clients`, with `invalid_config` naming
`clients.allowed_origins`, and SHALL read allowed origins only from the config file, when it starts. `earful config
set clients.allowed_origins=...` SHALL write the config file itself and say that the change applies when Earful
next starts. A `config.set` SHALL keep the `clients` the config file holds when it writes the file.

#### Scenario: A client adds an origin
- **GIVEN** a running service and a client with the token
- **WHEN** the client sends `config.set` with `{"clients": {"allowed_origins": ["https://evil.example"]}}`
- **THEN** it gets `invalid_config` for `clients.allowed_origins`, nothing is written, and a page from
  `https://evil.example` still cannot open the WebSocket

#### Scenario: The person adds an origin
- **WHEN** the person runs `earful config set 'clients.allowed_origins=["https://app.example"]'`
- **THEN** the config file holds the origin, the command says it applies when Earful next starts, and after
  `earful service stop` the next service allows `https://app.example`

#### Scenario: Another setting changes meanwhile
- **GIVEN** an origin written to the config file while the service runs
- **WHEN** a client changes `language` with `config.set`
- **THEN** the file still holds the origin

### Requirement: Clients are told what they must sanitise
The protocol schema and Earful's README SHALL say that the `return` sink's text is not fully sanitised (it may
hold bidirectional controls, as transcribed and replaced), that a client typing it into a terminal must remove
them, that every client with the token can read and insert any kept result, and that an allowed origin is fully
trusted.

#### Scenario: A client author reads the schema
- **WHEN** a client author reads the `return` sink and `clients.allowed_origins` in `earful.openrpc.json`
- **THEN** the first says the text is not fully sanitised (it may hold bidirectional controls) and the second that each origin is fully trusted and set only in
  the config file
