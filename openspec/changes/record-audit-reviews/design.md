# Design

## Context

ADR 0020 sets the tiers and who signs off; Earful's supply-chain README holds the procedure.

## Decisions

1. **One file per crate family, not per crate.** The deep audits cover a job (downloads, the microphone) across
   several crates and their upstream library; splitting them would repeat the context in each file.
2. **The decision is at the end of the review file, and the review page is only an inbox.** A pull request applies
   each decision, so git keeps who decided what and when, next to the report it was based on.
3. **Small audits keep their notes inline.** For a crate outside any family the notes are the whole report; a file
   would add nothing. A crate gets a file when its report or the owner's comments do not fit in a paragraph.
4. **The check compares the pending marker with `who`, and counts pending audits in a note.** An audit is approved
   only when `who` is `@<handle> <email>` with a handle in `.github/CODEOWNERS`; any other `who`, an agent in
   `AGENT_AUDITORS` or anyone else, must carry the pending marker. So an agent under an unknown identity cannot pass
   as approved. Refusing a release that relies on a pending
   audit is the follow-up ADR 0020 names; it needs to know which crates a release builds, so it is not in this
   change.
5. **Withheld findings.** The repo is public, so a finding not yet fixed or reported upstream is summarised without
   its details (review, ADR 0005).
