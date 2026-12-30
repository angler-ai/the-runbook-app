//! R0-2: the runner registry on Postgres (`runbook.runner_*`).
use crate::{
    DatabaseConfig,
    rows::{connection, db},
};
use runbook_core::{
    credentials::SecretHash,
    runners::{
        BOOTSTRAP_TTL_MS, GROUP_PROJECTS_PROPOSAL_TTL_MS, GroupProjects, InstallRecord,
        JOIN_TOKEN_TTL_MS, NewInstall, NewRunner, RunnerError, RunnerPrincipal, RunnerPurpose,
        RunnerStore, install_status, join_token_hash_text, no_install,
    },
    signing::GroupProjectsApproval,
};
use runbook_model::*;
use tokio_postgres::Client;

// Two runner-api probe intervals. All replicas share the last successful
// worker heartbeat under the installation row lock.
const WORKER_OFFLINE_MS: i64 = 60_000;

#[derive(Clone)]
pub struct PostgresRunners {
    config: DatabaseConfig,
}
impl PostgresRunners {
    pub fn new(config: DatabaseConfig) -> Self {
        Self { config }
    }
    pub(crate) async fn conn(&self) -> Result<crate::pool::Conn, RunnerError> {
        crate::pool::Pool::new(self.config.clone())
            .get()
            .await
            .map_err(|e| RunnerError::Store(connection(e)))
    }
}

fn store(e: tokio_postgres::Error) -> RunnerError {
    RunnerError::Store(db(e))
}
fn parse<T: std::str::FromStr>(text: &str) -> Result<T, RunnerError> {
    text.parse().map_err(|_| {
        RunnerError::Store(runbook_core::StoreError::Backend("postgres.decode_failed"))
    })
}
// A partial observation can only remove previously proven facts. The install
// row lock serializes this read with all other directory heartbeats.
async fn restricted_capability(
    c: &Client,
    install: &RunnerInstallId,
    id: &RunnerId,
    limits: &FunctionRestrictions,
) -> Result<Option<String>, tokio_postgres::Error> {
    if limits.withdrawn {
        return Ok(None);
    }
    let previous = c
        .query_opt(
            "SELECT function_capability FROM runbook.runner_runners
        WHERE id=$1 AND install_id=$2 AND kind='native' FOR UPDATE",
            &[&id.as_str(), &install.as_str()],
        )
        .await?;
    let Some(mut cap) = previous
        .and_then(|row| row.get::<_, Option<String>>(0))
        .and_then(|raw| serde_json::from_str::<function::FunctionRunnerCapability>(&raw).ok())
    else {
        return Ok(None);
    };
    if let Some(pins) = &limits.environments {
        cap.environments.retain(|pin| pins.contains(pin));
        cap.catalog.retain(|entry| {
            pins.contains(&entry.pin) || entry.status == function::FunctionImageStatus::Retired
        });
    }
    if limits.withdraw_invocations {
        cap.invocation_protocol_version = None;
    }
    if let Some(projects) = &limits.bindings {
        cap.bindings.retain(|project, bindings| {
            bindings.retain(|name, binding| {
                projects.get(project).and_then(|p| p.get(name)) == Some(&binding.pin)
            });
            !bindings.is_empty()
        });
    }
    Ok(Some(
        serde_json::to_string(&cap).expect("serializable function capability"),
    ))
}

fn u32_of(value: i32) -> u32 {
    u32::try_from(value).unwrap_or(0)
}
fn i32_of(value: u32) -> i32 {
    i32::try_from(value).unwrap_or(i32::MAX)
}

async fn install_row(
    c: &Client,
    org: &OrganizationId,
) -> Result<Option<InstallRecord>, RunnerError> {
    let row = c
        .query_opt(
            "SELECT id, org_id, url, version, contract_version, created_at_ms, last_heartbeat_at_ms \
             , (SELECT public_key FROM runbook.runner_vault_identity_history h
                 WHERE h.install_id = i.id ORDER BY sequence DESC LIMIT 1)
             , EXISTS (SELECT 1 FROM runbook.runner_review_support WHERE install_id=i.id)
             FROM runbook.runner_installs i WHERE org_id = $1",
            &[&org.as_str()],
        )
        .await
        .map_err(store)?;
    row.map(|row| {
        Ok(InstallRecord {
            id: parse(row.get::<_, &str>(0))?,
            org_id: parse(row.get::<_, &str>(1))?,
            url: row.get(2),
            version: row.get(3),
            contract_version: u32_of(row.get(4)),
            created_at_ms: row.get(5),
            last_heartbeat_at_ms: row.get(6),
            vault_identity_key: row.get(7),
            config_review_v1: row.get(8),
        })
    })
    .transpose()
}

