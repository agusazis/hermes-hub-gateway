#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, Emitter, WindowEvent};
use std::path::PathBuf;

mod watcher;
mod mcp_bridge;
mod vault;
mod config;
mod workspace;
pub mod ssh_vault;
pub mod mikrotik_vault;
pub mod db_vault;

#[tauri::command]
fn get_system_config() -> config::GlobalConfig {
    config::load_config()
}

#[tauri::command]
async fn select_project_folder() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let output = tokio::process::Command::new("powershell")
            .args(&[
                "-NoProfile",
                "-Command",
                "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Pilih Folder Project Target'; if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }"
            ])
            .output()
            .await;

        if let Ok(out) = output {
            let res = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !res.is_empty() {
                return Ok(Some(res));
            }
        }
        Ok(None)
    }
    #[cfg(not(windows))]
    {
        if let Ok(out) = tokio::process::Command::new("zenity")
            .args(&["--file-selection", "--directory", "--title=Pilih Folder Project Target"])
            .output()
            .await
        {
            if out.status.success() {
                let res = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !res.is_empty() {
                    return Ok(Some(res));
                }
            }
        }

        if let Ok(out) = tokio::process::Command::new("kdialog")
            .args(&["--getexistingdirectory", "--title", "Pilih Folder Project Target"])
            .output()
            .await
        {
            if out.status.success() {
                let res = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !res.is_empty() {
                    return Ok(Some(res));
                }
            }
        }

        #[cfg(target_os = "macos")]
        {
            if let Ok(out) = tokio::process::Command::new("osascript")
                .args(&["-e", "POSIX path of (choose folder with prompt \"Pilih Folder Project Target\")"])
                .output()
                .await
            {
                if out.status.success() {
                    let res = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !res.is_empty() {
                        return Ok(Some(res));
                    }
                }
            }
        }

        Ok(None)
    }
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct PlatformEnvironment {
    pub os: String,
    pub home_dir: String,
    pub node_path: String,
    pub runner_path: String,
}

#[tauri::command]
fn get_platform_environment() -> PlatformEnvironment {
    let _ = config::get_app_data_dir();
    let os = std::env::consts::OS.to_string();
    let home = dirs::home_dir().unwrap_or_else(|| {
        if os == "windows" {
            std::path::PathBuf::from("C:\\Users\\Default")
        } else {
            std::path::PathBuf::from("/home/user")
        }
    });
    let home_str = home.to_string_lossy().to_string().replace('\\', "/");

    let (node_path, runner_path) = if os == "windows" {
        (
            format!("{}/AppData/Local/hermes/node/node.exe", home_str),
            format!("{}/.hermes-hub/scripts/run_mcp.js", home_str),
        )
    } else {
        (
            "node".to_string(),
            format!("{}/.hermes-hub/scripts/run_mcp.js", home_str),
        )
    };

    PlatformEnvironment {
        os,
        home_dir: home_str,
        node_path,
        runner_path,
    }
}

