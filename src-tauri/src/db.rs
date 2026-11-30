//! Prep's database: one SQLite file in the per-user app data directory,
//! opened once here and shared by both windows.
//!
//! The webviews send SQL with bound parameters (see `src/lib/store/db.ts`).
//! Text only ever travels as a parameter, never inside the SQL string, so the
//! guard in [`check_sql`] can refuse the statements this app never needs
//! (ATTACH, VACUUM, PRAGMA, extension loading) without false alarms. That
//! keeps a compromised webview from pointing SQLite at an arbitrary file.
//!
//! The webviews may read every table but write only [`UI_WRITES`]. Packs and
//! runs hold the folder names Rust opens (`dir_name`, `log_dir`), and they
//! and chats the sessions it resumes, so only Rust writes those.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as Json};

pub const FILE: &str = "prep.db";

/// Schema steps, applied in order and counted in `PRAGMA user_version`.
/// Never edit a shipped step; append a new one.
const MIGRATIONS: &[&str] = &[
    // Also read by the TypeScript tests (src/lib/store/testDb.ts).
    include_str!("../schema/001_init.sql"),
    include_str!("../schema/002_queue.sql"),
    include_str!("../schema/003_tasks.sql"),
    include_str!("../schema/004_chat.sql"),
    include_str!("../schema/005_highlights.sql"),
    include_str!("../schema/006_folders.sql"),
    include_str!("../schema/007_imports.sql"),
];

pub struct Db(pub Arc<Mutex<Connection>>);

pub fn path_in(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// How many backups from before an update are kept, beside the daily ones.
const UPDATE_BACKUPS: usize = 5;

/// Open the database. The first time a new version does, or when its
/// schema has to change, it is backed up first, with `settings`. Without
/// that backup, the schema isn't changed. `last_run` is the version before.
pub fn open(path: &Path, backups: &Path, settings: &Path, last_run: &str) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let existed = path.exists();
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.busy_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?;
    let schema: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    let changes = schema < MIGRATIONS.len() as i64;
    if existed && schema > 0 && (changes || last_run != env!("CARGO_PKG_VERSION")) {
        if let Err(e) = backup_for_update(&conn, backups, settings, last_run) {
            if changes {
                return Err(format!("Prep couldn't back up your data, so it didn't change anything. {e}"));
            }
            eprintln!("backup before the update: {e}");
        }
    }
    configure(&conn)?;
    migrate(&conn)?;
    Ok(conn)
}

fn backup_for_update(conn: &Connection, dir: &Path, settings: &Path, last_run: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |t| t.as_millis());
    // Not "prep-": those are the daily ones, and are counted apart.
    let from = if last_run.is_empty() { "unknown" } else { last_run };
    let name = format!("update-{now:015}-from-{from}");
    let (part, db) = (dir.join(format!("{name}.part")), dir.join(format!("{name}.db")));
    let copied = backup_to(conn, &part).and_then(|()| {
        // Only one that can be read counts.
        let copy = Connection::open(&part).map_err(|e| e.to_string())?;
        let state: String = copy.query_row("PRAGMA quick_check", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        drop(copy);
        if state != "ok" {
            return Err("The copy is damaged.".into());
        }
        if settings.exists() {
            std::fs::copy(settings, dir.join(format!("{name}.settings.json"))).map_err(|e| e.to_string())?;
        }
        std::fs::rename(&part, &db).map_err(|e| e.to_string())
    });
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&part);
        let _ = std::fs::remove_file(dir.join(format!("{name}.settings.json")));
        return Err(e);
    }
    // Only after the new one is there.
    let mut old: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|f| f.path())
        .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("update-") && n.ends_with(".db")))
        .collect();
    old.sort();
    for db in old.iter().rev().skip(UPDATE_BACKUPS) {
        let _ = std::fs::remove_file(db);
        let _ = std::fs::remove_file(db.with_extension("settings.json"));
    }
    Ok(())
}

