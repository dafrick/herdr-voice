# Spec Delta

## ADDED Requirements

### Requirement: Uninstall deletes Earful's log with its data
Asked to delete Earful's data, uninstall SHALL also delete Earful's log folder (`$XDG_STATE_HOME/earful`) and list
it in the report.

#### Scenario: The person deletes Earful's data
- **WHEN** the person answers yes to deleting Earful and its speech models
- **THEN** Earful's data, config and log folders are gone, and the report lists each
