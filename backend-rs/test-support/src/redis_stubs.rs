// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/// Opt into the empty responses used by Redis test doubles. HMGET is
/// deliberately unsupported. Implement observed or failing commands locally.
#[macro_export]
macro_rules! redis_stubs {
    (reject $reason:literal) => {
        $crate::redis_stubs!(@reject $reason; get, set, mget, del_many, pfcount, hget, hmget);
    };
    (@reject $reason:literal; $($method:ident),+) => {
        $( $crate::redis_stubs!(@method $method, unreachable!(concat!($reason, ": ", stringify!($method)))); )+
    };
    ($( $method:ident ),+ $(,)?) => {
        $( $crate::redis_stubs!(@method $method); )+
    };
    (@method get) => {
        $crate::redis_stubs!(@method get, Ok(None));
    };
    (@method get, $response:expr) => {
        async fn get<K, R>(&self, _key: K) -> brz_redis::RedisResult<Option<R>>
        where
            K: brz_redis::EncodeRedisArg + Send,
            R: brz_redis::FromRedisBulk + Send,
        {
            $response
        }
    };
    (@method set) => {
        $crate::redis_stubs!(@method set, Ok(()));
    };
    (@method set, $response:expr) => {
        async fn set<K, V>(&self, _key: K, _value: V) -> brz_redis::RedisResult<()>
        where
            K: brz_redis::EncodeRedisArg + Send,
            V: brz_redis::EncodeRedisArg + Send,
        {
            $response
        }
    };
    (@method mget) => {
        $crate::redis_stubs!(@method mget, Ok(Vec::new()));
    };
    (@method mget, $response:expr) => {
        async fn mget<K, R>(&self, _keys: K) -> brz_redis::RedisResult<Vec<Option<R>>>
        where
            K: brz_redis::EncodeRedisArgs + Send,
            R: brz_redis::FromRedisBulk + Send,
        {
            $response
        }
    };
    (@method del_many) => {
        $crate::redis_stubs!(@method del_many, Ok(0));
    };
    (@method del_many, $response:expr) => {
        async fn del_many<K>(&self, _keys: K) -> brz_redis::RedisResult<i64>
        where
            K: brz_redis::EncodeRedisArgs + Send,
        {
            $response
        }
    };
    (@method pfcount) => {
        $crate::redis_stubs!(@method pfcount, Ok(0));
    };
    (@method pfcount, $response:expr) => {
        async fn pfcount<K>(&self, _keys: K) -> brz_redis::RedisResult<i64>
        where
            K: brz_redis::EncodeRedisArgs + Send,
        {
            $response
        }
    };
    (@method hget) => {
        $crate::redis_stubs!(@method hget, Ok(None));
    };
    (@method hget, $response:expr) => {
        async fn hget<K, F, R>(&self, _key: K, _field: F) -> brz_redis::RedisResult<Option<R>>
        where
            K: brz_redis::EncodeRedisArg + Send,
            F: brz_redis::EncodeRedisArg + Send,
            R: brz_redis::FromRedisBulk + Send,
        {
            $response
        }
    };
    (@method hmget) => {
        $crate::redis_stubs!(@method hmget, Err(brz_redis::RedisError::new(
            brz_redis::ErrorKind::ClientError,
            "stub does not serve HMGET",
        )));
    };
    (@method hmget, $response:expr) => {
        async fn hmget<K, F, R>(&self, _key: K, _fields: F) -> brz_redis::RedisResult<brz_redis::RedisValues<R>>
        where
            K: brz_redis::EncodeRedisArg + Send,
            F: brz_redis::EncodeRedisArgs + Send,
            R: brz_redis::FromRedisBulk + Send,
        {
            $response
        }
    };
}