fn configure(conn: &Connection) -> Result<(), String> {
    conn.pragma_update(None, "journal_mode", "WAL").map_err(|e| e.to_string())?;
    // Schema objects may not call app-defined functions or virtual tables.
    conn.pragma_update(None, "trusted_schema", "OFF").map_err(|e| e.to_string())?;
    conn.pragma_update(None, "foreign_keys", "ON").map_err(|e| e.to_string())?;
    conn.pragma_update(None, "synchronous", "NORMAL").map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(version.max(0) as usize) {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute_batch(sql).map_err(|e| format!("migration {}: {e}", i + 1))?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Longest SQL text the UI may send. Its queries are a few hundred bytes; a
/// checked exercise is one short insert per slot.
const MAX_SQL: usize = 200_000;
const MAX_PARAMS: usize = 32_766;

/// Statements the app itself never sends. Matched as whole words, case-blind.
const FORBIDDEN: &[&str] = &["attach", "detach", "vacuum", "pragma", "load_extension"];

pub fn check_sql(sql: &str) -> Result<(), String> {
    if sql.len() > MAX_SQL {
        return Err("Query too long".into());
    }
    let lower = sql.to_ascii_lowercase();
    for word in lower.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        if FORBIDDEN.contains(&word) {
            return Err(format!("'{word}' is not allowed"));
        }
    }
    Ok(())
}

/// The only tables a statement from the UI may write. It may read the others
/// too. Schema changes, ATTACH, PRAGMA and anything else are
/// refused by SQLite itself while it compiles the statement, so this holds no
/// matter how the SQL text is spelled.
const UI_WRITES: &[&str] = &["attempts", "practice", "highlights", "folders", "filed"];

fn ui_authorizer(ctx: AuthContext<'_>) -> Authorization {
    let own = |t: &str| UI_WRITES.contains(&t);
    match ctx.action {
        AuthAction::Select | AuthAction::Recursive => Authorization::Allow,
        // Reads: the app's tables and the query's own CTEs, never SQLite's
        // internal tables (sqlite_master and friends).
        AuthAction::Read { table_name, .. } if !table_name.starts_with("sqlite_") => Authorization::Allow,
        AuthAction::Insert { table_name } | AuthAction::Delete { table_name } if own(table_name) => {
            Authorization::Allow
        }
        AuthAction::Update { table_name, .. } if own(table_name) => Authorization::Allow,
        AuthAction::Function { function_name } if function_name != "load_extension" => {
            Authorization::Allow
        }
        _ => Authorization::Deny,
    }
}

/// Longest a UI statement may run before SQLite interrupts it, so a runaway
/// query cannot hold the one connection (and both windows) forever.
const UI_TIME_BUDGET: Duration = Duration::from_secs(10);

/// Run `f` with the UI guard on: the authorizer above and the time budget.
fn guarded<T>(conn: &Connection, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    conn.authorizer(Some(ui_authorizer));
    let deadline = Instant::now() + UI_TIME_BUDGET;
    conn.progress_handler(10_000, Some(move || Instant::now() > deadline));
    let out = f();
    conn.progress_handler(0, None::<fn() -> bool>);
    conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    out
}

fn to_value(j: &Json) -> Result<Value, String> {
    Ok(match j {
        Json::Null => Value::Null,
        Json::Bool(b) => Value::Integer(*b as i64),
        Json::Number(n) => match n.as_i64() {
            Some(i) => Value::Integer(i),
            None => Value::Real(n.as_f64().ok_or("Bad number")?),
        },
        Json::String(s) => Value::Text(s.clone()),
        _ => return Err("Parameters must be null, a boolean, a number or a string".into()),
    })
}

fn to_json(v: ValueRef<'_>) -> Json {
    match v {
        ValueRef::Null => Json::Null,
        ValueRef::Integer(i) => Json::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map(Json::Number).unwrap_or(Json::Null),
        ValueRef::Text(t) => Json::String(String::from_utf8_lossy(t).into_owned()),
        // The schema has no blobs; never hand raw bytes to the UI.
        ValueRef::Blob(_) => Json::Null,
    }
}

/// A parameter is a plain value, or `{"$lastId": k}`: the row id inserted by
/// statement `k` earlier in the same batch (a row, then rows that refer to it).
fn resolve(j: &Json, last_ids: &[i64]) -> Result<Value, String> {
    if let Json::Object(o) = j {
        if let Some(k) = o.get("$lastId").and_then(Json::as_u64) {
            return last_ids
                .get(k as usize)
                .map(|id| Value::Integer(*id))
                .ok_or_else(|| "$lastId points past this statement".into());
        }
        return Err("Unknown parameter object".into());
    }
    to_value(j)
}

#[derive(Debug, Deserialize)]
pub struct Stmt {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<Json>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub rows_affected: usize,
    pub last_insert_id: i64,
}

pub fn select(conn: &Connection, sql: &str, params: &[Json]) -> Result<Vec<Map<String, Json>>, String> {
    check_sql(sql)?;
    if params.len() > MAX_PARAMS {
        return Err("Too many parameters".into());
    }
    let values = params.iter().map(to_value).collect::<Result<Vec<_>, _>>()?;
    guarded(conn, || {
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
        let mut rows = stmt.query(params_from_iter(values)).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let mut map = Map::with_capacity(names.len());
            for (i, name) in names.iter().enumerate() {
                map.insert(name.clone(), to_json(row.get_ref(i).map_err(|e| e.to_string())?));
            }
            out.push(map);
        }
        Ok(out)
    })
}

