## What and why

<!-- What this changes and why. Link the OpenSpec change (openspec/changes/<name>/) and the tasks it ticks. -->

## Checklist

- [ ] `just check` passes.
- [ ] It follows the OpenSpec change, and the tasks it completes are ticked (ADR 0001); or it changes no behaviour.
- [ ] It was checked against the Accepted ADRs that cover the changed files (`just adr-list <path>`) (ADR 0002).
- [ ] A decision that reaches beyond this change has a new or superseding ADR (ADR 0000).
- [ ] Each ADR added or changed holds only the decision: no test cases, tuned values, names, wording or procedures,
      which belong in the OpenSpec change (ADR 0000).
- [ ] Security review done: secrets, inputs, permissions, dependencies, and what can leave the machine (ADR 0005).
      Findings and how they were handled:
- [ ] Documents updated where this changes commands, layout or use (README, CONTRIBUTING, AGENTS).
- [ ] Tests and fixtures use synthetic audio and text, or public-domain or CC0 recordings with source and licence
      recorded; never anyone's private voice.
