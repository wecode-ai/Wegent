//! Select independent training and replay incidents from the visible case pool.
use super::*;

pub(super) struct Samples {
    pub(super) training: Vec<Value>,
    pub(super) holdout: Vec<Value>,
}

const KINDS: &[&str] = &["correction", "positive", "demonstration"];

fn eligible_incidents(mut cases: Vec<Value>) -> (Vec<Value>, Vec<usize>) {
    cases.retain(|case| {
        KINDS.contains(&case["kind"].as_str().unwrap_or_default())
            && ["group", "scene", "expected"]
                .iter()
                .all(|key| case[*key].as_str().is_some_and(|s| !s.trim().is_empty()))
    });
    let ids = incident_ids(&cases);
    (cases, ids)
}

pub(in super::super) fn independent_case_count(cases: Vec<Value>) -> usize {
    eligible_incidents(cases)
        .1
        .into_iter()
        .collect::<HashSet<_>>()
        .len()
}

impl Samples {
    pub(super) fn select(cases: Vec<Value>) -> Option<Self> {
        let (cases, ids) = eligible_incidents(cases);
        let count = ids.iter().collect::<HashSet<_>>().len();
        if count < 3 {
            return None;
        }
        let training_count = (count / 2).min(6);
        let holdout_count = (count - training_count).min(6);
        let mut pool: Vec<_> = ids.into_iter().zip(cases).collect();
        // A new message in a historical incident is still the same incident.
        let historical: HashSet<_> = pool
            .iter()
            .filter(|(_, case)| case["historical"] == true)
            .map(|(id, _)| *id)
            .collect();
        let mixed = !historical.is_empty() && historical.len() < count;
        let mut holdout = vec![reserve_control(&mut pool, |id, case| {
            if mixed {
                historical.contains(&id)
            } else {
                !historical.is_empty() && case["replayed"] != true
            }
        })?];
        if mixed {
            holdout.push(reserve_control(&mut pool, |_, case| {
                (case["historical"] != true, case["replayed"] != true)
            })?);
        }
        let mut training = Vec::with_capacity(training_count);
        // Fit both a correction and an existing success before allocating extra controls.
        for _ in 0..training_count.min(2) {
            training.push(take_case(&mut pool, &training, KINDS)?);
        }
        while training.len() < training_count || holdout.len() < holdout_count {
            if holdout.len() < holdout_count {
                holdout.push(take_case(&mut pool, &holdout, KINDS)?);
            }
            if training.len() < training_count {
                training.push(take_case(&mut pool, &training, KINDS)?);
            }
        }
        Some(Self { training, holdout })
    }

    pub(super) fn evidence(&self) -> Value {
        self.training
            .iter()
            .chain(&self.holdout)
            .map(|case| json!({"id":case["id"],"version":case["version"]}))
            .collect::<Vec<_>>()
            .into()
    }
}

// A repeated scene can connect two native groups even when neither representative
// has the repeated wording. Resolve all such links before assigning either split.
fn incident_ids(cases: &[Value]) -> Vec<usize> {
    fn root(parents: &mut [usize], mut index: usize) -> usize {
        while parents[index] != index {
            parents[index] = parents[parents[index]];
            index = parents[index];
        }
        index
    }
    let mut parents: Vec<_> = (0..cases.len()).collect();
    let mut seen = HashMap::new();
    for (index, case) in cases.iter().enumerate() {
        for key in ["group", "scene"] {
            let value = case[key].as_str().expect("validated case key").trim();
            if let Some(previous) = seen.insert((key, value), index) {
                let previous = root(&mut parents, previous);
                parents[previous] = index;
            }
        }
    }
    (0..cases.len()).map(|i| root(&mut parents, i)).collect()
}

fn incidents_of_kind(pool: &[(usize, Value)], kind: &str) -> HashSet<usize> {
    pool.iter()
        .filter(|(_, case)| case["kind"] == kind)
        .map(|(id, _)| *id)
        .collect()
}

fn reserve_control<K: Ord>(
    pool: &mut Vec<(usize, Value)>,
    priority: impl Fn(usize, &Value) -> K,
) -> Option<Value> {
    let corrections = incidents_of_kind(pool, "correction");
    let positives = incidents_of_kind(pool, "positive");
    let union_size = corrections.union(&positives).count();
    // Keep a correction and a success in distinct training incidents when possible.
    let (_, _, _, _, _, _, index) = pool
        .iter()
        .enumerate()
        .map(|(index, (id, case))| {
            let lacks_correction = corrections.len() == usize::from(corrections.contains(id));
            let lacks_positive = positives.len() == usize::from(positives.contains(id));
            let shares_training_incident =
                union_size - usize::from(corrections.contains(id) || positives.contains(id)) < 2;
            (
                priority(*id, case),
                lacks_correction,
                lacks_positive,
                shares_training_incident,
                case["kind"] == "correction",
                case["kind"] != "positive",
                index,
            )
        })
        .min()?;
    Some(remove_incident(pool, index))
}

fn take_case(pool: &mut Vec<(usize, Value)>, selected: &[Value], kinds: &[&str]) -> Option<Value> {
    let reserved_positive = selected
        .is_empty()
        .then(|| incidents_of_kind(pool, "positive"))
        .filter(|ids| ids.len() == 1)
        .and_then(|ids| ids.into_iter().next());
    let kind_counts: Vec<_> = kinds
        .iter()
        .map(|kind| {
            selected
                .iter()
                .filter(|case| case["kind"] == **kind)
                .count()
        })
        .collect();
    let (_, _, _, _, index) = pool
        .iter()
        .enumerate()
        .filter_map(|(index, (id, case))| {
            let kind = kinds.iter().position(|kind| case["kind"] == **kind)?;
            let known_scope = selected
                .iter()
                .any(|sample| sample["scope"] == case["scope"]);
            // The store returns newest first, which breaks ties after kind and source coverage.
            Some((
                kind_counts[kind],
                kind,
                reserved_positive == Some(*id),
                known_scope,
                index,
            ))
        })
        .min()?;
    Some(remove_incident(pool, index))
}

fn remove_incident(pool: &mut Vec<(usize, Value)>, index: usize) -> Value {
    let (incident, chosen) = pool.remove(index);
    pool.retain(|(other, _)| *other != incident);
    chosen
}
