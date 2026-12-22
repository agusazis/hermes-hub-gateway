use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: Option<serde_json::Value>,
    pub method: String,
    pub params: Option<serde_json::Value>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<serde_json::Value>,
}

/// Unified MCP Hub HTTP/SSE and Named Pipe Server
pub async fn start_mcp_server() {
    let (tx, _) = broadcast::channel::<String>(100);
    let tx_arc = Arc::new(tx);

    // 1. Start HTTP/SSE Server on 127.0.0.1:9126 (Universal for all IDEs)
    let sse_tx = tx_arc.clone();
    tokio::spawn(async move {
        start_http_sse_server(sse_tx).await;
    });

    // 2. Start Windows Named Pipe listener on \\.\pipe\hhg-bridge (if on Windows)
    #[cfg(windows)]
    {
        tokio::spawn(async move {
            start_named_pipe_server().await;
        });
    }
}

async fn start_http_sse_server(tx: Arc<broadcast::Sender<String>>) {
    let addr = "127.0.0.1:9126";
    let listener = match TcpListener::bind(addr).await {
        Ok(l) => {
            println!("[Unified MCP Hub] HTTP/SSE Server running on http://{}/sse", addr);
            l
        }
        Err(e) => {
            eprintln!("[Unified MCP Hub] Gagal bind HTTP/SSE di {}: {}", addr, e);
            return;
        }
    };

    loop {
        if let Ok((mut stream, _)) = listener.accept().await {
            let tx_clone = tx.clone();
            tokio::spawn(async move {
                handle_http_client(&mut stream, tx_clone).await;
            });
        }
    }
}

async fn handle_http_client(stream: &mut TcpStream, tx: Arc<broadcast::Sender<String>>) {
    let mut buffer = [0u8; 8192];
    let n = match stream.read(&mut buffer).await {
        Ok(n) if n > 0 => n,
        _ => return,
    };

    let request_str = String::from_utf8_lossy(&buffer[..n]);
    let mut lines = request_str.lines();
    let first_line = lines.next().unwrap_or("");
    let parts: Vec<&str> = first_line.split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }

    let method = parts[0];
    let path = parts[1];

    if method == "GET" && (path == "/sse" || path.starts_with("/sse?")) {
        // Handle SSE endpoint
        let session_id = "default";
        let headers = "HTTP/1.1 200 OK\r\n\
Content-Type: text/event-stream\r\n\
Cache-Control: no-cache\r\n\
Connection: keep-alive\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Headers: *\r\n\r\n";
        if stream.write_all(headers.as_bytes()).await.is_err() {
            return;
        }

        // Send endpoint event as per MCP SSE spec
        let endpoint_event = format!("event: endpoint\r\ndata: /message?session_id={}\r\n\r\n", session_id);
        if stream.write_all(endpoint_event.as_bytes()).await.is_err() {
            return;
        }

        let mut rx = tx.subscribe();
        while let Ok(msg) = rx.recv().await {
            let sse_msg = format!("event: message\r\ndata: {}\r\n\r\n", msg);
            if stream.write_all(sse_msg.as_bytes()).await.is_err() {
                break;
            }
        }
    } else if method == "POST" && (path == "/message" || path.starts_with("/message?")) {
        // Handle incoming JSON-RPC POST from IDE
        let mut body = "";
        if let Some(pos) = request_str.find("\r\n\r\n") {
            body = &request_str[pos + 4..];
        }

        if let Ok(req) = serde_json::from_str::<JsonRpcRequest>(body.trim()) {
            let res = process_jsonrpc_request(req).await;
            if let Ok(res_str) = serde_json::to_string(&res) {
                // Broadcast response via SSE stream
                let _ = tx.send(res_str.clone());

                // HTTP 202 Accepted response for POST
                let http_res = "HTTP/1.1 202 Accepted\r\n\
Content-Type: application/json\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Headers: *\r\n\
Content-Length: 0\r\n\r\n";
                let _ = stream.write_all(http_res.as_bytes()).await;
            }
        } else {
            let bad_res = "HTTP/1.1 400 Bad Request\r\n\r\n";
            let _ = stream.write_all(bad_res.as_bytes()).await;
        }
    } else if method == "POST" && path == "/internal/db" {
        let mut body = "";
        if let Some(pos) = request_str.find("\r\n\r\n") {
            body = &request_str[pos + 4..];
        }
        let resp_json = match serde_json::from_str::<serde_json::Value>(body.trim()) {
            Ok(payload) => match crate::db_vault::handle_db_rpc(payload).await {
                Ok(text) => serde_json::json!({ "ok": true, "text": text }),
                Err(err) => serde_json::json!({ "ok": false, "error": err }),
            },
            Err(e) => serde_json::json!({ "ok": false, "error": format!("Invalid JSON body: {}", e) }),
        };
        let resp_body = resp_json.to_string();
        let http_res = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            resp_body.len(),
            resp_body
        );
        let _ = stream.write_all(http_res.as_bytes()).await;
    } else if method == "OPTIONS" {
        let cors_res = "HTTP/1.1 200 OK\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
Access-Control-Allow-Headers: Content-Type, Authorization\r\n\
Content-Length: 0\r\n\r\n";
        let _ = stream.write_all(cors_res.as_bytes()).await;
    } else {
        let not_found = "HTTP/1.1 404 Not Found\r\n\r\n";
        let _ = stream.write_all(not_found.as_bytes()).await;
    }
}

