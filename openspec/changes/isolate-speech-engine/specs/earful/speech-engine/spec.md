# Spec Delta

## REMOVED Requirements

### Requirement: The engine's environment variables do not reach the service
**Reason**: the service links no speech engine any more (design 1), so a `TRANSCRIBE_*` variable in its environment
changes nothing it runs, and `serve` no longer starts itself again without them.
**Migration**: `earful/engine-isolation`, "The worker starts with a clean environment", keeps them from the engine,
however the service was started.
