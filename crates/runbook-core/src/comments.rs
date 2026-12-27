//! Discussion never enters the execution event stream or expression inputs.
use runbook_model::{CommentInput, RunComment};
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Discussion {
    pub revision: u64,
    pub comments: Vec<RunComment>,
}
impl Discussion {
    pub fn empty(&self) -> bool {
        self.revision == 0 && self.comments.is_empty()
    }
}
pub fn sanitize(mut input: CommentInput) -> Result<CommentInput, &'static str> {
    let invalid = |s: &str| s.trim().is_empty() || s.chars().count() > 4000 || s.contains('\0');
    if invalid(&input.body) {
        return Err("comment.invalid_body");
    }
    let text = input.body.replace("\r\n", "\n").replace('\r', "\n");
    let lines = text
        .lines()
        .map(|line| {
            let lower = line.to_ascii_lowercase();
            if [
                "password",
                "secret",
                "api_key",
                "api-key",
                "authorization",
                "access_token",
                "token",
                "passwd",
                "private_key",
            ]
            .iter()
            .any(|key| {
                lower.split(key).skip(1).any(|tail| {
                    tail.trim_start_matches(['"', '\'', ' ', '\t'])
                        .starts_with(['=', ':'])
                })
            }) || lower.split_whitespace().any(|w| {
                w.split_once("://").is_some_and(|(_, v)| {
                    v.split('/').next().is_some_and(|host| host.contains('@'))
                })
            }) {
                "[redacted]".to_string()
            } else {
                line.to_string()
            }
        })
        .collect();
    input.body = crate::redact::redact_lines(lines).join("\n");
    if invalid(&input.body) {
        return Err("comment.invalid_body");
    }
    input.mentions.sort();
    input.mentions.dedup();
    if input.mentions.len() > 20
        || input.mentions.iter().any(|u| {
            !input
                .body
                .split_whitespace()
                .any(|t| t.strip_prefix('@') == Some(u.as_str()))
        })
    {
        return Err("comment.invalid_mention");
    }
    Ok(input)
}
pub fn zero(revision: &u64) -> bool {
    *revision == 0
}

pub enum Mutation {
    Create {
        id: String,
        key: String,
        hash: [u8; 32],
        input: CommentInput,
    },
    Edit {
        id: String,
        expected: u64,
        input: CommentInput,
    },
    Delete {
        id: String,
        expected: u64,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sanitize_before_storage() {
        let input = |body: String| CommentInput {
            body,
            step_run_id: None,
            mentions: vec![],
        };
        let redacted = sanitize(input(
            "keep\r\nhttps://example.test/?token=hidden\npassword: exposed".into(),
        ))
        .unwrap();
        assert_eq!(redacted.body, "keep\n[redacted]\n[redacted]");
        assert_eq!(sanitize(redacted.clone()).unwrap(), redacted);
        assert!(sanitize(input("🌿".repeat(4000))).is_ok());
        for invalid in ["🌿".repeat(4001), "   ".to_owned()] {
            assert_eq!(
                sanitize(input(invalid)).unwrap_err(),
                "comment.invalid_body"
            );
        }
    }
}
