use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DbConnectionConfig {
    pub id: String,
    pub alias: String,
    pub engine: String, // "mysql" | "postgres"
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
    pub tier: String, // "production" | "development"
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub allow_elevated: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub description: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DbTestResult {
    pub success: bool,
    pub message: String,
    pub latency_ms: u64,
    pub server_version: Option<String>,
}

fn default_true() -> bool {
    true
}

pub fn get_db_vault_dir() -> PathBuf {
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let vault_dir = home.join(".hermes-hub").join("vault");
    let _ = fs::create_dir_all(&vault_dir);
    vault_dir
}

pub fn get_db_connections_file() -> PathBuf {
    get_db_vault_dir().join("db_connections.json")
}

pub fn load_db_connections() -> Vec<DbConnectionConfig> {
    let file = get_db_connections_file();
    if !file.exists() {
        return Vec::new();
    }
    match fs::read_to_string(&file) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

pub fn save_db_connections(conns: &[DbConnectionConfig]) -> Result<(), String> {
    let file = get_db_connections_file();
    let json = serde_json::to_string_pretty(conns).map_err(|e| e.to_string())?;
    fs::write(&file, json).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_db_connections() -> Result<Vec<DbConnectionConfig>, String> {
    let mut conns = load_db_connections();
    for c in conns.iter_mut() {
        if c.password.as_deref().unwrap_or("").is_empty() {
            c.password = None;
        } else {
            c.password = Some("••••••••".to_string());
        }
    }
    Ok(conns)
}

#[tauri::command]
pub fn save_db_connection(mut conn: DbConnectionConfig) -> Result<Vec<DbConnectionConfig>, String> {
    let mut conns = load_db_connections();
    conn.alias = conn.alias.trim().to_string();
    conn.host = conn.host.trim().to_string();
    conn.user = conn.user.trim().to_string();
    conn.engine = conn.engine.trim().to_lowercase();
    if conn.engine != "mysql" && conn.engine != "postgres" {
        return Err("Engine database harus 'mysql' atau 'postgres'.".to_string());
    }
    if conn.alias.is_empty() || conn.host.is_empty() || conn.user.is_empty() {
        return Err("Alias, Host, dan User tidak boleh kosong.".to_string());
    }
    conn.category = conn.category.and_then(|c| {
        let t = c.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    });
    conn.database = conn.database.and_then(|d| {
        let t = d.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    });
    conn.description = conn.description.and_then(|d| {
        let t = d.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    });

    if conn.id.trim().is_empty() {
        conn.id = format!("db_{}", chrono::Utc::now().timestamp_millis());
    }
    if conn.created_at.trim().is_empty() {
        conn.created_at = chrono::Local::now().format("%Y-%m-%d %H:%M").to_string();
    }

    if let Some(pos) = conns.iter().position(|c| c.id == conn.id || c.alias.eq_ignore_ascii_case(&conn.alias)) {
        if conn.password.as_deref() == Some("••••••••") || conn.password.as_deref().unwrap_or("").is_empty() {
            conn.password = conns[pos].password.clone();
        }
        conn.enabled = conns[pos].enabled;
        conns[pos] = conn;
    } else {
        if conn.password.as_deref() == Some("••••••••") {
            conn.password = None;
        }
        conns.push(conn);
    }

    save_db_connections(&conns)?;
    list_db_connections()
}

#[tauri::command]
pub fn remove_db_connection(id: String) -> Result<Vec<DbConnectionConfig>, String> {
    let mut conns = load_db_connections();
    if let Some(pos) = conns.iter().position(|c| c.id == id || c.alias == id) {
        conns.remove(pos);
        save_db_connections(&conns)?;
    }
    list_db_connections()
}

#[tauri::command]
pub fn toggle_db_connection_enabled(id: String, enabled: bool) -> Result<Vec<DbConnectionConfig>, String> {
    let mut conns = load_db_connections();
    if let Some(c) = conns.iter_mut().find(|c| c.id == id || c.alias == id) {
        c.enabled = enabled;
        save_db_connections(&conns)?;
    }
    list_db_connections()
}

#[tauri::command]
pub fn toggle_db_connection_elevation(id: String, allow_elevated: bool) -> Result<Vec<DbConnectionConfig>, String> {
    let mut conns = load_db_connections();
    if let Some(c) = conns.iter_mut().find(|c| c.id == id || c.alias == id) {
        c.allow_elevated = allow_elevated;
        save_db_connections(&conns)?;
    }
    list_db_connections()
}

fn resolve_password(conn: &DbConnectionConfig) -> Option<String> {
    let is_masked = conn.password.as_deref() == Some("••••••••")
        || conn.password.as_deref().unwrap_or("").is_empty();
    if !is_masked {
        return conn.password.clone();
    }
    load_db_connections()
        .into_iter()
        .find(|c| (!conn.id.is_empty() && c.id == conn.id) || c.alias.eq_ignore_ascii_case(&conn.alias))
        .and_then(|c| c.password)
}

fn is_mutating_sql(sql: &str) -> bool {
    let upper = sql.trim().to_uppercase();
    // Strip leading comments
    let mut s = upper.as_str();
    loop {
        let trimmed = s.trim_start();
        if let Some(rest) = trimmed.strip_prefix("--") {
            s = rest.split_once('\n').map(|(_, r)| r).unwrap_or("");
        } else if let Some(rest) = trimmed.strip_prefix("/*") {
            s = rest.split_once("*/").map(|(_, r)| r).unwrap_or("");
        } else {
            s = trimmed;
            break;
        }
    }
    let first = s.split_whitespace().next().unwrap_or("");
    matches!(
        first,
        "INSERT"
            | "UPDATE"
            | "DELETE"
            | "DROP"
            | "ALTER"
            | "TRUNCATE"
            | "CREATE"
            | "REPLACE"
            | "GRANT"
            | "REVOKE"
            | "CALL"
            | "LOAD"
            | "LOCK"
            | "RENAME"
            | "SET"
    )
}

fn format_cell(raw: &str, max_cell_len: usize) -> String {
    let clean = raw.replace(['\t', '\r', '\n'], " ");
    if max_cell_len > 0 && clean.chars().count() > max_cell_len {
        let prefix: String = clean.chars().take(max_cell_len).collect();
        let extra = clean.len().saturating_sub(prefix.len());
        format!("{}...[+{}B]", prefix, extra)
    } else {
        clean
    }
}

fn format_mysql_value(val: &mysql::Value) -> String {
    match val {
        mysql::Value::NULL => "NULL".to_string(),
        mysql::Value::Bytes(b) => String::from_utf8_lossy(b).to_string(),
        mysql::Value::Int(i) => i.to_string(),
        mysql::Value::UInt(u) => u.to_string(),
        mysql::Value::Float(f) => f.to_string(),
        mysql::Value::Double(d) => d.to_string(),
        mysql::Value::Date(y, m, d, h, mi, s, _us) => {
            if *h == 0 && *mi == 0 && *s == 0 {
                format!("{:04}-{:02}-{:02}", y, m, d)
            } else {
                format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", y, m, d, h, mi, s)
            }
        }
        mysql::Value::Time(neg, d, h, mi, s, _us) => {
            let sign = if *neg { "-" } else { "" };
            let total_h = (*d as u64) * 24 + (*h as u64);
            format!("{}{:02}:{:02}:{:02}", sign, total_h, mi, s)
        }
    }
}

fn format_pg_value(row: &postgres::Row, idx: usize, col: &postgres::Column) -> String {
    use postgres::types::Type;
    let ty = col.type_();
    if *ty == Type::BOOL {
        return row.try_get::<_, Option<bool>>(idx).ok().flatten().map(|v| v.to_string()).unwrap_or_else(|| "NULL".into());
    }
    if *ty == Type::INT2 {
        return row.try_get::<_, Option<i16>>(idx).ok().flatten().map(|v| v.to_string()).unwrap_or_else(|| "NULL".into());
    }
    if *ty == Type::INT4 {
        return row.try_get::<_, Option<i32>>(idx).ok().flatten().map(|v| v.to_string()).unwrap_or_else(|| "NULL".into());
    }
    if *ty == Type::INT8 {
        return row.try_get::<_, Option<i64>>(idx).ok().flatten().map(|v| v.to_string()).unwrap_or_else(|| "NULL".into());
    }
    if *ty == Type::FLOAT4 {
        return row.try_get::<_, Option<f32>>(idx).ok().flatten().map(|v| v.to_string()).unwrap_or_else(|| "NULL".into());
    }
    if *ty == Type::FLOAT8 {
        return row.try_get::<_, Option<f64>>(idx).ok().flatten().map(|v| v.to_string()).unwrap_or_else(|| "NULL".into());
    }
    if let Ok(opt) = row.try_get::<_, Option<String>>(idx) {
        return opt.unwrap_or_else(|| "NULL".into());
    }
    if let Ok(opt) = row.try_get::<_, Option<serde_json::Value>>(idx) {
        return opt.map(|v| v.to_string()).unwrap_or_else(|| "NULL".into());
    }
    if let Ok(opt) = row.try_get::<_, Option<Vec<u8>>>(idx) {
        return opt.map(|b| format!("<{}B>", b.len())).unwrap_or_else(|| "NULL".into());
    }
    format!("<{}>", ty.name())
}

fn open_mysql(conn: &DbConnectionConfig, db_override: Option<&str>) -> Result<mysql::Conn, String> {
    let mut builder = mysql::OptsBuilder::new()
        .ip_or_hostname(Some(conn.host.as_str()))
        .tcp_port(conn.port)
        .user(Some(conn.user.as_str()))
        .pass(conn.password.clone())
        .tcp_connect_timeout(Some(Duration::from_secs(8)))
        .read_timeout(Some(Duration::from_secs(20)))
        .write_timeout(Some(Duration::from_secs(20)));
    let target_db = db_override.or(conn.database.as_deref()).filter(|s| !s.trim().is_empty());
    if let Some(db) = target_db {
        builder = builder.db_name(Some(db));
    }
    mysql::Conn::new(builder).map_err(|e| format!("MySQL connect error: {}", e))
}

fn open_postgres(conn: &DbConnectionConfig, db_override: Option<&str>) -> Result<postgres::Client, String> {
    let db = db_override
        .or(conn.database.as_deref())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("postgres");
    let mut cfg = postgres::Config::new();
    cfg.host(&conn.host)
        .port(conn.port)
        .user(&conn.user)
        .dbname(db)
        .connect_timeout(Duration::from_secs(8));
    if let Some(ref pass) = conn.password {
        if !pass.is_empty() {
            cfg.password(pass);
        }
    }
    cfg.connect(postgres::NoTls)
        .map_err(|e| format!("PostgreSQL connect error: {}", e))
}

fn sanitize_ident(ident: &str) -> Result<String, String> {
    let trimmed = ident.trim();
    if trimmed.is_empty() {
        return Err("Identifier tidak boleh kosong.".into());
    }
    if !trimmed.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '-' || c == '$') {
        return Err(format!("Identifier tidak valid: '{}'", trimmed));
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub async fn test_db_connection(mut conn: DbConnectionConfig) -> Result<DbTestResult, String> {
    conn.password = resolve_password(&conn);
    let started = Instant::now();
    let res = tokio::task::spawn_blocking(move || -> Result<String, String> {
        use mysql::prelude::Queryable;
        if conn.engine.eq_ignore_ascii_case("mysql") {
            let mut c = open_mysql(&conn, None)?;
            let ver: Option<String> = c
                .query_first("SELECT VERSION()")
                .map_err(|e| format!("Query gagal: {}", e))?;
            Ok(ver.unwrap_or_else(|| "MySQL".into()))
        } else if conn.engine.eq_ignore_ascii_case("postgres") {
            let mut c = open_postgres(&conn, None)?;
            let row = c
                .query_one("SELECT VERSION()", &[])
                .map_err(|e| format!("Query gagal: {}", e))?;
            let ver: String = row.get(0);
            Ok(ver)
        } else {
            Err(format!("Engine tidak didukung: {}", conn.engine))
        }
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))?;

    let latency_ms = started.elapsed().as_millis() as u64;
    match res {
        Ok(version) => Ok(DbTestResult {
            success: true,
            message: format!("Koneksi berhasil ({}ms)", latency_ms),
            latency_ms,
            server_version: Some(version),
        }),
        Err(err) => Ok(DbTestResult {
            success: false,
            message: err,
            latency_ms,
            server_version: None,
        }),
    }
}

fn find_active_conn(target: &str) -> Result<DbConnectionConfig, String> {
    let all = load_db_connections();
    let active: Vec<DbConnectionConfig> = all.iter().filter(|c| c.enabled).cloned().collect();
    let t = target.trim();
    if t.is_empty() {
        if active.len() == 1 {
            return Ok(active[0].clone());
        }
        return Err(if active.is_empty() {
            "Tidak ada koneksi database aktif di HHG Database Vault.".to_string()
        } else {
            format!(
                "Terdapat {} koneksi DB aktif ({}). Harap tentukan parameter 'target'.",
                active.len(),
                active.iter().map(|c| c.alias.as_str()).collect::<Vec<_>>().join(", ")
            )
        });
    }
    let found = all
        .into_iter()
        .find(|c| c.alias.eq_ignore_ascii_case(t) || c.id == t || c.host == t)
        .ok_or_else(|| format!("Koneksi DB '{}' tidak ditemukan. Gunakan db_list_connections.", t))?;
    if !found.enabled {
        return Err(format!("Koneksi DB '{}' sedang NON-AKTIF di HHG.", found.alias));
    }
    Ok(found)
}

pub async fn handle_db_rpc(payload: serde_json::Value) -> Result<String, String> {
    let action = payload.get("action").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let target = payload.get("target").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();

    if action == "list_connections" {
        let cat_filter = payload
            .get("category")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let all = load_db_connections();
        let mut active: Vec<DbConnectionConfig> = all.into_iter().filter(|c| c.enabled).collect();
        if !cat_filter.is_empty() {
            active.retain(|c| c.category.as_deref().unwrap_or("").to_lowercase().contains(&cat_filter));
        }
        if active.is_empty() {
            return Ok(if !cat_filter.is_empty() {
                format!("Tidak ada koneksi DB aktif untuk kategori '{}'.", cat_filter)
            } else {
                "Belum ada koneksi DB aktif di HHG Database Vault.".to_string()
            });
        }
        let mut out = if !cat_filter.is_empty() {
            format!("DATABASES (db-gateway | kategori: {}):\n", cat_filter)
        } else {
            "DATABASES (db-gateway):\n".to_string()
        };
        for c in active {
            let tier = c.tier.to_uppercase();
            let tier_short = &tier[..tier.len().min(4)];
            let mode = if c.allow_elevated { "FULL" } else { "READONLY" };
            let db_part = c.database.as_deref().filter(|s| !s.is_empty()).map(|d| format!("/{}", d)).unwrap_or_default();
            let cat_part = c.category.as_deref().filter(|s| !s.is_empty()).map(|cat| format!(" | [{}]", cat)).unwrap_or_default();
            let desc_part = c.description.as_deref().filter(|s| !s.is_empty()).map(|d| format!(" | {}", d)).unwrap_or_default();
            out.push_str(&format!(
                "• {} | {} | {}:{}{} | {} | {}{}{}\n",
                c.alias,
                c.engine.to_uppercase(),
                c.host,
                c.port,
                db_part,
                tier_short,
                mode,
                cat_part,
                desc_part
            ));
        }
        return Ok(out.trim_end().to_string());
    }

    let conn = find_active_conn(&target)?;
    let db_override = payload
        .get("database")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let pattern = payload
        .get("pattern")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let table = payload
        .get("table")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let sql = payload
        .get("query")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let limit = payload
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(50)
        .clamp(1, 500) as usize;
    let max_cell_len = payload
        .get("max_cell_len")
        .and_then(|v| v.as_u64())
        .unwrap_or(200)
        .clamp(32, 4000) as usize;

    tokio::task::spawn_blocking(move || -> Result<String, String> {
        use mysql::prelude::Queryable;
        let is_mysql = conn.engine.eq_ignore_ascii_case("mysql");

        match action.as_str() {
            "list_databases" => {
                if is_mysql {
                    let mut c = open_mysql(&conn, None)?;
                    let dbs: Vec<String> = c
                        .query("SHOW DATABASES")
                        .map_err(|e| format!("Query gagal: {}", e))?;
                    Ok(if dbs.is_empty() {
                        "(kosong)".into()
                    } else {
                        dbs.join("\n")
                    })
                } else {
                    let mut c = open_postgres(&conn, None)?;
                    let rows = c
                        .query("SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname", &[])
                        .map_err(|e| format!("Query gagal: {}", e))?;
                    let dbs: Vec<String> = rows.into_iter().map(|r| r.get(0)).collect();
                    Ok(if dbs.is_empty() {
                        "(kosong)".into()
                    } else {
                        dbs.join("\n")
                    })
                }
            }
            "list_tables" => {
                if is_mysql {
                    let mut c = open_mysql(&conn, db_override.as_deref())?;
                    let query = if let Some(ref pat) = pattern {
                        format!("SHOW TABLES LIKE '{}'", pat.replace('\'', "''"))
                    } else {
                        "SHOW TABLES".to_string()
                    };
                    let tables: Vec<String> = c
                        .query(query)
                        .map_err(|e| format!("Query gagal: {}", e))?;
                    Ok(if tables.is_empty() {
                        "(tidak ada tabel)".into()
                    } else {
                        let shown = tables.len().min(200);
                        let mut out = tables[..shown].join("\n");
                        if tables.len() > shown {
                            out.push_str(&format!("\n--- {} / {} tabel (gunakan pattern untuk filter) ---", shown, tables.len()));
                        } else {
                            out.push_str(&format!("\n--- {} tabel ---", tables.len()));
                        }
                        out
                    })
                } else {
                    let mut c = open_postgres(&conn, db_override.as_deref())?;
                    let rows = if let Some(ref pat) = pattern {
                        c.query(
                            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name ILIKE $1 ORDER BY table_name",
                            &[pat],
                        )
                    } else {
                        c.query(
                            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
                            &[],
                        )
                    }
                    .map_err(|e| format!("Query gagal: {}", e))?;
                    let tables: Vec<String> = rows.into_iter().map(|r| r.get(0)).collect();
                    Ok(if tables.is_empty() {
                        "(tidak ada tabel)".into()
                    } else {
                        let mut out = tables.join("\n");
                        out.push_str(&format!("\n--- {} tabel ---", tables.len()));
                        out
                    })
                }
            }
            "describe_table" => {
                let tbl = sanitize_ident(&table)?;
                if is_mysql {
                    let mut c = open_mysql(&conn, db_override.as_deref())?;
                    let qualified = tbl
                        .split('.')
                        .map(|p| format!("`{}`", p))
                        .collect::<Vec<_>>()
                        .join(".");
                    let rows: Vec<mysql::Row> = c
                        .query(format!("SHOW COLUMNS FROM {}", qualified))
                        .map_err(|e| format!("Query gagal: {}", e))?;
                    let mut out = String::from("column\ttype\tflags\tdefault\n");
                    for r in rows {
                        let field = r.as_ref(0).map(format_mysql_value).unwrap_or_default();
                        let col_type = r.as_ref(1).map(format_mysql_value).unwrap_or_default();
                        let is_null = r.as_ref(2).map(format_mysql_value).unwrap_or_default();
                        let key = r.as_ref(3).map(format_mysql_value).unwrap_or_default();
                        let def = r.as_ref(4).map(format_mysql_value).unwrap_or_else(|| "NULL".into());
                        let extra = r.as_ref(5).map(format_mysql_value).unwrap_or_default();
                        let mut flags = Vec::new();
                        if key == "PRI" { flags.push("PK"); }
                        else if key == "UNI" { flags.push("UQ"); }
                        else if key == "MUL" { flags.push("IDX"); }
                        if is_null == "NO" { flags.push("NN"); }
                        if extra.contains("auto_increment") { flags.push("AI"); }
                        out.push_str(&format!("{}\t{}\t{}\t{}\n", field, col_type, flags.join(","), def));
                    }
                    Ok(out.trim_end().to_string())
                } else {
                    let mut c = open_postgres(&conn, db_override.as_deref())?;
                    let (schema, tbl_name) = tbl.split_once('.').unwrap_or(("public", tbl.as_str()));
                    let rows = c
                        .query(
                            "SELECT column_name, data_type, is_nullable, COALESCE(column_default, 'NULL') \
                             FROM information_schema.columns \
                             WHERE table_schema = $1 AND table_name = $2 \
                             ORDER BY ordinal_position",
                            &[&schema, &tbl_name],
                        )
                        .map_err(|e| format!("Query gagal: {}", e))?;
                    let mut out = String::from("column\ttype\tflags\tdefault\n");
                    for r in rows {
                        let col_name: String = r.get(0);
                        let data_type: String = r.get(1);
                        let is_null: String = r.get(2);
                        let def: String = r.get(3);
                        let flag = if is_null == "NO" { "NN" } else { "" };
                        out.push_str(&format!("{}\t{}\t{}\t{}\n", col_name, data_type, flag, format_cell(&def, 80)));
                    }
                    Ok(out.trim_end().to_string())
                }
            }
            "run_query" => {
                if sql.is_empty() {
                    return Err("Parameter 'query' tidak boleh kosong.".into());
                }
                if !conn.allow_elevated && is_mutating_sql(&sql) {
                    return Err(format!(
                        "DIBLOKIR (READ-ONLY): Koneksi '{}' berada pada mode READ-ONLY. Query modifikasi data/skema tidak diizinkan.",
                        conn.alias
                    ));
                }
                if is_mysql {
                    let mut c = open_mysql(&conn, db_override.as_deref())?;
                    if !conn.allow_elevated {
                        let _ = c.query_drop("SET SESSION TRANSACTION READ ONLY");
                    }
                    let mut result = c
                        .query_iter(&sql)
                        .map_err(|e| format!("SQL error: {}", e))?;
                    let headers: Vec<String> = result
                        .columns()
                        .as_ref()
                        .iter()
                        .map(|col| col.name_str().to_string())
                        .collect();
                    let mut lines = Vec::new();
                    if !headers.is_empty() {
                        lines.push(headers.join("\t"));
                    }
                    let mut shown = 0usize;
                    let mut truncated = false;
                    while let Some(row_res) = result.next() {
                        let row = row_res.map_err(|e| format!("Row read error: {}", e))?;
                        if shown >= limit {
                            truncated = true;
                            break;
                        }
                        let mut cells = Vec::with_capacity(row.len());
                        for i in 0..row.len() {
                            let val = row.as_ref(i).map(format_mysql_value).unwrap_or_else(|| "NULL".into());
                            cells.push(format_cell(&val, max_cell_len));
                        }
                        lines.push(cells.join("\t"));
                        shown += 1;
                    }
                    if headers.is_empty() {
                        let affected = result.affected_rows();
                        return Ok(format!("OK ({} rows affected)", affected));
                    }
                    let mut out = lines.join("\n");
                    if truncated {
                        out.push_str(&format!("\n--- {} rows shown (capped at limit={}) ---", shown, limit));
                    } else {
                        out.push_str(&format!("\n--- {} rows ---", shown));
                    }
                    Ok(out)
                } else {
                    let mut c = open_postgres(&conn, db_override.as_deref())?;
                    if !conn.allow_elevated {
                        let _ = c.batch_execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
                    }
                    if is_mutating_sql(&sql) {
                        let affected = c.execute(&sql, &[]).map_err(|e| format!("SQL error: {}", e))?;
                        return Ok(format!("OK ({} rows affected)", affected));
                    }
                    let rows = c.query(&sql, &[]).map_err(|e| format!("SQL error: {}", e))?;
                    if rows.is_empty() {
                        return Ok("--- 0 rows ---".into());
                    }
                    let cols = rows[0].columns();
                    let mut lines = Vec::new();
                    lines.push(cols.iter().map(|col| col.name().to_string()).collect::<Vec<_>>().join("\t"));
                    let shown = rows.len().min(limit);
                    for r in &rows[..shown] {
                        let cells: Vec<String> = r
                            .columns()
                            .iter()
                            .enumerate()
                            .map(|(i, col)| format_cell(&format_pg_value(r, i, col), max_cell_len))
                            .collect();
                        lines.push(cells.join("\t"));
                    }
                    let mut out = lines.join("\n");
                    if rows.len() > shown {
                        out.push_str(&format!("\n--- {} / {} rows shown (capped at limit={}) ---", shown, rows.len(), limit));
                    } else {
                        out.push_str(&format!("\n--- {} rows ---", shown));
                    }
                    Ok(out)
                }
            }
            _ => Err(format!("Action DB tidak dikenal: '{}'", action)),
        }
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))?
}
