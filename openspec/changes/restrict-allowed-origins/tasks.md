# Tasks

Section 1 is one pull request; section 2 is the archive pull request.

## 1. Allowed origins only from the config file

- [x] 1.1 Failing tests first: `config.set` with `clients` (also empty) is `invalid_config` and the origin stays
  refused; a `config.set` keeps origins written to the file meanwhile; `earful config set clients.allowed_origins`
  writes the file, says when it applies, and needs no service when alone; the store's own test
- [x] 1.2 `config::refuse_clients`, `Store::set`, the CLI (design 1 to 3)
- [x] 1.3 Protocol 1.4.1 descriptions, the schema, the clients and the mod's protocol table; Earful's README and
  change log (design 4)

## 2. Archive

- [ ] 2.1 Archive the change
