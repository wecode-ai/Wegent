// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/// Expose the registered paths and method masks for gateway ownership checks.
/// Each Breeze registry generates its own local Entry type. Iterate those types
/// in declaration order and retain duplicates so conflicts remain observable.
#[macro_export]
macro_rules! define_registered_routes {
    ($($registry:ident),+ $(,)?) => {
        pub fn registered_routes() -> Vec<(&'static str, u16)> {
            let mut routes = Vec::new();
            $(
                for entry in brz_http_server::__private::inventory::iter::<$registry::Entry> {
                    routes.extend((entry.0.routes)().iter().map(|route| (route.path, route.methods)));
                }
            )+
            routes
        }
    };
}
