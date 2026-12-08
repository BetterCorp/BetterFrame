use std::time::{Duration, Instant};

const LOCK_DELAY: Duration = Duration::from_secs(5 * 60);
const REARM_DELAY: Duration = Duration::from_secs(15 * 60);
const MAX_SAMPLE_GAP: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct ConsoleState {
    pub session: u32,
    pub generation: u64,
    pub locked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecoveryAction {
    Restart,
    Rearm,
}

#[derive(Default)]
pub struct LockRecovery {
    interval: Option<(ConsoleState, Instant, Instant)>,
}

impl LockRecovery {
    pub fn observe(
        &mut self,
        console: Option<ConsoleState>,
        now: Instant,
        recovery_used: bool,
    ) -> Option<RecoveryAction> {
        let Some(console) = console else {
            self.interval = None;
            return None;
        };
        let started = self
            .interval
            .filter(|(previous, _, last)| {
                *previous == console && now.duration_since(*last) <= MAX_SAMPLE_GAP
            })
            .map_or(now, |(_, started, _)| started);
        self.interval = Some((console, started, now));
        match (console.locked, recovery_used) {
            (true, false) if now.duration_since(started) >= LOCK_DELAY => {
                Some(RecoveryAction::Restart)
            }
            (false, true) if now.duration_since(started) >= REARM_DELAY => {
                Some(RecoveryAction::Rearm)
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONSOLE: ConsoleState = ConsoleState {
        session: 1,
        generation: 1,
        locked: true,
    };

    #[test]
    fn only_a_continuously_locked_console_reaches_the_restart_threshold() {
        let start = Instant::now();
        let mut recovery = LockRecovery::default();
        for elapsed in (0..300).step_by(5) {
            assert_eq!(
                recovery.observe(Some(CONSOLE), start + Duration::from_secs(elapsed), false),
                None
            );
        }
        let now = start + Duration::from_secs(300);
        assert_eq!(recovery.observe(Some(CONSOLE), now, false), Some(RecoveryAction::Restart));
        assert_eq!(recovery.observe(Some(CONSOLE), now, true), None);
        let changed = ConsoleState { generation: 2, ..CONSOLE };
        assert_eq!(recovery.observe(Some(changed), now, false), None);
        assert_eq!(recovery.observe(None, now, false), None);
    }

    #[test]
    fn recovering_again_requires_a_sustained_unlocked_session() {
        let start = Instant::now();
        let mut recovery = LockRecovery::default();
        let unlocked = ConsoleState { locked: false, ..CONSOLE };
        for elapsed in (0..900).step_by(5) {
            assert_eq!(
                recovery.observe(Some(unlocked), start + Duration::from_secs(elapsed), true),
                None
            );
        }
        let now = start + Duration::from_secs(900);
        assert_eq!(recovery.observe(Some(unlocked), now, true), Some(RecoveryAction::Rearm));
        assert_eq!(recovery.observe(Some(CONSOLE), now, false), None);
        assert_eq!(recovery.observe(Some(CONSOLE), now + LOCK_DELAY, false), None);
    }
}
