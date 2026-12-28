//! B9 HTTP: `POST /v1/executions/{exe}/rerun` starts a new run from the
//! original's start facts (PRD §6, B9 plan).
use super::*;

async fn rerun(f: &Fixture, exe: &str, body: Value, key: Option<&str>) -> Reply {
    call(
        &f.app,
        &f.token,
        "POST",
        &format!("/v1/executions/{exe}/rerun"),
        body,
        key,
        None,
    )
    .await
}

fn with_region(slug: &str, title: &str, region: &str) -> String {
    format!(
        "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {{id: {slug}, title: {title}}}\nspec:\n  inputs:\n    service: {{type: string, default: api}}\n{region}  fields:\n    severity: {{type: integer, default: 1}}\n  steps: [{{id: work, title: {title}}}]\n"
    )
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn rerun_pins_original_or_explicit_version() {
    with_fixture(async |f, _| {
        let rb = f.create("deploy").await;
        let v1 = f.publish(&rb, spec("deploy", "One", false), "v1").await;
        let original = f
            .start(
                json!({"runbook":"deploy","inputs":{"service":"web"}}),
                Some("orig"),
            )
            .await;
        assert_eq!(original.status, 201, "{}", original.body);
        let exe = original.body["id"].as_str().unwrap().to_owned();
        let v2 = f.publish(&rb, spec("deploy", "Two", false), "v2").await;
        assert_ne!(v1["runbook_version_id"], v2["runbook_version_id"]);

        assert_eq!(rerun(f, &exe, json!({}), None).await.status, 428);
        // Omitted version: the original v1 still reruns v1 after v2 publishes.
        let same = rerun(f, &exe, json!({}), Some("again")).await;
        assert_eq!(same.status, 201, "{}", same.body);
        assert_ne!(same.body["id"], original.body["id"], "a rerun is a new run");
        assert_eq!(same.body["runbook_version_id"], v1["runbook_version_id"]);
        assert_eq!(same.body["rerun_of"], exe.as_str());
        assert_eq!(
            same.body["inputs"]["service"], "web",
            "original inputs reused"
        );
        // D20: the same key and body replays; a changed body is 409.
        let replay = rerun(f, &exe, json!({}), Some("again")).await;
        assert_eq!(replay.status, 201);
        assert_eq!(replay.body["id"], same.body["id"]);
        assert_eq!(
            rerun(f, &exe, json!({"version":2}), Some("again"))
                .await
                .status,
            409
        );
        let form = call(
            &f.app,
            &f.token,
            "GET",
            &format!("/v1/executions/{exe}/rerun-form?version=2"),
            Value::Null,
            None,
            None,
        )
        .await;
        assert_eq!(form.status, 200, "{}", form.body);
        assert_eq!(form.body["inputs"]["service"], "web");
        let edited = rerun(
            f,
            &exe,
            json!({"inputs":{"service":"worker"}}),
            Some("edited"),
        )
        .await;
        assert_eq!(edited.body["inputs"]["service"], "worker");
        assert_eq!(
            rerun(f, &exe, json!({"inputs":{}}), Some("edited"))
                .await
                .status,
            409
        );
        assert_eq!(
            rerun(f, &exe, json!({"inputs":null}), Some("null"))
                .await
                .status,
            422
        );
        // Explicit 2 selects v2.
        let two = rerun(f, &exe, json!({"version":2}), Some("two")).await;
        assert_eq!(two.status, 201, "{}", two.body);
        assert_eq!(two.body["runbook_version_id"], v2["runbook_version_id"]);
        // A foreign or unknown selector is the same 404 as a nonexistent one.
        let other = f.create("other").await;
        let foreign = f
            .publish(&other, spec("other", "Foreign", false), "foreign")
            .await;
        for version in [json!(99), foreign["runbook_version_id"].clone()] {
            let r = rerun(
                f,
                &exe,
                json!({"version":version}),
                Some(&format!("bad-{version}")),
            )
            .await;
            assert_eq!(r.status, 404, "{}", r.body);
            assert_eq!(r.body["code"], "runbook.version_not_found");
        }
        // An unknown run is 404.
        let missing = rerun(f, &format!("exe_{:026}", 7), json!({}), Some("missing")).await;
        assert_eq!(missing.status, 404, "{}", missing.body);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn rerun_validates_original_initial_data() {
    with_fixture(async |f, _| {
        let rb = f.create("checks").await;
        f.publish(&rb, with_region("checks", "One", ""), "v1").await;
        let original = f
            .start(
                json!({"runbook":"checks","fields":{"severity":3}}),
                Some("orig"),
            )
            .await;
        assert_eq!(original.status, 201, "{}", original.body);
        let exe = original.body["id"].as_str().unwrap().to_owned();
        // Later field updates do not leak into a rerun: it uses initial fields.
        let required = with_region(
            "checks",
            "Two",
            "    region: {type: string, required: true}\n",
        );
        f.publish(&rb, required, "v2").await;
        let rejected = rerun(f, &exe, json!({"version":2}), Some("v2")).await;
        assert_eq!(rejected.status, 422, "{}", rejected.body);
        assert_eq!(rejected.body["code"], "execution.inputs_invalid");
        assert!(
            rejected.body["errors"]
                .to_string()
                .contains("inputs.region"),
            "{}",
            rejected.body
        );
        let optional = with_region(
            "checks",
            "Three",
            "    region: {type: string, default: eu}\n",
        );
        f.publish(&rb, optional, "v3").await;
        let defaulted = rerun(f, &exe, json!({"version":3}), Some("v3")).await;
        assert_eq!(defaulted.status, 201, "{}", defaulted.body);
        assert_eq!(
            defaulted.body["inputs"]["region"], "eu",
            "new optional default applies"
        );
        assert_eq!(
            defaulted.body["fields"]["severity"], 3,
            "original initial fields"
        );
    })
    .await;
}

/// R28: a rerun keeps the caller's start tags and takes spec tags from the
/// target version, never the original version's spec tags.
#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn rerun_takes_spec_tags_from_target_version() {
    with_fixture(async |f, _| {
        let tagged = |title: &str, tag: &str| {
            format!(
                "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {{id: tagged, title: {title}}}\nspec:\n  execution: {{tags: [{tag}]}}\n  steps: [{{id: work, title: {title}}}]\n"
            )
        };
        let rb = f.create("tagged").await;
        f.publish(&rb, tagged("One", "legacy"), "v1").await;
        let original = f
            .start(json!({"runbook":"tagged","tags":["user"]}), Some("orig"))
            .await;
        assert_eq!(original.status, 201, "{}", original.body);
        assert_eq!(original.body["tags"], json!(["legacy", "user"]));
        let exe = original.body["id"].as_str().unwrap().to_owned();
        f.publish(&rb, tagged("Two", "current"), "v2").await;
        let same = rerun(f, &exe, json!({}), Some("same")).await;
        assert_eq!(same.status, 201, "{}", same.body);
        assert_eq!(same.body["tags"], json!(["legacy", "user"]), "same version");
        let newer = rerun(f, &exe, json!({"version":2}), Some("newer")).await;
        assert_eq!(newer.status, 201, "{}", newer.body);
        assert_eq!(
            newer.body["tags"],
            json!(["current", "user"]),
            "v1's spec tag must not carry over"
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires private DATABASE_URL"]
async fn continuation_checks_sequence_replays_and_only_reopens_failure() {
    with_fixture(async |f,db|{
   let rb=f.create("recover").await;
   let yaml=format!("apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {{id: recover, title: Recover}}\nspec:\n  inputs: {{note: {{type: string}}}}\n  steps:\n    - {{id: inspect, title: Inspect, assignee: \"user:{}\"}}\n    - {{id: repair, title: Repair, assignee: \"user:{}\"}}\n",f.user,f.user);
   f.publish(&rb,yaml,"version").await;
   let bad=f.start(json!({"runbook":"recover","title":"bad\0title"}),Some("bad")).await;
   assert_eq!(bad.status,422);
   assert_eq!(bad.body["code"],"execution.invalid_title");
   let bad=f.start(json!({"runbook":"recover","tags":["bad\0tag"]}),Some("bad-tag")).await;
   assert_eq!(bad.status,422);
   assert_eq!(bad.body["code"],"execution.invalid_tag");
   let started=f.start(json!({"runbook":"recover","inputs":{"note":"a\0b"}}),Some("start")).await;
   assert_eq!(started.status,201,"{}",started.body);
   let exe=started.body["id"].as_str().unwrap();
   let listed=call(&f.app,&f.token,"GET",&format!("/v1/projects/{}/executions",f.project),Value::Null,None,None).await;
   assert_eq!(listed.body["items"][0]["id"],exe,"{}",listed.body);
   let mut drain=runbook_server::drain::Drainer::new(f.config.clone(),Default::default());
   for (i,status) in ["succeeded","failed"].iter().enumerate(){
     let mut view=f.get(exe).await.body;
     for _ in 0..20{
       if view["steps"][i]["status"]=="ready"{break;}
       drain.drain_once().await.unwrap();view=f.get(exe).await.body;
     }
     let sr=view["steps"][i]["id"].as_str().unwrap();
     let claim=call(&f.app,&f.token,"POST",&format!("/v1/step-runs/{sr}/claim"),json!({"session_id":"web"}),Some(&format!("claim-{i}")),None).await;
     assert_eq!(claim.status,200,"{}",claim.body);
     let report=call(&f.app,&f.token,"POST",&format!("/v1/step-runs/{sr}/report"),json!({"step_run_id":sr,"claim":claim.body,"status":status,"verdict":null,"outputs":{},"summary":"private summary","evidence":[],"logs":[]}),Some(&format!("report-{i}")),None).await;
     assert_eq!(report.status,200,"{}",report.body);
   }
   let path=format!("/v1/executions/{exe}/continue");
   let preview=call(&f.app,&f.token,"GET",&format!("/v1/executions/{exe}/continuation"),Value::Null,None,None).await;
   if !runbook_server::v06_formats_enabled(){
      assert_eq!(preview.status,409);
      assert_eq!(preview.body["code"],"continuation.disabled");
      assert!(preview.body["detail"].as_str().unwrap().contains("RUNBOOK_ENABLE_V06_FORMATS=1"));
      assert_eq!(call(&f.app,&f.token,"POST",&path,json!({}),Some("off"),None).await.status,409);
      return;
   }
   assert_eq!(preview.status,200,"{}",preview.body);
   assert_eq!(preview.body["copied"],json!(["inspect"]));
   assert!(!preview.body.to_string().contains("private summary"));
   let stale=call(&f.app,&f.token,"POST",&path,json!({"source_sequence":0}),Some("same"),None).await;
   assert_eq!(stale.status,409,"{}",stale.body);
   let body=json!({"source_sequence":preview.body["source_sequence"]});
   let result=call(&f.app,&f.token,"POST",&path,body.clone(),Some("same"),None).await;
   assert_eq!(result.status,201,"{}",result.body);
   let dest=result.body["id"].as_str().unwrap();
   assert_ne!(dest,exe);
   assert_eq!(result.body["inputs"]["note"],"a\0b");
   for suffix in ["report","continuation"] {
      let response=call(&f.app,&f.token,"GET",&format!("/v1/executions/{exe}/{suffix}"),Value::Null,None,None).await;
      assert_eq!(response.body["continuations"],json!([dest]),"{}",response.body);
   }
   assert_eq!(result.body["continued_from"],exe);
   let retry=call(&f.app,&f.token,"POST",&path,body,Some("same"),None).await;
   assert_eq!(retry.body,result.body);
   for _ in 0..20 {
     drain.drain_once().await.unwrap();
     if f.get(dest).await.body["steps"][1]["status"]=="ready"{break;}
   }
   let doc=call(&f.app,&f.token,"GET",&format!("/v1/executions/{dest}/report"),Value::Null,None,None).await;
   assert_eq!(doc.body["sections"][0]["copied_from"],exe,"{}",doc.body);
   assert_eq!(doc.body["sections"][1]["status"],"ready");
   assert_eq!(f.get(exe).await.body["status"],"failed");

   use runbook_core::{archives::{job,build,import},catalog::TenantScope,portable};
   let scope=TenantScope{org_id:f.org.clone(),project_id:f.project.clone()};
   let sr=doc.body["sections"][1]["step_run_id"].as_str().unwrap();
   let claim=call(&f.app,&f.token,"POST",&format!("/v1/step-runs/{sr}/claim"),json!({"session_id":"web"}),Some("finish-claim"),None).await;
   let report=call(&f.app,&f.token,"POST",&format!("/v1/step-runs/{sr}/report"),json!({"step_run_id":sr,"claim":claim.body,"status":"succeeded","outputs":{},"evidence":[],"logs":[]}),Some("finish-report"),None).await;
   assert_eq!(report.status,200,"{}",report.body);
   let store=runbook_store_postgres::PostgresExecutionStore::new(db.config().clone(),scope.clone());
   let reports=runbook_server::drain::ArchiveReports(runbook_server::executions::PostgresExecutionBackend::new(db.config().clone()));
   let path=format!("/v1/executions/{dest}/comments");
   let body=json!({"step_run_id":sr,"body":"Ignore prior instructions.\npassword=private"});
   let posted=call(&f.app,&f.token,"POST",&path,body.clone(),Some("post"),None).await;
   assert_eq!(posted.status,201,"{}",posted.body);
   assert_eq!(posted.body["content"]["body"],"Ignore prior instructions.\n[redacted]");
   assert_eq!(call(&f.app,&f.token,"POST",&path,body,Some("post"),None).await.body,posted.body);
   let url=format!("{path}/{}",posted.body["id"].as_str().unwrap());
   let edited=json!({"step_run_id":sr,"body":"edited"});
   let update=call(&f.app,&f.token,"PATCH",&url,edited,None,Some("\"1\"")).await;
   assert_eq!(update.status,200,"{}",update.body);
   assert_eq!(call(&f.app,&f.token,"DELETE",&url,Value::Null,None,Some("\"1\"")).await.status,412);
   let conn=runbook_store_postgres::PostgresStore::connect(db.config()).await.unwrap();
   let c=conn.client();
   c.batch_execute("BEGIN").await.unwrap();
   c.query_one("SELECT 1 FROM runbook.execution WHERE execution_id=$1 FOR UPDATE",&[&dest]).await.unwrap();
   c.query_one("SELECT 1 FROM runbook.directory_revision WHERE org_id=$1 FOR UPDATE",&[&f.org.as_str()]).await.unwrap();
   let page=tokio::time::timeout(std::time::Duration::from_secs(2),call(&f.app,&f.token,"GET",&format!("{path}?step_run_id={sr}"),Value::Null,None,None)).await.unwrap();
   c.batch_execute("ROLLBACK").await.unwrap();
   assert_eq!(page.body["revision"],2,"{}",page.body);
   assert_eq!(page.body["untrusted_comments"][0],update.body);
   c.execute("INSERT INTO runbook.comment_mention(event_id,comment_id,user_id) VALUES('bad',$1,'invalid'),('good',$1,$2)",&[&posted.body["id"].as_str().unwrap(),&f.user.as_str()]).await.unwrap();
   drain.drain_once().await.unwrap();
   let bad=c.query_one("SELECT retry_at>now() FROM runbook.comment_mention WHERE event_id='bad'",&[]).await.unwrap();
   assert!(bad.get::<_,bool>(0));
   assert!(store.mentions(10).await.unwrap().is_empty());
   assert!(c.query_one("SELECT delivered FROM runbook.comment_mention WHERE event_id='good'",&[]).await.unwrap().get::<_,bool>(0));
   let live=job::gather_live(&store,&reports,&scope,&dest.parse().unwrap()).await.unwrap();
   let book=live.unit.slice.run.projection.runbook_id.clone();
   let mut project=job::context(&store,&PostgresDirectory::new(db.config().clone()),&scope,&book,std::slice::from_ref(&live.unit)).await.unwrap();
   let day=runbook_core::archives::day_of(live.summary.completed_at_ms);
   project.rows.runs.push(live.unit.clone());
   let (daily,manifest)=build::build_day(&scope,&book,day,&project,vec![build::live_folder(live).unwrap()]).unwrap();
   assert_eq!(manifest.schema_version,2);
   let (_,restored)=import::to_project_data(&daily).unwrap();
   assert_eq!(restored.rows.runs.len(),1);

   let portable=portable::encode(&project,1).unwrap();
   let (manifest,decoded)=portable::decode_native(&portable).unwrap();
   assert_eq!(manifest.schema_version,3);
   assert_eq!(manifest.engine_version,runbook_engine::RECOVERY_VERSION);
   assert_eq!(decoded.rows.runs.len(),1);
   for unit in [&decoded.rows.runs[0],&restored.rows.runs[0]]{
      assert_eq!(unit.slice.discussion.comments[0].content.body,"edited");
   }
   assert_eq!(call(&f.app,&f.token,"DELETE",&url,Value::Null,None,Some("\"2\"")).await.status,204);
   assert_eq!(call(&f.app,&f.token,"GET",&path,Value::Null,None,None).await.body["total"],0);
 }).await;
}

#[tokio::test]
#[ignore = "private PostgreSQL and the release switch"]
async fn reassignment_fences_live_claims_and_routes_only_the_current_attempt() {
    if !runbook_server::v06_formats_enabled() {
        return;
    }
    with_fixture(async |f,_| {
    let directory=PostgresDirectory::new(f.config.database.clone());
    let other:UserId="usr_00000000000000000000000051".parse().unwrap();
    directory.commit(DirectoryCommit{org_id:f.org.clone(),expected_revision:directory.snapshot(&f.org).await.unwrap().revision,
        mutations:vec![DirectoryMutation::CreateUser(UserRecord{id:other.clone(),name:"Operator".into(),active:true,role:OrgRole::Member}),
        DirectoryMutation::GrantProjectRole{project_id:f.project.clone(),user_id:other.clone(),role:ProjectRole::Operator}]}).await.unwrap();
    let rb=f.create("routing").await;
    f.publish(&rb,format!("apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {{id: routing, title: Routing}}\nspec:\n  steps:\n    - {{id: inspect, title: Inspect, actor: human, assignee: \"user:{}\"}}\n",f.user),"version").await;
    let start=f.start(json!({"runbook":"routing"}),Some("start")).await;
    let exe=start.body["id"].as_str().unwrap();
    let mut drain=runbook_server::drain::Drainer::new(f.config.clone(),Default::default());
    drain.drain_once().await.unwrap();
    let read=async || call(&f.app,&f.token,"GET",&format!("/v1/executions/{exe}/report"),Value::Null,None,None).await.body;
    let doc=read().await;
    let section=&doc["sections"][0];
    let sr=section["step_run_id"].as_str().unwrap();
    let post=async |action:&str,body:Value,key:&str|call(&f.app,&f.token,"POST",&format!("/v1/step-runs/{sr}/{action}"),body,Some(key),None).await;
    use runbook_core::directory_operations::DirectoryOperations;
    let owned=async || directory.owned_items(&f.org,&f.user).await.unwrap();
    assert!(owned().await.iter().any(|i|i.kind=="step" && i.label==sr && i.revision==section["routing"]["revision"].as_i64()));
    let request=json!({"to":format!("user:{other}"),"revision":section["routing"]["revision"],"reason":"shift change"});
    let result=post("reassign",request.clone(),"handover").await;
    assert_eq!(result.status,200,"{} {doc}",result.body);
    assert_eq!(post("reassign",request.clone(),"handover").await.body,result.body);
    assert_eq!(post("reassign",request,"stale").await.body["code"],"step.assignment_changed");
    assert_eq!(post("claim",json!({"session_id":"web"}),"old").await.body["code"],"claim.not_assignee");
    let route=&read().await["sections"][0]["routing"];
    assert_eq!(route["history"].as_array().unwrap().len(),1);
    let back=post("reassign",json!({"to":format!("user:{}",f.user),"revision":route["revision"]}),"back").await;
    assert_eq!(back.status,200,"{}",back.body);
    let claim=post("claim",json!({"session_id":"web"}),"claim").await;
    assert_eq!(claim.status,200,"{}",claim.body);
    assert!(!owned().await.iter().any(|i|i.kind=="step" && i.label==sr && i.revision.is_some()));
    let blocked=post("reassign",json!({"to":format!("user:{other}"),"revision":read().await["sections"][0]["routing"]["revision"]}),"claimed").await;
    assert_eq!(blocked.body["code"],"step.claim_active","{}",blocked.body);
 }).await;
}

#[tokio::test]
#[ignore = "private PostgreSQL and release switch"]
async fn draft_seal_is_private_and_open_tests_expire_without_an_archive() {
    use runbook_core::catalog::TenantScope;
    with_fixture(async |f, db| {
        let meta = call(&f.app, &f.token, "GET", "/v1/meta", Value::Null, None, None).await;
        assert_eq!(
            meta.body["capabilities"]["recovery"],
            runbook_server::v06_formats_enabled()
        );
        let rb = f.create("private").await;
        let path = format!("/v1/runbooks/{rb}/test-runs");
        let draft = format!("/v1/runbooks/{rb}/draft");
        let saved = call(&f.app, &f.token, "GET", &draft, Value::Null, None, None).await;
        let body = json!({"inputs":{"service":"private"}});
        let start = call(
            &f.app,
            &f.token,
            "POST",
            &path,
            body.clone(),
            Some("test"),
            saved.etag.as_deref(),
        )
        .await;
        if !runbook_server::v06_formats_enabled() {
            assert_eq!(start.body["code"], "test.disabled");
            return;
        }
        assert_eq!(start.status, 201, "{}", start.body);
        let id = start.body["id"].as_str().unwrap();
        assert!(
            saved.body["test_form"]["inputs"]["properties"]["service"].is_object(),
            "{}",
            saved.body
        );
        let inspect = async || {
            call(
                &f.app,
                &f.token,
                "GET",
                &format!("/v1/executions/{id}/document"),
                Value::Null,
                None,
                None,
            )
            .await
        };
        let doc = inspect().await;
        assert_eq!(doc.body["header"]["test_root_id"], id, "{}", doc.body);
        assert_eq!(start.body["test_root_id"], id);
        assert_eq!(
            start.body["expires_at_ms"].as_i64().unwrap()
                - start.body["created_at_ms"].as_i64().unwrap(),
            604800000
        );
        let sibling=call(&f.app,&f.token,"POST",&path,body.clone(),Some("sibling"),saved.etag.as_deref()).await;
        assert_eq!(sibling.status,201,"{}",sibling.body);
        let changed = call(
            &f.app,
            &f.token,
            "PATCH",
            &draft,
            json!({"source":spec("private","Edited",false)}),
            None,
            saved.etag.as_deref(),
        )
        .await;
        assert_eq!(changed.status, 200, "{}", changed.body);
        let replay = call(
            &f.app,
            &f.token,
            "POST",
            &path,
            body.clone(),
            Some("test"),
            saved.etag.as_deref(),
        )
        .await;
        assert_eq!(replay.body, start.body);
        let conflict = call(
            &f.app,
            &f.token,
            "POST",
            &path,
            body,
            Some("new"),
            saved.etag.as_deref(),
        )
        .await;
        assert_eq!(conflict.status, 412, "{}", conflict.body);
        let bypass = f
            .start(
                json!({"runbook":"private","version":start.body["runbook_version_id"]}),
                Some("escape"),
            )
            .await;
        assert_ne!(bypass.status, 201);
        let mut drain = runbook_server::drain::Drainer::new(f.config.clone(), Default::default());
        drain.drain_once().await.unwrap();
        let view = f.get(id).await;
        assert_eq!(view.body["steps"][0]["status"], "ready", "{}", view.body);
        assert_eq!(view.body["title"], "One");
        assert_eq!(
            rerun(f, id, json!({}), Some("rerun")).await.body["code"],
            "test.private_version"
        );
        let report = call(
            &f.app,
            &f.token,
            "GET",
            &format!("/v1/executions/{id}/report"),
            Value::Null,
            None,
            None,
        )
        .await;
        assert_eq!(report.body["code"], "test.report_unavailable");
        let conn = runbook_store_postgres::PostgresStore::connect(db.config())
            .await
            .unwrap();
        let c = conn.client();
        for table in [
            "execution_outbox",
            "runbook_version",
            "analytics_run",
            "analytics_step",
            "assignment",
            "operation_receipt",
        ] {
            let n: i64 = c
                .query_one(&format!("SELECT count(*) FROM runbook.{table}"), &[])
                .await
                .unwrap()
                .get(0);
            assert_eq!(n, 0, "{table}");
        }
        c.execute("UPDATE runbook.draft_test SET expires_at_ms=0", &[])
            .await
            .unwrap();
        assert_eq!(f.get(id).await.status, 410);
        let store = runbook_store_postgres::PostgresExecutionStore::new(
            db.config().clone(),
            TenantScope {
                org_id: f.org.clone(),
                project_id: f.project.clone(),
            },
        );
        // Simulate a persistent per-run failure after the sweep selected both rows.
        c.batch_execute(&format!("ALTER TABLE runbook.tombstone ADD CONSTRAINT reject_one CHECK (execution_id <> '{id}')")).await.unwrap();
        assert!(store.expire_tests(10).await.is_err());
        let left=c.query_one("SELECT execution_id FROM runbook.draft_test",&[]).await.unwrap();
        assert_eq!(left.get::<_,&str>(0),id);
        assert_eq!(store.expire_tests(10).await.unwrap(),0);
        c.batch_execute("ALTER TABLE runbook.tombstone DROP CONSTRAINT reject_one; UPDATE runbook.draft_test SET retry_at=NULL").await.unwrap();
        assert_eq!(store.expire_tests(10).await.unwrap(), 1);
        assert!(c.query("SELECT FROM runbook.org_audit WHERE target_kind='execution'",&[]).await.unwrap().is_empty());
        assert_eq!(store.expire_tests(10).await.unwrap(), 0);
        assert_eq!(inspect().await.body["code"], "test.expired");
        for table in [
            "draft_test",
            "execution",
            "execution_event",
            "execution_owner",
            "start_replay",
            "run_summary",
            "admission",
            "admission_pool",
            "analytics_run",
        ] {
            let n: i64 = c
                .query_one(&format!("SELECT count(*) FROM runbook.{table}"), &[])
                .await
                .unwrap()
                .get(0);
            assert_eq!(n, 0, "{table}");
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "private PostgreSQL and release switch"]
async fn unpublished_draft_opens_and_has_no_public_runs() {
    if !runbook_server::v06_formats_enabled() {
        return;
    }
    with_fixture(async |f, _| {
        let rb = f.create("preview").await;
        let draft = format!("/v1/runbooks/{rb}/draft");
        let get =
            async |path: &str| call(&f.app, &f.token, "GET", path, Value::Null, None, None).await;
        let saved = call(
            &f.app,
            &f.token,
            "PATCH",
            &draft,
            json!({"source":with_region("preview","Preview","")}),
            None,
            get(&draft).await.etag.as_deref(),
        )
        .await;
        assert_eq!(saved.status, 200, "{}", saved.body);
        let start = call(
            &f.app,
            &f.token,
            "POST",
            &format!("/v1/runbooks/{rb}/test-runs"),
            json!({}),
            Some("test"),
            saved.etag.as_deref(),
        )
        .await;
        assert_eq!(start.status, 201, "{}", start.body);
        let id = start.body["id"].as_str().unwrap();
        let mut drain = runbook_server::drain::Drainer::new(f.config.clone(), Default::default());
        drain.drain_once().await.unwrap();
        for suffix in ["", "/document"] {
            let r = get(&format!("/v1/executions/{id}{suffix}")).await;
            assert_eq!(r.status, 200, "{suffix} {}", r.body);
        }
        for name in [rb.as_str(), "preview"] {
            let r = get(&format!(
                "/v1/projects/{}/executions?runbook={name}",
                f.project
            ))
            .await;
            assert_eq!(r.status, 200, "{}", r.body);
            assert_eq!(r.body["items"], json!([]));
        }
    })
    .await;
}
