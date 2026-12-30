//! No picture is handed out while the screen is locked, or while its lock
//! cannot be read.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use senpi_desktop_backend_fake::FakeMethod;
use senpi_desktop_core::error::ErrorCode;
use senpi_desktop_core::protocol_params::{CaptureParams, CaptureRegionParams, ObserveParams};
use senpi_desktop_core::types::{CaptureRegion, ScreenLockState};
use serde_json::json;

use crate::request::Op;
use crate::test_support::{harness, Harness};

/// Every request that answers with a picture; the zoom reads the window's
/// frame first.
const REQUESTS: [fn(&mut Harness) -> Op; 3] = [
    |_| Op::Capture(CaptureParams { target: "101".to_owned(), caps: None, exclude_window_titles: None }),
    |_| Op::Observe(ObserveParams { target: "101".to_owned(), caps: None, ax: None }),
    |harness| {
        let frame_id = Some(harness.capture("101"));
        let region = CaptureRegion { x: 0.0, y: 0.0, width: 8.0, height: 8.0 };
        Op::CaptureRegion(CaptureRegionParams { target: "101".to_owned(), region, caps: None, frame_id })
    },
];

#[test]
fn a_locked_or_unreadable_screen_is_not_captured() {
    for state in [ScreenLockState::Locked, ScreenLockState::Unknown] {
        for request in REQUESTS {
            // Given
            let mut harness = harness(&json!({}));
            let op = request(&mut harness);
            let captured = Arc::new(AtomicBool::new(false));
            let seen = Arc::clone(&captured);
            harness.faults.on_next(FakeMethod::Capture, move || seen.store(true, Ordering::SeqCst));
            // When
            harness.screen.set_lock(state);
            let reply = harness.process(op);
            // Then
            assert_eq!(reply.map(drop).map_err(|error| error.code), Err(ErrorCode::ScreenLocked), "{state:?}");
            assert!(!captured.load(Ordering::SeqCst), "{state:?}");
        }
    }
}

#[test]
fn a_picture_taken_while_the_screen_locked_is_not_handed_out() {
    for state in [ScreenLockState::Locked, ScreenLockState::Unknown] {
        for request in REQUESTS {
            // Given
            let mut harness = harness(&json!({}));
            harness.screen.set_lock(ScreenLockState::Unlocked);
            let op = request(&mut harness);
            let frame = harness.worker.frames.latest_id("101").map(str::to_owned);
            // When: the lock lands inside the backend's capture.
            let screen = harness.screen.clone();
            harness.faults.on_next(FakeMethod::Capture, move || screen.set_lock(state));
            let reply = harness.process(op);
            // Then: the picture is not kept as a frame either.
            assert_eq!(reply.map(drop).map_err(|error| error.code), Err(ErrorCode::ScreenLocked), "{state:?}");
            let kept = harness.worker.frames.latest_id("101").map(str::to_owned);
            assert!(kept.is_none() || kept == frame, "{state:?}: {kept:?}");
        }
    }
}

#[test]
fn an_observation_the_screen_locked_during_is_refused() {
    // Given
    let mut harness = harness(&json!({}));
    harness.screen.set_lock(ScreenLockState::Unlocked);
    let op = REQUESTS[1](&mut harness);
    // When: the lock lands after the picture, while the elements are read.
    let screen = harness.screen.clone();
    harness.faults.on_next(FakeMethod::AxChildren, move || screen.set_lock(ScreenLockState::Locked));
    let reply = harness.process(op);
    // Then
    assert_eq!(reply.map(drop).map_err(|error| error.code), Err(ErrorCode::ScreenLocked));
}

#[test]
fn an_unlocked_screen_is_captured() {
    for request in REQUESTS {
        let mut harness = harness(&json!({}));
        harness.screen.set_lock(ScreenLockState::Unlocked);
        let op = request(&mut harness);
        harness.process(op).expect("captures");
    }
}
