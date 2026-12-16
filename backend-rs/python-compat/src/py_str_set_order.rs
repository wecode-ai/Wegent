// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! CPython `set[str]` and `set[tuple[str, str]]` iteration-order emulation.
//!
//! The Source renders several `IN (...)` lists straight from a Python
//! collection, so the collection's iteration order is observable in the
//! recorded SQL. Integer hashing is the identity (see
//! [`crate::py_set_order::SetOrder`]), but string hashing is SipHash-1-3 keyed
//! by the interpreter's per-process `PYTHONHASHSEED` secret, so the order
//! is one random draw per Source process. The key is derived from the seed
//! exactly like CPython's `lcg_urandom` (`Python/bootstrap_hash.c`); the
//! recording's `source_python_hash_seed` is the default and the standard
//! `PYTHONHASHSEED` environment variable overrides it.
//!
//! The table layout, probe, and resize rules follow CPython 3.12
//! (`Objects/setobject.c`); `hash(str)` includes the message length in the
//! final SipHash block, and `hash(tuple)` uses CPython's xxHash-style
//! combination of the element hashes.

/// `LINEAR_PROBES` from CPython's `Objects/setobject.c`.
const LINEAR_PROBES: usize = 9;

/// `PySet_MINSIZE` from CPython's `Objects/setobject.c`.
const MIN_SIZE: usize = 8;

/// `PERTURB_SHIFT` from CPython's `Objects/setobject.c`.
const PERTURB_SHIFT: u32 = 5;

/// The recording's `source_python_hash_seed` (recording 20261204032859). The
/// Source process's draw is fixed while it runs; a recording captured under a
/// different seed needs the `PYTHONHASHSEED` override.
const DEFAULT_SEED: u32 = 1;

/// CPython's `_PyHASH_XXPRIME_1`.
const XXPRIME_1: u64 = 11_400_714_785_074_694_791;
/// CPython's `_PyHASH_XXPRIME_2`.
const XXPRIME_2: u64 = 14_029_467_366_897_019_727;
/// CPython's `_PyHASH_XXPRIME_5`.
const XXPRIME_5: u64 = 2_870_177_450_012_600_261;

/// The SipHash key paired with the Source interpreter.
#[derive(Clone, Copy)]
struct PyHashKey {
    k0: u64,
    k1: u64,
}

impl PyHashKey {
    fn from_environment() -> Self {
        let seed = std::env::var("PYTHONHASHSEED")
            .ok()
            .and_then(|value| value.parse::<u32>().ok())
            .unwrap_or(DEFAULT_SEED);
        Self::from_seed(seed)
    }

    fn from_seed(seed: u32) -> Self {
        let (k0, k1) = cpython_hash_key(seed);
        Self { k0, k1 }
    }

    fn str_hash(self, value: &str) -> i64 {
        siphash13(self.k0, self.k1, value.as_bytes())
    }

    /// `hash((key, value))` for a two-element tuple of strings.
    fn str_pair_hash(self, first: &str, second: &str) -> i64 {
        tuple_hash(self.str_hash(first), self.str_hash(second))
    }
}

/// The columns every table layout shares: slot array, occupied count, and
/// fill count (equal to `used` because entries are never deleted).
struct SlotTable<T> {
    table: Vec<Option<(T, i64)>>,
    used: usize,
    fill: usize,
}

impl<T: PartialEq> Default for SlotTable<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T: PartialEq> SlotTable<T> {
    fn new() -> Self {
        Self {
            table: (0..MIN_SIZE).map(|_| None).collect(),
            used: 0,
            fill: 0,
        }
    }

