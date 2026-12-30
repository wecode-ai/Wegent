// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! CPython string and tuple set iteration order.
//!
//! BrzHashSet owns hashing and slot iteration. Only heterogeneous tuples
//! longer than pairs need an application-side tuple hash.

use brz_collections::{BrzHashSet, CPythonHash};

const XXPRIME_1: u64 = 11_400_714_785_074_694_791;
/// CPython's `_PyHASH_XXPRIME_2`.
const XXPRIME_2: u64 = 14_029_467_366_897_019_727;
/// CPython's `_PyHASH_XXPRIME_5`.
const XXPRIME_5: u64 = 2_870_177_450_012_600_261;

/// Components of a heterogeneous Python tuple. Python bools hash as 0 or 1.
pub enum TupleField<'a> {
    Str(&'a str),
    Int(i64),
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct HashedKey<T> {
    value: T,
    hash: i64,
}

impl<T: Clone + std::hash::Hash> brz_collections::CPythonHash for HashedKey<T> {
    fn cpython_hash(&self) -> i64 {
        self.hash
    }
}

/// Slot order for a folded three-string Python set literal. At this size
/// each construction fits in the initial eight slots. Larger literals can
/// resize during SET_UPDATE and need different handling.
pub fn three_string_literal_order(values: [&str; 3]) -> Vec<&str> {
    let initial: BrzHashSet<_> = values.into_iter().collect();
    let folded: BrzHashSet<_> = initial.into_iter().collect();
    let literal: BrzHashSet<_> = folded.into_iter().collect();
    literal.into_iter().collect()
}

/// Iterate a Python tuple comprehension in its set's slot order. The caller
/// keeps the typed Rust tuple and supplies its fields in Python hash order.
pub fn tuple_set_order<T: Clone + Eq + std::hash::Hash, const N: usize>(
    values: impl IntoIterator<Item = T>,
    fields: impl Fn(&T) -> [TupleField<'_>; N],
) -> Vec<T> {
    let mut set = BrzHashSet::new();
    for value in values {
        let hash = tuple_hash(fields(&value).map(|field| match field {
            TupleField::Str(s) => s.cpython_hash(),
            TupleField::Int(n) => n.cpython_hash(),
        }));
        set.insert(HashedKey { value, hash });
    }
    set.into_iter().map(|item| item.value).collect()
}

/// A faithful CPython `set[str]` order emulator.
#[derive(Default)]
pub struct PyStrSetOrder {
    table: BrzHashSet<String>,
}

impl PyStrSetOrder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Build a set by inserting every value in the given order, mirroring a
    /// source set-comprehension over that sequence.
    pub fn from_values<I, S>(values: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut set = Self::new();
        for value in values {
            set.add(value);
        }
        set
    }

    /// `set.add(value)`.
    pub fn add(&mut self, value: impl Into<String>) {
        self.table.insert(value.into());
    }

    /// `list(the_set)` — the slot-ascending iteration order.
    pub fn order(self) -> Vec<String> {
        self.table.into_iter().collect()
    }
}

/// A CPython `set[tuple[str, str]]` order emulator.
///
/// The Source builds `pairs = set()` of `(task_id, message_id)` tuples and
/// then iterates it to build the two `str` sets whose orders the SQL renders.
#[derive(Default)]
pub struct PyStrPairSetOrder {
    table: BrzHashSet<(String, String)>,
}

impl PyStrPairSetOrder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_values<I, A, B>(values: I) -> Self
    where
        I: IntoIterator<Item = (A, B)>,
        A: Into<String>,
        B: Into<String>,
    {
        let mut set = Self::new();
        for (first, second) in values {
            set.add(first, second);
        }
        set
    }

    /// `set.add((first, second))`.
    pub fn add(&mut self, first: impl Into<String>, second: impl Into<String>) {
        self.table.insert((first.into(), second.into()));
    }

    /// `list(the_set)` — the slot-ascending iteration order.
    pub fn order(self) -> Vec<(String, String)> {
        self.table.into_iter().collect()
    }
}

fn tuple_hash<const N: usize>(hashes: [i64; N]) -> i64 {
    let mut acc = XXPRIME_5;
    for hash in hashes {
        acc = acc.wrapping_add((hash as u64).wrapping_mul(XXPRIME_2));
        acc = acc.rotate_left(31);
        acc = acc.wrapping_mul(XXPRIME_1);
    }
    acc = acc.wrapping_add(N as u64 ^ (XXPRIME_5 ^ 3_527_539));
    if acc == u64::MAX {
        return 1_546_275_796;
    }
    acc as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folded_literal_matches_python_across_hash_collisions() {
        let [p, w, c] = ["published", "withdrawn", "closed"];
        assert_eq!(three_string_literal_order([p, w, c]), [c, w, p]);
    }

    #[test]
    fn string_hashes_match_cpython_312_under_seed_one() {
        // CPython 3.12.11, `PYTHONHASHSEED=1`: short (< 8 byte) and
        // multi-block strings exercise both SipHash tails.
        assert_eq!("abc".cpython_hash(), -4_667_308_735_975_688_587);
        assert_eq!("abcdefgh".cpython_hash(), -202_642_195_356_325_900);
        assert_eq!("abcdefghi".cpython_hash(), 7_871_229_953_815_684_364);
        assert_eq!("WEWORK116DFF-30".cpython_hash(), 881_637_511_749_475_969);
        assert_eq!(
            "7186182149807537445".cpython_hash(),
            124_834_136_393_428_360
        );
    }

    #[test]
    fn unicode_hashes_use_the_widest_code_point() {
        assert_eq!("".cpython_hash(), 0);
        assert_eq!("æ".cpython_hash(), -8174359103255410921);
        assert_eq!("a中b".cpython_hash(), 6024067587689129033);
        assert_eq!("foo😀".cpython_hash(), -7163021104381838000);
    }

    #[test]
    fn tuple_hashes_match_cpython_312_under_seed_one() {
        // CPython 3.12.11, `PYTHONHASHSEED=1`.
        assert_eq!(("a", "b").cpython_hash(), -575_594_374_366_640_032);
        assert_eq!(
            ("WEWORK116DFF-59", "a026651d-722b-4125-8cd4-b9ab9139448e").cpython_hash(),
            7_006_635_195_764_015_247
        );
    }

    #[test]
    fn three_agent_ids_iterate_in_the_recorded_order() {
        // Recording 20261204032859, admission 79658: the Source renders
        // `loop_items.id IN ('7186...', '4758...', '1958...')`.
        let ordered = PyStrSetOrder::from_values([
            "7186182149807537445",
            "4758071190315184120",
            "1958673411797241651",
        ])
        .order();
        assert_eq!(
            ordered,
            [
                "7186182149807537445",
                "4758071190315184120",
                "1958673411797241651"
            ]
        );
    }

    #[test]
    fn duplicate_insertions_keep_the_first_slot() {
        let ordered = PyStrSetOrder::from_values(["b", "a", "b", "c", "a"]).order();
        assert_eq!(ordered.len(), 3);
        let expected = PyStrSetOrder::from_values(["a", "b", "c"]).order();
        assert_eq!(ordered, expected);
    }

    #[test]
    fn pair_set_iterates_tuples_in_slot_order() {
        // CPython 3.12.11, `PYTHONHASHSEED=1`: `list({('a','b'),('c','d')})`.
        let ordered = PyStrPairSetOrder::from_values([("a", "b"), ("c", "d")]).order();
        assert_eq!(
            ordered,
            [
                ("a".to_string(), "b".to_string()),
                ("c".to_string(), "d".to_string())
            ]
        );
    }
}
