//! Order-statistic AVL queue supporting O(log n) indexed lookup, rank queries, and keyed removal.

use std::cmp::Ordering;

#[derive(Clone)]
struct Node<T> {
    seq: i64,
    value: T,
    height: u8,
    deadline: i64,
    earliest: i64,
    size: usize,
    left: Option<Box<Node<T>>>,
    right: Option<Box<Node<T>>>,
}

impl<T> Node<T> {
    fn new(seq: i64, value: T, deadline: i64) -> Box<Self> {
        Box::new(Self {
            seq,
            value,
            height: 1,
            deadline,
            earliest: deadline,
            size: 1,
            left: None,
            right: None,
        })
    }

    fn update(&mut self) {
        let left_h = height(&self.left);
        let right_h = height(&self.right);
        self.height = 1 + left_h.max(right_h);
        self.earliest = self
            .left
            .iter()
            .chain(&self.right)
            .fold(self.deadline, |at, child| at.min(child.earliest));
        self.size = 1 + size(&self.left) + size(&self.right);
    }
}

fn height<T>(node: &Option<Box<Node<T>>>) -> u8 {
    node.as_ref().map_or(0, |n| n.height)
}

fn size<T>(node: &Option<Box<Node<T>>>) -> usize {
    node.as_ref().map_or(0, |n| n.size)
}

fn balance_factor<T>(node: &Node<T>) -> i16 {
    i16::from(height(&node.left)) - i16::from(height(&node.right))
}

fn rotate_right<T>(mut root: Box<Node<T>>) -> Box<Node<T>> {
    let mut left = root.left.take().expect("left child for right rotation");
    root.left = left.right.take();
    root.update();
    left.right = Some(root);
    left.update();
    left
}

fn rotate_left<T>(mut root: Box<Node<T>>) -> Box<Node<T>> {
    let mut right = root.right.take().expect("right child for left rotation");
    root.right = right.left.take();
    root.update();
    right.left = Some(root);
    right.update();
    right
}

fn rebalance<T>(mut node: Box<Node<T>>) -> Box<Node<T>> {
    node.update();
    let bf = balance_factor(&node);
    if bf > 1 {
        if node.left.as_ref().is_some_and(|l| balance_factor(l) < 0) {
            node.left = node.left.take().map(rotate_left);
        }
        return rotate_right(node);
    }
    if bf < -1 {
        if node.right.as_ref().is_some_and(|r| balance_factor(r) > 0) {
            node.right = node.right.take().map(rotate_right);
        }
        return rotate_left(node);
    }
    node
}

fn insert_node<T>(node: Option<Box<Node<T>>>, seq: i64, value: T, deadline: i64) -> Box<Node<T>> {
    let Some(mut current) = node else {
        return Node::new(seq, value, deadline);
    };
    match seq.cmp(&current.seq) {
        Ordering::Less => {
            current.left = Some(insert_node(current.left.take(), seq, value, deadline))
        }
        Ordering::Greater => {
            current.right = Some(insert_node(current.right.take(), seq, value, deadline))
        }
        Ordering::Equal => {
            current.value = value;
            current.deadline = deadline;
            current.update();
            return current;
        }
    }
    rebalance(current)
}

fn take_min_node<T>(mut node: Box<Node<T>>) -> (Option<Box<Node<T>>>, Box<Node<T>>) {
    match node.left.take() {
        Some(left) => {
            let (new_left, min) = take_min_node(left);
            node.left = new_left;
            (Some(rebalance(node)), min)
        }
        None => {
            let right = node.right.take();
            node.update();
            (right, node)
        }
    }
}

fn take_max_node<T>(mut node: Box<Node<T>>) -> (Option<Box<Node<T>>>, Box<Node<T>>) {
    match node.right.take() {
        Some(right) => {
            let (new_right, max) = take_max_node(right);
            node.right = new_right;
            (Some(rebalance(node)), max)
        }
        None => {
            let left = node.left.take();
            node.update();
            (left, node)
        }
    }
}

type Link<T> = Option<Box<Node<T>>>;

fn remove_root<T>(node: Node<T>) -> (Link<T>, i64, T) {
    let Node {
        seq,
        value,
        left,
        right,
        ..
    } = node;
    let replacement = match (left, right) {
        (None, right) => right,
        (left, None) => left,
        (Some(left), Some(right)) => {
            let (new_right, mut successor) = take_min_node(right);
            successor.left = Some(left);
            successor.right = new_right;
            Some(rebalance(successor))
        }
    };
    (replacement, seq, value)
}

fn remove_by_seq_node<T>(node: Link<T>, seq: i64) -> (Link<T>, Option<T>) {
    let Some(mut current) = node else {
        return (None, None);
    };
    match seq.cmp(&current.seq) {
        Ordering::Less => {
            let (left, removed) = remove_by_seq_node(current.left.take(), seq);
            current.left = left;
            (Some(rebalance(current)), removed)
        }
        Ordering::Greater => {
            let (right, removed) = remove_by_seq_node(current.right.take(), seq);
            current.right = right;
            (Some(rebalance(current)), removed)
        }
        Ordering::Equal => {
            let (replacement, _, value) = remove_root(*current);
            (replacement, Some(value))
        }
    }
}

