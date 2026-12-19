## ADDED Requirements

### Requirement: Exemptions name an approver and an end
Every cargo-vet exemption SHALL end its notes with who approved it and when it ends, a date or an event. Until a set
date, an exemption MAY instead name the code owner whose approval is pending, with its end.

#### Scenario: Exemption without an approver or an end
- **WHEN** an exemption's notes do not end with "Approved by @<handle> on <date>;" followed by "ends <date>." or
  "until <event>."
- **THEN** `vet-check` fails and names the exemption's line

#### Scenario: Pending approval before the set date
- **WHEN** an exemption's notes end with "Approval pending (@<handle>);" and its end, on or before the set date
- **THEN** `vet-check` accepts it

#### Scenario: Pending approval after the set date
- **WHEN** an exemption's approval is still pending after the set date
- **THEN** `vet-check` fails and says that date has passed
