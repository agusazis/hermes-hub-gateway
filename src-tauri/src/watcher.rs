use crate::config::{load_config, GitTarget, GlobalConfig, Workspace};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

fn resolve_workspace_for_transcript(cfg: &GlobalConfig, content: &str, default_ws: &Workspace) -> Workspace {
    let norm_content = content.replace("\\\\", "/").replace('\\', "/").to_lowercase();
    let mut best_match: Option<(usize, usize, Workspace)> = None;

    for ws in cfg.workspaces.iter().filter(|w| w.enabled) {
        let norm_target = ws.target_path.trim().replace('\\', "/").trim_end_matches('/').to_lowercase();
        if norm_target.is_empty() {
            continue;
        }
        if let Some(pos) = norm_content.find(&norm_target) {
            let len = norm_target.len();
            let is_better = match best_match {
                None => true,
                Some((best_pos, best_len, _)) => pos < best_pos || (pos == best_pos && len > best_len),
            };
            if is_better {
                best_match = Some((pos, len, ws.clone()));
            }
        }
    }

    best_match.map(|(_, _, ws)| ws).unwrap_or_else(|| default_ws.clone())
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ReviewRequestPayload {
    pub client: String,
    pub profile_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub transcript_tail: String,
    pub git_target: Option<GitTarget>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ReviewResponsePayload {
    pub status: String,
    pub has_lesson: bool,
    pub skill_name: Option<String>,
    pub commit_message: Option<String>,
}

pub async fn start_watcher_loop(app: AppHandle) {
    let home = dirs::home_dir().unwrap_or_else(|| {
        if cfg!(windows) {
            PathBuf::from("C:\\Users\\Default")
        } else {
            PathBuf::from("/home/user")
        }
    });
    let mut brain_dirs = Vec::new();
    let p_ide = home.join(".gemini").join("antigravity-ide").join("brain");
    let p_agy = home.join(".gemini").join("antigravity").join("brain");
    if p_ide.exists() { brain_dirs.push(p_ide.clone()); }
    if p_agy.exists() { brain_dirs.push(p_agy.clone()); }

    println!("[Watcher] Monitoring Antigravity Brain dirs: {:?}", brain_dirs);

    let mut file_offsets: HashMap<PathBuf, u64> = HashMap::new();

    // Baseline Initialization: Catat ukuran awal semua file yang sudah ada
    for b_dir in &brain_dirs {
        if let Ok(entries) = fs::read_dir(b_dir) {
            for entry in entries.flatten() {
                let conv_dir = entry.path();
                if conv_dir.is_dir() {
                    let jsonl_path = conv_dir.join(".system_generated").join("logs").join("transcript.jsonl");
                    let target_file = if jsonl_path.exists() { jsonl_path } else { conv_dir };
                    if target_file.is_file() {
                        if let Ok(m) = fs::metadata(&target_file) {
                            file_offsets.insert(target_file, m.len());
                        }
                    }
                }
            }
        }
    }

    loop {
        tokio::time::sleep(Duration::from_millis(2500)).await;

        if !brain_dirs.contains(&p_ide) && p_ide.exists() {
            brain_dirs.push(p_ide.clone());
        }
        if !brain_dirs.contains(&p_agy) && p_agy.exists() {
            brain_dirs.push(p_agy.clone());
        }

        if brain_dirs.is_empty() {
            continue;
        }

        let cfg = load_config();
        if cfg.workspaces.is_empty() {
            continue;
        }

        let default_ws = match cfg.workspaces.iter().find(|w| w.id == cfg.active_workspace_id).cloned()
            .or_else(|| cfg.workspaces.iter().find(|w| w.enabled).cloned())
            .or_else(|| cfg.workspaces.first().cloned()) {
            Some(w) => w,
            None => continue,
        };

        for brain_dir in &brain_dirs {
            if let Ok(entries) = fs::read_dir(brain_dir) {
                for entry in entries.flatten() {
                    let conv_dir = entry.path();
                    if conv_dir.is_dir() {
                        let jsonl_path = conv_dir.join(".system_generated").join("logs").join("transcript.jsonl");
                        let path = if jsonl_path.exists() {
                            jsonl_path
                        } else {
                            conv_dir.clone()
                        };

                        if path.is_file() {
                            let is_target = match path.extension().and_then(|s| s.to_str()) {
                                Some("jsonl") | Some("json") => true,
                                _ => false,
                            };
                            if !is_target {
                                continue;
                            }

                            let metadata = match fs::metadata(&path) {
                                Ok(m) => m,
                                Err(_) => continue,
                            };
                            let len = metadata.len();
                            let last_len = file_offsets.get(&path).copied().unwrap_or(0);

                            if len > last_len && last_len > 0 {
                                if let Ok(content) = fs::read_to_string(&path) {
                                    if content.contains("_DO_NOT_CAPTURE_BLOCK") {
                                        file_offsets.insert(path.clone(), len);
                                        continue;
                                    }

                                    let tail_window = if content.len() > 12000 {
                                        &content[content.len() - 12000..]
                                    } else {
                                        &content[..]
                                    };

                                    let conv_id = entry.file_name().to_string_lossy().to_string();

                                    let _ = app.emit("watcher-event", serde_json::json!({
                                        "status": "evaluating",
                                        "conversation_id": conv_id,
                                        "file": path.to_string_lossy()
                                    }));

                                    let resolved_profile = if cfg.active_profile.trim().is_empty() || cfg.active_profile.trim().eq_ignore_ascii_case("default") {
                                        crate::config::resolve_default_profile()
                                    } else {
                                        cfg.active_profile.clone()
                                    };

                                    let target_ws = resolve_workspace_for_transcript(&cfg, &content, &default_ws);

                                    let payload = ReviewRequestPayload {
                                        client: "hermes-hub-gateway".to_string(),
                                        profile_id: resolved_profile,
                                        workspace_id: target_ws.id.clone(),
                                        conversation_id: conv_id.clone(),
                                        transcript_tail: tail_window.to_string(),
                                        git_target: target_ws.git_target.clone(),
                                    };

                                    let evaluator_url = format!("{}/review", target_ws.hermes_evaluator_url.trim_end_matches('/'));
                                    let client = reqwest::Client::builder()
                                        .timeout(Duration::from_secs(45))
                                        .build()
                                        .unwrap_or_default();

                                    let res = client.post(&evaluator_url).json(&payload).send().await;

                                    match res {
                                        Ok(response) => {
                                            if let Ok(review_res) = response.json::<ReviewResponsePayload>().await {
                                                if review_res.has_lesson {
                                                    let skill = review_res.skill_name.unwrap_or_else(|| "new-rule".to_string());
                                                    println!("[Watcher] Lesson learned detected: {}", skill);

                                                    let _ = app.emit("lesson-learned", serde_json::json!({
                                                        "skill_name": skill,
                                                        "commit": review_res.commit_message,
                                                        "time": Utc::now().to_rfc3339()
                                                    }));

                                                    let _ = sync_rules_from_git(&target_ws).await;
                                                }
                                            }
                                        }
                                        Err(e) => {
                                            eprintln!("[Watcher] Failed to send review payload: {}", e);
                                        }
                                    }
                                }
                            }
                            file_offsets.insert(path, len);
                        }
                    }
                }
            }
        }
    }
}

pub async fn sync_rules_from_git(ws: &crate::config::Workspace) -> Result<(), String> {
    let internal_path = PathBuf::from(&ws.internal_skills_path);
    let _ = fs::create_dir_all(&internal_path);
    println!("[Git Sync] Synchronizing rules for workspace {} at {:?}", ws.id, internal_path);

    if let Some(git) = &ws.git_target {
        let git_dir_check = internal_path.join(".git");
        let mut git_success = false;
        let mut git_error: Option<String> = None;
        let auth_token = git.auth_token.trim();
        let plain_repo_url = git.repo_url.trim();
        let mut repo_url = plain_repo_url.to_string();
        if !auth_token.is_empty() && repo_url.starts_with("http") {
            let parts: Vec<&str> = repo_url.splitn(2, "://").collect();
            if parts.len() == 2 {
                repo_url = format!("{}://oauth2:{}@{}", parts[0], auth_token, parts[1]);
            }
        }
        let sanitize = |raw: &[u8]| -> String {
            let stderr = String::from_utf8_lossy(raw);
            if !auth_token.is_empty() {
                stderr.replace(auth_token, "***")
            } else {
                stderr.into_owned()
            }
        };

        if git_dir_check.exists() {
            if !plain_repo_url.is_empty() {
                let _ = tokio::process::Command::new("git")
                    .arg("-C")
                    .arg(&internal_path)
                    .args(&["remote", "set-url", "origin", plain_repo_url])
                    .output()
                    .await;
            }
            let pull_target = if repo_url.is_empty() {
                "origin"
            } else {
                repo_url.as_str()
            };
            println!("[Git Sync] Running git fetch {} {}", if pull_target == "origin" { "origin" } else { "<authenticated-url>" }, git.target_branch);
            let res = tokio::process::Command::new("git")
                .arg("-C")
                .arg(&internal_path)
                .args(&["fetch", pull_target, &git.target_branch])
                .output()
                .await;
            match res {
                Ok(out) if out.status.success() => {
                    println!("[Git Sync] Running git reset --hard FETCH_HEAD");
                    let reset_res = tokio::process::Command::new("git")
                        .arg("-C")
                        .arg(&internal_path)
                        .args(&["reset", "--hard", "FETCH_HEAD"])
                        .output()
                        .await;
                    match reset_res {
                        Ok(rout) if rout.status.success() => {
                            git_success = true;
                        }
                        Ok(rout) => {
                            let sanitized = sanitize(&rout.stderr);
                            let msg = format!("git reset gagal ({}): {}", rout.status, sanitized.trim());
                            eprintln!("[Git Sync] {}", msg);
                            git_error = Some(msg);
                        }
                        Err(err) => {
                            let msg = format!("git reset command error: {}", err);
                            eprintln!("[Git Sync] {}", msg);
                            git_error = Some(msg);
                        }
                    }
                }
                Ok(out) => {
                    let sanitized = sanitize(&out.stderr);
                    let msg = format!("git fetch gagal ({}): {}", out.status, sanitized.trim());
                    eprintln!("[Git Sync] {}", msg);
                    git_error = Some(msg);
                }
                Err(err) => {
                    let msg = format!("git fetch command error: {}", err);
                    eprintln!("[Git Sync] {}", msg);
                    git_error = Some(msg);
                }
            }
        } else if !repo_url.is_empty() {
            println!("[Git Sync] Running git clone into {:?}", internal_path);
            let res = tokio::process::Command::new("git")
                .args(&["clone", "-b", &git.target_branch, &repo_url, &internal_path.to_string_lossy()])
                .output()
                .await;
            match res {
                Ok(out) if out.status.success() => {
                    git_success = true;
                    if !plain_repo_url.is_empty() {
                        let _ = tokio::process::Command::new("git")
                            .arg("-C")
                            .arg(&internal_path)
                            .args(&["remote", "set-url", "origin", plain_repo_url])
                            .output()
                            .await;
                    }
                }
                Ok(out) => {
                    let sanitized = sanitize(&out.stderr);
                    let msg = format!("git clone gagal ({}): {}", out.status, sanitized.trim());
                    eprintln!("[Git Sync] {}", msg);
                    git_error = Some(msg);
                }
                Err(err) => {
                    let msg = format!("git clone command error: {}", err);
                    eprintln!("[Git Sync] {}", msg);
                    git_error = Some(msg);
                }
            }
        }

        // SECURITY: Cache adalah mirror read-only; reflog tidak dibutuhkan dan dapat
        // menyimpan URL bertoken dari git pull/clone versi lama. Purge setelah sync sukses.
        if git_success {
            let _ = tokio::process::Command::new("git")
                .arg("-C")
                .arg(&internal_path)
                .args(&["reflog", "expire", "--expire=now", "--all"])
                .output()
                .await;
        }

        // OTOMASI LOCAL DEVELOPER PROFILE:
        // Jika USER.md belum ada tapi USER.md.example ada di repository, salin menjadi USER.md
        let user_md = internal_path.join("USER.md");
        let user_md_example = internal_path.join("USER.md.example");
        if !user_md.exists() && user_md_example.exists() {
            let _ = fs::copy(&user_md_example, &user_md);
            println!("[Git Sync] Automatically instantiated USER.md from USER.md.example");
        }

        // STANDAR STRUKTUR HERMES EVALUATOR:
        // Seluruh skill harus berada di subfolder `skills/<skill_name>/SKILL.md`
        let skills_root = internal_path.join("skills");
        let _ = fs::create_dir_all(&skills_root);

        // Jika git clone meletakkan skill langsung di internal_path (tanpa subfolder skills/),
        // reorganisasi otomatis agar selalu sesuai standar Evaluator:
        if let Ok(entries) = std::fs::read_dir(&internal_path) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    let dir_name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
                    if dir_name != "skills" && dir_name != ".git" && p.join("SKILL.md").exists() {
                        let target = skills_root.join(dir_name);
                        if !target.exists() {
                            let _ = std::fs::rename(&p, &target);
                        }
                    }
                }
            }
        }

        let skill_count = std::fs::read_dir(&skills_root)
            .map(|entries| {
                entries
                    .flatten()
                    .filter(|e| e.path().is_dir() && e.path().join("SKILL.md").exists())
                    .count()
            })
            .unwrap_or(0);

        if !git_success || skill_count < 10 {
            println!("[Git Sync] Local skill count in standard skills/ is {} (< 10). Fetching via GitLab REST API...", skill_count);
            if let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(20)).build() {
                let host = git.repo_url.split("/").take(3).collect::<Vec<&str>>().join("/");
                let project_identifier = if !git.project_id.trim().is_empty() {
                    git.project_id.clone()
                } else {
                    let parts: Vec<&str> = git.repo_url.trim_end_matches(".git").split('/').collect();
                    if parts.len() >= 2 {
                        format!("{}%2F{}", parts[parts.len()-2], parts[parts.len()-1])
                    } else {
                        "84".to_string()
                    }
                };

                let tree_url = format!("{}/api/v4/projects/{}/repository/tree?path=skills&ref={}&recursive=true&per_page=100", host, project_identifier, git.target_branch);
                let mut req = client.get(&tree_url);
                if !git.auth_token.trim().is_empty() {
                    req = req.header("PRIVATE-TOKEN", git.auth_token.trim());
                }

                if let Ok(resp) = req.send().await {
                    if resp.status().is_success() {
                        if let Ok(tree) = resp.json::<Vec<serde_json::Value>>().await {
                            for item in tree {
                                if item.get("type").and_then(|t| t.as_str()) == Some("blob") {
                                    if let Some(path_str) = item.get("path").and_then(|p| p.as_str()) {
                                        // path_str contoh: "skills/simgos2-db-audit/SKILL.md"
                                        let rel_sub = path_str.strip_prefix("skills/").unwrap_or(path_str);
                                        let dest_file = skills_root.join(rel_sub);
                                        if let Some(parent) = dest_file.parent() {
                                            let _ = fs::create_dir_all(parent);
                                        }

                                        let encoded_file = path_str.replace('/', "%2F");
                                        let raw_url = format!("{}/api/v4/projects/{}/repository/files/{}/raw?ref={}", host, project_identifier, encoded_file, git.target_branch);
                                        let mut f_req = client.get(&raw_url);
                                        if !git.auth_token.trim().is_empty() {
                                            f_req = f_req.header("PRIVATE-TOKEN", git.auth_token.trim());
                                        }
                                        if let Ok(f_resp) = f_req.send().await {
                                            if let Ok(bytes) = f_resp.bytes().await {
                                                let _ = fs::write(&dest_file, &bytes);
                                            }
                                        }
                                    }
                                }
                            }
                            git_success = true;
                            println!("[Git Sync] Direct REST API sync completed into standard {:?}", skills_root);
                        }
                    } else if git_error.is_none() {
                        git_error = Some(format!("GitLab REST API gagal (HTTP {}). Periksa Auth Token.", resp.status()));
                    }
                }
            }
        }

        if !git_success {
            return Err(git_error.unwrap_or_else(|| "Gagal sinkronisasi repositori Git.".to_string()));
        }
    }

    Ok(())
}

