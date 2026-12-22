# Hermes Hub Gateway (HHG)

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/agusazis/hermes-hub-gateway?color=emerald)](https://github.com/agusazis/hermes-hub-gateway/releases)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-cyan.svg)](https://v2.tauri.app/)
[![React 18](https://img.shields.io/badge/React-18-blue.svg)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg)](https://www.typescriptlang.org/)
[![Platform: Multi-OS](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux-emerald.svg)]()

**Hermes Hub Gateway (HHG)** adalah aplikasi desktop *cross-platform* (Windows & Linux) dan *cognitive control plane* mandiri yang menjembatani AI Coding IDE (**Antigravity**, **Cursor**, **Zed Editor**, **VS Code**) dengan ekosistem Model Context Protocol (MCP), cognitive memory, remote SSH server, dan infrastruktur jaringan tanpa konfigurasi terpisah.

Dibangun dengan **Tauri v2 (Rust Backend)** dan **React 18 / Tailwind CSS (Frontend)**, HHG memisahkan sepenuhnya kontrol hak akses lokal pengembang dari eksekusi AI Agent.

```mermaid
flowchart LR
    IDE["AI Coding IDE (Antigravity / Cursor / Zed / VS Code)"] --> HHG["Hermes Hub Gateway (run_mcp.js + IPC Bridge)"]
    HHG --> LOCAL["Server MCP Lokal (Dynamic Child Process)"]
    HHG --> SSH["Remote SSH Gateway (Ed25519 Vault)"]
    HHG --> MTK["Router MikroTik Gateway (RouterOS API :8728)"]
    HHG --> MEM["Mnemosyne Memory & Hermes Evaluator"]
    HHG --> CACHE["Zero-Footprint Cache (Rules & Skills Sync)"]
```

---

## Arsitektur Utama & Fitur Unggulan

### 1. Zero-Footprint Cognitive Engine & Multi-Workspace Sync
* **Tanpa Injeksi Junction `.agents`:** Menggantikan pendekatan legacy symlink/NTFS junction dengan sinkronisasi rules & skills ke cache terpusat secara *zero-footprint*.
* **Multi-Workspace Git Sync (`watcher.rs`):** Menarik rules/skills dari repositori GitLab atau GitHub secara otomatis dengan pembersihan token (*token scrubbing*) dari `origin` dan reflog setelah sinkronisasi berhasil.
* **On-Demand Progressive Disclosure:** AI Agent mengambil environment, rules, dan skills hanya saat dibutuhkan melalui MCP `hermes-gateway`.

### 2. Dynamic Multi-Server MCP Hub (`run_mcp.js` & `mcp_bridge.rs`)
* **Isolasi Per Server (`<30 tools/server`):** Konfigurasi MCP IDE di-generate secara dinamis per server dan dijalankan terisolasi ke proses child untuk mencegah *drop schema* akibat batas payload IDE.
* **IPC Pipe Bridge (`\\.\pipe\hhg-bridge`):** Menghubungkan IDE ke seluruh layanan HHG melalui komunikasi lokal terisolasi.
* **Dual IDE Copy Support:** Salin konfigurasi satu klik untuk format **Antigravity / Cursor** (`mcpServers`) maupun **Zed Editor** (`context_servers`).

### 3. Isolated Remote SSH Gateway (`ssh_vault.rs`)
* **Isolated Key Vault:** Pasangan kunci Ed25519 dibuat dan disimpan privat di `~/.hermes-hub/vault/ssh_keys/` — **bukan** di `~/.ssh/` — sehingga AI Agent tidak dapat mem-bypass kebijakan gateway.
* **Zero-Password Persistence:** Password remote hanya dipakai sekali saat deploy public key awal dan tidak pernah disimpan ke disk atau config.
* **Dynamic Permission Gate & Tiering:** Saklar **`READ-ONLY`** (mencegat perintah write/`sudo` berbahaya) vs **`FULL`**, serta label tier (`Production` / `Development`).
* **Kategori, Filter Toolbar & Card/List View (`v0.8.94`):**
  * Field opsional **`category`** (preset `SIMGOS`, `Display / IoT`, `Infrastruktur`, `PACS / Medis`, `Dev / Lainnya` atau custom) yang juga bisa difilter lewat parameter `category` pada tool MCP `ssh_list_hosts`.
  * Toolbar filter real-time: pencarian (alias, IP, user, kategori, deskripsi), dropdown Environment, Status (`Aktif`/`Non-Aktif`), Mode Akses (`Read-Only`/`Full`), pill filter kategori dinamis, dan tombol `Reset Filter`.
  * Toggle tampilan **Card (Grid)** ↔ **List (Tabel Ringkas)**.
* **Kontrol Operasional:** Saklar **MCP Global SSH** (matikan seluruh akses SSH ke IDE tanpa mengubah status tiap host) dan tombol batch ping **`Uji Semua Host`**.

### 4. Router MikroTik Gateway (`mikrotik_vault.rs`)
* **Native RouterOS API:** Koneksi TCP langsung ke RouterOS API (port `8728`) tanpa ketergantungan Python lokal.
* **Multi-Router Management:** Manajemen terpusat beberapa router, status/ping check, serta ekspos tool `mikrotik_*` ke IDE.

### 5. Audit Trail, Observability & Silent Auto-Update
* **Audit Trail Terpusat:** Mencatat seluruh eksekusi tool MCP dan SSH (`mcp_audit.log` / `ssh_audit.log`) lengkap dengan target, mode, status, dan durasi.
* **Live Agent Infrastructure:** Pemantauan status langsung untuk **Evaluator**, **Mnemosyne Memory**, dan **IPC Pipe Bridge**, serta panel **Evolution Logs**.
* **Tema Adaptif:** Mendukung mode **Gelap**, **Terang**, dan **Sistem**.
* **Background Silent Update:** Pembaruan aplikasi berjalan senyap tanpa mengunci binary dan otomatis membuka ulang HHG setelah instalasi selesai.

---

## Instalasi Cepat (GitHub Releases)

Unduh installer terbaru sesuai OS Anda di halaman **[GitHub Releases](https://github.com/agusazis/hermes-hub-gateway/releases)**:
* **Windows:** `.exe` / `.msi`
* **Linux:** `.AppImage` / `.deb` / `.rpm`

---

## Build dari Sumber & CI/CD

### Kebutuhan Sistem:
* **Node.js 22+** & Rust stable toolchain (`cargo`).
* **Linux:** `libwebkit2gtk-4.1-dev`, `build-essential`, `curl`, `wget`, `file`, `libxdo-dev`, `libssl-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`.
* **Windows:** C++ Build Tools & WebView2 runtime.

### Langkah Build Lokal:
```bash
# 1. Clone repository
git clone https://github.com/agusazis/hermes-hub-gateway.git
cd hermes-hub-gateway

# 2. Install dependensi
npm install

# 3. Jalankan pre-build verification gates
npm run verify

# 4. Mode development
npm run tauri dev

# 5. Build binary rilis produksi
npm run tauri build
```
Paket rilis lokal terbentuk di `src-tauri/target/release/bundle/`.

### CI/CD Otomatis (GitHub Actions):
Workflow [`.github/workflows/build-windows.yml`](.github/workflows/build-windows.yml) otomatis menjalankan build multi-platform (`windows-latest` & `ubuntu-22.04`) setiap ada `push` ke branch `main` (meliputi `npm install` → `npm run verify` → `tauri-apps/tauri-action` dengan tag rilis dinamis `v__VERSION__`).

---

## Privasi Kredensial & Batasan Keamanan

* **Isolasi Kredensial Lokal:** Token akses Git (PAT), password database/router, dan kunci SSH hanya disimpan di mesin lokal pengembang.
* **Non-Invasive Architecture:** HHG tidak memodifikasi binary maupun runtime internal aplikasi IDE pihak ketiga.
* **Zero Host Discovery Leakage:** Konfigurasi host remote tidak diekspos ke jaringan publik; komunikasi IDE ↔ HHG berjalan melalui IPC lokal.

---

## Legal Disclaimer & Trademarks

* **Hermes Hub Gateway (HHG)** adalah perangkat lunak *independent open-source utility* yang dikembangkan secara independen dan **tidak berafiliasi secara resmi, tidak didukung secara langsung, maupun disponsori oleh Nous Research**.
* Nama "Hermes" atau referensi teknologi terkait digunakan semata-mata sebagai referensi kompatibilitas interoperabilitas ekosistem agen AI.
* Seluruh merek dagang, nama layanan, dan logo yang disebutkan dalam proyek ini adalah hak milik masing-masing pemilik resminya.

---

## Lisensi (License)

Proyek ini didistribusikan di bawah ketentuan lisensi **[Apache License 2.0](LICENSE)**.
