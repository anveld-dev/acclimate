//! `Path` and `Query` extractors that reject with the JSON error envelope instead of axum's
//! plain-text responses. Handlers import these in place of `axum::extract::{Path, Query}`.
use crate::{ApiErr, err, internal};
use axum::{
    extract::{
        FromRequestParts,
        rejection::{PathRejection, QueryRejection},
    },
    http::{StatusCode, request::Parts},
};
use serde::de::DeserializeOwned;

pub(crate) struct Path<T>(pub T);

impl<S, T> FromRequestParts<S> for Path<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Send,
{
    type Rejection = ApiErr;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, ApiErr> {
        match axum::extract::Path::<T>::from_request_parts(parts, state).await {
            Ok(axum::extract::Path(value)) => Ok(Self(value)),
            // The rejection text names Rust types, so the message stays general.
            Err(PathRejection::FailedToDeserializePathParams(_)) => Err(err(
                StatusCode::BAD_REQUEST,
                "invalid_content",
                "Invalid path parameter",
            )),
            // A handler whose parameters do not match its route is the service's fault.
            Err(other) => Err(internal(other.body_text())),
        }
    }
}

pub(crate) struct Query<T>(pub T);

impl<S, T> FromRequestParts<S> for Query<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiErr;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, ApiErr> {
        match axum::extract::Query::<T>::from_request_parts(parts, state).await {
            Ok(axum::extract::Query(value)) => Ok(Self(value)),
            Err(QueryRejection::FailedToDeserializeQueryString(e)) => {
                let text = e.body_text();
                let detail = text
                    .strip_prefix("Failed to deserialize query string: ")
                    .unwrap_or(&text);
                Err(err(
                    StatusCode::BAD_REQUEST,
                    "invalid_content",
                    format!("Invalid query string: {detail}"),
                ))
            }
            Err(_) => Err(err(
                StatusCode::BAD_REQUEST,
                "invalid_content",
                "Invalid query string",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Path, Query};
    use axum::{Router, body::Body, http::Request, http::StatusCode, routing::get};
    use serde::Deserialize;
    use serde_json::Value;
    use tower::ServiceExt;
    use uuid::Uuid;

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Page {
        #[allow(dead_code)]
        limit: Option<i64>,
    }

    #[tokio::test]
    async fn rejections_use_the_error_envelope() {
        let app = Router::new().route(
            "/items/{id}",
            get(async |Path(_): Path<Uuid>, Query(_): Query<Page>| StatusCode::NO_CONTENT),
        );
        let id = Uuid::nil();
        for (uri, message) in [
            ("/items/not-a-uuid".to_owned(), "Invalid path parameter"),
            ("/items/%FF".to_owned(), "Invalid path parameter"),
            (format!("/items/{id}?limit=abc"), "Invalid query string: "),
            (format!("/items/{id}?other=1"), "Invalid query string: "),
        ] {
            let response = app
                .clone()
                .oneshot(Request::get(&uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{uri}");
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["error"]["code"], "invalid_content", "{uri}");
            assert!(
                body["error"]["message"]
                    .as_str()
                    .unwrap()
                    .starts_with(message),
                "{uri}: {body}"
            );
            assert!(body["error"]["requestId"].is_string());
        }
        let ok = app
            .oneshot(
                Request::get(format!("/items/{id}?limit=5"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::NO_CONTENT);
    }
}
