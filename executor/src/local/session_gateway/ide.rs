// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Browser navigation for device-proxied IDEs. The proxy removes the device
//! prefix on ingress and restores it on root-relative Location and Cookie Path.
use super::*;
use axum::http::Method;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

const REAUTH: &str = "__wegent_reauth";

type Resolution = Result<GatewaySessionSnapshot, Box<Response<Body>>>;

/// Only configured HTTPS origins may participate in browser recovery.
/// Forwarded headers identify the route, never the login destination.
pub(super) struct IdeProxy {
    authority: String,
    web_origin: String,
}

impl IdeProxy {
    pub(super) fn configured() -> Option<Self> {
        let proxy = env::var("DEVICE_IDE_PROXY_ORIGIN").ok()?;
        let web = env::var("DEVICE_IDE_WEB_ORIGIN").ok()?;
        let origin = |value: &str| {
            let url = url::Url::parse(value).ok()?;
            (url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none())
            .then(|| url.origin().ascii_serialization())
        };
        Some(Self {
            authority: origin(&proxy)?.strip_prefix("https://")?.to_owned(),
            web_origin: origin(&web)?,
        })
    }

    // Both embedded /s/ sessions and browser bookmarks use the loopback Origin.
    pub(super) fn prepare_upstream(
        &self,
        request: &mut GatewayRequest,
    ) -> Result<(), Box<Response<Body>>> {
        if self.device(&request.headers).is_none() {
            return Ok(());
        }
        if request.headers.contains_key("upgrade")
            && request.headers.get("origin").is_some_and(|origin| {
                origin.strip_prefix("https://") != Some(self.authority.as_str())
            })
        {
            return Err(Box::new(session_error(
                StatusCode::FORBIDDEN,
                "Unexpected IDE origin",
            )));
        }
        // code-server prefers these over Host when checking the loopback Origin.
        request.headers.remove("forwarded");
        request.headers.remove("x-forwarded-host");
        Ok(())
    }

    fn device<'a>(&self, headers: &'a HashMap<String, String>) -> Option<&'a str> {
        if headers.get("x-forwarded-host")? != &self.authority
            || headers.get("x-forwarded-proto")? != "https"
        {
            return None;
        }
        let device = headers.get("x-forwarded-prefix")?.strip_prefix('/')?;
        (!device.is_empty()
            && device.len() <= 128
            && device
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')))
        .then_some(device)
    }
}

pub(super) fn route(
    state: &GatewayState,
    request: &mut GatewayRequest,
    method: &Method,
) -> Option<Resolution> {
    let proxy = state.ide_proxy.as_ref()?;
    let device = proxy.device(&request.headers)?;
    let web_origin = &proxy.web_origin;
    let navigation = method == Method::GET
        && request
            .headers
            .get("sec-fetch-dest")
            .is_some_and(|dest| dest == "document")
        && !request.headers.contains_key("upgrade")
        && !request.query.contains_key(SESSION_PROBE_QUERY_KEY)
        && !request.query.contains_key("embed");

    if navigation {
        if let Some(project) = request
            .path
            .strip_prefix("/ide/project/")
            .and_then(|id| id.parse::<u64>().ok())
            .filter(|id| *id > 0)
        {
            return Some(Err(Box::new(redirect(&bookmark(project, request)))));
        }
    }

    if let Some((project, upstream)) = mount(&request.path) {
        let session = match browser_session(state, request, project) {
            Ok(Some(session)) => session,
            Ok(None) if navigation && upstream == "/" => {
                return Some(Err(Box::new(authorize(
                    web_origin, device, project, request,
                ))));
            }
            Ok(None) => {
                return Some(Err(Box::new(session_error(
                    StatusCode::UNAUTHORIZED,
                    "IDE session unavailable",
                ))))
            }
            Err(response) => return Some(Err(response)),
        };
        if navigation && upstream == "/" && request.query.contains_key(REAUTH) {
            return Some(Err(Box::new(redirect(&bookmark(project, request)))));
        }
        request.path = upstream.to_owned();
        // The stable mount accepts only its scoped cookie, never a URL token.
        request.query.remove("token");
        return Some(Ok(session));
    }

    if !navigation {
        return None;
    }
    let id = request.path.strip_prefix("/s/")?.strip_suffix('/')?;
    let (project, suffix) = id.strip_prefix("code-")?.split_once('-')?;
    let project = project.parse::<u64>().ok()?;
    if suffix.is_empty()
        || !suffix
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return None;
    }
    let response = match consume_launch(state, request, id, project) {
        Ok(Some(session)) => redeem(&session, project, request),
        Ok(None) => authorize(web_origin, device, project, request),
        Err(response) => return Some(Err(response)),
    };
    Some(Err(Box::new(response)))
}

