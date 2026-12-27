use runbook_model::Problem;
use serde_json::Value;
#[derive(Clone, Debug)]
pub struct Response {
    pub status: u16,
    pub body: Value,
    pub request_id: String,
    pub problem: bool,
    pub binding_comparison: bool,
    pub etag: Option<String>,
    /// A `text/markdown` body instead of JSON (the document export, D34).
    /// Boxed: rare, and `Response` is an error type.
    pub markdown: Option<Box<String>>,
    /// A file download instead of JSON (the JUnit and PDF reports, REP2).
    /// Boxed: most responses have none, and `Response` is an error type.
    pub attachment: Option<Box<Attachment>>,
    /// `Retry-After` in seconds (ARC3: a stale archive day).
    pub retry_after: Option<std::num::NonZeroU32>,
    /// Redirect and browser OAuth headers. Boxed because responses are also errors.
    pub navigation: Option<Box<Navigation>>,
    /// R0-5: a runner's answer passed through the proxy as it came, served
    /// with `nosniff` and `Content-Security-Policy: sandbox`.
    pub proxied: Option<Box<Proxied>>,
}
#[derive(Clone, Debug)]
pub enum Navigation {
    Redirect(String),
    OAuth {
        redirect: Option<String>,
        cookie: Option<String>,
    },
}
/// A proxied runner response body.
#[derive(Clone, Debug)]
pub struct Proxied {
    pub content_type: &'static str,
    pub bytes: Vec<u8>,
}
/// A body served with `Content-Disposition: attachment`.
#[derive(Clone, Debug)]
pub struct Attachment {
    pub content_type: &'static str,
    /// A safe file name: ASCII letters, digits, `.`, `_` and `-` only.
    pub filename: String,
    pub bytes: Vec<u8>,
    /// Shown in place (an image an `<img>` loads), not downloaded.
    pub inline: bool,
}
impl Response {
    pub fn json(status: u16, body: Value, id: &str) -> Self {
        Self {
            status,
            body,
            request_id: id.into(),
            problem: false,
            etag: None,
            markdown: None,
            attachment: None,
            retry_after: None,
            navigation: None,
            binding_comparison: false,
            proxied: None,
        }
    }
    /// R0-5: a runner's response through the proxy.
    pub fn proxied(status: u16, content_type: &'static str, bytes: Vec<u8>, id: &str) -> Self {
        Self {
            proxied: Some(Box::new(Proxied {
                content_type,
                bytes,
            })),
            ..Self::json(status, Value::Null, id)
        }
    }
    pub fn markdown(status: u16, text: String, id: &str) -> Self {
        Self {
            markdown: Some(Box::new(text)),
            ..Self::json(status, Value::Null, id)
        }
    }
    pub fn attachment(status: u16, attachment: Attachment, id: &str) -> Self {
        Self {
            attachment: Some(Box::new(attachment)),
            ..Self::json(status, Value::Null, id)
        }
    }
    pub fn error(status: u16, code: &str, id: &str) -> Self {
        let p = Problem {
            type_uri: format!("urn:runbook:problem:{code}"),
            title: code.into(),
            status,
            detail: match code {
                "execution.invalid_title" => "Run titles cannot contain a null character.",
                "execution.invalid_tag" => "Run tags cannot contain a null character.",
                "tokens.invalid_name" => "Token names cannot contain a null character.",
                _ => code,
            }
            .into(),
            instance: format!("urn:request:{id}"),
            code: code.into(),
            errors: vec![],
            next_action: None,
        };
        Self {
            status,
            body: serde_json::to_value(p).expect("problem serialization"),
            request_id: id.into(),
            problem: true,
            etag: None,
            markdown: None,
            attachment: None,
            retry_after: None,
            navigation: None,
            binding_comparison: false,
            proxied: None,
        }
    }
}