fn remove_at_node<T>(node: Link<T>, index: usize) -> (Link<T>, Option<(i64, T)>) {
    let Some(mut current) = node else {
        return (None, None);
    };
    let left_size = size(&current.left);
    match index.cmp(&left_size) {
        Ordering::Less => {
            let (left, removed) = remove_at_node(current.left.take(), index);
            current.left = left;
            (Some(rebalance(current)), removed)
        }
        Ordering::Greater => {
            let (right, removed) = remove_at_node(current.right.take(), index - left_size - 1);
            current.right = right;
            (Some(rebalance(current)), removed)
        }
        Ordering::Equal => {
            let (replacement, seq, value) = remove_root(*current);
            (replacement, Some((seq, value)))
        }
    }
}

const INITIAL_SEQ: i64 = 1i64 << 40;

#[derive(Clone)]
pub(super) struct OrderQueue<T> {
    root: Option<Box<Node<T>>>,
    next_front: i64,
    next_back: i64,
}

impl<T> Default for OrderQueue<T> {
    fn default() -> Self {
        Self {
            root: None,
            next_front: INITIAL_SEQ,
            next_back: INITIAL_SEQ,
        }
    }
}

impl OrderQueue<()> {
    pub(super) fn schedule(&mut self, seq: i64, at: i64) {
        self.root = Some(insert_node(self.root.take(), seq, (), at));
    }

    // Skip whole subtrees before their first deadline. A simultaneous reset never
    // needs to promote every queued request just to fill a single available slot.
    pub(super) fn due_after(&self, after: Option<i64>, now: i64) -> Option<i64> {
        fn find(node: &Node<()>, after: Option<i64>, now: i64) -> Option<i64> {
            if node.earliest > now {
                return None;
            }
            if after.is_none_or(|last| node.seq > last) {
                if let Some(seq) = node.left.as_deref().and_then(|left| find(left, after, now)) {
                    return Some(seq);
                }
                if node.deadline <= now {
                    return Some(node.seq);
                }
            }
            find(node.right.as_deref()?, after, now)
        }
        find(self.root.as_deref()?, after, now)
    }
}

impl<T> OrderQueue<T> {
    pub(super) const INITIAL_SEQ: i64 = INITIAL_SEQ;

    pub(super) fn len(&self) -> usize {
        size(&self.root)
    }

    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.root.is_none()
    }

    pub(super) fn push_back(&mut self, value: T) -> i64 {
        let seq = self.next_back;
        self.next_back += 1;
        self.root = Some(insert_node(self.root.take(), seq, value, i64::MIN));
        seq
    }

    pub(super) fn push_front(&mut self, value: T) -> i64 {
        self.next_front -= 1;
        let seq = self.next_front;
        self.root = Some(insert_node(self.root.take(), seq, value, i64::MIN));
        seq
    }

    pub(super) fn insert_with_seq(&mut self, seq: i64, value: T) {
        self.next_front = self.next_front.min(seq);
        self.next_back = self.next_back.max(seq.saturating_add(1));
        self.root = Some(insert_node(self.root.take(), seq, value, i64::MIN));
    }

    pub(super) fn pop_front(&mut self) -> Option<(i64, T)> {
        let root = self.root.take()?;
        let (new_root, min) = take_min_node(root);
        self.root = new_root;
        Some((min.seq, min.value))
    }

    pub(super) fn pop_back(&mut self) -> Option<(i64, T)> {
        let root = self.root.take()?;
        let (new_root, max) = take_max_node(root);
        self.root = new_root;
        Some((max.seq, max.value))
    }

    #[cfg(test)]
    pub(super) fn front(&self) -> Option<&T> {
        let mut current = self.root.as_deref()?;
        while let Some(left) = current.left.as_deref() {
            current = left;
        }
        Some(&current.value)
    }

    #[cfg(test)]
    pub(super) fn front_seq(&self) -> Option<i64> {
        let mut current = self.root.as_deref()?;
        while let Some(left) = current.left.as_deref() {
            current = left;
        }
        Some(current.seq)
    }

    #[cfg(test)]
    pub(super) fn back(&self) -> Option<&T> {
        let mut current = self.root.as_deref()?;
        while let Some(right) = current.right.as_deref() {
            current = right;
        }
        Some(&current.value)
    }

    pub(super) fn back_seq(&self) -> Option<i64> {
        let mut current = self.root.as_deref()?;
        while let Some(right) = current.right.as_deref() {
            current = right;
        }
        Some(current.seq)
    }

    #[cfg(test)]
    pub(super) fn get_at(&self, mut index: usize) -> Option<&T> {
        if index >= self.len() {
            return None;
        }
        let mut current = self.root.as_deref()?;
        loop {
            let left_size = size(&current.left);
            match index.cmp(&left_size) {
                Ordering::Less => current = current.left.as_deref()?,
                Ordering::Equal => return Some(&current.value),
                Ordering::Greater => {
                    index -= left_size + 1;
                    current = current.right.as_deref()?;
                }
            }
        }
    }

    pub(super) fn seq_at(&self, mut index: usize) -> Option<i64> {
        if index >= self.len() {
            return None;
        }
        let mut current = self.root.as_deref()?;
        loop {
            let left_size = size(&current.left);
            match index.cmp(&left_size) {
                Ordering::Less => current = current.left.as_deref()?,
                Ordering::Equal => return Some(current.seq),
                Ordering::Greater => {
                    index -= left_size + 1;
                    current = current.right.as_deref()?;
                }
            }
        }
    }

    pub(super) fn rank_of_seq(&self, seq: i64) -> Option<usize> {
        let mut rank = 0;
        let mut current = self.root.as_deref();
        while let Some(node) = current {
            match seq.cmp(&node.seq) {
                Ordering::Less => current = node.left.as_deref(),
                Ordering::Equal => return Some(rank + size(&node.left)),
                Ordering::Greater => {
                    rank += size(&node.left) + 1;
                    current = node.right.as_deref();
                }
            }
        }
        None
    }

    pub(super) fn remove_by_seq(&mut self, seq: i64) -> Option<T> {
        let (new_root, removed) = remove_by_seq_node(self.root.take(), seq);
        self.root = new_root;
        removed
    }

    pub(super) fn remove_at(&mut self, index: usize) -> Option<(i64, T)> {
        if index >= self.len() {
            return None;
        }
        let (new_root, removed) = remove_at_node(self.root.take(), index);
        self.root = new_root;
        removed
    }

    #[cfg(test)]
    pub(super) fn iter(&self) -> OrderQueueIter<'_, T> {
        let mut iter = OrderQueueIter { stack: Vec::new() };
        iter.push_left(self.root.as_deref());
        iter
    }

    pub(super) fn iter_with_seq(&self) -> OrderQueueSeqIter<'_, T> {
        let mut iter = OrderQueueSeqIter { stack: Vec::new() };
        iter.push_left(self.root.as_deref());
        iter
    }
}

