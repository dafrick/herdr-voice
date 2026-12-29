# Spec Delta

## ADDED Requirements

### Requirement: Uninstall deletes Earful's log with its data
Uninstall's question SHALL name the log ("Also delete Earful, its speech models and its log?"). Asked to delete
Earful's data, uninstall SHALL also delete Earful's log folder (`$XDG_STATE_HOME/earful`) and list it in the report;
otherwise the report SHALL list the log as kept.

#### Scenario: The person deletes Earful's data
- **WHEN** the person answers yes to "Also delete Earful, its speech models and its log?"
- **THEN** Earful's data, config and log folders are gone, and the report lists each
