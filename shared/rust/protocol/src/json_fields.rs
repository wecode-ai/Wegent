// SPDX-FileCopyrightText: 2027 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{Map, Value};

/// Read optional wire fields without coercion, cloning or indexing a missing key.
/// Missing, null and incorrectly typed fields all return None. Callers decide
/// whether a field is required and how to report a validation failure.
pub trait JsonFields {
    fn json_field(&self, key: &str) -> Option<&Value>;

    fn get_str(&self, key: &str) -> Option<&str> {
        self.json_field(key)?.as_str()
    }

    fn get_bool(&self, key: &str) -> Option<bool> {
        self.json_field(key)?.as_bool()
    }

    fn get_i64(&self, key: &str) -> Option<i64> {
        self.json_field(key)?.as_i64()
    }

    fn get_u64(&self, key: &str) -> Option<u64> {
        self.json_field(key)?.as_u64()
    }

    fn get_f64(&self, key: &str) -> Option<f64> {
        self.json_field(key)?.as_f64()
    }

    fn get_array(&self, key: &str) -> Option<&Vec<Value>> {
        self.json_field(key)?.as_array()
    }

    fn get_object(&self, key: &str) -> Option<&Map<String, Value>> {
        self.json_field(key)?.as_object()
    }
}

impl JsonFields for Value {
    fn json_field(&self, key: &str) -> Option<&Value> {
        self.get(key)
    }
}

impl JsonFields for Map<String, Value> {
    fn json_field(&self, key: &str) -> Option<&Value> {
        self.get(key)
    }
}
