//! WebSocket connection management for LiveTS

use crate::types::*;
use dashmap::DashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::{error::TrySendError, Sender};
use tokio_util::sync::CancellationToken;

/// Close code and reason the connection task sends when its closer is
/// cancelled on purpose (see [`ConnectionManager::close_connection`]).
pub type CloseReason = Arc<Mutex<Option<(u16, String)>>>;

/// Information about a WebSocket connection
#[derive(Debug, Clone)]
pub struct Connection {
    /// Outbound sender (bounded) to write messages to this connection's websocket task
    pub sender: Option<Sender<String>>,
    /// Cancelled to make the connection's websocket task close the socket
    pub closer: Option<CancellationToken>,
    pub close_reason: Option<CloseReason>,
}

impl Connection {
    pub fn new() -> Self {
        Self {
            sender: None,
            closer: None,
            close_reason: None,
        }
    }

    pub fn attach_sender(
        &mut self,
        sender: Sender<String>,
        closer: CancellationToken,
        close_reason: CloseReason,
    ) {
        self.sender = Some(sender);
        self.closer = Some(closer);
        self.close_reason = Some(close_reason);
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
        close_reason: CloseReason,
    ) -> Result<()> {
        if let Some(mut conn) = self.connections.get_mut(conn_id) {
            conn.attach_sender(sender, closer, close_reason);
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

    /// Closes a connection with the given close code and reason (frames
    /// already queued are dropped). Returns false if it is unknown.
    pub fn close_connection(&self, conn_id: &ConnectionId, code: u16, reason: &str) -> bool {
        let Some(conn) = self.connections.get(conn_id) else {
            return false;
        };
        if let Some(slot) = &conn.close_reason {
            if let Ok(mut r) = slot.lock() {
                // Close reasons are limited to 123 bytes by the protocol.
                let mut reason: String = reason.to_string();
                while reason.len() > 123 {
                    reason.pop();
                }
                *r = Some((code, reason));
            }
        }
        match &conn.closer {
            Some(closer) => {
                closer.cancel();
                true
            }
            None => false,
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