pub(crate) async fn registry_status(
    c: &tokio_postgres::Client,
    org: &OrganizationId,
    now_ms: i64,
) -> Result<RunnerStatusView, RunnerError> {
    let Some(install) = install_row(c, org).await? else {
        return Ok(no_install());
    };
    let mut groups = Vec::new();
    for row in c
        .query(
            "SELECT g.id, g.name, CASE WHEN g.all_projects \
                   THEN coalesce((SELECT array_agg(p.project_id ORDER BY p.project_id) \
                     FROM runbook.project p WHERE p.org_id = g.org_id), '{}') \
                   ELSE coalesce((SELECT array_agg(gp.project_id ORDER BY gp.project_id) \
                     FROM runbook.runner_group_projects gp WHERE gp.group_id = g.id), '{}') END, \
                 g.kind, g.all_projects \
                 FROM runbook.runner_groups g WHERE g.install_id = $1 ORDER BY g.id",
            &[&install.id.as_str()],
        )
        .await
        .map_err(store)?
    {
        let projects: Vec<String> = row.get(2);
        groups.push(RunnerGroupView {
            kind: parse(row.get::<_, &str>(3))?,
            id: parse(row.get::<_, &str>(0))?,
            name: row.get(1),
            all_projects: row.get(4),
            projects: projects
                .iter()
                .map(|p| parse(p))
                .collect::<Result<_, _>>()?,
        });
    }
    let mut runners = Vec::new();
    for row in c
            .query(
                "SELECT id, name, group_id, version, status, running, capacity, last_heartbeat_at_ms, kind, decision_v1, function_capability, function_seen_at_ms, function_catalog_since_ms, function_error, function_inactive_since_ms, sandbox_isolation \
                 FROM runbook.runner_runners WHERE install_id = $1 ORDER BY id",
                &[&install.id.as_str()],
            )
            .await
            .map_err(store)?
        {
            runners.push(RunnerView {
                function_error: row.get::<_, Option<&str>>(13).map(serde_json::from_str).transpose()
                    .map_err(|_| RunnerError::Store(runbook_core::StoreError::Backend("postgres.decode_failed")))?,
                function_inactive_since: row.get(14),
                function_seen_at: row.get(11),
                function_catalog_since: row.get(12),
                functions: row.get::<_, Option<&str>>(10)
                    .map(serde_json::from_str).transpose()
                    .map_err(|_| RunnerError::Store(runbook_core::StoreError::Backend("postgres.decode_failed")))?,

                kind: parse(row.get::<_, &str>(8))?,
                id: parse(row.get::<_, &str>(0))?,
                name: row.get(1),
                group_id: parse(row.get::<_, &str>(2))?,
                version: row.get(3),
                status: row.get(4),
                running: u32_of(row.get(5)),
                capacity: u32_of(row.get(6)),
                decision_contract: (row.get::<_, bool>(9)).then_some(RUNNER_DECISION_CONTRACT),
                sandbox_isolation: match row.get::<_, Option<&str>>(15) {
                    Some("gvisor") => Some(SandboxIsolation::Gvisor),
                    Some("standard") => Some(SandboxIsolation::Standard),
                    _ => None,
                },
                last_heartbeat_at: row.get(7),
            });
        }
    let queued_steps: i64 = c
            .query_one(
                concat!(
                    "SELECT count(*) FROM runbook.runner_ready_steps r \
                     JOIN runbook.runner_agents a ON a.org_id = r.org_id AND a.agent_id = r.agent_id \
                     WHERE a.install_id = $1 AND r.org_id = $2 AND a.project_id = r.project_id \
                     AND r.decision IS NULL AND ",
                    crate::agent_directory::group_allows!("a.group_id", "r.project_id")
                ),
                &[&install.id.as_str(), &org.as_str()],
            )
            .await
            .map_err(store)?
            .get(0);
    let warnings = if runners
        .iter()
        .any(|runner| runner.sandbox_isolation == Some(SandboxIsolation::Standard))
    {
        vec![STANDARD_ISOLATION_WARNING.to_owned()]
    } else {
        vec![]
    };
    Ok(RunnerStatusView {
        install_id: Some(install.id),
        status: install_status(install.last_heartbeat_at_ms, now_ms),
        version: Some(install.version),
        contract_version: Some(install.contract_version),
        vault_identity_key: install.vault_identity_key,
        groups,
        runners,
        queued_steps: Some(queued_steps as u64),
        warnings,
        last_heartbeat_at: install.last_heartbeat_at_ms,
    })
}