#[tauri::command]
fn save_system_config(mut cfg: config::GlobalConfig) -> Result<(), String> {
    if cfg.active_profile.trim().is_empty() || cfg.active_profile.trim().eq_ignore_ascii_case("default") {
        let resolved = config::resolve_default_profile();
        if !resolved.is_empty() {
            cfg.active_profile = resolved;
        }
    }
    let eval_host = cfg.default_hermes_evaluator_url.split(':').nth(1).unwrap_or("").trim_start_matches('/');
    let mnemo_host = cfg.default_mnemosyne_url.split(':').nth(1).unwrap_or("").trim_start_matches('/');
    
    if !eval_host.is_empty() && !mnemo_host.is_empty() && eval_host != mnemo_host {
        return Err(format!(
            "Pelanggaran Integritas Arsitektur: Host Hermes Evaluator ('{}') dan Host Mnemosyne ('{}') tidak sama! Otak dan Memori wajib berada di server fisik/VM yang sama.",
            eval_host, mnemo_host
        ));
    }

    let old_cfg = config::load_config();
    let mcp_changed = old_cfg.mcp_servers != cfg.mcp_servers
        || old_cfg.mikrotik_mcp_enabled != cfg.mikrotik_mcp_enabled
        || old_cfg.remote_ssh_mcp_enabled != cfg.remote_ssh_mcp_enabled
        || old_cfg.db_mcp_enabled != cfg.db_mcp_enabled;

    config::save_config(&cfg);

    if mcp_changed {
        if let Some(home) = dirs::home_dir() {
            let hub_dir = home.join(".hermes-hub");
            if let Ok(entries) = std::fs::read_dir(&hub_dir) {
                for entry in entries.flatten() {
                    if let Some(fname) = entry.file_name().to_str() {
                        if fname.starts_with("mcp_tools_cache") && fname.ends_with(".json") {
                            let _ = std::fs::remove_file(entry.path());
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn update_tray_status(app: tauri::AppHandle, tooltip: String, unread_count: u32, icon_rgba: Option<Vec<u8>>, icon_width: Option<u32>, icon_height: Option<u32>) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let display_tooltip = if unread_count > 0 {
            format!("Hermes Hub Gateway ({} update baru)\n{}", unread_count, tooltip)
        } else {
            "Hermes Hub Gateway (Active Background)".to_string()
        };
        let _ = tray.set_tooltip(Some(display_tooltip));

        if let (Some(rgba), Some(w), Some(h)) = (icon_rgba, icon_width, icon_height) {
            let icon = tauri::image::Image::new_owned(rgba, w, h);
            let _ = tray.set_icon(Some(icon));
        }
    }
    Ok(())
}

#[tauri::command]
fn open_ssh_audit_logs_folder() -> Result<String, String> {
    let home = dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    let log_dir = home.join(".hermes-hub").join("logs");
    let _ = std::fs::create_dir_all(&log_dir);

    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&log_dir)
            .spawn()
            .map_err(|e| format!("Gagal membuka Windows Explorer: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&log_dir)
            .spawn()
            .map_err(|e| format!("Gagal membuka file manager Linux (xdg-open): {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&log_dir)
            .spawn()
            .map_err(|e| format!("Gagal membuka Finder macOS: {}", e))?;
    }

    Ok(log_dir.to_string_lossy().to_string())
}

#[tauri::command]
fn open_in_browser(url: String) -> Result<(), String> {
    if url.trim().is_empty() {
        return Ok(());
    }
    let target = url.trim().to_string();
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("cmd")
            .args(&["/c", "start", "", &target])
            .spawn()
            .map_err(|e| format!("Gagal membuka browser Windows: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Gagal membuka browser macOS: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Gagal membuka browser Linux: {}", e))?;
    }
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct AppUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub release_notes: String,
    pub published_at: String,
    pub html_url: String,
    pub download_url: Option<String>,
    pub asset_name: Option<String>,
}

#[tauri::command]
async fn check_app_update(current_version: String) -> Result<AppUpdateInfo, String> {
    let client = reqwest::Client::builder()
        .user_agent("HermesHubGateway-Updater")
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Gagal inisialisasi HTTP client: {}", e))?;

    let url = "https://api.github.com/repos/agusazis/hermes-hub-gateway/releases/latest";
    let resp = client.get(url)
        .header("Accept", "application/vnd.github.v3+json")
        .send()
        .await
        .map_err(|e| format!("Gagal menghubungi server update: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Server update mengembalikan status HTTP {}", resp.status()));
    }

    let release_val: serde_json::Value = resp.json().await
        .map_err(|e| format!("Gagal mem-parsing metadata rilis: {}", e))?;

    let tag_name = release_val.get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let release_name = release_val.get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(&tag_name)
        .to_string();

    let release_notes = release_val.get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let published_at = release_val.get("published_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let html_url = release_val.get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("https://github.com/agusazis/hermes-hub-gateway/releases")
        .to_string();

    let clean_curr = current_version.trim_start_matches('v').trim();
    let clean_latest = tag_name.trim_start_matches('v').trim();

    fn parse_semver(s: &str) -> Vec<u64> {
        s.split('.')
            .map(|p| p.chars().take_while(|c| c.is_ascii_digit()).collect::<String>())
            .filter_map(|p| p.parse::<u64>().ok())
            .collect()
    }

    let curr_parts = parse_semver(clean_curr);
    let latest_parts = parse_semver(clean_latest);

    let mut has_update = false;
    if clean_curr == clean_latest {
        has_update = false;
    } else {
        for i in 0..std::cmp::max(curr_parts.len(), latest_parts.len()) {
            let c = curr_parts.get(i).copied().unwrap_or(0);
            let l = latest_parts.get(i).copied().unwrap_or(0);
            if l > c {
                has_update = true;
                break;
            } else if l < c {
                has_update = false;
                break;
            }
        }
    }

    let mut download_url = None;
    let mut asset_name = None;

    if let Some(assets) = release_val.get("assets").and_then(|v| v.as_array()) {
        #[cfg(windows)]
        let target_ext = "-setup.exe";
        #[cfg(target_os = "linux")]
        let target_ext = ".AppImage";
        #[cfg(target_os = "macos")]
        let target_ext = ".dmg";

        for asset in assets {
            if let Some(name) = asset.get("name").and_then(|v| v.as_str()) {
                if name.ends_with(target_ext) {
                    asset_name = Some(name.to_string());
                    download_url = asset.get("browser_download_url").and_then(|v| v.as_str()).map(|s| s.to_string());
                    break;
                }
            }
        }

        if download_url.is_none() {
            for asset in assets {
                if let Some(name) = asset.get("name").and_then(|v| v.as_str()) {
                    #[cfg(windows)]
                    let matched = name.ends_with(".exe") || name.ends_with(".msi");
                    #[cfg(target_os = "linux")]
                    let matched = name.ends_with(".AppImage") || name.ends_with(".deb") || name.ends_with(".rpm");
                    #[cfg(target_os = "macos")]
                    let matched = name.ends_with(".dmg") || name.ends_with(".tar.gz");

                    if matched {
                        asset_name = Some(name.to_string());
                        download_url = asset.get("browser_download_url").and_then(|v| v.as_str()).map(|s| s.to_string());
                        break;
                    }
                }
            }
        }
    }

    Ok(AppUpdateInfo {
        current_version,
        latest_version: tag_name,
        has_update,
        release_name,
        release_notes,
        published_at,
        html_url,
        download_url,
        asset_name,
    })
}

#[tauri::command]
async fn download_and_install_update(download_url: String, asset_name: String) -> Result<String, String> {
    if download_url.trim().is_empty() {
        return Err("URL download pembaruan tidak valid.".to_string());
    }

    let client = reqwest::Client::builder()
        .user_agent("HermesHubGateway-Updater")
        .build()
        .map_err(|e| format!("Gagal inisialisasi HTTP client: {}", e))?;

    let resp = client.get(&download_url)
        .send()
        .await
        .map_err(|e| format!("Gagal mengunduh file pembaruan: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Gagal download file rilis (HTTP {})", resp.status()));
    }

    let bytes = resp.bytes().await
        .map_err(|e| format!("Gagal membaca buffer paket rilis: {}", e))?;

    let temp_dir = std::env::temp_dir();
    let target_file_path = temp_dir.join(&asset_name);

    std::fs::write(&target_file_path, &bytes)
        .map_err(|e| format!("Gagal menyimpan installer rilis ke disk: {}", e))?;

    let installer_str = target_file_path.to_string_lossy().to_string();

    #[cfg(windows)]
    {
        let current_exe = std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("Hermes Hub Gateway.exe"));
        let current_exe_str = current_exe.to_string_lossy().to_string();

        let restart_bat = temp_dir.join("hhg_update_restart.bat");
        let bat_content = format!(
            "@echo off\r\ntaskkill /F /IM \"hermes-hub-gateway.exe\" >nul 2>&1\r\ntaskkill /F /IM \"Hermes Hub Gateway.exe\" >nul 2>&1\r\ntimeout /t 2 /nobreak >nul\r\nstart /wait \"\" \"{installer}\" /S\r\ntimeout /t 2 /nobreak >nul\r\nstart \"\" \"{app_exe}\"\r\ndel \"%~f0\"\r\n",
            installer = installer_str,
            app_exe = current_exe_str
        );
        let _ = std::fs::write(&restart_bat, bat_content);

        let _ = std::process::Command::new("cmd")
            .args(&["/c", "start", "", &restart_bat.to_string_lossy().to_string()])
            .spawn()
            .map_err(|e| format!("Gagal meluncurkan script updater restart Windows: {}", e))?;
    }

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(metadata) = std::fs::metadata(&target_file_path) {
            let mut perms = metadata.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(&target_file_path, perms);
        }

        if asset_name.ends_with(".AppImage") {
            let restart_sh = temp_dir.join("hhg_update_restart.sh");
            let sh_content = format!(
                "#!/bin/bash\nsleep 2\n\"{}\" &\nrm -f \"$0\"\n",
                target_file_path.to_string_lossy()
            );
            let _ = std::fs::write(&restart_sh, sh_content);
            if let Ok(meta) = std::fs::metadata(&restart_sh) {
                let mut p = meta.permissions();
                p.set_mode(0o755);
                let _ = std::fs::set_permissions(&restart_sh, p);
            }
            let _ = std::process::Command::new("bash")
                .arg(restart_sh.to_str().unwrap_or(""))
                .spawn();
        } else {
            let _ = std::process::Command::new("xdg-open")
                .arg(&target_file_path)
                .spawn()
                .map_err(|e| format!("Gagal membuka installer Linux: {}", e))?;
        }
    }

    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg(&target_file_path)
            .spawn()
            .map_err(|e| format!("Gagal membuka paket instalasi macOS: {}", e))?;
    }

    Ok(format!("Installer {} berhasil diunduh dan diluncurkan.", asset_name))
}

#[tauri::command]
fn remove_workspace_junction(target_path: String) -> Result<(), String> {
    if target_path.trim().is_empty() {
        return Ok(());
    }
    let p = PathBuf::from(target_path.trim());
    let junc = p.join(".agents");
    workspace::remove_ntfs_junction(&junc)
}

#[tauri::command]
fn reset_system_config() -> Result<config::GlobalConfig, String> {
    let clean_cfg = config::GlobalConfig::default();
    config::save_config(&clean_cfg);
    Ok(clean_cfg)
}

#[tauri::command]
fn get_skill_detail(workspace_id: String, skill_name: String) -> Result<serde_json::Value, String> {
    let cfg = config::load_config();
    let ws = match cfg.workspaces.iter().find(|w| w.id == workspace_id).cloned() {
        Some(w) => w,
        None => {
            if let Some(first) = cfg.workspaces.first().cloned() {
                first
            } else {
                return Ok(serde_json::json!({
                    "name": skill_name,
                    "content": format!("# {}\n\nBelum ada workspace yang dikonfigurasi.", skill_name),
                    "references": []
                }));
            }
        }
    };
    let raw_internal = PathBuf::from(&ws.internal_skills_path);
    let internal_path = if raw_internal.join("skills").is_dir() {
        raw_internal.join("skills")
    } else {
        raw_internal
    };

    let skill_dir = internal_path.join(&skill_name);

    let skill_file = skill_dir.join("SKILL.md");
    let content = if skill_file.exists() {
        std::fs::read_to_string(&skill_file).unwrap_or_else(|_| "Gagal membaca berkas SKILL.md dari disk.".to_string())
    } else {
        format!("# Skill: {}\n\nBerkas `SKILL.md` belum tersinkronisasi atau tidak ditemukan di direktori internal:\n`{:?}`\n\nSilakan jalankan `Sync Rules Now` untuk mengunduh berkas fisik asli dari GitLab.", skill_name, skill_dir)
    };

    let mut references = Vec::new();
    let ref_dir = skill_dir.join("references");
    if ref_dir.exists() {
        if let Ok(entries) = std::fs::read_dir(ref_dir) {
            for e in entries.flatten() {
                if let Some(n) = e.file_name().to_str() {
                    references.push(n.to_string());
                }
            }
        }
    }

    Ok(serde_json::json!({
        "name": skill_name,
        "content": content,
        "references": references,
        "path": skill_dir.to_string_lossy().to_string()
    }))
}

#[tauri::command]
fn get_skill_reference_content(workspace_id: String, skill_name: String, reference_file: String) -> Result<serde_json::Value, String> {
    let cfg = config::load_config();
    let ws = match cfg.workspaces.iter().find(|w| w.id == workspace_id).cloned() {
        Some(w) => w,
        None => match cfg.workspaces.first().cloned() {
            Some(first) => first,
            None => {
                return Ok(serde_json::json!({
                    "file_name": reference_file,
                    "content": format!("# {}\n\nWorkspace tidak ditemukan.", reference_file)
                }));
            }
        }
    };

    let raw_internal = PathBuf::from(&ws.internal_skills_path);
    let internal_path = if raw_internal.join("skills").is_dir() {
        raw_internal.join("skills")
    } else {
        raw_internal
    };

    let ref_path = internal_path
        .join(&skill_name)
        .join("references")
        .join(&reference_file);

    let content = if ref_path.exists() {
        std::fs::read_to_string(&ref_path).unwrap_or_else(|_| "Gagal membaca berkas referensi fisik dari disk.".to_string())
    } else {
        format!("# Referensi Teknis: {}\n\nBerkas referensi belum tersinkronisasi ke disk lokal:\n`{:?}`\n\nSilakan jalankan `Sync Rules Now`.", reference_file, ref_path)
    };

    Ok(serde_json::json!({
        "file_name": reference_file,
        "content": content
    }))
}

#[tauri::command]
fn create_workspace_declarative(name: String, target_path: String) -> Result<config::Workspace, String> {
    let mut cfg = config::load_config();
    let id = name.to_lowercase().replace(' ', "-");

    let home = dirs::home_dir().unwrap_or_else(|| {
        if cfg!(windows) {
            PathBuf::from("C:\\Users\\Default")
        } else {
            PathBuf::from("/home/user")
        }
    });
    let internal_skills_path = home
        .join(".hermes-hub")
        .join("workspaces")
        .join(&id)
        .join("skills");

    let _ = std::fs::create_dir_all(&internal_skills_path);

    let ws = config::Workspace {
        id: id.clone(),
        name: name.clone(),
        target_path: target_path.clone(),
        internal_skills_path: internal_skills_path.to_string_lossy().to_string(),
        hermes_evaluator_url: cfg.default_hermes_evaluator_url.clone(),
        mnemosyne_url: cfg.default_mnemosyne_url.clone(),
        git_target: None,
        enabled: true,
    };

    let target_dir = PathBuf::from(&target_path);
    if target_dir.exists() {
        let _ = workspace::scaffold_new_agents_structure(&target_dir, &name);
    }

    if let Some(pos) = cfg.workspaces.iter().position(|w| w.id == id) {
        cfg.workspaces[pos] = ws.clone();
    } else {
        cfg.workspaces.push(ws.clone());
    }
    cfg.active_workspace_id = id;
    config::save_config(&cfg);

    Ok(ws)
}

#[tauri::command]
async fn update_agents_template_from_github() -> Result<serde_json::Value, String> {
    match workspace::fetch_agents_template_from_github().await {
        Ok(msg) => {
            let cfg = config::load_config();
            let mut applied_count = 0usize;
            for ws in cfg.workspaces.iter().filter(|w| w.enabled || w.id == cfg.active_workspace_id) {
                let target_dir = std::path::PathBuf::from(&ws.target_path);
                if target_dir.exists() {
                    let _ = workspace::scaffold_new_agents_structure(&target_dir, &ws.name);
                    applied_count += 1;
                }
            }
            Ok(serde_json::json!({
                "success": true,
                "message": format!("{} dan otomatis diterapkan ke {} workspace aktif!", msg, applied_count)
            }))
        },
        Err(e) => Err(e)
    }
}

#[tauri::command]
async fn trigger_manual_sync(workspace_id: Option<String>) -> serde_json::Value {
    let cfg = config::load_config();
    let target_id = workspace_id.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| cfg.active_workspace_id.clone());
    let ws = match cfg.workspaces.iter().find(|w| w.id == target_id).cloned() {
        Some(w) => w,
        None => {
            if let Some(first) = cfg.workspaces.iter().find(|w| w.enabled).cloned().or_else(|| cfg.workspaces.first().cloned()) {
                first
            } else {
                return serde_json::json!({
                    "success": false,
                    "message": "Belum ada workspace yang dikonfigurasi untuk disinkronkan."
                });
            }
        }
    };
    
    if let Err(err) = watcher::sync_rules_from_git(&ws).await {
        return serde_json::json!({
            "success": false,
            "message": err
        });
    }

    let target_dir = std::path::PathBuf::from(&ws.target_path);
    if target_dir.exists() {
        let _ = workspace::scaffold_new_agents_structure(&target_dir, &ws.name);
    }

    let repo_display = ws.git_target.as_ref()
        .map(|g| {
            if !g.repo_url.trim().is_empty() {
                g.repo_url.trim().to_string()
            } else if !g.project_id.trim().is_empty() {
                format!("Project ID #{}", g.project_id.trim())
            } else {
                "Git Repository".to_string()
            }
        })
        .unwrap_or_else(|| "Git Repository".to_string());

    serde_json::json!({
        "success": true,
        "workspace_name": ws.name,
        "repo_display": repo_display,
        "target_path": ws.target_path,
        "message": format!("Sinkronisasi aturan & SOP dari Git ({}) berhasil, serta AGENTS.md di project \"{}\" berhasil diperbarui!", repo_display, ws.name)
    })
}

#[tauri::command]
async fn test_telegram_broadcast(bot_token: String, chat_id: String, topic_id: Option<String>) -> Result<serde_json::Value, String> {
    if bot_token.trim().is_empty() || chat_id.trim().is_empty() {
        return Err("Bot Token dan Target Chat ID wajib diisi.".to_string());
    }

    let clean_token = bot_token.trim();
    let url = format!("https://api.telegram.org/bot{}/sendMessage", clean_token);

    let mut body = serde_json::json!({
        "chat_id": chat_id.trim(),
        "text": "🚀 [Hermes Hub Gateway] Uji koneksi notifikasi broadcast bot Telegram berhasil terhubung! Status: READY.",
        "parse_mode": "HTML"
    });

    if let Some(t_id) = topic_id {
        if !t_id.trim().is_empty() {
            if let Ok(topic_num) = t_id.trim().parse::<i64>() {
                body["message_thread_id"] = serde_json::json!(topic_num);
            }
        }
    }

    let client = reqwest::Client::new();
    let res = client.post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Koneksi jaringan ke Telegram gagal: {}", e))?;

    let status = res.status();
    let resp_text = res.text().await.unwrap_or_default();

    if status.is_success() {
        Ok(serde_json::json!({
            "success": true,
            "message": format!("✓ Pesan Telegram berhasil dikirim ke Chat ID {}!", chat_id)
        }))
    } else {
        Err(format!("Telegram API Error (HTTP {}): {}", status.as_u16(), resp_text))
    }
}

#[tauri::command]
fn get_skills_hierarchy(workspace_id: String) -> Result<Vec<serde_json::Value>, String> {
    let cfg = config::load_config();
    let ws = match cfg.workspaces.iter().find(|w| w.id == workspace_id).cloned() {
        Some(w) => w,
        None => {
            if let Some(first) = cfg.workspaces.first().cloned() {
                first
            } else {
                return Ok(Vec::new());
            }
        }
    };
    let raw_internal = PathBuf::from(&ws.internal_skills_path);
    let internal_path = if raw_internal.join("skills").is_dir() {
        raw_internal.join("skills")
    } else {
        raw_internal
    };

    let mut result = Vec::new();

    if internal_path.exists() {
        if let Ok(entries) = std::fs::read_dir(&internal_path) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let skill_name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
                    if skill_name.starts_with(".") || skill_name == "specialists" || skill_name == "tools" || skill_name == "rules" || skill_name == "memory" || skill_name == "skills" {
                        continue;
                    }

                    let skill_md = path.join("SKILL.md");
                    if !skill_md.exists() {
                        continue;
                    }

                    let ref_dir = path.join("references");
                    let mut references = Vec::new();
                    if ref_dir.exists() {
                        if let Ok(ref_entries) = std::fs::read_dir(ref_dir) {
                            for re in ref_entries.flatten() {
                                if let Some(rn) = re.file_name().to_str() {
                                    if !rn.starts_with(".") {
                                        references.push(rn.to_string());
                                    }
                                }
                            }
                        }
                    }

                    let mut desc = format!("Aturan koding otomatis tersinkron dari repository {}", ws.name);
                    let mut skill_author = if !cfg.active_profile.trim().is_empty() && !cfg.active_profile.trim().eq_ignore_ascii_case("default") {
                        cfg.active_profile.clone()
                    } else {
                        let resolved = config::resolve_default_profile();
                        if resolved.is_empty() { "maintainer".to_string() } else { resolved }
                    };
                    if let Ok(content) = std::fs::read_to_string(&skill_md) {
                        let mut desc_found = false;
                        for line in content.lines() {
                            let trimmed = line.trim();
                            if !desc_found && trimmed.starts_with("# ") {
                                desc = trimmed.trim_start_matches("# ").trim().to_string();
                                desc_found = true;
                            } else if !desc_found && trimmed.starts_with("description:") {
                                desc = trimmed.trim_start_matches("description:").trim().trim_matches('"').trim_matches('\'').to_string();
                                desc_found = true;
                            } else if trimmed.starts_with("author:") {
                                let parsed_author = trimmed.trim_start_matches("author:").trim().trim_matches('"').trim_matches('\'').to_string();
                                if !parsed_author.is_empty() {
                                    skill_author = parsed_author;
                                }
                            }
                        }
                    }

                    result.push(serde_json::json!({
                        "name": skill_name,
                        "workspace_id": ws.id,
                        "category": "core",
                        "author": skill_author,
                        "created_at": "2026-10-18",
                        "desc": desc,
                        "references": references
                    }));
                }
            }
        }
    }

    Ok(result)
}

