//! The screen locks after the gate admitted a request: no further input goes
//! out behind the lock screen, and a lock that cannot be read counts as one.

use std::cell::Cell;

use senpi_desktop_backend_fake::{FakeMethod, SinkOp};
use senpi_desktop_core::error::ErrorCode;
use senpi_desktop_core::protocol_params::{AxQueryParams, AxTypeTextParams, HoldKeysParams, KeyChordParams, TypeTextParams};
use senpi_desktop_core::types::{AxQuery, ScreenLockState};
use serde_json::json;

use crate::request::{Op, Response};
use crate::test_support::{click_window, harness, op_names, Harness};

const TEXT: &str = "abcdefghijklmnopqrstuvwxyz";

/// Builds a request, reading the ref or frame it needs first.
type Request = fn(&mut Harness) -> Op;

fn type_text() -> Op {
    Op::TypeText(TypeTextParams { target: "101".to_owned(), text: TEXT.to_owned(), opts: None })
}

/// Typing into the Save button, which takes keys instead of an insertion.
fn ax_type_text(harness: &mut Harness) -> Op {
    let query = AxQuery { role: Some("button".to_owned()), ..AxQuery::default() };
    let button = match harness.process(Op::AxQuery(AxQueryParams { target: "101".to_owned(), query })) {
        Ok(Response::Nodes(nodes)) => nodes.into_iter().next().expect("a button").ref_,
        other => panic!("ax.query failed: {other:?}"),
    };
    Op::AxTypeText(AxTypeTextParams { ref_: button, text: TEXT.to_owned(), opts: None })
}

fn key_chord(_: &mut Harness) -> Op {
    Op::KeyChord(KeyChordParams { force: false, target: "101".to_owned(), keys: vec!["enter".to_owned()], opts: None })
}

fn hold_keys(_: &mut Harness) -> Op {
    Op::HoldKeys(HoldKeysParams { target: "101".to_owned(), keys: vec!["a".to_owned()], duration: 0.0, opts: None })
}

fn click(harness: &mut Harness) -> Op {
    let frame = harness.capture("101");
    click_window(&frame, None)
}

#[test]
fn typing_stops_where_the_screen_locks() {
    // Window text goes out eight characters per check, element text one.
    let requests: [(Request, u32); 2] = [(|_| type_text(), 16), (ax_type_text, 1)];
    for state in [ScreenLockState::Locked, ScreenLockState::Unknown] {
        for (request, sent) in requests {
            // Given
            let mut harness = harness(&json!({}));
            let op = request(&mut harness);
            harness.screen.set_lock(ScreenLockState::Unlocked);
            // When: the lock lands at the second check after typing began.
            let (sink, screen, checks) = (harness.sink.clone(), harness.screen.clone(), Cell::new(0));
            let reply = harness.worker.process(op, &|| {
                if sink.ops().iter().any(|op| matches!(op, SinkOp::TypeText { .. } | SinkOp::AxFocus { .. })) {
                    checks.set(checks.get() + 1);
                }
                if checks.get() == 2 {
                    screen.set_lock(state);
                }
                false
            });
            // Then: the rest is not sent, and what was held is released.
            assert_eq!(reply.map_err(|error| error.code), Err(ErrorCode::ScreenLocked), "{state:?}");
            assert_eq!(harness.audits()[0].text_delivered, Some(sent), "{state:?}");
            assert_eq!(op_names(&harness).iter().filter(|&&name| name == "release").count(), 1);
        }
    }
}

#[test]
fn a_request_that_was_waiting_when_the_screen_locked_sends_nothing() {
    let requests: [Request; 4] = [click, key_chord, hold_keys, ax_type_text];
    for request in requests {
        // Given
        let mut harness = harness(&json!({}));
        let op = request(&mut harness);
        harness.screen.set_lock(ScreenLockState::Unlocked);
        // When: the lock lands by the last check before dispatch. The gate's own
        // read still says unlocked.
        let (screen, checks) = (harness.screen.clone(), Cell::new(0));
        let reply = harness.worker.process(op, &|| {
            checks.set(checks.get() + 1);
            if checks.get() == 2 {
                screen.set_lock(ScreenLockState::Locked);
            }
            false
        });
        // Then
        assert_eq!(reply.map_err(|error| error.code), Err(ErrorCode::ScreenLocked));
        assert!(
            harness.sink.ops().iter().all(|op| matches!(
                op,
                SinkOp::QueryFrontWindow | SinkOp::ReleaseAll | SinkOp::RestoreKeyFocus(_)
            )),
            "{:?}",
            harness.sink.ops()
        );
    }
}

#[test]
fn a_lock_that_cannot_be_read_refuses_input_and_says_why() {
    // Given
    let mut harness = harness(&json!({}));
    harness.faults.fail_next(FakeMethod::ScreenLocked, ErrorCode::Internal);
    // When
    let error = harness.process(type_text()).expect_err("refused");
    // Then: the probe's own error reaches the caller.
    assert_eq!(error.code, ErrorCode::ScreenLocked);
    assert!(error.message.contains("ScreenLocked"), "{error}");
    assert!(!op_names(&harness).contains(&"type"));
}
