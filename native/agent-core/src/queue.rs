//! The main-thread request queue and its drain.
//!
//! A method marked [`Thread::Main`](crate::Thread::Main) must run on the game's own thread, so the
//! connection thread parks the request in a slot and waits; [`drain`] runs it from
//! [`Core::drain`](crate::Core::drain), which the engine calls at the top of its frame. The socket
//! thread never calls game code, so no engine assertion about threads can fire.
//!
//! A handler that needs several frames (a stepped tick) keeps its slot open with
//! [`Core::defer`](crate::Core::defer) and returns [`RpcError::deferred`]; it finishes the request
//! with [`Deferred::resolve`] from its own hook. If the caller's timeout expires first, the slot is
//! cancelled and a later resolution is dropped.

use core::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};

use serde_json::Value;

use crate::engine::{Handler, RpcError, DEFERRED};
use crate::sync::SpinLock;
use crate::{log, win};

/// Slots.
pub const CAPACITY: usize = 16;

/// No slot is running right now.
const NO_SLOT: usize = usize::MAX;

const FREE: u8 = 0;
const QUEUED: u8 = 1;
const RUNNING: u8 = 2;
const DONE: u8 = 3;
const PREPARING: u8 = 4;
const ABANDONED: u8 = 5;

/// Packs `(generation, state)` into one `u64` so every CAS atomically validates both state and
/// generation, preventing ABA and slot theft across concurrent submit/drain/timeout/defer paths.
#[inline]
const fn pack(gen: u64, state: u8) -> u64 {
    (gen << 8) | (state as u64)
}

#[inline]
const fn state_of(word: u64) -> u8 {
    (word & 0xFF) as u8
}

#[inline]
const fn gen_of(word: u64) -> u64 {
    word >> 8
}

struct Slot {
    /// Packed `(generation << 8) | state`.
    state_gen: AtomicU64,
    cancelled: AtomicBool,
    timeout_ms: AtomicU32,
    /// Auto-reset Win32 event signaled whenever this slot transitions to `DONE`. 0 until created.
    event: AtomicUsize,
    /// The method this slot's request named, kept while it runs: a fault needs to name the handler.
    method: SpinLock<&'static str>,
    request: SpinLock<Option<(&'static str, Value)>>,
    result: SpinLock<Option<Result<Value, RpcError>>>,
}

impl Slot {
    const fn new() -> Self {
        Self {
            state_gen: AtomicU64::new(pack(0, FREE)),
            cancelled: AtomicBool::new(false),
            timeout_ms: AtomicU32::new(0),
            event: AtomicUsize::new(0),
            method: SpinLock::new(""),
            request: SpinLock::new(None),
            result: SpinLock::new(None),
        }
    }

    /// Returns this slot's auto-reset wakeup event, creating it lazily once (0 if `CreateEventW` failed).
    fn ensure_event(&self) -> win::Handle {
        let existing = self.event.load(Ordering::Acquire);
        if existing != 0 {
            return existing;
        }
        let created = win::create_event(false, false);
        if created == 0 {
            return 0;
        }
        match self.event.compare_exchange(0, created, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => created,
            Err(winner) => {
                win::close_handle(created);
                winner
            }
        }
    }

    fn reset_event(&self) {
        let handle = self.event.load(Ordering::Acquire);
        if handle != 0 {
            win::reset_event(handle);
        }
    }

    fn signal_event(&self) {
        let handle = self.event.load(Ordering::Acquire);
        if handle != 0 {
            win::set_event(handle);
        }
    }

