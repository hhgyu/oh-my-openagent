use std::time::{Duration, Instant};

/// How long a reorder gets to show in the window order once it is asked for.
const ORDER_TIMEOUT: Duration = Duration::from_millis(100);

/// Who holds the front after a takeover, as far as giving it back goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Front {
    /// The window to give it back to already has it.
    Previous,
    /// The raised target, or a window it owns, still has it.
    Target,
    /// The user moved on to another window.
    Other,
}

pub(super) const fn front(
    previous: usize,
    target: usize,
    current: usize,
    current_owner: usize,
) -> Front {
    if current == previous {
        Front::Previous
    } else if current == target || current_owner == target {
        Front::Target
    } else {
        Front::Other
    }
}

/// An activation raised `target`, and giving the front back leaves it right
/// behind. The window to put it under again: the lowest of those that were above
/// it in `before` and now follow it directly. Orders are topmost first. The
/// first window that was below it before ends the search, so what the user moved
/// meanwhile stays there.
pub(super) fn passed<T: Copy + PartialEq>(before: &[T], now: &[T], target: T) -> Option<T> {
    let rank = |window: T| before.iter().position(|&other| other == window);
    let was = rank(target)?;
    now.iter()
        .skip_while(|&&other| other != target)
        .skip(1)
        .filter_map(|&other| rank(other).map(|rank| (other, rank)))
        .take_while(|&(_, rank)| rank < was)
        .last()
        .map(|(other, _)| other)
}

/// The window order of a desktop, as far as putting a raised window back needs it.
pub(super) trait Stack {
    type Window: Copy + PartialEq;
    /// The visible top-level windows, topmost first.
    fn windows(&mut self) -> Vec<Self::Window>;
    /// Asks for `window` to stand right below `above`.
    fn put_behind(&mut self, window: Self::Window, above: Self::Window);
    fn now(&mut self) -> Instant;
    /// Waits a moment for a reorder to show.
    fn pause(&mut self);
}

/// What an activation disturbed: the window it raised and the order before.
#[derive(Debug, Clone)]
pub(super) struct Takeover<T> {
    pub(super) target: T,
    /// Topmost first.
    pub(super) before: Vec<T>,
}

impl<T: Copy + PartialEq> Takeover<T> {
    /// Returns the target under the windows it was raised over and reads the
    /// order back until it is there, so that the next delivery does not take
    /// the raised order for the one to keep.
    pub(super) fn put_back(&self, stack: &mut impl Stack<Window = T>) {
        if let Some(above) = passed(&self.before, &stack.windows(), self.target) {
            stack.put_behind(self.target, above);
            let deadline = stack.now() + ORDER_TIMEOUT;
            while passed(&self.before, &stack.windows(), self.target).is_some()
                && stack.now() < deadline
            {
                stack.pause();
            }
        }
    }
}