    /// The slot `value` occupies, or `None` when it is already present.
    /// `set_add_entry`: after the initial slot, CPython walks a
    /// `LINEAR_PROBES`-long run but only while that run fits inside the table
    /// (`i + LINEAR_PROBES <= mask`); otherwise it jumps with
    /// `perturb >>= PERTURB_SHIFT`.
    fn slot(table: &[Option<(T, i64)>], value: &T, hash: i64) -> Option<usize> {
        let mask = table.len() - 1;
        let mut index = (hash as usize) & mask;
        let mut perturb = hash as u64;
        loop {
            match &table[index] {
                None => return Some(index),
                Some((existing, _)) if existing == value => return None,
                Some(_) => {}
            }
            if index + LINEAR_PROBES <= mask {
                for offset in 1..=LINEAR_PROBES {
                    match &table[index + offset] {
                        None => return Some(index + offset),
                        Some((existing, _)) if existing == value => return None,
                        Some(_) => {}
                    }
                }
            }
            perturb >>= PERTURB_SHIFT;
            index = index
                .wrapping_mul(5)
                .wrapping_add(perturb as usize)
                .wrapping_add(1)
                & mask;
        }
    }

    /// `set.add(value)`; a duplicate keeps its first slot.
    fn insert(&mut self, value: T, hash: i64) {
        let Some(index) = Self::slot(&self.table, &value, hash) else {
            return;
        };
        self.table[index] = Some((value, hash));
        self.used += 1;
        self.fill += 1;
        let mask = self.table.len() - 1;
        if self.fill * 5 < mask * 3 {
            return;
        }
        // `set_table_resize(so, used > 50000 ? used*2 : used*4)`.
        let min_size = if self.used > 50_000 {
            self.used * 2
        } else {
            self.used * 4
        };
        let mut new_size = MIN_SIZE;
        while new_size <= min_size {
            new_size <<= 1;
        }
        let old: Vec<(T, i64)> = std::mem::take(&mut self.table)
            .into_iter()
            .flatten()
            .collect();
        self.table = (0..new_size).map(|_| None).collect();
        self.fill = self.used;
        for (value, hash) in old {
            if let Some(index) = Self::slot(&self.table, &value, hash) {
                self.table[index] = Some((value, hash));
            }
        }
    }

    /// `list(the_set)` — the slot-ascending iteration order.
    fn into_order(self) -> Vec<T> {
        self.table
            .into_iter()
            .flatten()
            .map(|(value, _)| value)
            .collect()
    }
}

/// A faithful CPython `set[str]` order emulator.
#[derive(Default)]
pub struct PyStrSetOrder {
    key: Option<PyHashKey>,
    table: SlotTable<String>,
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
        let key = *self.key.get_or_insert_with(PyHashKey::from_environment);
        let value = value.into();
        let hash = key.str_hash(&value);
        self.table.insert(value, hash);
    }

    /// `list(the_set)` — the slot-ascending iteration order.
    pub fn order(self) -> Vec<String> {
        self.table.into_order()
    }
}

/// A CPython `set[tuple[str, str]]` order emulator.
///
/// The Source builds `pairs = set()` of `(task_id, message_id)` tuples and
/// then iterates it to build the two `str` sets whose orders the SQL renders.
#[derive(Default)]
pub struct PyStrPairSetOrder {
    key: Option<PyHashKey>,
    table: SlotTable<(String, String)>,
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
        let key = *self.key.get_or_insert_with(PyHashKey::from_environment);
        let first = first.into();
        let second = second.into();
        let hash = key.str_pair_hash(&first, &second);
        self.table.insert((first, second), hash);
    }

    /// `list(the_set)` — the slot-ascending iteration order.
    pub fn order(self) -> Vec<(String, String)> {
        self.table.into_order()
    }
}

/// CPython's `lcg_urandom` hash-secret derivation for an integer
/// `PYTHONHASHSEED` (`Python/bootstrap_hash.c`): 24 bytes of
/// `x = x*214013 + 2531011` (mod 2^32), taking bits 23..16 of each step;
/// the SipHash key is the first 16 bytes as two little-endian `u64`s.
fn cpython_hash_key(seed: u32) -> (u64, u64) {
    let mut x = u64::from(seed);
    let mut bytes = [0_u8; 24];
    for byte in &mut bytes {
        x = x.wrapping_mul(214_013).wrapping_add(2_531_011) & 0xFFFF_FFFF;
        *byte = ((x >> 16) & 0xFF) as u8;
    }
    (
        u64::from_le_bytes(bytes[0..8].try_into().expect("8 bytes")),
        u64::from_le_bytes(bytes[8..16].try_into().expect("8 bytes")),
    )
}

