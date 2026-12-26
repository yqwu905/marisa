use super::*;

fn lookup(c: &Connection, project: &str, id_or_key: &str) -> Result<Option<Value>> {
    let doc: Option<String> = c
        .query_row(
            "SELECT doc FROM experiments WHERE project=?1 AND (id=?2 OR key=?2)",
            params![project, id_or_key],
            |row| row.get(0),
        )
        .optional()?;
    Ok(doc.map(|s| serde_json::from_str(&s)).transpose()?)
}

impl Db {
    pub fn experiments(&self, project: &str) -> Result<Vec<ProjectExperiment>> {
        let docs = strings(
            &self.0.lock(),
            "SELECT doc FROM experiments WHERE project=?1 ORDER BY rowid",
            project,
        )?;
        docs.into_iter()
            .map(|doc| Ok(serde_json::from_str(&doc)?))
            .collect()
    }

    pub fn experiment(&self, project: &str, id_or_key: &str) -> Result<Option<Value>> {
        lookup(&self.0.lock(), project, id_or_key)
    }

    pub fn save_experiment(
        &self,
        project: &str,
        existing: Option<&str>,
        changes: &Value,
    ) -> Result<Value> {
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let base = if let Some(id_or_key) = existing {
            lookup(&tx, project, id_or_key)?.context("找不到实验")?
        } else {
            let sequence: i64 = tx.query_row(
                "INSERT INTO experiment_sequences(project,n) VALUES(?1,1)
                 ON CONFLICT(project) DO UPDATE SET n=n+1 RETURNING n",
                [project],
                |row| row.get(0),
            )?;
            json!({
                "id": id(), "key": format!("EXP-{sequence}"), "projectId": project,
                "parentId": null, "status": "planned", "name": "", "machine": "",
                "conclusion": "", "swanLabUrl": "", "metrics": {}, "createdAt": now(),
            })
        };
        let row = patch(
            base,
            changes,
            &[
                "name",
                "parentId",
                "status",
                "conclusion",
                "machine",
                "swanLabUrl",
                "metrics",
            ],
        )?;
        let mut experiment: ProjectExperiment = serde_json::from_value(with_updated(row))?;
        experiment.name = experiment.name.trim().to_owned();
        experiment.swan_lab_url = experiment.swan_lab_url.trim().to_owned();
        ensure!(!experiment.name.is_empty(), "实验名称不能为空");
        if !experiment.swan_lab_url.is_empty() {
            let url =
                reqwest::Url::parse(&experiment.swan_lab_url).context("无效的 SwanLab 链接")?;
            ensure!(
                matches!(url.scheme(), "http" | "https")
                    && url.has_host()
                    && !experiment.swan_lab_url.chars().any(char::is_control),
                "无效的 SwanLab 链接"
            );
        }
        for (name, value) in &experiment.metrics {
            ensure!(!name.trim().is_empty(), "指标名称不能为空");
            ensure!(
                value.is_number() || value.is_string(),
                "指标值应为数字或文本"
            );
        }
        if let Some(parent) = &experiment.parent_id {
            let parent = lookup(&tx, project, parent)?.context("找不到父实验")?;
            let parent_id = field(&parent, "id")?;
            let cycle: bool = tx.query_row(
                "WITH RECURSIVE ancestors(id) AS (
                   VALUES(?1) UNION
                   SELECT e.parent FROM experiments e JOIN ancestors a ON e.id=a.id
                 ) SELECT EXISTS(SELECT 1 FROM ancestors WHERE id=?2)",
                params![parent_id, experiment.id],
                |row| row.get(0),
            )?;
            ensure!(!cycle, "实验关系不能成环");
            experiment.parent_id = Some(parent_id.to_owned());
        }
        let result = serde_json::to_value(&experiment)?;
        Self::save(&tx, Experiments, &experiment.id, &result)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn delete_experiment(&self, project: &str, id_or_key: &str) -> Result<bool> {
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(row) = lookup(&tx, project, id_or_key)? else {
            return Ok(false);
        };
        let id = field(&row, "id")?;
        // Splice out this node only. Deleting a root promotes each child to a root.
        tx.execute(
            "UPDATE experiments SET doc=json_set(doc,'$.parentId',?1,'$.updatedAt',?2)
             WHERE parent=?3 AND project=?4",
            params![row["parentId"].as_str(), now(), id, project],
        )?;
        tx.execute("DELETE FROM experiments WHERE id=?1", [id])?;
        tx.commit()?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn experiment_tree_is_scoped_persistent_and_acyclic() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("marisa.db");
        let db = Db::open(&path)?;
        let a = db.project(None, &json!({"name":"A"}), &ApprovalMode::Auto)?;
        let b = db.project(None, &json!({"name":"B"}), &ApprovalMode::Auto)?;
        let (a, b) = (field(&a, "id")?, field(&b, "id")?);
        for invalid in [
            json!({"name": " "}),
            json!({"name": "run", "swanLabUrl":"javascript:alert(1)"}),
            json!({"name": "run", "status":"bad"}),
            json!({"name": "run", "metrics":{"":1}}),
            json!({"name": "run", "metrics":{"loss":[2]}}),
        ] {
            assert!(db.save_experiment(a, None, &invalid).is_err());
        }
        let first = db.save_experiment(a, None, &json!({"name":" Baseline "}))?;
        let first_id = field(&first, "id")?;
        assert_eq!(first["key"], "EXP-1");
        assert_eq!(first["name"], "Baseline");
        assert_eq!(first["status"], "planned");
        let second = db.save_experiment(a, None, &json!({"name":"Ablation","parentId":"EXP-1"}))?;
        assert_eq!(second["parentId"], first_id);
        let third = db.save_experiment(
            a,
            None,
            &json!({
                "name":"Fine-tune", "parentId":second["id"], "machine":"gpu01",
                "swanLabUrl":"https://swanlab.cn/run", "metrics":{"loss":0.12,"acc":"93%"}
            }),
        )?;
        let bad_parent = json!({"parentId":third["id"]});
        assert!(db.save_experiment(a, Some(first_id), &bad_parent).is_err());
        assert!(db.save_experiment(a, Some("EXP-3"), &bad_parent).is_err());
        assert!(db
            .save_experiment(a, Some(first_id), &json!({"projectId":b}))
            .is_err());
        assert!(db
            .save_experiment(b, None, &json!({"name":"bad","parentId":first_id}))
            .is_err());
        assert_eq!(
            db.save_experiment(b, None, &json!({"name":"B"}))?["key"],
            "EXP-1"
        );
        assert!(db.experiment(b, first_id)?.is_none());
        assert!(db
            .save_experiment(b, Some(first_id), &json!({"name":"bad"}))
            .is_err());
        assert!(!db.delete_experiment(b, first_id)?);
        drop(db);

        let db = Db::open(&path)?;
        assert_eq!(db.experiment(a, "EXP-3")?, Some(third.clone()));
        assert!(db.delete_experiment(a, "EXP-2")?);
        let result = db.save_experiment(
            a,
            Some("EXP-3"),
            &json!({
                "status":"completed", "conclusion":"ok"
            }),
        )?;
        assert_eq!(result["parentId"], first_id);
        assert_eq!(result["metrics"], third["metrics"]);
        assert_eq!(result["conclusion"], "ok");
        let detached = db.save_experiment(a, Some("EXP-3"), &json!({"parentId":null}))?;
        assert!(detached["parentId"].is_null());
        let child = db.save_experiment(a, None, &json!({"name":"child","parentId":first_id}))?;
        assert_eq!(child["key"], "EXP-4");
        assert!(db.delete_experiment(a, first_id)?);
        assert!(db.experiment(a, "EXP-4")?.unwrap()["parentId"].is_null());
        db.save_experiment(a, Some("EXP-4"), &json!({"parentId":"EXP-3"}))?;
        assert!(db.delete(Projects, a)?);
        assert!(db.experiments(a)?.is_empty());
        assert_eq!(db.experiments(b)?.len(), 1);
        Ok(())
    }
}