#[cfg(windows)]
async fn start_named_pipe_server() {
    use tokio::net::windows::named_pipe::ServerOptions;

    let pipe_name = r"\\.\pipe\hhg-bridge";
    println!("[Unified MCP Hub] Initializing Named Pipe listener on {}...", pipe_name);

    loop {
        let server = match ServerOptions::new()
            .first_pipe_instance(false)
            .create(pipe_name)
        {
            Ok(s) => s,
            Err(_) => {
                tokio::time::sleep(tokio::time::Duration::from_secs(3)).await;
                continue;
            }
        };

        if let Err(_) = server.connect().await {
            continue;
        }

        tokio::spawn(async move {
            let (reader, mut writer) = tokio::io::split(server);
            let mut buf_reader = BufReader::new(reader);
            let mut line = String::new();

            while let Ok(n) = buf_reader.read_line(&mut line).await {
                if n == 0 {
                    break;
                }
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    if let Ok(req) = serde_json::from_str::<JsonRpcRequest>(trimmed) {
                        let res = process_jsonrpc_request(req).await;
                        if let Ok(res_str) = serde_json::to_string(&res) {
                            let _ = writer.write_all(format!("{}\n", res_str).as_bytes()).await;
                            let _ = writer.flush().await;
                        }
                    }
                }
                line.clear();
            }
        });
    }
}

