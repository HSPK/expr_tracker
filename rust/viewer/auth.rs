use super::*;
use axum::http::HeaderMap;

pub(super) fn matches(value: &[u8], expected: &[u8]) -> bool {
    bool::from(Sha256::digest(value).ct_eq(&Sha256::digest(expected)))
}

fn session_token<'a>(viewer: &Viewer, headers: &'a HeaderMap) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|header| header.to_str().ok())
        .flat_map(|cookies| cookies.split(';'))
        .filter_map(|cookie| cookie.trim().split_once('='))
        .find_map(|(name, token)| (name == viewer.cookie_name).then_some(token))
}

pub(super) fn has_session(viewer: &Viewer, headers: &HeaderMap) -> bool {
    session_token(viewer, headers).is_some_and(|token| viewer.auth.contains_at(token, now()))
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn cookie(viewer: &Viewer, headers: &HeaderMap, value: &str) -> HeaderValue {
    let secure = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|origin| origin.starts_with("https://"));
    HeaderValue::from_str(&format!(
        "{}={value}; Path=/; HttpOnly; SameSite=Strict{}{}",
        viewer.cookie_name,
        if secure { "; Secure" } else { "" },
        if value.is_empty() {
            "; Max-Age=0".to_owned()
        } else {
            format!("; Max-Age={}", auth_store::SESSION_SECONDS)
        },
    ))
    .expect("Generated session cookie is ASCII")
}

#[derive(Deserialize)]
pub(super) struct Login {
    key: String,
}

pub(super) async fn login(
    State(viewer): State<Arc<Viewer>>,
    headers: HeaderMap,
    Json(input): Json<Login>,
) -> Response {
    let authorization = format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(format!("et:{}", input.key))
    );
    if !matches(authorization.as_bytes(), viewer.authorization.as_bytes()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"Invalid access key"})),
        )
            .into_response();
    }
    let token = match viewer.auth.create_session(now()) {
        Ok(token) => token,
        Err(_) => {
            return Error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not save login session".into(),
            )
            .into_response()
        }
    };
    (
        StatusCode::NO_CONTENT,
        [(header::SET_COOKIE, cookie(&viewer, &headers, &token))],
    )
        .into_response()
}

pub(super) async fn session(State(viewer): State<Arc<Viewer>>, headers: HeaderMap) -> Response {
    if has_session(&viewer, &headers) {
        Json(json!({"authenticated":true})).into_response()
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"Sign in with your access key"})),
        )
            .into_response()
    }
}

pub(super) async fn logout(State(viewer): State<Arc<Viewer>>, headers: HeaderMap) -> Response {
    if let Some(token) = session_token(&viewer, &headers) {
        if viewer.auth.revoke(token).is_err() {
            return Error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not revoke login session".into(),
            )
            .into_response();
        }
    }
    (
        StatusCode::NO_CONTENT,
        [(header::SET_COOKIE, cookie(&viewer, &headers, ""))],
    )
        .into_response()
}
