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

#[cfg(test)]
mod tests {
    use super::{passed, restore_target};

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