#[tauri::command]
async fn test_gateway_connection(evaluator_url: String, mnemosyne_url: String) -> Result<serde_json::Value, String> {
    if evaluator_url.trim().is_empty() || mnemosyne_url.trim().is_empty() {
        return Err("URL Evaluator dan URL Mnemosyne wajib diisi.".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(3500))
        .build()
        .map_err(|e| e.to_string())?;

    let eval_url = if evaluator_url.ends_with('/') {
        format!("{}health", evaluator_url)
    } else {
        format!("{}/health", evaluator_url)
    };
    let eval_res = client.get(&eval_url).send().await;
    let eval_status = match eval_res {
        Ok(r) if r.status().is_success() => "ONLINE (HTTP 200)".to_string(),
        Ok(r) => format!("HTTP {}", r.status().as_u16()),
        Err(e) => format!("Gagal: {}", e)
    };

    let mnemo_res = client.get(&mnemosyne_url).send().await;
    let mnemo_status = match mnemo_res {
        Ok(r) if r.status().is_success() => "ONLINE (HTTP 200)".to_string(),
        Ok(r) if r.status().as_u16() == 404 => "ONLINE (Service Reachable)".to_string(),
        Ok(r) => format!("HTTP {}", r.status().as_u16()),
        Err(e) => format!("Gagal: {}", e)
    };

    Ok(serde_json::json!({
        "success": true,
        "evaluator_status": eval_status,
        "mnemosyne_status": mnemo_status,
        "message": format!("Hasil Koneksi Nyata -> Evaluator: {}, Mnemosyne: {}", eval_status, mnemo_status)
    }))
}

#[tauri::command]
async fn test_git_remote(repo_url: String, auth_token: Option<String>) -> Result<serde_json::Value, String> {
    if repo_url.trim().is_empty() {
        return Err("URL Git remote wajib diisi.".to_string());
    }

    let mut target_url = repo_url.trim().to_string();
    if let Some(token) = auth_token {
        if !token.trim().is_empty() && target_url.starts_with("http") {
            let parts: Vec<&str> = target_url.split("://").collect();
            if parts.len() == 2 {
                target_url = format!("{}://oauth2:{}@{}", parts[0], token.trim(), parts[1]);
            }
        }
    }

    let output = tokio::process::Command::new("git")
        .args(&["ls-remote", &target_url, "HEAD"])
        .output()
        .await;

    match output {
        Ok(out) => {
            if out.status.success() {
                let stdout = String::from_utf8_lossy(&out.stdout);
                let head_ref = stdout.lines().next().unwrap_or("HEAD").chars().take(12).collect::<String>();
                Ok(serde_json::json!({
                    "success": true,
                    "message": format!("✓ Terhubung ke Git Remote! Commit HEAD: {}", head_ref)
                }))
            } else {
                let stderr = String::from_utf8_lossy(&out.stderr);
                Err(format!("Git error: {}", stderr.trim()))
            }
        },
        Err(e) => Err(format!("Gagal mengeksekusi git CLI: {}", e))
    }
}

#[tauri::command]
async fn list_git_projects(provider: String, base_url: String, token: String) -> Result<Vec<workspace::GitProjectItem>, String> {
    workspace::list_remote_projects(&provider, &base_url, &token).await
}

#[tauri::command]
fn check_workspace_readiness(project_path: String) -> workspace::WorkspaceReadinessReport {
    workspace::audit_workspace_readiness(&PathBuf::from(project_path))
}

#[tauri::command]
fn scaffold_new_agents_project(dest_path: String, project_name: String) -> Result<(), String> {
    workspace::scaffold_new_agents_structure(&PathBuf::from(dest_path), &project_name)
}

#[tokio::main]
async fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            let app_handle = app.handle().clone();

            let show_i = MenuItem::with_id(app, "show", "Buka Dashboard", true, None::<&str>)?;
            let sync_i = MenuItem::with_id(app, "sync", "Reload & Sync Rules", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Stop & Keluar Aplikasi", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &sync_i, &quit_i])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray").menu(&menu);
            if let Some(default_icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(default_icon.clone());
            }
            let _tray = tray_builder
                .show_menu_on_left_click(false)
                .tooltip("Hermes Hub Gateway (Active Background)")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "quit" => {
                        std::process::exit(0);
                    }
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                    "sync" => {
                        let _ = app.emit("tray-sync-clicked", ());
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    match event {
                        TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } => {
                            let app = tray.app_handle();
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.unminimize();
                                let _ = window.set_focus();
                            }
                        }
                        TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
                            let app = tray.app_handle();
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.unminimize();
                                let _ = window.set_focus();
                            }
                        }
                        _ => {}
                    }
                })
                .build(app)?;

            let handle_clone = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let initial_cfg = config::load_config();
                if let Some(active_ws) = initial_cfg.workspaces.iter().find(|w| w.id == initial_cfg.active_workspace_id) {
                    let _ = watcher::sync_rules_from_git(active_ws).await;
                }
                watcher::start_watcher_loop(handle_clone).await;
            });

            tauri::async_runtime::spawn(async move {
                mcp_bridge::start_mcp_server().await;
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_system_config,
            select_project_folder,
            get_platform_environment,
            save_system_config,
            reset_system_config,
            get_skill_detail,
            get_skill_reference_content,
            create_workspace_declarative,
            trigger_manual_sync,
            update_agents_template_from_github,
            test_telegram_broadcast,
            get_skills_hierarchy,
            test_gateway_connection,
            test_git_remote,
            list_git_projects,
            check_workspace_readiness,
            scaffold_new_agents_project,
            remove_workspace_junction,
            open_ssh_audit_logs_folder,
            open_in_browser,
            check_app_update,
            download_and_install_update,
            update_tray_status,
            ssh_vault::list_ssh_hosts,
            ssh_vault::provision_ssh_host,
            ssh_vault::test_ssh_connection,
            ssh_vault::remove_ssh_host,
            ssh_vault::toggle_ssh_host_permission,
            ssh_vault::toggle_ssh_host_enabled,
            ssh_vault::get_ssh_audit_logs,
            ssh_vault::clear_ssh_audit_logs,
            mikrotik_vault::list_mikrotik_routers,
            mikrotik_vault::save_mikrotik_router,
            mikrotik_vault::remove_mikrotik_router,
            mikrotik_vault::toggle_mikrotik_router_enabled,
            mikrotik_vault::test_mikrotik_connection,
            db_vault::list_db_connections,
            db_vault::save_db_connection,
            db_vault::remove_db_connection,
            db_vault::toggle_db_connection_enabled,
            db_vault::toggle_db_connection_elevation,
            db_vault::test_db_connection
        ])
        .run(tauri::generate_context!())
        .expect("error while running Hermes Hub Gateway application");
}