/// Every statement in one transaction: all of them land, or none do.
pub fn batch(conn: &mut Connection, stmts: &[Stmt]) -> Result<Vec<ExecResult>, String> {
    if stmts.len() > 50_000 {
        return Err("Too many statements".into());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut results = Vec::with_capacity(stmts.len());
    let mut last_ids = Vec::with_capacity(stmts.len());
    // BEGIN above and COMMIT below run unguarded; the UI's statements do not.
    guarded(&tx, || {
    for s in stmts {
        check_sql(&s.sql)?;
        if s.params.len() > MAX_PARAMS {
            return Err("Too many parameters".into());
        }
        let values = s
            .params
            .iter()
            .map(|p| resolve(p, &last_ids))
            .collect::<Result<Vec<_>, _>>()?;
        let n = tx
            .execute(&s.sql, params_from_iter(values))
            .map_err(|e| e.to_string())?;
        let id = tx.last_insert_rowid();
        last_ids.push(id);
        results.push(ExecResult { rows_affected: n, last_insert_id: id });
    }
    Ok(())
    })?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(results)
}

/// A consistent copy of the whole database at `dest` (SQLite's own snapshot).
pub fn backup_to(conn: &Connection, dest: &Path) -> Result<(), String> {
    if dest.exists() {
        std::fs::remove_file(dest).map_err(|e| e.to_string())?;
    }
    let target = dest.to_str().ok_or("Backup path is not valid UTF-8")?;
    conn.execute("VACUUM INTO ?1", [target]).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder with a database as version 6 of the schema left it.
    fn old_data() -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("prep-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (db, backups, settings) = (dir.join(FILE), dir.join("backups"), dir.join("settings.json"));
        std::fs::write(&settings, "{}").unwrap();
        let conn = Connection::open(&db).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        for sql in &MIGRATIONS[..6] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", 6).unwrap();
        conn.execute("INSERT INTO folders (name) VALUES ('Velo')", []).unwrap();
        (dir, db, backups, settings)
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut all: Vec<String> =
            std::fs::read_dir(dir).into_iter().flatten().flatten().map(|f| f.file_name().to_string_lossy().into()).collect();
        all.sort();
        all
    }

    #[test]
    fn an_update_backs_everything_up_first() {
        let (dir, db, backups, settings) = old_data();
        drop(open(&db, &backups, &settings, "0.3.0").unwrap());
        let made = names(&backups);
        assert!(made.len() == 2 && made[0].ends_with("-from-0.3.0.db") && made[1].ends_with(".settings.json"), "{made:?}");
        // As it was before the change, with what was only in the log so far.
        let copy = Connection::open(backups.join(&made[0])).unwrap();
        let found: (i64, String) = copy
            .query_row("SELECT (SELECT user_version FROM pragma_user_version), name FROM folders", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(found, (6, "Velo".to_string()));
        drop(copy);
        // The same version again needs none. A new one does, without any schema change.
        drop(open(&db, &backups, &settings, env!("CARGO_PKG_VERSION")).unwrap());
        assert_eq!(names(&backups).len(), 2);
        for _ in 0..UPDATE_BACKUPS + 2 {
            std::thread::sleep(Duration::from_millis(2));
            drop(open(&db, &backups, &settings, "0.3.9").unwrap());
        }
        let kept = names(&backups);
        assert_eq!(kept.len(), UPDATE_BACKUPS * 2, "{kept:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn without_a_backup_nothing_is_changed() {
        let (dir, db, backups, settings) = old_data();
        // A file is where the folder should be.
        std::fs::write(&backups, "x").unwrap();
        assert!(open(&db, &backups, &settings, "0.3.0").unwrap_err().contains("didn't change anything"));
        let schema: i64 = Connection::open(&db).unwrap().query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(schema, 6);
        // A first start has nothing to back up.
        let fresh = dir.join("fresh").join(FILE);
        assert!(open(&fresh, &backups, &settings, "").is_ok());
        let _ = std::fs::remove_dir_all(dir);
    }

    fn mem() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        migrate(&conn).unwrap();
        conn
    }

    #[test]
    fn migrations_run_once_and_count() {
        let conn = mem();
        migrate(&conn).unwrap();
        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v as usize, MIGRATIONS.len());
    }

    /// A pack as Rust adds it.
    fn add_pack(conn: &Connection, id: &str) {
        conn.execute(
            "INSERT INTO packs (id, slug, dir_name, title, language, status, created_at, updated_at)
             VALUES (?1, ?1, ?1, ?1, 'de-CH', 'ready', 'n', 'n')",
            [id],
        )
        .unwrap();
    }

    fn run(conn: &mut Connection, sql: &str) -> Result<Vec<ExecResult>, String> {
        batch(conn, &[Stmt { sql: sql.into(), params: vec![] }])
    }

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn refuses_file_reaching_statements() {
        assert!(check_sql("ATTACH DATABASE '/tmp/x' AS x").is_err());
        assert!(check_sql("vacuum into 'x'").is_err());
        assert!(check_sql("SELECT load_extension('x')").is_err());
        assert!(check_sql("PRAGMA writable_schema=1").is_err());
        // A column or table that merely contains the word is fine.
        assert!(check_sql("SELECT attached_count FROM packs").is_ok());
    }

    #[test]
    fn the_authorizer_refuses_schema_changes_however_spelled() {
        let mut conn = mem();
        add_pack(&conn, "p");
        assert!(run(&mut conn, "CREATE TRIGGER t AFTER INSERT ON attempts BEGIN DELETE FROM packs; END").is_err());
        assert!(run(&mut conn, "DROP TABLE attempts").is_err());
        assert!(run(&mut conn, "CREATE TABLE x (a)").is_err());
        assert!(run(&mut conn, "DELETE FROM sqlite_sequence").is_err());
        assert!(select(&conn, "SELECT sql FROM sqlite_master", &[]).is_err());
        // Ordinary work still goes through, and the guard is off again afterwards.
        assert!(run(&mut conn, "INSERT INTO practice VALUES ('p', 'A1', '{}')").is_ok());
        let highlight = "INSERT INTO highlights (pack_id, color, anchor_json, at) VALUES ('p', 'pink', '{}', 'n')";
        assert!(run(&mut conn, highlight).is_ok());
        assert!(run(&mut conn, "UPDATE highlights SET color = 'green'").is_ok());
        assert!(run(&mut conn, "DELETE FROM highlights").is_ok());
        assert!(conn.execute_batch("CREATE TABLE internal_ok (a)").is_ok());
    }

    #[test]
    fn the_ui_reads_packs_and_runs_but_only_rust_writes_them() {
        let mut conn = mem();
        add_pack(&conn, "p");
        conn.execute("INSERT INTO runs (id, pack_id, kind, status) VALUES ('r', 'p', 'generate', 'queued')", [])
            .unwrap();
        for sql in [
            "UPDATE packs SET dir_name = '../../Windows'",
            "UPDATE packs SET session_id = 'x'",
            "INSERT INTO packs (id, slug, dir_name, title, language, status, created_at, updated_at)
             VALUES ('q', 'q', '..', 'q', 'es', 'ready', 'n', 'n')",
            "DELETE FROM packs",
            "UPDATE runs SET log_dir = 'C:/'",
            "INSERT INTO runs (id, pack_id, kind, status) VALUES ('s', 'p', 'revise', 'queued')",
            "DELETE FROM runs",
            "INSERT INTO chats VALUES ('c', 'p', 't', '--bare', 'n', 'n')",
            "UPDATE chats SET session_id = '--bare'",
            "DELETE FROM chat_messages",
            // Nor through a statement that starts on a table the UI may write.
            "INSERT OR REPLACE INTO packs SELECT * FROM packs",
        ] {
            let err = run(&mut conn, sql).expect_err(sql);
            assert!(err.contains("not authorized"), "refused for the wrong reason: {sql}: {err}");
        }
        assert_eq!((count(&conn, "packs"), count(&conn, "runs")), (1, 1));
        let rows = select(
            &conn,
            "SELECT p.dir_name, r.status FROM packs p JOIN runs r ON r.pack_id = p.id WHERE p.id = ?",
            &[Json::from("p")],
        )
        .unwrap();
        assert_eq!(rows[0]["dir_name"], Json::from("p"));
        assert_eq!(rows[0]["status"], Json::from("queued"));
    }

    #[test]
    fn the_ui_files_packs_and_removing_a_folder_keeps_them() {
        let mut conn = mem();
        add_pack(&conn, "p");
        add_pack(&conn, "q");
        run(&mut conn, "INSERT INTO folders (name) VALUES ('Term 1')").unwrap();
        let file = "INSERT INTO filed (pack_id, folder_id) VALUES ('p', 1), ('q', 1)
                    ON CONFLICT (pack_id) DO UPDATE SET folder_id = excluded.folder_id";
        run(&mut conn, file).unwrap();
        run(&mut conn, file).unwrap();
        assert!(run(&mut conn, "INSERT INTO filed VALUES ('gone', 1)").is_err());
        conn.execute("DELETE FROM packs WHERE id = 'q'", []).unwrap();
        assert_eq!(count(&conn, "filed"), 1);
        // The guard also lets through what follows from it.
        run(&mut conn, "DELETE FROM folders WHERE id = 1").unwrap();
        assert_eq!((count(&conn, "folders"), count(&conn, "filed"), count(&conn, "packs")), (0, 0, 1));
    }

    #[test]
    fn a_runaway_query_is_interrupted() {
        let conn = mem();
        let started = Instant::now();
        let r = select(
            &conn,
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n",
            &[],
        );
        let err = r.expect_err("an endless query must be stopped");
        assert!(err.contains("interrupt"), "stopped for the wrong reason: {err}");
        assert!(started.elapsed() >= UI_TIME_BUDGET);
        assert!(started.elapsed() < UI_TIME_BUDGET + Duration::from_secs(5));
    }

    #[test]
    fn a_checked_exercise_is_saved_whole_or_not_at_all() {
        let mut conn = mem();
        add_pack(&conn, "p");
        let attempt = |pack: &str, slot: &str| Stmt {
            sql: "INSERT INTO attempts (pack_id, exercise_id, slot, correct, answer, at) VALUES (?, 'A1', ?, ?, ?, 'n')".into(),
            params: vec![Json::from(pack), Json::from(slot), Json::from(2), Json::from("10'000; DROP TABLE packs")],
        };
        let ok = batch(&mut conn, &[attempt("p", "q0"), attempt("p", "q1")]).unwrap();
        assert_eq!(ok[1].last_insert_id, 2);
        // A pack that is not there: neither row lands.
        assert!(batch(&mut conn, &[attempt("p", "q2"), attempt("gone", "q0")]).is_err());
        let rows = select(&conn, "SELECT slot, correct, answer FROM attempts ORDER BY id", &[]).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["correct"], Json::from(2));
        assert_eq!(rows[0]["answer"], Json::from("10'000; DROP TABLE packs"));
    }

    #[test]
    fn a_later_statement_can_use_an_earlier_row_id() {
        let mut conn = mem();
        add_pack(&conn, "p");
        batch(
            &mut conn,
            &[
                Stmt {
                    sql: "INSERT INTO attempts (pack_id, exercise_id, slot, correct, answer, at) VALUES ('p', 'A1', 'q0', 0, '', 'n')".into(),
                    params: vec![],
                },
                Stmt {
                    sql: "UPDATE attempts SET correct = 1 WHERE id = ?".into(),
                    params: vec![serde_json::json!({"$lastId": 0})],
                },
            ],
        )
        .unwrap();
        assert_eq!(select(&conn, "SELECT correct FROM attempts", &[]).unwrap()[0]["correct"], Json::from(1));
        let past = Stmt { sql: "DELETE FROM attempts WHERE id = ?".into(), params: vec![serde_json::json!({"$lastId": 0})] };
        assert!(batch(&mut conn, &[past]).is_err());
    }

    #[test]
    fn unfinished_answers_are_kept_once_per_exercise() {
        let mut conn = mem();
        add_pack(&conn, "p");
        let save = |conn: &mut Connection, state: &str| {
            batch(
                conn,
                &[Stmt {
                    sql: "INSERT INTO practice (pack_id, exercise_id, state_json) VALUES (?, ?, ?)
                          ON CONFLICT (pack_id, exercise_id) DO UPDATE SET state_json = excluded.state_json"
                        .into(),
                    params: vec![Json::from("p"), Json::from("A1"), Json::from(state)],
                }],
            )
        };
        save(&mut conn, r#"{"a":1}"#).unwrap();
        save(&mut conn, r#"{"a":2}"#).unwrap();
        let rows = select(&conn, "SELECT state_json FROM practice", &[]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["state_json"], Json::from(r#"{"a":2}"#));
    }

    #[test]
    fn deleting_a_pack_takes_its_rows_with_it() {
        let mut conn = mem();
        add_pack(&conn, "p");
        conn.execute("INSERT INTO runs (id, pack_id, kind, status) VALUES ('r', 'p', 'generate', 'done')", [])
            .unwrap();
        run(&mut conn, "INSERT INTO practice VALUES ('p', 'A1', '{}')").unwrap();
        run(&mut conn, "INSERT INTO attempts (pack_id, exercise_id, slot, correct, answer, at) VALUES ('p', 'A1', 'q0', 1, '', 'n')")
            .unwrap();
        run(&mut conn, "INSERT INTO highlights (pack_id, color, anchor_json, at) VALUES ('p', 'pink', '{}', 'n')").unwrap();
        conn.execute("DELETE FROM packs WHERE id = 'p'", []).unwrap();
        assert_eq!((count(&conn, "runs"), count(&conn, "practice"), count(&conn, "attempts")), (0, 0, 0));
        assert_eq!(count(&conn, "highlights"), 0);
    }

    #[test]
    fn a_backup_is_a_whole_database() {
        let dir = std::env::temp_dir().join(format!("prep-backup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = mem();
        add_pack(&conn, "p");
        let dest = dir.join("copy.db");
        backup_to(&conn, &dest).unwrap();
        backup_to(&conn, &dest).unwrap(); // the same second again: replaced
        let copy = open(&dest, &dir.join("backups"), &dir.join("none.json"), "").unwrap();
        assert_eq!(count(&copy, "packs"), 1);
        drop(copy);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
