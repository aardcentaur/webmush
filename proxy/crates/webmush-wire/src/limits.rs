// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Connection accounting: the total and per-client limits (close code 4004).

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, PoisonError};

#[derive(Debug, Default)]
struct Counts {
    total: usize,
    per_client: HashMap<IpAddr, usize>,
}

/// Counts open relays in all and per client address.
#[derive(Debug, Clone)]
pub struct Limits {
    max_total: usize,
    max_per_client: usize,
    counts: Arc<Mutex<Counts>>,
}

/// Which limit turned a connection away.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitReached {
    /// The limit on connections in all.
    Total(usize),
    /// The limit on connections from one client address.
    PerClient(usize),
}

impl LimitReached {
    /// A plain-words description for the operator's log.
    #[must_use]
    pub fn describe(self) -> String {
        match self {
            Self::Total(n) => format!("the limit of {n} connections in all is reached"),
            Self::PerClient(n) => {
                format!("the limit of {n} connections from one client address is reached")
            }
        }
    }
}

/// One counted connection. Dropping it gives the place back.
#[derive(Debug)]
pub struct Slot {
    client: IpAddr,
    counts: Arc<Mutex<Counts>>,
}

impl Limits {
    #[must_use]
    pub fn new(max_total: usize, max_per_client: usize) -> Self {
        Self {
            max_total,
            max_per_client,
            counts: Arc::default(),
        }
    }

    /// Takes a place for `client`, or says which limit is reached.
    ///
    /// # Errors
    /// [`LimitReached`] when the total or the per-client limit is full.
    pub fn try_acquire(&self, client: IpAddr) -> Result<Slot, LimitReached> {
        let mut c = self.counts.lock().unwrap_or_else(PoisonError::into_inner);
        let mine = c.per_client.get(&client).copied().unwrap_or(0);
        if c.total >= self.max_total {
            return Err(LimitReached::Total(self.max_total));
        }
        if mine >= self.max_per_client {
            return Err(LimitReached::PerClient(self.max_per_client));
        }
        c.total += 1;
        c.per_client.insert(client, mine + 1);
        Ok(Slot {
            client,
            counts: Arc::clone(&self.counts),
        })
    }

    /// Connections open now.
    #[must_use]
    pub fn active(&self) -> usize {
        self.counts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .total
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut c = self.counts.lock().unwrap_or_else(PoisonError::into_inner);
        c.total = c.total.saturating_sub(1);
        if let Some(n) = c.per_client.get_mut(&self.client) {
            *n -= 1;
            if *n == 0 {
                c.per_client.remove(&self.client);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn per_client_limit() {
        let l = Limits::new(10, 2);
        let a1 = l.try_acquire(ip("10.0.0.1")).unwrap();
        let _a2 = l.try_acquire(ip("10.0.0.1")).unwrap();
        assert_eq!(
            l.try_acquire(ip("10.0.0.1")).unwrap_err(),
            LimitReached::PerClient(2)
        );
        let _b = l.try_acquire(ip("10.0.0.2")).unwrap();
        drop(a1);
        assert!(l.try_acquire(ip("10.0.0.1")).is_ok());
    }

    #[test]
    fn total_limit_and_release() {
        let l = Limits::new(2, 5);
        let a = l.try_acquire(ip("10.0.0.1")).unwrap();
        let b = l.try_acquire(ip("10.0.0.2")).unwrap();
        assert_eq!(l.active(), 2);
        assert_eq!(
            l.try_acquire(ip("10.0.0.3")).unwrap_err(),
            LimitReached::Total(2)
        );
        drop((a, b));
        assert_eq!(l.active(), 0);
        assert!(l.counts.lock().unwrap().per_client.is_empty());
        assert!(l.try_acquire(ip("10.0.0.3")).is_ok());
    }
}