#[cfg(test)]
pub(super) struct OrderQueueIter<'a, T> {
    stack: Vec<&'a Node<T>>,
}

#[cfg(test)]
impl<'a, T> OrderQueueIter<'a, T> {
    fn push_left(&mut self, mut node: Option<&'a Node<T>>) {
        while let Some(current) = node {
            self.stack.push(current);
            node = current.left.as_deref();
        }
    }
}

#[cfg(test)]
impl<'a, T> Iterator for OrderQueueIter<'a, T> {
    type Item = &'a T;

    fn next(&mut self) -> Option<Self::Item> {
        let node = self.stack.pop()?;
        self.push_left(node.right.as_deref());
        Some(&node.value)
    }
}

pub(super) struct OrderQueueSeqIter<'a, T> {
    stack: Vec<&'a Node<T>>,
}

impl<'a, T> OrderQueueSeqIter<'a, T> {
    fn push_left(&mut self, mut node: Option<&'a Node<T>>) {
        while let Some(current) = node {
            self.stack.push(current);
            node = current.left.as_deref();
        }
    }
}

impl<'a, T> Iterator for OrderQueueSeqIter<'a, T> {
    type Item = (i64, &'a T);

    fn next(&mut self) -> Option<Self::Item> {
        let node = self.stack.pop()?;
        self.push_left(node.right.as_deref());
        Some((node.seq, &node.value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn order_queue_preserves_order_rank_and_indexed_removal() {
        let mut queue = OrderQueue::<i32>::default();
        let seqs: Vec<i64> = (0..64i32).map(|v| queue.push_back(v)).collect();
        let front_seq = queue.push_front(-1);
        assert_eq!(queue.len(), 65);
        assert_eq!(queue.front(), Some(&-1));
        assert_eq!(queue.back(), Some(&63));
        assert_eq!(queue.rank_of_seq(front_seq), Some(0));
        assert_eq!(queue.rank_of_seq(seqs[10]), Some(11));
        assert_eq!(queue.get_at(11), Some(&10));

        // Remove every even value by sequence ID without rebuilding.
        for i in (0..64usize).step_by(2) {
            assert_eq!(queue.remove_by_seq(seqs[i]), Some(i as i32));
        }
        assert_eq!(queue.len(), 33);
        let values: Vec<i32> = queue.iter().copied().collect();
        let mut expected = vec![-1i32];
        expected.extend((1..64i32).step_by(2));
        assert_eq!(values, expected);
        for (idx, expected_val) in expected.iter().enumerate() {
            assert_eq!(queue.get_at(idx), Some(expected_val));
        }
        assert_eq!(queue.rank_of_seq(seqs[11]), Some(6));
        assert_eq!(queue.remove_at(6), Some((seqs[11], 11)));
        assert_eq!(queue.rank_of_seq(seqs[11]), None);
        assert_eq!(queue.pop_front(), Some((front_seq, -1)));
        assert_eq!(queue.back(), Some(&63));
    }
}
