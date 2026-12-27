//! Runtime coordination boundaries shared by native and Workers hosts.
pub mod directory;
#[cfg(feature = "docs")]
pub mod docs;
pub mod enrollment;
pub mod identity;
pub mod inbox;
pub mod pictures;
pub mod store;
pub use store::*;

pub mod actor;
pub mod amendments;
mod binding_subset;
pub mod calls;
pub mod catalog;
pub mod claims;
pub mod comments;
pub mod concurrency;
pub mod control;
pub mod decisions;
pub mod execution_credentials;
pub mod publish;
pub mod publish_proposals;
pub mod publish_reach;
pub mod quotas;
pub mod reassignment;
pub mod run_budget;
pub mod runtime;
pub mod search;
pub mod session;
pub mod start;
pub mod trigger_security;
pub mod triggers;

pub mod blob;
pub mod work_queue;

pub mod retention;

pub mod skill_library;
pub mod skills;

pub mod credentials;

pub mod directory_operations;

pub mod authoring;
pub mod function_source_read;
pub mod function_store;
pub mod operation_receipts;

pub mod git_sync;

pub mod listing;

pub mod redact;

pub mod drain;
pub mod execution_document;
pub mod reads;
pub mod report_junit;
pub mod rerun;

pub mod step_lookup;

pub mod webhooks;

pub mod portable;

// T0 contract freeze (plan 2026-11-12): traits later packages implement.
pub mod archives;
pub mod auth_links;
pub mod device_codes;
pub mod memory_entries;
pub mod notify;
pub mod pending;
pub mod slack;
pub mod slack_format;
pub mod uploads;

// R0-1: runner grants and user assertions.
pub mod signing;

// R0-2: the runner registry.
pub mod runners;
// R0-3: the agent directory.
pub mod agent_directory;
// R0-4: runner claims and release grants.
pub mod analytics;
pub mod function_admission;
pub mod grants;
pub mod slack_apps;
pub mod slack_events;
