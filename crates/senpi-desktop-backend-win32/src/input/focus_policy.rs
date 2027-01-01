pub(super) const fn restore_target(
    previous: usize,
    target: usize,
    current: usize,
    current_owner: usize,
) -> Option<usize> {
    if current == previous {
        None
    } else if current == target || current_owner == target {
        Some(previous)
    } else {
        None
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
    /// Waits a moment for a reorder; `false` once its time is up.
    fn wait(&mut self) -> bool;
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
            while passed(&self.before, &stack.windows(), self.target).is_some() && stack.wait() {}
        }
    }
}

/// Gives the front back with `raise`, then puts the window the takeover raised
/// where it stood.
pub(super) fn give_front_back<S: Stack, E>(
    takeover: Option<&Takeover<S::Window>>,
    stack: &mut S,
    raise: impl FnOnce() -> Result<(), E>,
) -> Result<(), E> {
    raise()?;
    if let Some(takeover) = takeover {
        takeover.put_back(stack);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{give_front_back, passed, restore_target, Stack, Takeover};

    /// A desktop whose reorder shows only after `delay` reads of the order.
    struct Desk {
        order: Vec<usize>,
        asked: Option<(usize, usize)>,
        delay: usize,
        waits_left: usize,
    }

    impl Desk {
        fn new(order: &[usize], delay: usize) -> Self {
            Self {
                order: order.to_vec(),
                asked: None,
                delay,
                waits_left: 20,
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

        fn wait(&mut self) -> bool {
            self.waits_left = self.waits_left.saturating_sub(1);
            self.waits_left > 0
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

        assert_eq!(desk.waits_left, 0);
    }

    #[test]
    fn lowers_the_raised_window_when_the_front_is_given_back_later() {
        let mut desk = Desk::new(&[10, 20, 30, 40], 0);

        let raised = give_front_back(Some(&takeover()), &mut desk, || Ok::<(), ()>(()));

        assert_eq!(raised, Ok(()));
        assert_eq!(desk.windows(), [10, 30, 20, 40]);
    }

    #[test]
    fn leaves_the_order_when_the_front_cannot_be_given_back() {
        let mut desk = Desk::new(&[10, 20, 30, 40], 0);

        let raised = give_front_back(Some(&takeover()), &mut desk, || Err(()));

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
    fn preserves_a_new_unrelated_foreground_window() {
        assert_eq!(restore_target(10, 20, 30, 30), None);
    }

    #[test]
    fn restores_after_the_target_or_its_owned_modal_remains_frontmost() {
        assert_eq!(restore_target(10, 20, 20, 20), Some(10));
        assert_eq!(restore_target(10, 20, 21, 20), Some(10));
    }
}
