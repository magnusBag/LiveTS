//! WebSocket connection management for LiveTS

use crate::types::*;
use dashmap::DashMap;
use tokio::sync::mpsc::{error::TrySendError, Sender};
use tokio_util::sync::CancellationToken;

/// Information about a WebSocket connection
#[derive(Debug, Clone)]
pub struct Connection {
    /// Outbound sender (bounded) to write messages to this connection's websocket task
    pub sender: Option<Sender<String>>,
    /// Cancelled to make the connection's websocket task close the socket
    pub closer: Option<CancellationToken>,
}

impl Connection {
    pub fn new() -> Self {
        Self {
            sender: None,
            closer: None,
        }
    }

    pub fn attach_sender(&mut self, sender: Sender<String>, closer: CancellationToken) {
        self.sender = Some(sender);
        self.closer = Some(closer);
    }
}

/// Manages open WebSocket connections
pub struct ConnectionManager {
    connections: DashMap<ConnectionId, Connection>,
}

impl ConnectionManager {
    pub fn new() -> Self {
        Self {
            connections: DashMap::new(),
        }
    }

    /// Adds a new WebSocket connection
    pub fn add_connection(&self, conn_id: ConnectionId) -> Result<()> {
        let connection = Connection::new();
        self.connections.insert(conn_id, connection);
        Ok(())
    }

    /// Attaches an outbound sender to an existing connection
    pub fn attach_sender(
        &self,
        conn_id: &ConnectionId,
        sender: Sender<String>,
        closer: CancellationToken,
    ) -> Result<()> {
        if let Some(mut conn) = self.connections.get_mut(conn_id) {
            conn.attach_sender(sender, closer);
            Ok(())
        } else {
            Err(LiveTSError::ConnectionNotFound(conn_id.clone()))
        }
    }

    /// Removes a WebSocket connection
    pub fn remove_connection(&self, conn_id: &ConnectionId) -> Result<()> {
        self.connections.remove(conn_id);
        Ok(())
    }

    /// Sends data to a specific connection without blocking.
    ///
    /// The per-connection outbound queue is bounded. If it is full the client is
    /// not keeping up: the connection is closed instead of buffering without limit
    /// or blocking the caller.
    pub fn send_to_connection(&self, conn_id: &ConnectionId, data: &str) -> Result<()> {
        let conn = self
            .connections
            .get(conn_id)
            .ok_or_else(|| LiveTSError::ConnectionNotFound(conn_id.clone()))?;
        let sender = conn.sender.as_ref().ok_or_else(|| {
            LiveTSError::WebSocketError("No sender attached to connection".into())
        })?;
        match sender.try_send(data.to_string()) {
            Ok(()) => Ok(()),
            Err(TrySendError::Full(_)) => {
                tracing::warn!(connection_id = %conn_id, "outbound queue full; closing slow client");
                if let Some(closer) = &conn.closer {
                    closer.cancel();
                }
                Err(LiveTSError::WebSocketError(
                    "Outbound queue full; slow client closed".into(),
                ))
            }
            Err(TrySendError::Closed(_)) => Err(LiveTSError::WebSocketError(
                "Send failed: connection closed".into(),
            )),
        }
    }

    /// Gets the number of active connections
    pub fn connection_count(&self) -> usize {
        self.connections.len()
    }
}

impl Default for ConnectionManager {
    fn default() -> Self {
        Self::new()
    }
}