async fn process_jsonrpc_request(request: JsonRpcRequest) -> JsonRpcResponse {
    let cfg = crate::config::load_config();
    let req_ws_id = request.params.as_ref().and_then(|p| {
        p.get("arguments")
            .and_then(|a| a.get("workspace_id"))
            .or_else(|| p.get("workspace_id"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
    }).filter(|s| !s.is_empty());

    let selected_ws = req_ws_id
        .and_then(|id| cfg.workspaces.iter().find(|w| w.id == id || w.name == id).cloned())
        .or_else(|| cfg.workspaces.iter().find(|w| w.id == cfg.active_workspace_id).cloned())
        .or_else(|| cfg.workspaces.iter().find(|w| w.enabled).cloned())
        .or_else(|| cfg.workspaces.first().cloned());

    let raw_skills_dir = match selected_ws {
        Some(w) => PathBuf::from(&w.internal_skills_path),
        None => dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".hermes-hub").join("skills"),
    };
    let skills_dir = if raw_skills_dir.join("skills").is_dir() {
        raw_skills_dir.join("skills")
    } else {
        raw_skills_dir
    };

    handle_mcp_call(request, &skills_dir).await
}

pub async fn handle_mcp_call(request: JsonRpcRequest, skills_dir: &PathBuf) -> JsonRpcResponse {
    let method = request.method.as_str();

    match method {
        "initialize" => {
            JsonRpcResponse {
                jsonrpc: "2.0".to_string(),
                id: request.id,
                result: Some(serde_json::json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {
                        "tools": {}
                    },
                    "serverInfo": {
                        "name": "hermes-hub-gateway",
                        "version": "0.8.0"
                    }
                })),
                error: None,
            }
        }
        "notifications/initialized" => {
            JsonRpcResponse {
                jsonrpc: "2.0".to_string(),
                id: request.id,
                result: Some(serde_json::json!({})),
                error: None,
            }
        }
        "tools/list" => {
            let tools = serde_json::json!([
                {
                    "name": "hermes_get_skill",
                    "description": "Ambil isi aturan koding / SOP spesifik (SKILL.md) dari Hermes Hub Gateway secara on-demand.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "name": {
                                "type": "string",
                                "description": "Nama skill (contoh: 'simgos2-db-audit', 'git-workflow')"
                            }
                        },
                        "required": ["name"]
                    }
                },
                {
                    "name": "hermes_list_skills",
                    "description": "Daftar seluruh skill dan referensi SOP yang tersedia di workspace aktif.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {}
                    }
                },
                {
                    "name": "hermes_get_rule",
                    "description": "Ambil isi aturan arsitektur koding spesifik (ExtJS, PHP 8.2, Query Policy) dari HHG.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "category": {
                                "type": "string",
                                "description": "Kategori aturan (contoh: 'extjs', 'php82', 'database', 'security')"
                            }
                        },
                        "required": ["category"]
                    }
                },
                {
                    "name": "hermes_list_rules",
                    "description": "Daftar seluruh aturan koding arsitektural yang aktif di HHG.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {}
                    }
                },
                {
                    "name": "hermes_save_rule",
                    "description": "Simpan atau perbarui aturan arsitektur / pola koding (rule/pattern) baru ke dalam repository HHG langsung dari IDE.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "category": {
                                "type": "string",
                                "description": "Kategori aturan/slug (contoh: 'crud-pattern', 'extjs-styling', 'php82-types')"
                            },
                            "title": {
                                "type": "string",
                                "description": "Judul deskriptif aturan koding"
                            },
                            "content": {
                                "type": "string",
                                "description": "Isi lengkap aturan koding, pola standar, dan instruksi imperatif dalam format Markdown"
                            }
                        },
                        "required": ["category", "content"]
                    }
                },
                {
                    "name": "hermes_consult_specialist",
                    "description": "Konsultasi dengan persona spesialis virtual (DBA, Frontend Lead, Security Architect) untuk review teknis.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "role": {
                                "type": "string",
                                "description": "Peran spesialis (contoh: 'dba', 'frontend_lead', 'security_architect')"
                            },
                            "context": {
                                "type": "string",
                                "description": "Konteks teknis atau kode yang ingin direview"
                            }
                        },
                        "required": ["role"]
                    }
                },
                {
                    "name": "execute_sql_simrs",
                    "description": "Eksekusi query SQL read-only ke Database SIMRS RSUD dr. H. Jusuf SK melalui Hermes Gateway.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "sql": {
                                "type": "string",
                                "description": "SQL query SELECT/SHOW/DESCRIBE"
                            }
                        },
                        "required": ["sql"]
                    }
                }
            ]);

            JsonRpcResponse {
                jsonrpc: "2.0".to_string(),
                id: request.id,
                result: Some(serde_json::json!({ "tools": tools })),
                error: None,
            }
        }
        "tools/call" => {
            let params = request.params.unwrap_or(serde_json::Value::Null);
            let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
            let arguments = params.get("arguments").cloned().unwrap_or(serde_json::json!({}));

            match name {
                "hermes_get_skill" => {
                    let skill_name = arguments.get("name").and_then(|s| s.as_str()).unwrap_or("");
                    let skill_file = skills_dir.join(skill_name).join("SKILL.md");

                    if skill_file.exists() {
                        if let Ok(content) = fs::read_to_string(&skill_file) {
                            return JsonRpcResponse {
                                jsonrpc: "2.0".to_string(),
                                id: request.id,
                                result: Some(serde_json::json!({
                                    "content": [{
                                        "type": "text",
                                        "text": content
                                    }]
                                })),
                                error: None,
                            };
                        }
                    }

                    JsonRpcResponse {
                        jsonrpc: "2.0".to_string(),
                        id: request.id,
                        result: Some(serde_json::json!({
                            "content": [{
                                "type": "text",
                                "text": format!("Skill '{}' tidak ditemukan di direktori internal HHG: {:?}", skill_name, skills_dir)
                            }],
                            "isError": true
                        })),
                        error: None,
                    }
                }
                "hermes_list_skills" => {
                    let mut list = Vec::new();
                    if let Ok(entries) = fs::read_dir(&skills_dir) {
                        for e in entries.flatten() {
                            if e.path().is_dir() {
                                if let Some(n) = e.file_name().to_str() {
                                    list.push(n.to_string());
                                }
                            }
                        }
                    }

                    JsonRpcResponse {
                        jsonrpc: "2.0".to_string(),
                        id: request.id,
                        result: Some(serde_json::json!({
                            "content": [{
                                "type": "text",
                                "text": serde_json::to_string_pretty(&list).unwrap_or_default()
                            }]
                        })),
                        error: None,
                    }
                }
                "hermes_get_rule" => {
                    let raw_cat = arguments.get("category")
                        .or_else(|| arguments.get("name"))
                        .or_else(|| arguments.get("rule"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("");
                    let category: String = raw_cat
                        .to_lowercase()
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                        .collect();

                    if category.is_empty() {
                        JsonRpcResponse {
                            jsonrpc: "2.0".to_string(),
                            id: request.id,
                            result: None,
                            error: Some(serde_json::to_value(JsonRpcError {
                                code: -32602,
                                message: "Parameter 'category' wajib diisi.".to_string(),
                            }).unwrap_or_default()),
                        }
                    } else {
                        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
                        let rules_dir = home.join(".hermes-hub").join("rules");
                        let rule_file = rules_dir.join(format!("{}.md", category));

                        let content = if rule_file.exists() {
                            fs::read_to_string(&rule_file).unwrap_or_else(|_| format!("Gagal membaca aturan {}", category))
                        } else {
                            format!("Aturan '{}' belum didefinisikan di HHG rules repository.", category)
                        };

                        JsonRpcResponse {
                            jsonrpc: "2.0".to_string(),
                            id: request.id,
                            result: Some(serde_json::json!({
                                "content": [{
                                    "type": "text",
                                    "text": content
                                }]
                            })),
                            error: None,
                        }
                    }
                }
                "hermes_list_rules" => {
                    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
                    let rules_dir = home.join(".hermes-hub").join("rules");
                    let mut list = Vec::new();
                    if let Ok(entries) = fs::read_dir(rules_dir) {
                        for e in entries.flatten() {
                            if let Some(n) = e.file_name().to_str() {
                                if n.ends_with(".md") {
                                    let cat = n.trim_end_matches(".md").trim();
                                    if !cat.is_empty() {
                                        list.push(cat.to_string());
                                    }
                                }
                            }
                        }
                    }

                    JsonRpcResponse {
                        jsonrpc: "2.0".to_string(),
                        id: request.id,
                        result: Some(serde_json::json!({
                            "content": [{
                                "type": "text",
                                "text": serde_json::to_string_pretty(&list).unwrap_or_default()
                            }]
                        })),
                        error: None,
                    }
                }
                "hermes_save_rule" => {
                    let raw_cat = arguments.get("category")
                        .or_else(|| arguments.get("name"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("");
                    let category: String = raw_cat
                        .to_lowercase()
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                        .collect();
                    let title = arguments.get("title").and_then(|s| s.as_str()).unwrap_or("");
                    let content = arguments.get("content").and_then(|s| s.as_str()).unwrap_or("");

                    if category.is_empty() || content.trim().is_empty() {
                        JsonRpcResponse {
                            jsonrpc: "2.0".to_string(),
                            id: request.id,
                            result: None,
                            error: Some(serde_json::to_value(JsonRpcError {
                                code: -32602,
                                message: "Parameter 'category' dan 'content' wajib diisi.".to_string(),
                            }).unwrap_or_default()),
                        }
                    } else {
                        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
                        let rules_dir = home.join(".hermes-hub").join("rules");
                        let _ = fs::create_dir_all(&rules_dir);
                        let rule_file = rules_dir.join(format!("{}.md", category));

                        let file_content = if !title.is_empty() {
                            format!("# {}\n\n{}\n", title, content)
                        } else {
                            format!("{}\n", content)
                        };

                        match fs::write(&rule_file, file_content) {
                            Ok(_) => JsonRpcResponse {
                                jsonrpc: "2.0".to_string(),
                                id: request.id,
                                result: Some(serde_json::json!({
                                    "content": [{
                                        "type": "text",
                                        "text": format!("✓ Berhasil menyimpan aturan koding '{}' ke repository HHG.", category)
                                    }]
                                })),
                                error: None,
                            },
                            Err(e) => JsonRpcResponse {
                                jsonrpc: "2.0".to_string(),
                                id: request.id,
                                result: None,
                                error: Some(serde_json::to_value(JsonRpcError {
                                    code: -32603,
                                    message: format!("Gagal menulis file aturan: {}", e),
                                }).unwrap_or_default()),
                            },
                        }
                    }
                }
                "hermes_consult_specialist" => {
                    let role = arguments.get("role").and_then(|s| s.as_str()).unwrap_or("");
                    let context_text = arguments.get("context").and_then(|s| s.as_str()).unwrap_or("");
                    let advice = format!(
                        "[HERMES SPECIALIST ADVISORY: {}]\nBerdasarkan standar arsitektur RSUD dr. H. Jusuf SK untuk konteks: '{}'\nPastikan pemenuhan Clean Architecture, zero credential leak, dan validasi fisik query via Tabularis.",
                        role.to_uppercase(),
                        context_text
                    );

                    JsonRpcResponse {
                        jsonrpc: "2.0".to_string(),
                        id: request.id,
                        result: Some(serde_json::json!({
                            "content": [{
                                "type": "text",
                                "text": advice
                            }]
                        })),
                        error: None,
                    }
                }
                "execute_sql_simrs" => {
                    let sql = arguments.get("sql").and_then(|s| s.as_str()).unwrap_or("");
                    let client = reqwest::Client::new();
                    let resp = client.post("http://172.168.1.202:9125/query")
                        .json(&serde_json::json!({ "query": sql }))
                        .send()
                        .await;

                    let text_result = match resp {
                        Ok(res) => res.text().await.unwrap_or_else(|e| format!("Error response: {}", e)),
                        Err(e) => format!("Gagal menghubungi database gateway: {}", e),
                    };

                    JsonRpcResponse {
                        jsonrpc: "2.0".to_string(),
                        id: request.id,
                        result: Some(serde_json::json!({
                            "content": [{
                                "type": "text",
                                "text": text_result
                            }]
                        })),
                        error: None,
                    }
                }
                _ => JsonRpcResponse {
                    jsonrpc: "2.0".to_string(),
                    id: request.id,
                    result: None,
                    error: Some(serde_json::json!({
                        "code": -32601,
                        "message": format!("Tool '{}' tidak dikenali di Hermes Hub Gateway", name)
                    })),
                },
            }
        }
        _ => JsonRpcResponse {
            jsonrpc: "2.0".to_string(),
            id: request.id,
            result: None,
            error: Some(serde_json::json!({
                "code": -32601,
                "message": format!("Method '{}' tidak didukung", method)
            })),
        },
    }
}