/// SipHash-1-3 (CPython 3.11+ `str` hash): one compression round per 8-byte
/// block, three finalization rounds, and the total message length mixed into
/// the final block as `length << 56`.
fn siphash13(k0: u64, k1: u64, data: &[u8]) -> i64 {
    fn rotl(value: u64, bits: u32) -> u64 {
        value.rotate_left(bits)
    }
    fn sipround(v0: &mut u64, v1: &mut u64, v2: &mut u64, v3: &mut u64) {
        *v0 = v0.wrapping_add(*v1);
        *v1 = rotl(*v1, 13);
        *v1 ^= *v0;
        *v0 = rotl(*v0, 32);
        *v2 = v2.wrapping_add(*v3);
        *v3 = rotl(*v3, 16);
        *v3 ^= *v2;
        *v0 = v0.wrapping_add(*v3);
        *v3 = rotl(*v3, 21);
        *v3 ^= *v0;
        *v2 = v2.wrapping_add(*v1);
        *v1 = rotl(*v1, 17);
        *v1 ^= *v2;
        *v2 = rotl(*v2, 32);
    }
    let mut v0 = k0 ^ 0x736f_6d65_7073_6575;
    let mut v1 = k1 ^ 0x646f_7261_6e64_6f6d;
    let mut v2 = k0 ^ 0x6c79_6765_6e65_7261;
    let mut v3 = k1 ^ 0x7465_6462_7974_6573;
    let mut index = 0;
    while data.len() - index >= 8 {
        let m = u64::from_le_bytes(data[index..index + 8].try_into().expect("8 bytes"));
        v3 ^= m;
        sipround(&mut v0, &mut v1, &mut v2, &mut v3);
        v0 ^= m;
        index += 8;
    }
    let remaining = data.len() - index;
    let mut m = (data.len() as u64) << 56;
    if remaining > 0 {
        let mut tail = [0_u8; 8];
        tail[..remaining].copy_from_slice(&data[index..]);
        m |= u64::from_le_bytes(tail);
    }
    v3 ^= m;
    sipround(&mut v0, &mut v1, &mut v2, &mut v3);
    v0 ^= m;
    v2 ^= 0xFF;
    for _ in 0..3 {
        sipround(&mut v0, &mut v1, &mut v2, &mut v3);
    }
    let hash = v0 ^ v1 ^ v2 ^ v3;
    hash as i64
}

/// CPython's `tuplehash` (Python 3.8+ xxHash-style combination): rotate after
/// adding each element hash, then mix the length and a constant.
fn tuple_hash(first: i64, second: i64) -> i64 {
    let mut acc = XXPRIME_5;
    for hash in [first, second] {
        acc = acc.wrapping_add((hash as u64).wrapping_mul(XXPRIME_2));
        acc = acc.rotate_left(31);
        acc = acc.wrapping_mul(XXPRIME_1);
    }
    acc = acc.wrapping_add(2 ^ (XXPRIME_5 ^ 3_527_539));
    if acc == u64::MAX {
        return 1_546_275_796;
    }
    acc as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn string_hashes_match_cpython_312_under_seed_one() {
        // CPython 3.12.11, `PYTHONHASHSEED=1`: short (< 8 byte) and
        // multi-block strings exercise both SipHash tails.
        let key = PyHashKey::from_seed(1);
        assert_eq!(key.str_hash("abc"), -4_667_308_735_975_688_587);
        assert_eq!(key.str_hash("abcdefgh"), -202_642_195_356_325_900);
        assert_eq!(key.str_hash("abcdefghi"), 7_871_229_953_815_684_364);
        assert_eq!(key.str_hash("WEWORK116DFF-30"), 881_637_511_749_475_969);
        assert_eq!(key.str_hash("7186182149807537445"), 124_834_136_393_428_360);
    }

    #[test]
    fn tuple_hashes_match_cpython_312_under_seed_one() {
        // CPython 3.12.11, `PYTHONHASHSEED=1`.
        let key = PyHashKey::from_seed(1);
        assert_eq!(key.str_pair_hash("a", "b"), -575_594_374_366_640_032);
        assert_eq!(
            key.str_pair_hash("WEWORK116DFF-59", "a026651d-722b-4125-8cd4-b9ab9139448e"),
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