    /// Frees a slot that the caller exclusively owns in `PREPARING` for `gen`, dropping whatever it
    /// held **before** publishing `FREE`.
    fn clear_as(&self, gen: u64) {
        *self.request.lock() = None;
        *self.result.lock() = None;
        self.cancelled.store(false, Ordering::Release);
        self.state_gen.store(pack(gen, FREE), Ordering::Release);
    }
}

static SLOTS: [Slot; CAPACITY] = [const { Slot::new() }; CAPACITY];

/// The slot whose handler is running, for [`defer`].
static CURRENT: AtomicUsize = AtomicUsize::new(NO_SLOT);

/// The request timeout per method.
pub fn timeout_for(method: &str) -> u32 {
    if method == "tick.step" {
        30_000
    } else {
        6_000
    }
}

/// A request waiting for the main thread.
pub struct Pending {
    slot: usize,
    generation: u64,
    method: &'static str,
}

impl Pending {
    /// Non-blocking check: returns `Some(result)` once the request has finished (or been aborted),
    /// freeing the slot, or `None` while it is still queued or running.
    pub fn try_take(&self) -> Option<Result<Value, RpcError>> {
        let slot = &SLOTS[self.slot];
        let gen = self.generation;
        loop {
            let word = slot.state_gen.load(Ordering::Acquire);
            if gen_of(word) != gen {
                return Some(Err(RpcError::timeout()));
            }
            match state_of(word) {
                DONE => {
                    if slot
                        .state_gen
                        .compare_exchange(pack(gen, DONE), pack(gen, PREPARING), Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                    {
                        let result = slot.result.lock().take();
                        slot.clear_as(gen);
                        return Some(
                            result.unwrap_or_else(|| Err(RpcError::new(crate::engine::INTERNAL_ERROR, "empty result"))),
                        );
                    }
                    continue;
                }
                FREE | ABANDONED => return Some(Err(RpcError::timeout())),
                _ => return None,
            }
        }
    }

    /// This slot's Win32 wakeup event handle (0 when unavailable).
    pub fn event_handle(&self) -> win::Handle {
        SLOTS[self.slot].event.load(Ordering::Acquire)
    }

    /// Cancels an uncompleted request after `timeout_ms`, logs the timeout diagnostic, and returns
    /// [`RpcError::timeout`].
    pub fn cancel(self, timeout_ms: u32) -> RpcError {
        let method = self.method;
        self.cancel_silent();
        // A main-thread request that nobody ran says which drain points are alive: the frame
        // hook may not be called by this build, and the message loop may not be the client's
        // thread.
        if let Some(core) = crate::hub::started() {
            log::fmt(format_args!(
                "queue: {method} timed out after {timeout_ms} ms: {} drain(s), main thread {}",
                core.frames(),
                match core.main_thread() {
                    0 => alloc::string::String::from("not known yet"),
                    thread => alloc::format!("0x{thread:x}"),
                }
            ));
        }
        RpcError::timeout()
    }

    /// Cancels an uncompleted request without logging (e.g. when a connection closes mid-request).
    pub fn cancel_silent(self) {
        let slot = &SLOTS[self.slot];
        let gen = self.generation;
        slot.cancelled.store(true, Ordering::SeqCst);
        if slot
            .state_gen
            .compare_exchange(pack(gen, QUEUED), pack(gen, PREPARING), Ordering::SeqCst, Ordering::Acquire)
            .is_ok()
        {
            slot.clear_as(gen);
        } else if slot
            .state_gen
            .compare_exchange(pack(gen, DONE), pack(gen, PREPARING), Ordering::SeqCst, Ordering::Acquire)
            .is_ok()
        {
            slot.clear_as(gen);
        }
        // A running handler keeps the slot until it finishes or resolves; its result is
        // dropped and the slot freed then, because `cancelled` is set.
    }

    /// Waits for the result, or for `timeout_ms`, whichever comes first.
    pub fn wait(self, timeout_ms: u32) -> Result<Value, RpcError> {
        let event = self.event_handle();
        let start = win::tick_ms();
        loop {
            if let Some(result) = self.try_take() {
                return result;
            }
            let elapsed = win::tick_ms().saturating_sub(start);
            if elapsed >= timeout_ms as u64 {
                return Err(self.cancel(timeout_ms));
            }
            if event != 0 {
                let remaining = (timeout_ms as u64).saturating_sub(elapsed).min(100).max(1) as u32;
                win::wait_event(event, remaining);
            } else {
                win::sleep_ms(1);
            }
        }
    }

    pub fn method(&self) -> &'static str {
        self.method
    }
}

/// Queues a main-thread request, or returns `None` when every slot is busy or the agent is unloading.
pub fn submit(method: &'static str, params: Value) -> Option<Pending> {
    if crate::hub::started().is_some_and(|core| core.stopping()) {
        return None;
    }
    for index in 0..CAPACITY {
        let slot = &SLOTS[index];
        let Some(generation) = take_for(method, slot) else {
            continue;
        };
        let _ = slot.ensure_event();
        slot.reset_event();
        slot.cancelled.store(false, Ordering::Release);
        slot.timeout_ms.store(timeout_for(method), Ordering::Release);
        *slot.method.lock() = method;
        *slot.result.lock() = None;
        *slot.request.lock() = Some((method, params));
        slot.state_gen.store(pack(generation, QUEUED), Ordering::Release);
        return Some(Pending { slot: index, generation, method });
    }
    None
}

/// Claims a `FREE` or `ABANDONED` slot into `PREPARING` with a fresh generation number. Never steals
/// an uncollected `DONE` slot whose waiter is still reading it.
fn take_for(_method: &str, slot: &Slot) -> Option<u64> {
    let word = slot.state_gen.load(Ordering::Acquire);
    let state = state_of(word);
    if state != FREE && state != ABANDONED {
        return None;
    }
    let next_gen = (gen_of(word).wrapping_add(1)) & 0x00FF_FFFF_FFFF_FFFF;
    if slot
        .state_gen
        .compare_exchange(word, pack(next_gen, PREPARING), Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        Some(next_gen)
    } else {
        None
    }
}

/// Publishes `result` for a `RUNNING` slot of generation `gen`, or drops it and frees the slot if
/// the caller already cancelled.
fn finish_running(slot: &Slot, gen: u64, result: Result<Value, RpcError>) -> bool {
    if slot
        .state_gen
        .compare_exchange(pack(gen, RUNNING), pack(gen, PREPARING), Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return false;
    }
    if slot.cancelled.load(Ordering::SeqCst) {
        slot.clear_as(gen);
        return false;
    }
    *slot.result.lock() = Some(result);
    slot.state_gen.store(pack(gen, DONE), Ordering::SeqCst);
    // Re-check `cancelled` after publishing `DONE` (SeqCst pair with `Pending::wait` timeout):
    // if the waiter timed out concurrently without seeing `DONE`, reclaim the slot here.
    if slot.cancelled.load(Ordering::SeqCst)
        && slot
            .state_gen
            .compare_exchange(pack(gen, DONE), pack(gen, PREPARING), Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    {
        slot.clear_as(gen);
        return false;
    }
    slot.signal_event();
    true
}

/// Main-thread handlers run so far ([`ran`]).
static RAN: AtomicU64 = AtomicU64::new(0);

/// How many main-thread handlers [`drain`] has run since the agent loaded.
pub fn ran() -> u64 {
    RAN.load(Ordering::Acquire)
}

/// Runs every queued request on the calling (main) thread.
///
/// `resolve` maps a queued method name to its handler; it is called here, on the main thread, so the
/// engine's table is read where it is safe to read it.
pub fn drain(resolve: impl Fn(&'static str) -> Option<Handler>) {
    for index in 0..CAPACITY {
        let slot = &SLOTS[index];
        let word = slot.state_gen.load(Ordering::Acquire);
        if state_of(word) != QUEUED {
            continue;
        }
        let gen = gen_of(word);
        if slot
            .state_gen
            .compare_exchange(pack(gen, QUEUED), pack(gen, RUNNING), Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            continue;
        }
        if slot.cancelled.load(Ordering::Acquire) {
            if slot
                .state_gen
                .compare_exchange(pack(gen, RUNNING), pack(gen, PREPARING), Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                slot.clear_as(gen);
            }
            continue;
        }
        let request = slot.request.lock().take();
        let Some((method, params)) = request else {
            if slot
                .state_gen
                .compare_exchange(pack(gen, RUNNING), pack(gen, PREPARING), Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                slot.clear_as(gen);
            }
            continue;
        };
        let Some(handler) = resolve(method) else {
            let _ = finish_running(slot, gen, Err(RpcError::standard(crate::engine::UNKNOWN_METHOD)));
            continue;
        };

        CURRENT.store(index, Ordering::Release);
        RAN.fetch_add(1, Ordering::AcqRel);
        let result = handler(crate::hub::instance(), &params);
        let _ = CURRENT.compare_exchange(index, NO_SLOT, Ordering::AcqRel, Ordering::Acquire);

        match result {
            Err(error) if error.code == DEFERRED => {
                // The handler kept the slot; `Deferred::resolve` finishes it.
                crate::log::fmt(format_args!("drain: slot {index} deferred ({method})"));
            }
            result => {
                let _ = finish_running(slot, gen, result);
            }
        }
    }
}

/// Fails every queued request at once, for the unload: a caller waiting on the main thread learns its
/// request will not run instead of waiting for the timeout.
pub fn abort_all() -> usize {
    let mut failed = 0usize;
    for slot in &SLOTS {
        let word = slot.state_gen.load(Ordering::Acquire);
        let state = state_of(word);
        if state != QUEUED && state != RUNNING {
            continue;
        }
        let gen = gen_of(word);
        if slot
            .state_gen
            .compare_exchange(pack(gen, state), pack(gen, PREPARING), Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            continue;
        }
        let already_cancelled = slot.cancelled.swap(true, Ordering::SeqCst);
        if already_cancelled {
            slot.clear_as(gen);
        } else {
            *slot.result.lock() = Some(Err(RpcError::standard(crate::engine::TIMEOUT)));
            slot.state_gen.store(pack(gen, DONE), Ordering::SeqCst);
            slot.signal_event();
        }
        failed += 1;
    }
    failed
}

/// Closes every slot's Win32 wakeup event. Called during unload after all threads have exited.
pub fn cleanup() {
    for slot in &SLOTS {
        let handle = slot.event.swap(0, Ordering::AcqRel);
        if handle != 0 {
            win::close_handle(handle);
        }
    }
}

/// A request the calling handler kept open. Copy it into the engine's state; resolving it from a
/// later frame (a tick hook) is what makes `tick.step` work.
#[derive(Clone, Copy)]
pub struct Deferred {
    slot: usize,
    generation: u64,
}

impl Deferred {
    /// Finishes the request with `value`. Returns false when it already timed out or was answered.
    pub fn resolve(self, value: Value) -> bool {
        self.finish(Ok(value))
    }

    /// Finishes the request with `error`.
    pub fn fail(self, error: RpcError) -> bool {
        self.finish(Err(error))
    }

    /// True when the caller gave up on this request; the engine should drop its step state.
    pub fn cancelled(&self) -> bool {
        let slot = &SLOTS[self.slot];
        let word = slot.state_gen.load(Ordering::Acquire);
        gen_of(word) != self.generation || slot.cancelled.load(Ordering::Acquire)
    }

    /// The timeout this request was given.
    pub fn timeout_ms(&self) -> u32 {
        let slot = &SLOTS[self.slot];
        if gen_of(slot.state_gen.load(Ordering::Acquire)) == self.generation {
            slot.timeout_ms.load(Ordering::Acquire)
        } else {
            0
        }
    }

    fn finish(self, result: Result<Value, RpcError>) -> bool {
        finish_running(&SLOTS[self.slot], self.generation, result)
    }
}

/// The slot whose handler is running, or `None`.
pub fn current_slot() -> Option<usize> {
    let slot = CURRENT.load(Ordering::Acquire);
    (slot != NO_SLOT && slot < CAPACITY).then_some(slot)
}

/// The method of the request whose handler is running right now, for a fault's log line.
pub fn current_method() -> Option<&'static str> {
    let slot = current_slot()?;
    let method = *SLOTS[slot].method.lock();
    if method.is_empty() { None } else { Some(method) }
}

/// Fails the request whose handler is running and clears the running marker.
///
/// Used when a handler faults: its frame is gone for good (a foreign exception unwinds through SEH, not
/// through Rust), so the caller would otherwise wait out its whole timeout and the slot would stay
/// `RUNNING` until the process ended. Answers whether a request was failed.
pub fn abort_current(error: RpcError) -> bool {
    let index = CURRENT.swap(NO_SLOT, Ordering::AcqRel);
    if index == NO_SLOT || index >= CAPACITY {
        return false;
    }
    let slot = &SLOTS[index];
    let word = slot.state_gen.load(Ordering::Acquire);
    if state_of(word) != RUNNING {
        // Already answered or deferred: nothing to fail.
        return false;
    }
    let gen = gen_of(word);
    finish_running(slot, gen, Err(error))
}

/// The deferred handle of the request running right now, for [`Core::defer`](crate::Core::defer).
pub fn current() -> Option<Deferred> {
    let index = CURRENT.load(Ordering::Acquire);
    if index == NO_SLOT || index >= CAPACITY {
        return None;
    }
    let word = SLOTS[index].state_gen.load(Ordering::Acquire);
    if state_of(word) != RUNNING {
        return None;
    }
    Some(Deferred { slot: index, generation: gen_of(word) })
}