pub(crate) async fn insert_install(
    c: &Client,
    org: &str,
    install: &NewInstall,
    now_ms: i64,
) -> Result<(), tokio_postgres::Error> {
    c.execute(
        "INSERT INTO runbook.runner_installs (id, org_id, url, version, contract_version, \
                 directory_token_hash, release_token_hash, join_token_hash, created_at_ms) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        &[
            &install.id.as_str(),
            &org,
            &install.url,
            &install.version,
            &i32_of(install.contract_version),
            &install.directory.as_bytes().as_slice(),
            &install.release.as_bytes().as_slice(),
            &install.join.as_bytes().as_slice(),
            &now_ms,
        ],
    )
    .await?;
    if let Some(key) = &install.vault_identity_key {
        c.execute(
                    "WITH recorded AS (
                         INSERT INTO runbook.runner_vault_identity_history (install_id, public_key, changed_at_ms)
                         VALUES ($1,$2,$3) RETURNING sequence, install_id, public_key, changed_at_ms
                     )
                     INSERT INTO runbook.runner_vault_identity_audit
                       (sequence, install_id, org_id, action, actor, public_key, occurred_at_ms)
                     SELECT sequence, install_id, $4, 'runner.vault_identity_enrolled', 'installer bootstrap',
                       public_key, changed_at_ms FROM recorded",
                    &[&install.id.as_str(), key, &now_ms, &org],
                ).await?;
    }
    Ok(())
}

impl RunnerStore for PostgresRunners {
    async fn config_policy(&self, org: &OrganizationId) -> Result<RunnerConfigPolicy, RunnerError> {
        let conn = self.conn().await?;
        let Some(row) = conn
            .client()
            .query_opt(
                "SELECT revision, agent_config FROM runbook.runner_config_policy_audit
             WHERE org_id=$1 ORDER BY revision DESC LIMIT 1",
                &[&org.as_str()],
            )
            .await
            .map_err(store)?
        else {
            return Ok(RunnerConfigPolicy::default());
        };
        let agent_config = match row.get::<_, &str>(1) {
            "propose" => AgentConfig::Propose,
            "non_widening" => AgentConfig::NonWidening,
            "auto" => AgentConfig::Auto,
            _ => {
                return Err(RunnerError::Store(runbook_core::StoreError::Backend(
                    "postgres.decode_failed",
                )));
            }
        };
        Ok(RunnerConfigPolicy {
            agent_config,
            revision: row.get(0),
        })
    }

    async fn set_config_policy(
        &self,
        org: &OrganizationId,
        expected: i64,
        agent_config: AgentConfig,
        actor: &UserId,
        now_ms: i64,
    ) -> Result<Option<RunnerConfigPolicy>, RunnerError> {
        let mode = match agent_config {
            AgentConfig::Propose => "propose",
            AgentConfig::NonWidening => "non_widening",
            AgentConfig::Auto => "auto",
        };
        // Concurrent requests can see the same MAX. Only one can insert its successor.
        let conn = self.conn().await?;
        let row = conn.client().query_opt(
            "INSERT INTO runbook.runner_config_policy_audit(org_id,revision,agent_config,actor,occurred_at_ms)
             SELECT $1,$2::bigint+1,$3,$4,$5
             WHERE $2 = (SELECT COALESCE(MAX(revision),0) FROM runbook.runner_config_policy_audit WHERE org_id=$1)
             ON CONFLICT (org_id,revision) DO NOTHING RETURNING revision",
            &[&org.as_str(), &expected, &mode, &actor.as_str(), &now_ms]
        ).await.map_err(store)?;
        Ok(row.map(|r| RunnerConfigPolicy {
            agent_config,
            revision: r.get(0),
        }))
    }

    async fn create_bootstrap(
        &self,
        org: &OrganizationId,
        url: &str,
        token: &SecretHash,
        now_ms: i64,
    ) -> Result<(), RunnerError> {
        let mut conn = self.conn().await?;
        conn.begin(crate::execution::READ_COMMITTED)
            .await
            .map_err(store)?;
        let result = async {
            conn.client()
                .execute(
                    "DELETE FROM runbook.runner_bootstrap_tokens WHERE org_id = $1 AND used_at_ms IS NULL",
                    &[&org.as_str()],
                )
                .await?;
            conn.client()
                .execute(
                    "INSERT INTO runbook.runner_bootstrap_tokens \
                     (token_hash, org_id, url, created_at_ms, expires_at_ms) VALUES ($1, $2, $3, $4, $5)",
                    &[
                        &token.as_bytes().as_slice(),
                        &org.as_str(),
                        &url,
                        &now_ms,
                        &(now_ms + BOOTSTRAP_TTL_MS),
                    ],
                )
                .await
        }
        .await;
        match result {
            Ok(_) => conn.commit().await.map_err(store),
            Err(e) => {
                conn.rollback().await;
                Err(store(e))
            }
        }
    }