type SessionLookup = Result<Option<GatewaySessionSnapshot>, Box<Response<Body>>>;

fn browser_session(state: &GatewayState, request: &GatewayRequest, project: u64) -> SessionLookup {
    let Some((id, secret)) = request
        .cookies
        .get(&cookie_name(project))
        .and_then(|cookie| cookie.split_once('.'))
    else {
        return Ok(None);
    };
    Ok(lock_sessions(state)?
        .sessions
        .get(id)
        .filter(|session| valid(session, project, secret))
        .map(GatewaySessionSnapshot::from))
}

fn valid(session: &LocalSession, project: u64, secret: &str) -> bool {
    session.session_type == SessionType::CodeServer
        && session.project_id == project
        && session.access_token == secret
        && epoch_seconds() < session.expires_at
}

fn consume_launch(
    state: &GatewayState,
    request: &GatewayRequest,
    id: &str,
    project: u64,
) -> SessionLookup {
    let Some(token) = request
        .query
        .get("token")
        .or_else(|| request.cookies.get(&format!("wegent_session_{id}")))
    else {
        return Ok(None);
    };
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| {
        Box::new(session_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "IDE session unavailable",
        ))
    })?;
    let secret = URL_SAFE_NO_PAD.encode(bytes);
    Ok(lock_sessions(state)?
        .sessions
        .get_mut(id)
        .filter(|session| valid(session, project, token))
        .map(|session| {
            // Consume the launch token atomically before returning the browser cookie.
            session.access_token = secret;
            GatewaySessionSnapshot::from(&*session)
        }))
}

fn mount(path: &str) -> Option<(u64, &str)> {
    let path = path.strip_prefix("/ide")?;
    if let Some(rest) = path.strip_prefix("/project/") {
        let end = rest.find('/')?;
        let project = rest[..end].parse::<u64>().ok()?;
        return (project > 0).then_some((project, &rest[end..]));
    }
    path.starts_with('/').then_some((0, path))
}

fn cookie_name(project: u64) -> String {
    format!("wegent_ide_{project}")
}

fn mount_path(project: u64) -> String {
    if project == 0 {
        "/ide/".to_owned()
    } else {
        format!("/ide/project/{project}/")
    }
}

fn bookmark(project: u64, request: &GatewayRequest) -> String {
    let mut location = mount_path(project);
    if let Some(folder) = request.query.get("folder") {
        location.push_str("?folder=");
        location.extend(url::form_urlencoded::byte_serialize(folder.as_bytes()));
    }
    location
}

fn redeem(
    session: &GatewaySessionSnapshot,
    project: u64,
    request: &GatewayRequest,
) -> Response<Body> {
    let path = mount_path(project);
    let mut location = bookmark(project, request);
    if request.query.contains_key(REAUTH) {
        location.push(if location.contains('?') { '&' } else { '?' });
        location.push_str(REAUTH);
        location.push_str("=1");
    }
    let mut response = redirect(&location);
    append_cookie(
        response.headers_mut(),
        &format!(
            "{}={}.{}; Max-Age={}; Path={path}; Secure; HttpOnly; SameSite=Lax",
            cookie_name(project),
            session.session_id,
            session.access_token,
            session.expires_at.saturating_sub(epoch_seconds())
        ),
    );
    response
}

fn authorize(origin: &str, device: &str, project: u64, request: &GatewayRequest) -> Response<Body> {
    let mut location = format!("{origin}/ide/authorize?device={device}");
    if project != 0 {
        location.push_str(&format!("&project={project}"));
    } else if let Some(folder) = request.query.get("folder") {
        // Preserve literal &, +, # and % through the login redirect decoder.
        location.push_str("&folder=");
        location.push_str(&URL_SAFE_NO_PAD.encode(folder));
    }
    // A failed recovery must never automatically mint another session.
    if request.query.contains_key(REAUTH) {
        location.push_str("&failed=1");
    }
    redirect(&location)
}

fn redirect(location: &str) -> Response<Body> {
    let Ok(location) = HeaderValue::from_str(location) else {
        return session_error(StatusCode::BAD_REQUEST, "Invalid IDE location");
    };
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::FOUND;
    let headers = response.headers_mut();
    headers.insert(header::LOCATION, location);
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}
