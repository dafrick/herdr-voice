//! The event hub: the service's live state and the streams that subscribed connections receive (architecture
//! §4.3). Engines publish here; each connection forwards what it subscribed to. Nothing is written to files.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use earful_proto::types::{DeviceLevels, DictationResult, Level, ModelProgress, Session, State};
use tokio::sync::{broadcast, watch};

/// The shortest gap between two `event.state` notifications on one connection. A change is sent at once when
/// the last one went out longer ago, otherwise when the gap has passed, with the state as it is then; so every
/// change reaches subscribers within this time, and nothing is sent while nothing changes.
pub const STATE_INTERVAL: Duration = Duration::from_millis(250);

/// How many level, progress or result events a slow connection may fall behind before it skips some.
const CHANNEL_CAPACITY: usize = 64;

/// Identifies one client connection, so results go only to the connection that started the dictation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ConnectionId(pub u64);

impl ConnectionId {
    /// A new, unique id.
    pub fn next() -> ConnectionId {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        ConnectionId(NEXT.fetch_add(1, Ordering::Relaxed))
    }
}

/// A connection that completed `hello`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientConnection {
    /// Its id, for [`Hub::publish_result`].
    pub id: ConnectionId,
    /// The client name it gave in `hello`, shown as a session's owner.
    pub client: String,
}

/// The publishing side of every event. Cheap to clone.
#[derive(Debug, Clone)]
pub struct Hub {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    state: watch::Sender<State>,
    level: broadcast::Sender<Level>,
    models: broadcast::Sender<ModelProgress>,
    results: broadcast::Sender<(ConnectionId, DictationResult)>,
    devices: broadcast::Sender<(ConnectionId, DeviceLevels)>,
    connections: Mutex<Vec<ClientConnection>>,
}

impl Default for Hub {
    fn default() -> Self {
        Self::new(State {
            sessions: Vec::new(),
            last_outcome: None,
            needs: Vec::new(),
        })
    }
}

impl Hub {
    /// A hub starting from `state`.
    pub fn new(state: State) -> Hub {
        Hub {
            inner: Arc::new(Inner {
                state: watch::Sender::new(state),
                level: broadcast::Sender::new(CHANNEL_CAPACITY),
                models: broadcast::Sender::new(CHANNEL_CAPACITY),
                results: broadcast::Sender::new(CHANNEL_CAPACITY),
                devices: broadcast::Sender::new(CHANNEL_CAPACITY),
                connections: Mutex::new(Vec::new()),
            }),
        }
    }

    /// The current state.
    pub fn state(&self) -> State {
        self.inner.state.borrow().clone()
    }

    /// Changes the state; subscribers are told only if it differs.
    pub fn update_state(&self, change: impl FnOnce(&mut State)) {
        self.inner.state.send_if_modified(|state| {
            let before = state.clone();
            change(state);
            *state != before
        });
    }

    /// Runs `f` only while no session is listed, holding the state's lock so no session can start meanwhile;
    /// otherwise returns the first active session. `f` must not touch the hub. This is how `config.set`, model
    /// selection and `models.remove` refuse with `busy` without a gap; the session engine closes its side by
    /// adding a session (and reading the config it starts with) inside one [`Hub::update_state`].
    pub fn while_idle<T>(&self, f: impl FnOnce() -> T) -> Result<T, Box<Session>> {
        let mut out = None;
        self.inner.state.send_if_modified(|state| {
            out = Some(match state.sessions.first() {
                Some(session) => Err(Box::new(session.clone())),
                None => Ok(f()),
            });
            false
        });
        out.expect("send_if_modified runs its closure")
    }

    /// Watches the state.
    pub fn watch_state(&self) -> watch::Receiver<State> {
        self.inner.state.subscribe()
    }

    /// Publishes input levels (`event.level`).
    pub fn publish_level(&self, level: Level) {
        let _ = self.inner.level.send(level);
    }

    /// Publishes model download progress (`event.models`).
    pub fn publish_models(&self, progress: ModelProgress) {
        let _ = self.inner.models.send(progress);
    }

    /// Publishes a result (`event.result`) to the one connection it belongs to.
    pub fn publish_result(&self, to: ConnectionId, result: DictationResult) {
        let _ = self.inner.results.send((to, result));
    }

    /// Publishes a device test's levels (`event.devices`) to the one connection that asked for the test.
    pub fn publish_devices(&self, to: ConnectionId, levels: DeviceLevels) {
        let _ = self.inner.devices.send((to, levels));
    }

    /// The connections that completed `hello`, oldest first.
    pub fn connections(&self) -> Vec<ClientConnection> {
        self.inner
            .connections
            .lock()
            .map(|c| c.clone())
            .unwrap_or_default()
    }

    /// Lists a connection until the returned guard is dropped.
    pub(crate) fn register(&self, connection: ClientConnection) -> Registration {
        let id = connection.id;
        if let Ok(mut list) = self.inner.connections.lock() {
            list.push(connection);
        }
        Registration {
            hub: self.clone(),
            id,
        }
    }

    pub(crate) fn subscribe_level(&self) -> broadcast::Receiver<Level> {
        self.inner.level.subscribe()
    }

    pub(crate) fn subscribe_models(&self) -> broadcast::Receiver<ModelProgress> {
        self.inner.models.subscribe()
    }

    pub(crate) fn subscribe_results(&self) -> broadcast::Receiver<(ConnectionId, DictationResult)> {
        self.inner.results.subscribe()
    }

    pub(crate) fn subscribe_devices(&self) -> broadcast::Receiver<(ConnectionId, DeviceLevels)> {
        self.inner.devices.subscribe()
    }
}

/// Keeps a connection in [`Hub::connections`] while it lives.
pub(crate) struct Registration {
    hub: Hub,
    id: ConnectionId,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut list) = self.hub.inner.connections.lock() {
            list.retain(|c| c.id != self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unchanged_state_is_not_published() {
        let hub = Hub::default();
        let mut rx = hub.watch_state();
        rx.mark_unchanged();
        hub.update_state(|_| {});
        assert!(!rx.has_changed().unwrap());
        hub.update_state(|s| s.needs = vec![earful_proto::types::Need::Model]);
        assert!(rx.has_changed().unwrap());
    }
}