    async fn register(
        &self,
        bootstrap: &SecretHash,
        install: NewInstall,
        now_ms: i64,
    ) -> Result<InstallRecord, RunnerError> {
        let mut conn = self.conn().await?;
        conn.begin(crate::execution::READ_COMMITTED)
            .await
            .map_err(store)?;
        let result = async {
            let c = conn.client();
            let Some(row) = c
                .query_opt(
                    "SELECT org_id, url FROM runbook.runner_bootstrap_tokens \
                     WHERE token_hash = $1 AND used_at_ms IS NULL AND expires_at_ms > $2 FOR UPDATE",
                    &[&bootstrap.as_bytes().as_slice(), &now_ms],
                )
                .await
                .map_err(store)?
            else {
                return Err(RunnerError::InvalidToken);
            };
            let org: OrganizationId = parse(row.get::<_, &str>(0))?;
            let url: String = row.get(1);
            // One install per org: serialize registrations of the org.
            c.execute(
                "SELECT pg_advisory_xact_lock(hashtext('runner_install:' || $1))",
                &[&org.as_str()],
            )
            .await
            .map_err(store)?;
            if install_row(c, &org).await?.is_some() {
                return Err(RunnerError::AlreadyRegistered);
            }
            if url != install.url {
                return Err(RunnerError::UrlMismatch);
            }
            insert_install(c, org.as_str(), &install, now_ms).await.map_err(store)?;
            c.execute(
                "UPDATE runbook.runner_bootstrap_tokens SET used_at_ms = $2 WHERE token_hash = $1",
                &[&bootstrap.as_bytes().as_slice(), &now_ms],
            )
            .await
            .map_err(store)?;
            Ok(InstallRecord {
                id: install.id,
                org_id: org,
                url: install.url,
                version: install.version,
                contract_version: install.contract_version,
                created_at_ms: now_ms,
                last_heartbeat_at_ms: None,
                config_review_v1:false,
                vault_identity_key: install.vault_identity_key,
            })
        }
        .await;
        match result {
            Ok(record) => {
                conn.commit().await.map_err(store)?;
                Ok(record)
            }
            Err(e) => {
                conn.rollback().await;
                Err(e)
            }
        }
    }

