## ADDED Requirements

### Requirement: CPU-only models are named as such
Setup and the settings' model list SHALL show each model's download size, in GB from 1 GB, and a hint for
`large-v3-turbo`: "Most accurate. Slow on most laptops. Runs on the CPU." While the selected model is one
`models.list` marks `cpu_only`, the line under "Run on" SHALL say that it runs on the CPU.

#### Scenario: Picking turbo
- **WHEN** the person opens the model list in setup or the settings
- **THEN** it shows "large-v3-turbo · 1.6 GB" with "Most accurate. Slow on most laptops. Runs on the CPU."

#### Scenario: Turbo selected on a machine with a GPU
- **GIVEN** `large-v3-turbo` is selected and Earful runs on the GPU
- **WHEN** the person opens the settings
- **THEN** the line under "Run on" reads "Now on the CPU (large-v3-turbo runs on the CPU)"