/// Gives the front back with `raise` unless it is already there, then puts the
/// window the takeover raised where it stood. A front the user moved on to is
/// left alone, and so is the order.
pub(super) fn give_front_back<S: Stack, E>(
    takeover: Option<&Takeover<S::Window>>,
    front: Front,
    stack: &mut S,
    raise: impl FnOnce() -> Result<(), E>,
) -> Result<(), E> {
    match front {
        Front::Previous => {}
        Front::Target => raise()?,
        Front::Other => return Ok(()),
    }
    if let Some(takeover) = takeover {
        takeover.put_back(stack);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::rc::Rc;
    use std::time::{Duration, Instant};

    use super::{front, give_front_back, passed, Front, Stack, Takeover, ORDER_TIMEOUT};

    /// A desktop whose reorder shows only after `delay` reads of the order.
    struct Desk {
        order: Vec<usize>,
        asked: Option<(usize, usize)>,
        delay: usize,
        start: Instant,
        /// Virtual time since `start`, shared so that a `raise` can spend some.
        elapsed: Rc<Cell<Duration>>,
    }

    impl Desk {
        fn new(order: &[usize], delay: usize) -> Self {
            Self {
                order: order.to_vec(),
                asked: None,
                delay,
                start: Instant::now(),
                elapsed: Rc::default(),
            }
        }
    }

    impl Stack for Desk {
        type Window = usize;

        fn windows(&mut self) -> Vec<usize> {
            if let Some((window, above)) = self.asked {
                if self.delay == 0 {
                    self.order.retain(|&other| other != window);
                    let at = self.order.iter().position(|&other| other == above);
                    self.order.insert(at.map_or(0, |at| at + 1), window);
                    self.asked = None;
                } else {
                    self.delay -= 1;
                }
            }
            self.order.clone()
        }

        fn put_behind(&mut self, window: usize, above: usize) {
            self.asked = Some((window, above));
        }

        fn now(&mut self) -> Instant {
            self.start + self.elapsed.get()
        }

        fn pause(&mut self) {
            self.elapsed
                .set(self.elapsed.get() + Duration::from_millis(5));
        }
    }

    fn takeover() -> Takeover<usize> {
        Takeover {
            target: 20,
            before: vec![10, 30, 20, 40],
        }
    }

    #[test]
    fn reads_the_order_back_until_the_reorder_shows() {
        let mut desk = Desk::new(&[10, 20, 30, 40], 3);

        takeover().put_back(&mut desk);

        assert_eq!(desk.order, [10, 30, 20, 40]);
    }

    #[test]
    fn stops_reading_back_when_the_window_never_moves() {
        let mut desk = Desk::new(&[10, 20, 30, 40], usize::MAX);

        takeover().put_back(&mut desk);

        assert_eq!(desk.elapsed.get(), ORDER_TIMEOUT);
    }

    #[test]
    fn lowers_the_raised_window_when_the_front_is_given_back_later() {
        let mut desk = Desk::new(&[10, 20, 30, 40], 0);

        let raised = give_front_back(Some(&takeover()), Front::Target, &mut desk, || {
            Ok::<(), ()>(())
        });

        assert_eq!(raised, Ok(()));
        assert_eq!(desk.windows(), [10, 30, 20, 40]);
    }

    #[test]
    fn gives_the_reorder_its_full_time_after_a_slow_focus_return() {
        let mut desk = Desk::new(&[10, 20, 30, 40], 3);
        let elapsed = Rc::clone(&desk.elapsed);

        let raised = give_front_back(Some(&takeover()), Front::Target, &mut desk, || {
            elapsed.set(elapsed.get() + Duration::from_secs(1));
            Ok::<(), ()>(())
        });

        assert_eq!(raised, Ok(()));
        assert_eq!(desk.order, [10, 30, 20, 40]);
    }

    #[test]
    fn finishes_the_reorder_when_the_original_window_is_already_in_front() {
        let mut desk = Desk::new(&[10, 20, 30, 40], 3);

        let raised = give_front_back(Some(&takeover()), Front::Previous, &mut desk, || Err(()));

        assert_eq!(raised, Ok(()));
        assert_eq!(desk.order, [10, 30, 20, 40]);
    }

    #[test]
    fn leaves_the_front_and_the_order_once_the_user_moved_on() {
        let mut desk = Desk::new(&[10, 20, 30, 40], 0);

        let raised = give_front_back(Some(&takeover()), Front::Other, &mut desk, || Err(()));

        assert_eq!(raised, Ok(()));
        assert_eq!(desk.windows(), [10, 20, 30, 40]);
    }

    #[test]
    fn leaves_the_order_when_the_front_cannot_be_given_back() {
        let mut desk = Desk::new(&[10, 20, 30, 40], 0);

        let raised = give_front_back(Some(&takeover()), Front::Target, &mut desk, || Err(()));

        assert_eq!(raised, Err(()));
        assert_eq!(desk.windows(), [10, 20, 30, 40]);
    }

    #[test]
    fn puts_the_target_back_under_the_lowest_window_it_was_raised_over() {
        assert_eq!(passed(&[10, 30, 20, 40], &[10, 20, 30, 40], 20), Some(30));
        assert_eq!(passed(&[10, 30, 40, 20], &[10, 20, 30, 40], 20), Some(40));
        assert_eq!(passed(&[10, 30, 20], &[10, 20, 99, 30], 20), Some(30));
    }

    #[test]
    fn leaves_the_target_when_it_stands_where_it_did_or_the_user_moved_windows() {
        assert_eq!(passed(&[10, 20, 30], &[10, 20, 30], 20), None);
        assert_eq!(passed(&[10, 30, 20, 40], &[10, 20, 40, 30], 20), None);
        assert_eq!(passed(&[10, 30], &[10, 20, 30], 20), None);
    }

    #[test]
    fn takes_an_unrelated_front_window_as_the_user_having_moved_on() {
        assert_eq!(front(10, 20, 30, 30), Front::Other);
    }

    #[test]
    fn takes_the_target_or_its_owned_modal_in_front_as_still_to_give_back() {
        assert_eq!(front(10, 20, 20, 20), Front::Target);
        assert_eq!(front(10, 20, 21, 20), Front::Target);
    }

    #[test]
    fn tells_the_original_window_in_front_from_the_user_moving_on() {
        assert_eq!(front(10, 20, 10, 10), Front::Previous);
    }
}