    async fn issue_join_token(
        &self,
        install: &RunnerInstallId,
        hash: &str,
        created_by: &str,
        expires_at_ms: i64,
    ) -> Result<(), RunnerError> {
        let conn = self.conn().await?;
        let created_at_ms = expires_at_ms - JOIN_TOKEN_TTL_MS;
        let inserted = conn.client().execute(
            "WITH issued AS (
                INSERT INTO runbook.runner_join_tokens
                    (token_hash, install_id, org_id, created_by, created_at_ms, expires_at_ms)
                SELECT $2, id, org_id, $3, $4, $5 FROM runbook.runner_installs WHERE id = $1
                RETURNING install_id, org_id, created_by, created_at_ms
             )
             INSERT INTO runbook.runner_join_token_audit
                 (install_id, org_id, action, actor, occurred_at_ms)
             SELECT install_id, org_id, 'runner.join_token_issued', created_by, created_at_ms FROM issued",
            &[&install.as_str(), &hash, &created_by, &created_at_ms, &expires_at_ms],
        ).await.map_err(store)?;
        if inserted == 0 {
            return Err(RunnerError::NotFound);
        }
        Ok(())
    }

    async fn join(
        &self,
        install: &RunnerInstallId,
        join: &SecretHash,
        runner: NewRunner,
        now_ms: i64,
    ) -> Result<RunnerId, RunnerError> {
        let mut conn = self.conn().await?;
        conn.begin(crate::execution::READ_COMMITTED)
            .await
            .map_err(store)?;
        let result = async {
            let c = conn.client();
            let Some(row) = c
                .query_opt(
                    "SELECT org_id, join_token_hash = $2 FROM runbook.runner_installs WHERE id = $1 FOR UPDATE",
                    &[&install.as_str(), &join.as_bytes().as_slice()],
                )
                .await
                .map_err(store)?
            else {
                return Err(RunnerError::InvalidToken);
            };
            let org: &str = row.get(0);
            if !row.get::<_, bool>(1) {
                let used = c.execute(
                    "UPDATE runbook.runner_join_tokens SET used_at_ms = $3
                     WHERE install_id = $1 AND token_hash = $2 AND used_at_ms IS NULL AND expires_at_ms > $3",
                    &[&install.as_str(), &join_token_hash_text(join), &now_ms],
                ).await.map_err(store)?;
                if used != 1 {
                    return Err(RunnerError::InvalidToken);
                }
            }
            let kind = runner.kind.as_str();
            let group = c.query_opt(
                "INSERT INTO runbook.runner_groups (id, install_id, org_id, name, kind, all_projects)
                 VALUES ($1, $2, $3, $4, $5, true) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name
                 WHERE runner_groups.install_id = EXCLUDED.install_id AND runner_groups.kind = EXCLUDED.kind
                 RETURNING id",
                &[&runner.group_id.as_str(), &install.as_str(), &org, &runner.group_name, &kind],
            ).await.map_err(store)?;
            if group.is_none() {
                let existing = c.query_one(
                    "SELECT install_id, kind FROM runbook.runner_groups WHERE id = $1",
                    &[&runner.group_id.as_str()],
                ).await.map_err(store)?;
                if existing.get::<_, &str>(0) != install.as_str() {
                    return Err(RunnerError::Conflict("runner.group_taken"));
                }
                let _: RunnerKind = parse(existing.get::<_, &str>(1))?;
                return Err(RunnerError::Conflict("runner.group_kind_mismatch"));
            }
            let row = c
                .query_one(
                    "INSERT INTO runbook.runner_runners (id, install_id, group_id, org_id, name, version, \
                     claim_token_hash, created_at_ms, kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
                     ON CONFLICT (group_id, name) DO UPDATE SET claim_token_hash = EXCLUDED.claim_token_hash, \
                     version = EXCLUDED.version, decision_v1 = false RETURNING id",
                    &[
                        &runner.id.as_str(),
                        &install.as_str(),
                        &runner.group_id.as_str(),
                        &org,
                        &runner.name,
                        &runner.version,
                        &runner.claim.as_bytes().as_slice(),
                        &now_ms,
                        &kind,
                    ],
                )
                .await
                .map_err(store)?;
            parse::<RunnerId>(row.get::<_, &str>(0))
        }
        .await;
        match result {
            Ok(id) => {
                conn.commit().await.map_err(store)?;
                Ok(id)
            }
            Err(e) => {
                conn.rollback().await;
                Err(e)
            }
        }
    }

    async fn authenticate(
        &self,
        token: &SecretHash,
        now_ms: i64,
    ) -> Result<Option<RunnerPrincipal>, RunnerError> {
        let conn = self.conn().await?;
        let hash = token.as_bytes().as_slice();
        let row = conn
            .client()
            .query_opt(
                "SELECT org_id, id, NULL::text, NULL::text, CASE \
                   WHEN directory_token_hash = $1 THEN 'directory' \
                   WHEN release_token_hash = $1 THEN 'release' ELSE 'join' END, 'native' \
                 FROM runbook.runner_installs \
                 WHERE directory_token_hash = $1 OR release_token_hash = $1 OR join_token_hash = $1 \
                 UNION ALL \
                 SELECT org_id, install_id, id, group_id, 'claim', kind FROM runbook.runner_runners \
                 WHERE claim_token_hash = $1
                 UNION ALL SELECT org_id, install_id, NULL, NULL, 'join', 'native'
                 FROM runbook.runner_join_tokens WHERE token_hash = $2 AND used_at_ms IS NULL AND expires_at_ms > $3",
                &[&hash, &join_token_hash_text(token), &now_ms],
            )
            .await
            .map_err(store)?;
        let Some(row) = row else { return Ok(None) };
        let purpose = match row.get::<_, &str>(4) {
            "directory" => RunnerPurpose::Directory,
            "release" => RunnerPurpose::Release,
            "join" => RunnerPurpose::Join,
            _ => RunnerPurpose::Claim,
        };
        Ok(Some(RunnerPrincipal {
            org_id: parse(row.get::<_, &str>(0))?,
            install_id: parse(row.get::<_, &str>(1))?,
            runner_id: row.get::<_, Option<&str>>(2).map(parse).transpose()?,
            group_id: row.get::<_, Option<&str>>(3).map(parse).transpose()?,
            purpose,
            kind: parse(row.get::<_, &str>(5))?,
        }))
    }

    async fn heartbeat(
        &self,
        install: &RunnerInstallId,
        heartbeat: &RunnerHeartbeatRequest,
        now_ms: i64,
    ) -> Result<(), RunnerError> {
        let mut conn = self.conn().await?;
        conn.begin(crate::execution::READ_COMMITTED)
            .await
            .map_err(store)?;
        let result = async {
            let c = conn.client();
            c.execute(
                "UPDATE runbook.runner_installs SET last_heartbeat_at_ms = $2, \
                 version = coalesce($3, version) WHERE id = $1",
                &[&install.as_str(), &now_ms, &heartbeat.version],
            )
            .await?;
            if heartbeat.config_review_v1 == Some(true) {
                c.execute("INSERT INTO runbook.runner_review_support(install_id) VALUES ($1) ON CONFLICT DO NOTHING", &[&install.as_str()]).await?;
            }
            for group in &heartbeat.groups {
                c.execute(
                    "UPDATE runbook.runner_groups SET name = $3 WHERE id = $1 AND install_id = $2",
                    &[&group.id.as_str(), &install.as_str(), &group.name],
                )
                .await?;
            }
            for runner in &heartbeat.runners {
                let function_capability = runner.functions.as_ref().map(|capability| {
                    serde_json::to_string(capability).expect("serializable function capability")
                });
                let restricted = match &runner.function_restrictions {
                    Some(limits) => restricted_capability(c, install, &runner.id, limits).await?,
                    None => None,
                };
                let error = runner.function_error.map(|e| serde_json::to_string(&e).expect("enum"));
                if matches!(runner.status.as_str(), "unobserved" | "offline") {
                    // Also handle older replicas that decided "offline" locally.
                    // A miss cannot refresh liveness or undo a peer's recent success.
                    let updated = c.execute(
                        "UPDATE runbook.runner_runners SET
                            status = CASE WHEN last_heartbeat_at_ms > $3 THEN status ELSE 'offline' END,
                            decision_v1 = CASE WHEN last_heartbeat_at_ms > $3 THEN decision_v1 ELSE false END,
                            function_inactive_since_ms = CASE WHEN last_heartbeat_at_ms > $3
                                THEN function_inactive_since_ms ELSE coalesce(function_inactive_since_ms, $4) END,
                            function_capability = CASE WHEN $5 THEN $6 ELSE function_capability END,
                            function_seen_at_ms = CASE WHEN $5 AND $6::text IS NULL THEN NULL ELSE function_seen_at_ms END,
                            function_catalog_since_ms = NULL,
                            function_error = coalesce($7, function_error)
                         WHERE id=$1 AND install_id=$2 AND kind='native'",
                        &[&runner.id.as_str(), &install.as_str(), &now_ms.saturating_sub(WORKER_OFFLINE_MS),
                          &now_ms, &runner.function_restrictions.is_some(), &restricted, &error],
                    ).await?;
                    if updated > 0 || runner.status == "unobserved" {
                        continue;
                    }
                    // Anthropic coordinators self-report, without a worker probe.
                }
                c.execute(
                    "UPDATE runbook.runner_runners SET status = $3, running = $4, capacity = $5, \
                     last_heartbeat_at_ms = $6, decision_v1 = $7, version = coalesce($8, version),
                     sandbox_isolation = CASE WHEN $9::text IS NOT NULL THEN $14 ELSE coalesce($14, sandbox_isolation) END,
                     function_error = $13,
                     function_inactive_since_ms = CASE WHEN $3 <> 'ready' OR $5 = 0
                        THEN coalesce(function_inactive_since_ms, $6) END,
                     function_seen_at_ms = CASE WHEN kind <> 'native' OR ($11 AND $12::text IS NULL) THEN NULL
                        WHEN $9::text IS NOT NULL THEN $6
                        WHEN function_capability IS NULL THEN NULL
                        ELSE coalesce(function_seen_at_ms, last_heartbeat_at_ms) END,
                     function_catalog_since_ms = CASE
                        WHEN kind <> 'native' OR $3 <> 'ready' OR $5 = 0 OR $9::text IS NULL THEN NULL
                        WHEN function_seen_at_ms > $10
                            AND function_capability::jsonb->'catalog' = $9::text::jsonb->'catalog'
                            AND function_capability::jsonb->'environments' = $9::text::jsonb->'environments'
                        THEN coalesce(function_catalog_since_ms, $6) ELSE $6 END,
                     function_capability = CASE WHEN kind <> 'native' THEN NULL
                        WHEN $11 THEN $12 ELSE coalesce($9, function_capability) END \
                     WHERE id = $1 AND install_id = $2",
                    &[
                        &runner.id.as_str(),
                        &install.as_str(),
                        &runner.status,
                        &i32_of(runner.running),
                        &i32_of(runner.capacity),
                        &now_ms,
                        &(runner.decision_contract == Some(RUNNER_DECISION_CONTRACT)),
                        &runner.version,
                        &function_capability,
                        &now_ms.saturating_sub(runbook_core::runners::HEARTBEAT_STALE_MS),
                        &runner.function_restrictions.is_some(), &restricted, &error,
                        &runner.sandbox_isolation.map(SandboxIsolation::as_str),
                    ],
                )
                .await?;
            }
            Ok::<_, tokio_postgres::Error>(())
        }
        .await;
        match result {
            Ok(()) => conn.commit().await.map_err(store),
            Err(e) => {
                conn.rollback().await;
                Err(store(e))
            }
        }
    }

    async fn status(
        &self,
        org: &OrganizationId,
        now_ms: i64,
    ) -> Result<RunnerStatusView, RunnerError> {
        let conn = self.conn().await?;
        let c = conn.client();
        registry_status(c, org, now_ms).await
    }

    async fn set_vault_identity(
        &self,
        org: &OrganizationId,
        owner: &UserId,
        key: &str,
        now_ms: i64,
    ) -> Result<(), RunnerError> {
        let conn = self.conn().await?;
        let inserted = conn.client().execute(
            "WITH recorded AS (
                 INSERT INTO runbook.runner_vault_identity_history (install_id, public_key, changed_by, changed_at_ms)
                 SELECT id, $2, $3, $4 FROM runbook.runner_installs WHERE org_id = $1
                 RETURNING sequence, install_id, public_key, changed_by, changed_at_ms
             )
             INSERT INTO runbook.runner_vault_identity_audit
               (sequence, install_id, org_id, action, actor, public_key, occurred_at_ms)
             SELECT sequence, install_id, $1, 'runner.vault_identity_changed', changed_by, public_key, changed_at_ms
             FROM recorded",
            &[&org.as_str(), &key, &owner.as_str(), &now_ms],
        ).await.map_err(store)?;
        if inserted != 1 {
            return Err(RunnerError::NotFound);
        }
        Ok(())
    }

    async fn set_group_projects(
        &self,
        org: &OrganizationId,
        group: &RunnerGroupId,
        projects: &GroupProjects,
        actor: &str,
        now_ms: i64,
        proposal_id: Option<&str>,
    ) -> Result<(), RunnerError> {
        let mut conn = self.conn().await?;
        conn.begin(crate::execution::READ_COMMITTED)
            .await
            .map_err(store)?;
        let all = matches!(projects, GroupProjects::All);
        let result = async {
            let c = conn.client();
            if c.query_opt(
                "SELECT id FROM runbook.runner_groups WHERE id = $1 AND org_id = $2 FOR UPDATE",
                &[&group.as_str(), &org.as_str()],
            ).await.map_err(store)?.is_none() {
                return Err(RunnerError::NotFound);
            }
            // A retry after the core committed must not replay access over a
            // newer edit or emit another audit entry.
            if let Some(proposal) = proposal_id
                && c.query_opt(
                    "SELECT 1 FROM runbook.runner_group_access_audit WHERE org_id = $1 AND proposal_id = $2",
                    &[&org.as_str(), &proposal],
                ).await.map_err(store)?.is_some()
            {
                return Ok(());
            }
            c.execute(
                "UPDATE runbook.runner_groups SET all_projects = $2 WHERE id = $1",
                &[&group.as_str(), &all],
            ).await.map_err(store)?;
            c.execute(
                "DELETE FROM runbook.runner_group_projects WHERE group_id = $1",
                &[&group.as_str()],
            )
            .await
            .map_err(store)?;
            for project in projects.listed() {
                c.execute(
                    "INSERT INTO runbook.runner_group_projects (group_id, project_id) VALUES ($1, $2) \
                     ON CONFLICT DO NOTHING",
                    &[&group.as_str(), &project.as_str()],
                )
                .await
                .map_err(store)?;
            }
            c.execute(
                "INSERT INTO runbook.runner_group_access_audit \
                 (group_id, org_id, actor, all_projects, project_ids, occurred_at_ms, proposal_id) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7)",
                &[
                    &group.as_str(),
                    &org.as_str(),
                    &actor,
                    &all,
                    &projects.audit_projects(),
                    &now_ms,
                    &proposal_id,
                ],
            )
            .await
            .map_err(store)?;
            Ok(())
        }
        .await;
        match result {
            Ok(()) => conn.commit().await.map_err(store),
            Err(e) => {
                conn.rollback().await;
                Err(e)
            }
        }
    }

    async fn record_group_projects_proposal(
        &self,
        install: &RunnerInstallId,
        proposal: &str,
        change: &GroupProjectsApproval,
        now_ms: i64,
    ) -> Result<(), RunnerError> {
        let change = serde_json::to_string(change).map_err(|_| {
            RunnerError::Store(runbook_core::StoreError::Backend("postgres.encode_failed"))
        })?;
        let conn = self.conn().await?;
        let inserted = conn.client().execute(
            "WITH expired AS (
                DELETE FROM runbook.runner_group_proposal_intents
                WHERE install_id = $1 AND expires_at_ms <= $5 AND proposal_id <> $2 AND NOT EXISTS(SELECT 1 FROM runbook.runner_group_access_audit a WHERE a.proposal_id=runner_group_proposal_intents.proposal_id)
             )
             INSERT INTO runbook.runner_group_proposal_intents (install_id, proposal_id, change, expires_at_ms)
             VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
            &[&install.as_str(), &proposal, &change, &(now_ms + GROUP_PROJECTS_PROPOSAL_TTL_MS), &now_ms],
        ).await.map_err(store)?;
        if inserted == 0 {
            return Err(RunnerError::Conflict("runner.proposal_id_reused"));
        }
        Ok(())
    }

    async fn group_projects_applied(
        &self,
        org: &OrganizationId,
        proposal: &str,
    ) -> Result<bool, RunnerError> {
        let conn = self.conn().await?;
        Ok(conn.client().query_opt("SELECT 1 FROM runbook.runner_group_access_audit WHERE org_id=$1 AND proposal_id=$2",&[&org.as_str(),&proposal]).await.map_err(store)?.is_some())
    }
    async fn group_projects_proposal(
        &self,
        install: &RunnerInstallId,
        proposal: &str,
        now_ms: i64,
    ) -> Result<Option<GroupProjectsApproval>, RunnerError> {
        let conn = self.conn().await?;
        conn.client()
            .query_opt(
                "SELECT change FROM runbook.runner_group_proposal_intents
             WHERE install_id = $1 AND proposal_id = $2 AND (expires_at_ms > $3 OR EXISTS(SELECT 1 FROM runbook.runner_group_access_audit a JOIN runbook.runner_installs i ON i.org_id=a.org_id WHERE i.id=$1 AND a.proposal_id=$2))",
                &[&install.as_str(), &proposal, &now_ms],
            )
            .await
            .map_err(store)?
            .map(|row| {
                serde_json::from_str(row.get::<_, &str>(0)).map_err(|_| {
                    RunnerError::Store(runbook_core::StoreError::Backend("postgres.decode_failed"))
                })
            })
            .transpose()
    }

    async fn install_of(&self, org: &OrganizationId) -> Result<Option<InstallRecord>, RunnerError> {
        let conn = self.conn().await?;
        install_row(conn.client(), org).await
    }

    async fn runner_assignment(
        &self,
        install: &RunnerInstallId,
        runner: &RunnerId,
    ) -> Result<Option<(RunnerGroupId, RunnerKind)>, RunnerError> {
        let conn = self.conn().await?;
        conn.client()
            .query_opt(
                "SELECT group_id, kind FROM runbook.runner_runners WHERE id = $1 AND install_id = $2",
                &[&runner.as_str(), &install.as_str()],
            )
            .await
            .map_err(store)?
            .map(|row| Ok((parse(row.get::<_, &str>(0))?, parse(row.get::<_, &str>(1))?)))
            .transpose()
    }

    async fn runner_supports_decisions(
        &self,
        install: &RunnerInstallId,
        runner: &RunnerId,
        since: i64,
    ) -> Result<bool, RunnerError> {
        let conn = self.conn().await?;
        Ok(conn
            .client()
            .query_opt(
                "SELECT 1 FROM runbook.runner_runners WHERE install_id = $1 AND id = $2
             AND decision_v1 AND last_heartbeat_at_ms > $3",
                &[&install.as_str(), &runner.as_str(), &since],
            )
            .await
            .map_err(store)?
            .is_some())
    }

    async fn ready_steps(
        &self,
        install: &RunnerInstallId,
        group: &RunnerGroupId,
        project: Option<&ProjectId>,
        after: Option<(i64, &StepRunId)>,
        limit: u64,
        protocols: runbook_core::runners::ReadyProtocols,
    ) -> Result<Vec<ReadyStepView>, RunnerError> {
        self.ready_steps_query(install, group, project, after, limit, protocols)
            .await
    }
}
