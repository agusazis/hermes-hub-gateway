// Hermes Hub Gateway - 100% Compliant Tool Names (<=64 total char IDs)
const readline = require("readline");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const http = require("http");
const { spawn } = require("child_process");

const homeDir = process.env.HOME || process.env.USERPROFILE || (typeof os.homedir === "function" ? os.homedir() : "/home/user");
// Parse command line arguments: e.g. node run_mcp.js --server=gitlab --workspace=my-ws
const targetServerArg = process.argv.find(a => a.startsWith("--server="));
const TARGET_SERVER = targetServerArg ? targetServerArg.split("=")[1].trim().toLowerCase() : null;
const targetWorkspaceArg = process.argv.find(a => a.startsWith("--workspace="));
const TARGET_WORKSPACE = targetWorkspaceArg ? targetWorkspaceArg.split("=")[1].trim() : null;

const serverSuffix = TARGET_SERVER ? `_${TARGET_SERVER.replace(/[^a-z0-9_-]/g, '_')}` : '';
const cacheFile = path.join(homeDir, ".hermes-hub", `mcp_tools_cache${serverSuffix}.json`);
const configPath = path.join(homeDir, ".hermes-hub", "config.json");
const defaultSkillsRepoDir = path.join(homeDir, ".hermes-hub", "workspaces", "ai-agents", "skills");
let sessionRootPaths = [];
const MAX_TOOL_NAME_LEN = 40;

function normalizePathForMatch(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return "";
  let p = rawPath.trim();
  if (p.startsWith("file://")) {
    try {
      p = decodeURIComponent(p.replace(/^file:\/\//i, ""));
      if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
    } catch (_) {}
  }
  p = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") p = p.toLowerCase();
  return p;
}

function resolveWorkspaceContext(cfg, toolArgs = {}) {
  const workspaces = Array.isArray(cfg?.workspaces) ? cfg.workspaces : [];
  const enabledWorkspaces = workspaces.filter(w => w && w.enabled !== false);
  const pool = enabledWorkspaces.length > 0 ? enabledWorkspaces : workspaces;

  let matched = null;
  const explicitId = (toolArgs?.workspace_id || "").trim();
  if (explicitId) {
    matched = pool.find(w => w.id === explicitId || w.name === explicitId)
      || workspaces.find(w => w.id === explicitId || w.name === explicitId)
      || null;
  }

  if (!matched && TARGET_WORKSPACE) {
    matched = pool.find(w => w.id === TARGET_WORKSPACE || w.name === TARGET_WORKSPACE)
      || workspaces.find(w => w.id === TARGET_WORKSPACE || w.name === TARGET_WORKSPACE)
      || null;
  }

  if (!matched) {
    const candidates = [...sessionRootPaths];
    try {
      const cwd = process.cwd();
      if (cwd) candidates.push(cwd);
    } catch (_) {}

    let bestScore = -1;
    for (const rawCandidate of candidates) {
      const normCand = normalizePathForMatch(rawCandidate);
      if (!normCand) continue;
      for (const ws of pool) {
        const normTarget = normalizePathForMatch(ws.target_path);
        if (!normTarget) continue;
        if (normCand === normTarget || normCand.startsWith(normTarget + "/") || normTarget.startsWith(normCand + "/")) {
          const score = Math.min(normCand.length, normTarget.length);
          if (score > bestScore) {
            bestScore = score;
            matched = ws;
          }
        }
      }
    }
  }

  if (!matched && cfg?.active_workspace_id) {
    matched = pool.find(w => w.id === cfg.active_workspace_id)
      || workspaces.find(w => w.id === cfg.active_workspace_id)
      || null;
  }

  if (!matched && pool.length > 0) {
    matched = pool[0];
  }

  const wsId = matched?.id || explicitId || TARGET_WORKSPACE || cfg?.active_workspace_id || "ai-agents";
  const repoDir = (matched?.internal_skills_path && matched.internal_skills_path.trim())
    ? matched.internal_skills_path.trim()
    : (matched ? path.join(homeDir, ".hermes-hub", "workspaces", wsId, "skills") : defaultSkillsRepoDir);
  const resolvedSkillsDir = fs.existsSync(path.join(repoDir, "skills")) ? path.join(repoDir, "skills") : repoDir;

  return {
    workspace: matched,
    workspaceId: wsId,
    skillsRepoDir: repoDir,
    skillsDir: resolvedSkillsDir,
    evaluatorUrl: matched?.hermes_evaluator_url || cfg?.default_hermes_evaluator_url || "",
    mnemosyneUrl: matched?.mnemosyne_url || cfg?.default_mnemosyne_url || "",
  };
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

let currentToolAudit = null;

function sendResponse(obj) {
  if (currentToolAudit) {
    const audit = currentToolAudit;
    currentToolAudit = null;
    if (!audit.isDedicated && typeof appendMcpAuditLog === "function") {
      try {
        const durationMs = Date.now() - audit.startTime;
        const isError = Boolean(obj && (obj.error || (obj.result && obj.result.isError)));
        let outPreview = "";
        if (obj && obj.result && obj.result.content && Array.isArray(obj.result.content)) {
          outPreview = obj.result.content.map(c => c.text || "").join("\n").slice(0, 300);
        } else if (obj && obj.error) {
          outPreview = (obj.error.message || JSON.stringify(obj.error)).slice(0, 300);
        }
        let targetName = TARGET_SERVER === "hermes" ? "hermes-gateway" : (TARGET_SERVER || "system");
        let serverId = targetName;
        let targetIp = "local";
        if (audit.target) {
          targetName = audit.target;
        } else if (typeof audit.toolName === "string" && audit.toolName.startsWith("db_")) {
          targetName = (audit.toolArgs && (audit.toolArgs.target || audit.toolArgs.connection)) || "db-gateway";
          serverId = "db-gateway";
        } else if (typeof audit.toolName === "string" && audit.toolName.startsWith("mikrotik")) {
          targetName = (audit.toolArgs && (audit.toolArgs.router || audit.toolArgs.target)) || "mikrotik";
          serverId = "mikrotik";
        } else if (typeof audit.toolName === "string" && audit.toolName.startsWith("ssh")) {
          targetName = "remote-ssh";
          serverId = "remote-ssh";
        }
        if (audit.serverId) serverId = audit.serverId;
        if (audit.targetIp) {
          targetIp = audit.targetIp;
        } else if (targetName === "hermes-gateway") {
          const cfg = loadConfig();
          const wsCtx = resolveWorkspaceContext(cfg, audit.toolArgs || {});
          if (wsCtx.workspaceId) targetIp = `ws:${wsCtx.workspaceId}`;
        }
        appendMcpAuditLog({
          server_type: TARGET_SERVER || "system",
          server_id: serverId,
          tool: audit.toolName,
          target: targetName,
          target_ip: targetIp,
          mode: "FULL",
          action_summary: JSON.stringify(audit.toolArgs || {}).slice(0, 500),
          status: isError ? "FAILED" : "SUCCESS",
          duration_ms: durationMs,
          output_preview: outPreview,
          exit_code: isError ? 1 : 0
        });
      } catch (_) {}
    }
  }
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function loadConfig() {
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, "utf-8"));
    }
  } catch (e) {}
  return { mcp_servers: [] };
}

const subprocessPool = new Map();
const SUBPROCESS_IDLE_TTL_MS = 5 * 60 * 1000;

function getSubprocessPoolKey(command, args, env) {
  const sortedEnv = env && typeof env === "object"
    ? Object.keys(env).sort().reduce((acc, k) => { acc[k] = env[k]; return acc; }, {})
    : {};
  const payload = JSON.stringify({
    command: String(command || ""),
    args: Array.isArray(args) ? args : [],
    env: sortedEnv
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function evictPooledWorker(key, worker, reason) {
  if (!worker || worker.closed) return;
  worker.closed = true;
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  if (subprocessPool.get(key) === worker) {
    subprocessPool.delete(key);
  }
  if (worker.rlOut) {
    try { worker.rlOut.close(); } catch (_) {}
  }
  if (worker.child) {
    try { worker.child.kill(); } catch (_) {}
  }
  const errMsg = reason || "Subprocess closed unexpectedly";
  for (const [, entry] of worker.pending.entries()) {
    clearTimeout(entry.timer);
    entry.resolve({
      jsonrpc: "2.0",
      id: entry.origId,
      error: { code: -32603, message: errMsg }
    });
  }
  worker.pending.clear();
}

function resetWorkerIdleTimer(key, worker) {
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  worker.idleTimer = setTimeout(() => {
    evictPooledWorker(key, worker, "Subprocess idle TTL expired");
  }, SUBPROCESS_IDLE_TTL_MS);
  if (typeof worker.idleTimer.unref === "function") {
    worker.idleTimer.unref();
  }
}

process.on("exit", () => {
  for (const [key, worker] of subprocessPool.entries()) {
    evictPooledWorker(key, worker, "Gateway exiting");
  }
});

function getOrCreatePooledWorker(command, args, env) {
  const key = getSubprocessPoolKey(command, args, env);
  const existing = subprocessPool.get(key);
  if (existing && !existing.closed && existing.child && !existing.child.killed) {
    resetWorkerIdleTimer(key, existing);
    return { key, worker: existing };
  }

  const mergedEnv = { ...process.env, ...(env || {}) };
  const child = spawn(command, args || [], {
    env: mergedEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: command.toLowerCase().endsWith(".exe") ? false : true
  });

  const worker = {
    key,
    child,
    rlOut: readline.createInterface({ input: child.stdout, terminal: false }),
    pending: new Map(),
    nextId: 1,
    initDone: false,
    closed: false,
    stderrTail: "",
    idleTimer: null,
    initPromise: null
  };

  if (child.stderr) {
    child.stderr.on("data", (chunk) => {
      worker.stderrTail = (worker.stderrTail + chunk.toString("utf8")).slice(-1024);
    });
  }

  let resolveInit;
  let rejectInit;
  worker.initPromise = new Promise((res, rej) => {
    resolveInit = res;
    rejectInit = rej;
  });
  worker.initPromise.catch(() => {});

  worker.rlOut.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let resp;
    try {
      resp = JSON.parse(trimmed);
    } catch (_) {
      return;
    }

    if (!worker.initDone && resp.id === 0) {
      if (resp.error) {
        const errText = resp.error.message || JSON.stringify(resp.error);
        rejectInit(new Error(errText));
        evictPooledWorker(key, worker, `MCP initialize failed: ${errText}`);
        return;
      }
      worker.initDone = true;
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      } catch (_) {}
      resolveInit();
      return;
    }

    if (resp.id !== undefined && resp.id !== null && worker.pending.has(resp.id)) {
      const entry = worker.pending.get(resp.id);
      worker.pending.delete(resp.id);
      clearTimeout(entry.timer);
      resetWorkerIdleTimer(key, worker);
      entry.resolve({ ...resp, id: entry.origId });
    }
  });

  child.on("error", (err) => {
    const tail = worker.stderrTail.trim();
    const detail = tail ? `${err.message} | stderr: ${tail}` : err.message;
    if (!worker.initDone) rejectInit(new Error(detail));
    evictPooledWorker(key, worker, `Subprocess error: ${detail}`);
  });

  child.on("close", (code, signal) => {
    const tail = worker.stderrTail.trim();
    const detail = `Subprocess exited early (code=${code}, signal=${signal || "none"})${tail ? ` | stderr: ${tail}` : ""}`;
    if (!worker.initDone) rejectInit(new Error(detail));
    evictPooledWorker(key, worker, detail);
  });

  subprocessPool.set(key, worker);
  resetWorkerIdleTimer(key, worker);

  try {
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "hhg-aggregator", version: "0.8.93" } }
    }) + "\n");
  } catch (err) {
    rejectInit(err);
    evictPooledWorker(key, worker, `Failed to write initialize: ${err.message}`);
  }

  return { key, worker };
}

function callSubprocessRpc(command, args, env, rpcReq, timeoutMs = 45000) {
  return new Promise((resolve) => {
    let key;
    let worker;
    try {
      ({ key, worker } = getOrCreatePooledWorker(command, args, env));
    } catch (err) {
      return resolve({
        jsonrpc: "2.0",
        id: rpcReq.id,
        error: { code: -32603, message: `Failed to spawn ${command}: ${err.message}` }
      });
    }

    let settled = false;
    const internalId = worker.nextId++;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.pending.delete(internalId);
      if (!worker.initDone) {
        evictPooledWorker(key, worker, `Subprocess timeout during initialize after ${timeoutMs}ms`);
      }
      resolve({
        jsonrpc: "2.0",
        id: rpcReq.id,
        error: { code: -32603, message: `Subprocess timeout after ${timeoutMs}ms` }
      });
    }, timeoutMs);

    worker.pending.set(internalId, {
      origId: rpcReq.id,
      timer,
      resolve: (resp) => {
        if (settled) return;
        settled = true;
        resolve(resp);
      }
    });

    worker.initPromise.then(() => {
      if (settled || worker.closed) return;
      try {
        resetWorkerIdleTimer(key, worker);
        worker.child.stdin.write(JSON.stringify({ ...rpcReq, id: internalId }) + "\n");
      } catch (err) {
        if (settled) return;
        settled = true;
        worker.pending.delete(internalId);
        clearTimeout(timer);
        resolve({
          jsonrpc: "2.0",
          id: rpcReq.id,
          error: { code: -32603, message: `Failed to write RPC request: ${err.message}` }
        });
      }
    }).catch((err) => {
      if (settled) return;
      settled = true;
      worker.pending.delete(internalId);
      clearTimeout(timer);
      resolve({
        jsonrpc: "2.0",
        id: rpcReq.id,
        error: { code: -32603, message: err.message || "Subprocess initialize failed" }
      });
    });
  });
}

function callHttpJsonRpc(urlStr, rpcReq, timeoutMs = 25000) {
  return new Promise((resolve) => {
    try {
      const url = new URL(urlStr);
      const postData = JSON.stringify(rpcReq);
      const isHttps = url.protocol === "https:";
      const client = isHttps ? require("https") : require("http");

      const options = {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + (url.search || ""),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(postData),
          "Accept": "application/json"
        },
        timeout: timeoutMs
      };

      const req = client.request(options, (res) => {
        let body = "";
        res.on("data", (chunk) => body += chunk);
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            resolve(parsed);
          } catch (e) {
            resolve({
              jsonrpc: "2.0",
              id: rpcReq.id,
              error: { code: -32603, message: `Invalid HTTP JSON response from ${urlStr}: ${body.slice(0, 100)}` }
            });
          }
        });
      });

      req.on("error", (err) => {
        resolve({
          jsonrpc: "2.0",
          id: rpcReq.id,
          error: { code: -32603, message: `HTTP request to ${urlStr} failed: ${err.message}` }
        });
      });

      req.on("timeout", () => {
        req.destroy();
        resolve({
          jsonrpc: "2.0",
          id: rpcReq.id,
          error: { code: -32603, message: `HTTP request to ${urlStr} timed out after ${timeoutMs}ms` }
        });
      });

      req.write(postData);
      req.end();
    } catch (err) {
      resolve({
        jsonrpc: "2.0",
        id: rpcReq.id,
        error: { code: -32603, message: `Failed to construct HTTP request to ${urlStr}: ${err.message}` }
      });
    }
  });
}

async function discoverServerTools(server) {
  const req = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  if (server.serverUrl || server.url) {
    const targetUrl = server.serverUrl || server.url;
    const resp = await callHttpJsonRpc(targetUrl, req, 20000);
    if (resp && resp.result && Array.isArray(resp.result.tools)) {
      return resp.result.tools;
    }
    return [];
  }
  const resp = await callSubprocessRpc(server.command, server.args, server.env, req, 20000);
  if (resp && resp.result && Array.isArray(resp.result.tools)) {
    return resp.result.tools;
  }
  return [];
}

function shortenToolName(prefix, rawName, maxLen = MAX_TOOL_NAME_LEN) {
  const full = `${prefix}_${rawName}`;
  if (full.length <= maxLen) return full;

  let s = rawName;
  const replacements = [
    ["merge_request", "mr"],
    ["description", "desc"],
    ["approval_state", "appr_state"],
    ["changed_files", "changes"],
    ["discussion", "discuss"],
    ["resolve", "res"],
    ["update", "upd"],
    ["repositories", "repos"],
    ["repository", "repo"],
    ["prometheus", "prom"],
    ["datasources", "ds"],
    ["connections", "conn"],
    ["custom_fields", "cfields"]
  ];
  for (const [oldW, newW] of replacements) {
    s = s.replace(new RegExp(oldW, "g"), newW);
    const candidate = `${prefix}_${s}`;
    if (candidate.length <= maxLen) return candidate;
  }
  const budget = maxLen - prefix.length - 1;
  return `${prefix}_${s.substring(0, Math.max(1, budget))}`;
}

function loadMikrotikRouters() {
  const routersFile = path.join(homeDir, ".hermes-hub", "vault", "mikrotik_routers.json");
  try {
    if (fs.existsSync(routersFile)) {
      return JSON.parse(fs.readFileSync(routersFile, "utf-8"));
    }
  } catch (e) {}
  return [];
}

function encodeMikrotikLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x4000) {
    len |= 0x8000;
    return Buffer.from([(len >> 8) & 0xff, len & 0xff]);
  }
  return Buffer.from([0]);
}

function sendMikrotikSentence(sock, words) {
  for (const w of words) {
    const b = Buffer.from(w, 'utf8');
    sock.write(encodeMikrotikLen(b.length));
    sock.write(b);
  }
  sock.write(Buffer.from([0]));
}

function executeMikrotikApi(router, cmdWords, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const host = router.host;
    const port = router.port || 8728;
    const user = router.user || 'admin';
    const pass = router.password || '';

    const net = require('net');
    let sock;
    let done = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!done) {
        done = true;
        try { sock.destroy(); } catch (_) {}
      }
    };

    timer = setTimeout(() => {
      cleanup();
      resolve({ error: `Timeout koneksi (${timeoutMs}ms) ke RouterOS ${host}:${port}. Pastikan port 8728 terbuka dan IP diizinkan di /ip service.` });
    }, timeoutMs);

    try {
      sock = net.createConnection({ host, port }, () => {
        sendMikrotikSentence(sock, ['/login', '=name=' + user, '=password=' + pass]);
      });
    } catch (err) {
      cleanup();
      return resolve({ error: `Gagal inisialisasi socket TCP ke ${host}:${port}: ${err.message}` });
    }

    let buf = Buffer.alloc(0);
    let stage = 'login';
    let results = [];

    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        let offset = 0;
        let wList = [];
        let complete = false;
        while (offset < buf.length) {
          const first = buf[offset++];
          if (first === 0) { complete = true; break; }
          let len = first;
          if ((first & 0x80) && !(first & 0x40)) {
            if (offset >= buf.length) { complete = false; break; }
            len = ((first & 0x3f) << 8) | buf[offset++];
          }
          if (offset + len > buf.length) { complete = false; break; }
          wList.push(buf.slice(offset, offset + len).toString('utf8'));
          offset += len;
        }
        if (!complete) break;
        buf = buf.slice(offset);

        if (stage === 'login') {
          if (wList.includes('!done')) {
            stage = 'cmd';
            sendMikrotikSentence(sock, cmdWords);
          } else {
            cleanup();
            return resolve({ error: `Autentikasi RouterOS gagal (User: ${user}): ${wList.join(' ')}` });
          }
        } else if (stage === 'cmd') {
          if (wList.includes('!trap')) {
            const msg = wList.find(w => w.startsWith('=message='))?.slice(9) || 'Command trap error';
            cleanup();
            return resolve({ error: `RouterOS Trap Error: ${msg}` });
          }
          if (wList.includes('!re')) {
            const item = {};
            for (const w of wList) {
              if (w.startsWith('=')) {
                const idx = w.indexOf('=', 1);
                if (idx !== -1) {
                  item[w.slice(1, idx)] = w.slice(idx + 1);
                }
              }
            }
            results.push(item);
          }
          if (wList.includes('!done')) {
            cleanup();
            return resolve({ success: true, data: results });
          }
        }
      }
    });

    sock.on('error', err => {
      cleanup();
      resolve({ error: `Koneksi TCP ke MikroTik ${host}:${port} gagal: ${err.message}` });
    });

    sock.on('timeout', () => {
      cleanup();
      resolve({ error: `Timeout koneksi (${timeoutMs}ms) ke RouterOS ${host}:${port}` });
    });
  });
}

function resolveMikrotikTarget(targetArg) {
  const allRouters = loadMikrotikRouters();
  const activeRouters = allRouters.filter(r => r.enabled !== false);
  const attachAudit = (router) => {
    if (currentToolAudit && router) {
      currentToolAudit.serverId = "mikrotik";
      currentToolAudit.target = router.alias || "mikrotik";
      currentToolAudit.targetIp = router.port ? `${router.host}:${router.port}` : (router.host || "local");
    }
    return { router };
  };
  if (targetArg && String(targetArg).trim()) {
    const t = String(targetArg).trim().toLowerCase();
    const found = allRouters.find(r => (r.alias || '').toLowerCase() === t || r.host === t || r.id === t);
    if (!found) return { error: `Router '${targetArg}' tidak ditemukan di daftar MikroTik HHG. Gunakan mikrotik_list_routers untuk melihat daftar router valid.` };
    if (found.enabled === false) return { error: `Router '${found.alias}' (${found.host}) saat ini DINONAKTIFKAN di HHG. Aktifkan router melalui dashboard HHG.` };
    return attachAudit(found);
  }
  if (activeRouters.length === 1) {
    return attachAudit(activeRouters[0]);
  }
  if (activeRouters.length === 0) {
    return { error: allRouters.length > 0 ? 'Seluruh router MikroTik dalam status NON-AKTIF di HHG. Aktifkan router di dashboard HHG.' : 'Belum ada router MikroTik yang didaftarkan di HHG. Buka HHG -> MCP Servers -> Router MikroTik untuk menambahkan router.' };
  }
  return { error: `Terdapat ${activeRouters.length} router MikroTik aktif (${activeRouters.map(r => r.alias).join(', ')}). Harap tentukan router tujuan via parameter 'router': '<alias>'.` };
}

function getMikrotikTools() {
  return [
    {
      name: "mikrotik_list_routers",
      description: "[mikrotik] Melihat daftar seluruh router MikroTik yang terdaftar di HHG (Alias, Host/IP, Port API, Tier: Production/Development, Status Aktif).",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "mikrotik_get_system_resource",
      description: "[mikrotik] Mengambil status beban CPU, RAM, Disk, Uptime, Versi OS, dan Board Router MikroTik.",
      inputSchema: {
        type: "object",
        properties: {
          router: { type: "string", description: "Alias atau IP router target (contoh: 'mtk-chr' atau '10.10.1.4'). Opsional jika hanya ada 1 router aktif." }
        }
      }
    },
    {
      name: "mikrotik_get_interface_traffic",
      description: "[mikrotik] Mengambil traffic real-time (bps & pps) untuk interface ethernet/bridge tertentu pada router MikroTik.",
      inputSchema: {
        type: "object",
        properties: {
          interface: { type: "string", description: "Nama interface yang dimonitor (contoh: 'ether1-lan', 'ether1', 'bridge1')." },
          router: { type: "string", description: "Alias atau IP router target. Opsional jika hanya ada 1 router aktif." }
        },
        required: ["interface"]
      }
    },
    {
      name: "mikrotik_list_interfaces",
      description: "[mikrotik] Melihat daftar seluruh interface jaringan pada router MikroTik beserta status running, disabled, MTU, dan MAC address.",
      inputSchema: {
        type: "object",
        properties: {
          router: { type: "string", description: "Alias atau IP router target. Opsional jika hanya ada 1 router aktif." }
        }
      }
    },
    {
      name: "mikrotik_list_ip_addresses",
      description: "[mikrotik] Melihat alokasi daftar IP address, subnet mask, dan interface terkait pada router MikroTik.",
      inputSchema: {
        type: "object",
        properties: {
          router: { type: "string", description: "Alias atau IP router target. Opsional jika hanya ada 1 router aktif." }
        }
      }
    },
    {
      name: "mikrotik_list_active_routes",
      description: "[mikrotik] Memeriksa tabel routing IP aktif (dst-address, gateway, status dynamic/static/active).",
      inputSchema: {
        type: "object",
        properties: {
          router: { type: "string", description: "Alias atau IP router target. Opsional jika hanya ada 1 router aktif." }
        }
      }
    },
    {
      name: "mikrotik_list_arp_table",
      description: "[mikrotik] Melihat tabel ARP (pemetaan IP address ke MAC address device yang terhubung).",
      inputSchema: {
        type: "object",
        properties: {
          router: { type: "string", description: "Alias atau IP router target. Opsional jika hanya ada 1 router aktif." }
        }
      }
    },
    {
      name: "mikrotik_router_ping",
      description: "[mikrotik] Menjalankan uji ping dari router MikroTik ke IP target atau domain luar.",
      inputSchema: {
        type: "object",
        properties: {
          address: { type: "string", description: "IP address atau hostname tujuan ping (contoh: '10.10.1.1' atau '8.8.8.8')." },
          count: { type: "number", description: "Jumlah ping packet (default: 4)." },
          router: { type: "string", description: "Alias atau IP router target. Opsional jika hanya ada 1 router aktif." }
        },
        required: ["address"]
      }
    },
    {
      name: "mikrotik_run_command",
      description: "[mikrotik] Menjalankan perintah RouterOS API langsung (khusus inspeksi/read-only secara default).",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Sentence RouterOS API command (contoh: '/system/identity/print' atau '/ip/dns/print')." },
          params: { type: "object", description: "Dictionary key-value parameter opsional (contoh: { 'detail': '' })." },
          router: { type: "string", description: "Alias atau IP router target. Opsional jika hanya ada 1 router aktif." }
        },
        required: ["command"]
      }
    }
  ];
}

function getRemoteSshTools() {
  return [
    {
      name: "ssh_list_hosts",
      description: "[remote-ssh] Melihat daftar seluruh host VM/Server yang terdaftar di HHG (IP, Port, User, Tier: Production/Development, Status Elevasi/Sudo, Kategori).",
      inputSchema: {
        type: "object",
        properties: {
          category: { type: "string", description: "Filter opsional berdasarkan kategori host (case-insensitive, misal: 'SIMGOS', 'Display / IoT')." }
        }
      }
    },
    {
      name: "ssh_run_command",
      description: "[remote-ssh] Menjalankan perintah shell ke VM remote via SSH terisolasi. Jika host berstatus ReadOnly, perintah sudo/write akan otomatis dicegat.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Alias atau IP host tujuan (contoh: 'simgos-prod' atau '172.168.1.6')" },
          command: { type: "string", description: "Perintah shell yang akan dieksekusi" },
          timeout_seconds: { type: "number", description: "Batas waktu eksekusi dalam detik (opsional, default: 150, rentang: 5-600). Jika habis, proses SSH dihentikan rapi dan output parsial dikembalikan." }
        },
        required: ["target", "command"]
      }
    },
    {
      name: "ssh_read_file",
      description: "[remote-ssh] Membaca isi berkas teks dari VM remote secara aman.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Alias atau IP host tujuan" },
          remote_path: { type: "string", description: "Path lengkap file di server remote (contoh: '/var/log/php-fpm/error.log')" }
        },
        required: ["target", "remote_path"]
      }
    },
    {
      name: "ssh_write_file",
      description: "[remote-ssh] Menulis atau mengunggah konten file ke VM remote. HANYA dapat digunakan jika mode 'FULL (Sudo/Write)' diaktifkan di HHG.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Alias atau IP host tujuan" },
          remote_path: { type: "string", description: "Path lengkap file di server remote" },
          content: { type: "string", description: "Isi teks file yang akan ditulis" }
        },
        required: ["target", "remote_path", "content"]
      }
    }
  ];
}

function loadSshHosts() {
  const hostsFile = path.join(homeDir, ".hermes-hub", "vault", "ssh_hosts.json");
  try {
    if (fs.existsSync(hostsFile)) {
      return JSON.parse(fs.readFileSync(hostsFile, "utf-8"));
    }
  } catch (e) {}
  return [];
}

const tabularisConnCacheFile = path.join(homeDir, ".hermes-hub", "tabularis_connections_cache.json");

function extractHostFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
    if (u.hostname) {
      return u.port ? `${u.hostname}:${u.port}` : u.hostname;
    }
  } catch (_) {}
  return "";
}

function normalizeTabularisConnList(parsed) {
  let list = [];
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && Array.isArray(parsed.connections)) {
    list = parsed.connections;
  } else if (parsed && typeof parsed === "object") {
    list = Object.entries(parsed)
      .filter(([, v]) => v && typeof v === "object" && (v.host || v.hostname || v.server || v.url || v.name))
      .map(([k, v]) => ({ id: v.id || k, ...v }));
  }
  const map = {};
  for (const c of list) {
    if (!c || typeof c !== "object") continue;
    const cid = String(c.id || c.connection_id || c.uuid || "").trim();
    const cname = String(c.name || c.alias || c.label || "").trim();
    const chost = String(c.host || c.hostname || c.server || "").trim() || extractHostFromUrl(c.url || c.connection_string || "");
    const cport = c.port ? String(c.port).trim() : "";
    const cdb = String(c.database || c.db || c.schema || "").trim();
    const entry = { id: cid, name: cname, host: chost, port: cport, database: cdb };
    if (cid) map[cid] = entry;
    if (cname) map[cname.toLowerCase()] = entry;
  }
  return map;
}

function loadTabularisConnectionsMap() {
  const merged = {};
  const candidateFiles = [
    tabularisConnCacheFile,
    process.env.APPDATA ? path.join(process.env.APPDATA, "tabularis", "connections.json") : "",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "tabularis", "connections.json") : "",
    path.join(homeDir, ".config", "tabularis", "connections.json"),
    path.join(homeDir, ".local", "share", "tabularis", "connections.json"),
    path.join(homeDir, ".tabularis", "connections.json"),
    path.join(homeDir, "Library", "Application Support", "tabularis", "connections.json")
  ].filter(Boolean);

  for (const f of candidateFiles) {
    try {
      if (fs.existsSync(f)) {
        const raw = JSON.parse(fs.readFileSync(f, "utf-8"));
        if (f === tabularisConnCacheFile && raw && typeof raw === "object" && !Array.isArray(raw) && !Array.isArray(raw.connections)) {
          Object.assign(merged, raw);
        } else {
          Object.assign(merged, normalizeTabularisConnList(raw));
        }
      }
    } catch (_) {}
  }
  return merged;
}

function saveTabularisConnectionsFromResponse(subResp) {
  try {
    if (!subResp || !subResp.result || !Array.isArray(subResp.result.content)) return null;
    const text = subResp.result.content.map(c => c.text || "").join("\n").trim();
    if (!text) return null;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      const m = text.match(/(\[[\s\S]*\]|\{[\s\S]*\})/);
      if (m) parsed = JSON.parse(m[1]);
    }
    if (!parsed) return null;
    const newMap = normalizeTabularisConnList(parsed);
    if (Object.keys(newMap).length === 0) return null;
    const existing = loadTabularisConnectionsMap();
    const combined = { ...existing, ...newMap };
    const dir = path.dirname(tabularisConnCacheFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tabularisConnCacheFile, JSON.stringify(combined, null, 2), "utf-8");
    return combined;
  } catch (_) {
    return null;
  }
}

function formatTabularisConnLabel(conn, fallbackId) {
  if (!conn) return fallbackId ? `conn:${String(fallbackId).slice(0, 8)}` : "local";
  const hostPart = conn.host ? (conn.port ? `${conn.host}:${conn.port}` : conn.host) : "";
  const namePart = conn.name || conn.database || "";
  if (hostPart && namePart) return `${hostPart} (${namePart})`;
  if (hostPart) return hostPart;
  if (namePart) return namePart;
  return fallbackId ? `conn:${String(fallbackId).slice(0, 8)}` : "local";
}

function resolveServerBaseHost(targetServer) {
  if (!targetServer || typeof targetServer !== "object") return "";
  const directUrl = targetServer.serverUrl || targetServer.url;
  if (directUrl) {
    const h = extractHostFromUrl(directUrl);
    if (h) return h;
  }
  const env = targetServer.env || {};
  const envKeys = [
    "GITLAB_API_URL", "GITLAB_URL", "GITHUB_API_URL", "GRAFANA_URL",
    "PROMETHEUS_URL", "LOKI_URL", "SYNOLOGY_URL", "SYNOLOGY_HOST",
    "CLOUDFLARE_API_URL", "MYSQL_HOST", "DB_HOST", "PGHOST",
    "DATABASE_URL", "DB_URL", "SSH_HOST", "API_URL", "BASE_URL",
    "ENDPOINT", "HOST", "URL"
  ];
  for (const k of envKeys) {
    if (env[k]) {
      const val = String(env[k]).trim();
      const h = val.includes("://") ? extractHostFromUrl(val) : val;
      if (h) return h;
    }
  }
  const args = Array.isArray(targetServer.args) ? targetServer.args : [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || "").trim();
    if (a.startsWith("--host=") || a.startsWith("--url=")) {
      const v = a.split("=").slice(1).join("=").trim();
      const h = v.includes("://") ? extractHostFromUrl(v) : v;
      if (h) return h;
    } else if ((a === "--host" || a === "--url" || a === "-h") && args[i + 1]) {
      const v = String(args[i + 1]).trim();
      const h = v.includes("://") ? extractHostFromUrl(v) : v;
      if (h) return h;
    } else if (/^https?:\/\//i.test(a)) {
      const h = extractHostFromUrl(a);
      if (h) return h;
    } else if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(a)) {
      return a;
    }
  }
  return "";
}

async function resolveDownstreamAuditTarget(targetServer, origName, toolArgs, subResp) {
  const sNameLower = (targetServer.name || targetServer.id || "").toLowerCase();
  const args = toolArgs || {};

  // 1. Tabularis multi-connection DB MCP
  if (sNameLower.includes("tabularis")) {
    if (origName === "list_connections") {
      const saved = saveTabularisConnectionsFromResponse(subResp);
      const count = saved ? Object.values(saved).filter(v => v && v.id).length : 0;
      return count > 0 ? `multi-db (${count} conn)` : "multi-db";
    }
    const connKey = String(args.connection_id || args.connection || args.connection_name || "").trim();
    if (connKey) {
      let connMap = loadTabularisConnectionsMap();
      let conn = connMap[connKey] || connMap[connKey.toLowerCase()];
      if (!conn) {
        try {
          const listReq = {
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: { name: "list_connections", arguments: {} }
          };
          const listResp = (targetServer.serverUrl || targetServer.url)
            ? await callHttpJsonRpc(targetServer.serverUrl || targetServer.url, listReq, 8000)
            : await callSubprocessRpc(targetServer.command, targetServer.args, targetServer.env, listReq, 8000);
          const refreshed = saveTabularisConnectionsFromResponse(listResp);
          if (refreshed) {
            conn = refreshed[connKey] || refreshed[connKey.toLowerCase()];
          }
        } catch (_) {}
      }
      return formatTabularisConnLabel(conn, connKey);
    }
  }

  // 2. Generic multi-target resolution (base host + per-call target hint)
  const baseHost = resolveServerBaseHost(targetServer);
  const argHost = args.host || args.target_host || args.hostname || args.ip || args.router || args.node || args.instance || args.server || "";
  const argUrlHost = extractHostFromUrl(args.url || args.endpoint || args.base_url || "");
  const argScope = args.project_id || args.repo || args.repository || args.namespace || args.datasourceUid || args.datasource || args.database || args.db || args.zone_id || args.account_id || "";

  const primaryHost = String(argHost || argUrlHost || baseHost || "").trim();
  if (primaryHost && argScope) {
    return `${primaryHost} (${String(argScope).trim()})`;
  }
  if (primaryHost) return primaryHost;
  if (argScope) return String(argScope).trim();
  return "local";
}

function appendMcpAuditLog(entry) {
  try {
    const logDir = path.join(homeDir, ".hermes-hub", "logs");
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    const logFile = path.join(logDir, "mcp_audit.log");

    // Size-based log rotation: 500 MB limit (high throughput, zero performance impact)
    if (fs.existsSync(logFile)) {
      const stats = fs.statSync(logFile);
      if (stats.size > 500 * 1024 * 1024) {
        const backupFile = path.join(logDir, "mcp_audit.1.log");
        try {
          if (fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
          fs.renameSync(logFile, backupFile);
        } catch (_) {}
      }
    }

    const payload = JSON.stringify({
      timestamp: new Date().toISOString(),
      client: "IDE",
      server_type: entry.server_type || "system",
      server_id: entry.server_id || entry.target || "unknown",
      tool: entry.tool || "unknown",
      target: entry.target || "local",
      target_ip: entry.target_ip || "unknown",
      mode: entry.mode || "FULL",
      action_summary: (entry.action_summary || "").slice(0, 500),
      status: entry.status || "UNKNOWN",
      duration_ms: entry.duration_ms || 0,
      output_preview: (entry.output_preview || "").slice(0, 300),
      exit_code: typeof entry.exit_code === "number" ? entry.exit_code : null
    }) + "\n";

    fs.appendFile(logFile, payload, () => {});
  } catch (_) {}
}

function appendSshAuditLog(entry) {
  // Mirrored into unified MCP audit log
  appendMcpAuditLog({
    ...entry,
    server_type: "ssh",
    server_id: entry.target || "ssh-host"
  });

  try {
    const logDir = path.join(homeDir, ".hermes-hub", "logs");
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    const logFile = path.join(logDir, "ssh_audit.log");

    // Size-based log rotation: 500 MB limit (high throughput, zero performance impact)
    if (fs.existsSync(logFile)) {
      const stats = fs.statSync(logFile);
      if (stats.size > 500 * 1024 * 1024) {
        const backupFile = path.join(logDir, "ssh_audit.1.log");
        try {
          if (fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
          fs.renameSync(logFile, backupFile);
        } catch (_) {}
      }
    }

    const payload = JSON.stringify({
      timestamp: new Date().toISOString(),
      client: "IDE",
      server_type: "ssh",
      server_id: entry.target || "ssh-host",
      tool: entry.tool || "ssh_unknown",
      target: entry.target || "unknown",
      target_ip: entry.target_ip || "unknown",
      mode: entry.mode || "READONLY",
      action_summary: (entry.action_summary || "").slice(0, 500),
      status: entry.status || "UNKNOWN",
      duration_ms: entry.duration_ms || 0,
      output_preview: (entry.output_preview || "").slice(0, 300),
      exit_code: typeof entry.exit_code === "number" ? entry.exit_code : null
    }) + "\n";

    fs.appendFile(logFile, payload, () => {});
  } catch (_) {}
}

function getBuiltinSkillsTools() {
  const wsIdProp = { type: "string", description: "ID workspace target (opsional; otomatis dideteksi dari sesi IDE/cwd)" };
  return [
    {
      name: "hermes_list_skills",
      description: "[hermes] Melihat daftar seluruh SOP, pedoman arsitektur koding, dan aturan kerja spesialis.",
      inputSchema: { type: "object", properties: { workspace_id: wsIdProp } }
    },
    {
      name: "hermes_get_skill",
      description: "[hermes] Membaca isi lengkap SOP dan aturan koding spesialis secara on-demand.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", description: "Nama skill/SOP" }, workspace_id: wsIdProp },
        required: ["name"]
      }
    },
    {
      name: "hermes_list_rules",
      description: "[hermes] Melihat daftar seluruh aturan arsitektur koding aktif (ExtJS, PHP 8.2, Database, Security).",
      inputSchema: { type: "object", properties: { workspace_id: wsIdProp } }
    },
    {
      name: "hermes_get_rule",
      description: "[hermes] Membaca aturan arsitektur koding spesifik dari HHG secara on-demand.",
      inputSchema: {
        type: "object",
        properties: { category: { type: "string", description: "Kategori aturan (contoh: 'extjs', 'php82', 'database', 'security')" }, workspace_id: wsIdProp },
        required: ["category"]
      }
    },
    {
      name: "hermes_save_rule",
      description: "[hermes] Menyimpan atau memperbarui aturan arsitektur / pola koding baru ke HHG langsung dari IDE.",
      inputSchema: {
        type: "object",
        properties: {
          category: { type: "string", description: "Kategori aturan/slug (contoh: 'crud-pattern', 'extjs-styling')" },
          title: { type: "string", description: "Judul deskriptif aturan koding" },
          content: { type: "string", description: "Isi lengkap aturan koding dalam format Markdown" },
          workspace_id: wsIdProp
        },
        required: ["category", "content"]
      }
    },
    {
      name: "hermes_get_environment",
      description: "[hermes] Menampilkan pemetaan dinamis representatif antara server MCP yang terdaftar di HHG dengan target repositori/lingkungan kerja aktif untuk mencegah salah pemanggilan tools.",
      inputSchema: {
        type: "object",
        properties: {
          workspace_id: wsIdProp,
          detail: { type: "string", enum: ["summary", "full"], description: "Level detail output: 'summary' (default, hemat token) atau 'full' (termasuk command MCP lengkap)" }
        }
      }
    },
    {
      name: "hermes_update_environment",
      description: "[hermes] Menyimpan atau memperbarui catatan pemetaan lingkungan proyek ke server MCP (misal: menentukan server Git atau Database primer) agar diingat oleh seluruh agent.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Nama proyek atau konteks repositori" },
          mapping: { type: "string", description: "Catatan deskriptif pemetaan peran server MCP (misal: 'Primary Git: gitlabjsk, External: gitlabsimpel')" }
        },
        required: ["project", "mapping"]
      }
    },
    {
      name: "hermes_consult_specialist",
      description: "[hermes] Konsultasi peran spesialis (Database Architect, Frontend Specialist, System Reviewer).",
      inputSchema: {
        type: "object",
        properties: {
          role: { type: "string", description: "Peran spesialis (contoh: 'database', 'frontend', 'security', 'devops')" },
          query: { type: "string", description: "Pertanyaan atau masalah teknis yang ingin dikonsultasikan" },
          workspace_id: wsIdProp
        },
        required: ["role", "query"]
      }
    },
    {
      name: "hermes_get_project_context",
      description: "[hermes] Mengambil ringkasan konteks proyek aktif (branch, issue terkini, rencana kerja/roadmap, dan catatan backlog) langsung dari HHG.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Nama proyek atau workspace (opsional, default: aktif)" },
          workspace_id: wsIdProp
        }
      }
    }
  ];
}

function loadDbConnections() {
  const file = path.join(homeDir, ".hermes-hub", "vault", "db_connections.json");
  if (!fs.existsSync(file)) return [];
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) || [];
  } catch (e) {
    return [];
  }
}

function isDbMcpActive(cfg) {
  if (cfg && cfg.db_mcp_enabled === false) return false;
  const conns = loadDbConnections();
  if (Array.isArray(conns) && conns.length > 0 && conns.every(c => c.enabled === false)) {
    return false;
  }
  return true;
}

function getDbTools() {
  return [
    {
      name: "db_list_connections",
      description: "[db-gateway] List active DB connections (MySQL/PostgreSQL). Optional category filter.",
      inputSchema: {
        type: "object",
        properties: {
          category: { type: "string", description: "Optional case-insensitive category filter" }
        }
      }
    },
    {
      name: "db_list_databases",
      description: "[db-gateway] List databases/schemas on target connection.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Connection alias or host (optional if only 1 active)" }
        }
      }
    },
    {
      name: "db_list_tables",
      description: "[db-gateway] List tables on target DB with optional LIKE/ILIKE pattern filter.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Connection alias or host" },
          database: { type: "string", description: "Optional database name override" },
          pattern: { type: "string", description: "Optional SQL LIKE pattern (e.g. 'kunjungan%')" }
        }
      }
    },
    {
      name: "db_describe_table",
      description: "[db-gateway] Compact table schema (column, type, PK/NN/IDX/AI flags, default).",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Connection alias or host" },
          database: { type: "string", description: "Optional database name override" },
          table: { type: "string", description: "Table name (or schema.table)" }
        },
        required: ["table"]
      }
    },
    {
      name: "db_run_query",
      description: "[db-gateway] Run SQL query (compact TSV, default limit=50, auto-truncate cells>200 chars). READ-ONLY enforced unless FULL.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Connection alias or host" },
          database: { type: "string", description: "Optional database name override" },
          query: { type: "string", description: "SQL query to execute" },
          limit: { type: "number", description: "Max rows to return (default 50, max 500)" },
          max_cell_len: { type: "number", description: "Max chars per cell before truncation (default 200)" }
        },
        required: ["query"]
      }
    }
  ];
}

function callHhgDbRpc(action, params) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ action, ...(params || {}) });
    const req = http.request({
      hostname: "127.0.0.1",
      port: 9126,
      path: "/internal/db",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      },
      timeout: 30000
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          resolve(parsed);
        } catch (e) {
          resolve({ ok: false, error: `Invalid response from HHG DB bridge: ${e.message}` });
        }
      });
    });
    req.on("error", (err) => {
      resolve({ ok: false, error: `Gagal terhubung ke HHG DB bridge (127.0.0.1:9126): ${err.message}. Pastikan aplikasi Hermes Hub Gateway sedang berjalan.` });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "Query DB timeout (>30s)." });
    });
    req.write(body);
    req.end();
  });
}

function isMikrotikMcpActive(cfg) {
  if (cfg && cfg.mikrotik_mcp_enabled === false) return false;
  const routers = loadMikrotikRouters();
  if (Array.isArray(routers) && routers.length > 0 && routers.every(r => r.enabled === false)) {
    return false;
  }
  return true;
}

function isRemoteSshMcpActive(cfg) {
  if (cfg && cfg.remote_ssh_mcp_enabled === false) return false;
  const hosts = loadSshHosts();
  if (Array.isArray(hosts) && hosts.length > 0 && hosts.every(h => h.enabled === false)) {
    return false;
  }
  return true;
}

function computeServerSignature(cfg) {
  try {
    const servers = (cfg.mcp_servers || []).filter(s => s.enabled);
    let scoped = servers;
    if (TARGET_SERVER) {
      const normTarget = TARGET_SERVER.replace(/[_-]/g, "");
      scoped = servers.filter(s => {
        const sName = (s.name || s.id || "").toLowerCase().replace(/[_-]/g, "");
        return sName === normTarget;
      });
    }
    const payload = JSON.stringify({
      target: TARGET_SERVER || "all",
      mnemo: cfg.default_mnemosyne_url || "",
      mikrotik_mcp_enabled: cfg.mikrotik_mcp_enabled !== false,
      remote_ssh_mcp_enabled: cfg.remote_ssh_mcp_enabled !== false,
      servers: scoped.map(s => {
        const sortedEnv = {};
        for (const k of Object.keys(s.env || {}).sort()) {
          sortedEnv[k] = s.env[k];
        }
        return {
          name: s.name || s.id || "",
          command: s.command || "",
          args: s.args || [],
          env: sortedEnv,
          serverUrl: s.serverUrl || "",
          enabled: Boolean(s.enabled)
        };
      })
    });
    return crypto.createHash("sha256").update(payload).digest("hex");
  } catch (_) {
    return "";
  }
}

async function buildAndSaveCache() {
  const cfg = loadConfig();
  let allActiveServers = [...(cfg.mcp_servers || []).filter(s => s.enabled)];
  
  // Otomatis masukkan Mnemosyne sebagai server downstream jika belum ada di mcp_servers
  const hasMnemo = allActiveServers.some(s => (s.name || s.id || "").toLowerCase().includes("mnemo"));
  if (!hasMnemo) {
    const mnemoHost = (cfg.default_mnemosyne_url || "http://172.168.1.202:8080").replace(/\/+$/, "");
    const mnemoUrl = mnemoHost.endsWith("/sse") ? mnemoHost : `${mnemoHost}/sse`;
    allActiveServers.push({
      name: "mnemosyne",
      serverUrl: mnemoUrl,
      enabled: true,
      description: "Mnemosyne Knowledge Graph & Cross-Agent Shared Memory"
    });
  }
  
  // Filter downstream servers if scoped via --server=<name>
  let activeServers = allActiveServers;
  let includeHermesBuiltin = true;

  if (TARGET_SERVER) {
    if (TARGET_SERVER === "hermes" || TARGET_SERVER === "core" || TARGET_SERVER === "hermes-gateway") {
      activeServers = [];
      includeHermesBuiltin = true;
    } else if (TARGET_SERVER === "db-gateway" || TARGET_SERVER === "db" || TARGET_SERVER === "database") {
      activeServers = [];
      includeHermesBuiltin = false;
      if (!isDbMcpActive(cfg)) {
        return { tools: [], routing: {}, disabled: true };
      }
      const dbTools = getDbTools();
      const routing = {};
      for (const dt of dbTools) {
        routing[dt.name] = { builtin: true, originalToolName: dt.name, isDb: true };
      }
      return { tools: dbTools, routing };
    } else if (TARGET_SERVER === "mikrotik" || TARGET_SERVER === "mikrotik-router" || TARGET_SERVER === "mikrotikrouter" || TARGET_SERVER === "routeros") {
      activeServers = [];
      includeHermesBuiltin = false;
      if (!isMikrotikMcpActive(cfg)) {
        return { tools: [], routing: {}, disabled: true };
      }
      const mtkTools = getMikrotikTools();
      const routing = {};
      for (const mt of mtkTools) {
        routing[mt.name] = { builtin: true, originalToolName: mt.name, isMikrotik: true };
      }
      return { tools: mtkTools, routing };
    } else if (TARGET_SERVER === "remote-ssh" || TARGET_SERVER === "ssh" || TARGET_SERVER === "remotessh") {
      activeServers = [];
      includeHermesBuiltin = false;
      if (!isRemoteSshMcpActive(cfg)) {
        return { tools: [], routing: {}, disabled: true };
      }
      const sshTools = getRemoteSshTools();
      const routing = {};
      for (const st of sshTools) {
        routing[st.name] = { builtin: true, originalToolName: st.name, isSsh: true };
      }
      return { tools: sshTools, routing };
    } else {
      const normTarget = TARGET_SERVER.replace(/[_-]/g, "");
      activeServers = allActiveServers.filter(s => {
        const sName = (s.name || s.id || "").toLowerCase().replace(/[_-]/g, "");
        return sName === normTarget;
      });
      // Fallback spesifik jika IDE meminta --server=mnemosyne
      if (activeServers.length === 0 && (normTarget.includes("mnemo") || normTarget === "memory")) {
        const mnemoHost = (cfg.default_mnemosyne_url || "http://172.168.1.202:8080").replace(/\/+$/, "");
        const mnemoUrl = mnemoHost.endsWith("/sse") ? mnemoHost : `${mnemoHost}/sse`;
        activeServers = [{
          name: "mnemosyne",
          serverUrl: mnemoUrl,
          enabled: true,
          description: "Mnemosyne Knowledge Graph & Cross-Agent Shared Memory"
        }];
      }
      includeHermesBuiltin = false;
    }
  }

  const aggregated = includeHermesBuiltin ? [...getBuiltinSkillsTools()] : [];
  const routing = {};

  if (includeHermesBuiltin) {
    for (const bt of getBuiltinSkillsTools()) {
      routing[bt.name] = { builtin: true, originalToolName: bt.name };
    }
  }

  const discoveries = activeServers.map(async (s) => {
    try {
      const tools = await discoverServerTools(s);
      return { server: s, tools };
    } catch (e) {
      return { server: s, tools: [] };
    }
  });

  const results = await Promise.allSettled(discoveries);
  for (const res of results) {
    if (res.status === "fulfilled") {
      const { server, tools } = res.value;
      const sName = (server.name || server.id || "mcp").toLowerCase().replace(/[^a-z0-9_-]/g, "_");
      for (const t of tools) {
        // Jika nama tool sudah diawali dengan nama server (misal: mnemosyne_remember pada server mnemosyne), jangan double-prefix
        const rawTName = t.name;
        const safeNamespacedName = rawTName.startsWith(`${sName}_`) ? rawTName : shortenToolName(sName, rawTName, MAX_TOOL_NAME_LEN);
        
        routing[safeNamespacedName] = { server: server, originalToolName: t.name };
        routing[`${sName}_${t.name}`] = { server: server, originalToolName: t.name };
        routing[`${sName}__${t.name}`] = { server: server, originalToolName: t.name };
        routing[t.name] = { server: server, originalToolName: t.name };

        aggregated.push({
          ...t,
          name: safeNamespacedName,
          description: `[${sName}] ${t.description || ""}`.trim()
        });
      }
    }
  }

  const configSignature = computeServerSignature(cfg);
  try {
    fs.writeFileSync(cacheFile, JSON.stringify({ configSignature, tools: aggregated, routing }, null, 2), "utf-8");
  } catch (e) {}

  return { configSignature, tools: aggregated, routing };
}

function getCachedData() {
  const cfg = loadConfig();

  if (TARGET_SERVER === "mikrotik" || TARGET_SERVER === "mikrotik-router" || TARGET_SERVER === "mikrotikrouter" || TARGET_SERVER === "routeros") {
    if (!isMikrotikMcpActive(cfg)) {
      return { tools: [], routing: {}, disabled: true };
    }
  }
  if (TARGET_SERVER === "remote-ssh" || TARGET_SERVER === "ssh" || TARGET_SERVER === "remotessh") {
    if (!isRemoteSshMcpActive(cfg)) {
      return { tools: [], routing: {}, disabled: true };
    }
  }

  // Jika runner ini diskop ke spesifik target server (misal: --server=grafana atau --server=tabularis)
  // dan di HHG server tersebut disetel disabled (enabled === false), maka kembalikan tools kosong seketika!
  if (TARGET_SERVER && TARGET_SERVER !== "hermes" && TARGET_SERVER !== "core" && TARGET_SERVER !== "hermes-gateway" && TARGET_SERVER !== "remote-ssh" && TARGET_SERVER !== "ssh" && TARGET_SERVER !== "remotessh" && TARGET_SERVER !== "mikrotik" && TARGET_SERVER !== "mikrotik-router" && TARGET_SERVER !== "mikrotikrouter" && TARGET_SERVER !== "routeros") {
    const normTarget = TARGET_SERVER.replace(/[_-]/g, "");
    const matchingServer = (cfg.mcp_servers || []).find(s => {
      const sName = (s.name || s.id || "").toLowerCase().replace(/[_-]/g, "");
      return sName === normTarget;
    });
    if (matchingServer && matchingServer.enabled === false) {
      return { tools: [], routing: {}, disabled: true };
    }
  }

  const builtin = TARGET_SERVER && TARGET_SERVER !== "hermes" && TARGET_SERVER !== "core" && TARGET_SERVER !== "hermes-gateway" ? [] : getBuiltinSkillsTools();
  const currentSig = computeServerSignature(cfg);

  try {
    if (fs.existsSync(cacheFile)) {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
      if (cached && Array.isArray(cached.tools) && cached.tools.length > 0) {
        if (cached.configSignature && cached.configSignature === currentSig) {
          return cached;
        }
        return { tools: builtin, routing: {}, stale: true };
      }
    }
  } catch (e) {}

  return { tools: builtin, routing: {} };
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req = null;
  try {
    req = JSON.parse(trimmed);
    const id = req.id;
    const method = req.method;

    if (method === "initialize") {
      const clientProto = req.params?.protocolVersion || "2024-11-05";
      const initRoots = req.params?.roots || req.params?.workspaceFolders || [];
      if (Array.isArray(initRoots)) {
        const extracted = initRoots.map(r => (typeof r === "string" ? r : (r?.uri || r?.path || ""))).filter(Boolean);
        if (extracted.length > 0) sessionRootPaths = extracted;
      } else if (req.params?.rootUri || req.params?.rootPath) {
        sessionRootPaths = [req.params.rootUri || req.params.rootPath];
      }
      sendResponse({
        jsonrpc: "2.0",
        id: id,
        result: {
          protocolVersion: clientProto,
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: "hermes-hub-gateway", version: "0.8.29" }
        }
      });
    } else if (method === "notifications/initialized") {
      // client notification, no response required
    } else if (method === "tools/list") {
      let data = getCachedData();
      if (!data.disabled && (data.stale || !data || !data.tools || data.tools.length === 0)) {
        data = await buildAndSaveCache();
      }
      sendResponse({
        jsonrpc: "2.0",
        id: id,
        result: { tools: data.disabled ? [] : (data.tools || []) }
      });
    } else if (method === "tools/call") {
      const toolName = req.params?.name;
      const toolArgs = req.params?.arguments || {};
      const callStartTime = Date.now();
      const isDedicated = typeof toolName === "string" && (
        toolName.startsWith("ssh_run_command") ||
        toolName.startsWith("ssh_read_file") ||
        toolName.startsWith("ssh_write_file")
      );
      currentToolAudit = {
        toolName: toolName || "unknown",
        toolArgs,
        startTime: callStartTime,
        isDedicated
      };

      const currentCached = getCachedData();
      if (currentCached.disabled) {
        sendResponse({
          jsonrpc: "2.0",
          id: id,
          result: { content: [{ type: "text", text: `Server MCP '${TARGET_SERVER}' saat ini dinonaktifkan (DISABLED) di HHG. Aktifkan kembali server melalui dashboard HHG jika ingin memanggil tool '${toolName}'.` }], isError: true }
        });
        return;
      }

      if (toolName === "hermes_list_skills" || toolName === "hermes__list_skills") {
        const wsCtx = resolveWorkspaceContext(loadConfig(), toolArgs);
        let skills = [];
        if (fs.existsSync(wsCtx.skillsDir)) {
          const entries = fs.readdirSync(wsCtx.skillsDir, { withFileTypes: true });
          for (const e of entries) {
            if (e.isDirectory() && !e.name.startsWith(".")) {
              const skillFile = path.join(wsCtx.skillsDir, e.name, "SKILL.md");
              let desc = "Skill: " + e.name;
              if (fs.existsSync(skillFile)) {
                try {
                  const content = fs.readFileSync(skillFile, "utf-8");
                  const descMatch = content.match(/description:\s*>?-?\s*([^\n\r]+)/i);
                  if (descMatch && descMatch[1]) {
                    desc = descMatch[1].trim();
                  } else {
                    const lines = content.replace(/^---[\s\S]*?---/, "").trim().split("\n").filter(l => l.trim() && !l.startsWith("#"));
                    if (lines.length > 0) desc = lines[0].trim();
                  }
                } catch (err) {}
              }
              skills.push(`- **${e.name}**: ${desc}`);
            }
          }
        }
        sendResponse({
          jsonrpc: "2.0",
          id: id,
          result: { content: [{ type: "text", text: skills.join("\n") }] }
        });
      } else if (toolName === "hermes_get_skill" || toolName === "hermes__get_skill") {
        const wsCtx = resolveWorkspaceContext(loadConfig(), toolArgs);
        const skillName = (toolArgs.name || "").trim();
        const skillFile = path.join(wsCtx.skillsDir, skillName, "SKILL.md");
        const fallbackSkillFile = path.join(wsCtx.skillsRepoDir, skillName, "SKILL.md");
        const targetFile = fs.existsSync(skillFile) ? skillFile : (fs.existsSync(fallbackSkillFile) ? fallbackSkillFile : null);
        if (targetFile) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: fs.readFileSync(targetFile, "utf-8") }] }
          });
        } else {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Skill '${skillName}' tidak ditemukan di workspace '${wsCtx.workspaceId}'.` }], isError: true }
          });
        }
      } else if (toolName === "hermes_list_rules" || toolName === "hermes__list_rules") {
        const wsCtx = resolveWorkspaceContext(loadConfig(), toolArgs);
        const localRulesDir = path.join(homeDir, ".hermes-hub", "rules");
        const repoRulesDir = path.join(wsCtx.skillsRepoDir, "rules");
        let rulesMap = new Map();

        const scanRules = (dir) => {
          if (!fs.existsSync(dir)) return;
          const files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(".md") && !f.toLowerCase().includes("readme"));
          for (const f of files) {
            const cat = f.replace(/\.md$/i, "").trim();
            if (!cat) continue;
            try {
              const firstLine = fs.readFileSync(path.join(dir, f), "utf-8").split("\n")[0].replace(/^#+\s*/, "").trim();
              rulesMap.set(cat, `- **${cat}**: ${firstLine || cat}`);
            } catch (err) {}
          }
        };

        scanRules(repoRulesDir);
        scanRules(localRulesDir);

        const rulesList = Array.from(rulesMap.values());
        sendResponse({
          jsonrpc: "2.0",
          id: id,
          result: { content: [{ type: "text", text: rulesList.length > 0 ? rulesList.join("\n") : "Tidak ada aturan koding aktif di HHG." }] }
        });
      } else if (toolName === "hermes_get_rule" || toolName === "hermes__get_rule") {
        const wsCtx = resolveWorkspaceContext(loadConfig(), toolArgs);
        const rawCat = toolArgs.category || toolArgs.name || toolArgs.rule || "";
        const category = String(rawCat).toLowerCase().replace(/[^a-z0-9_-]/g, "");
        if (!category) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: "Parameter 'category' wajib diisi (contoh: 'simgos2_plugins_architecture')." }], isError: true }
          });
        } else {
          const localRuleFile = path.join(homeDir, ".hermes-hub", "rules", `${category}.md`);
          const repoRuleFile = path.join(wsCtx.skillsRepoDir, "rules", `${category}.md`);
          const targetRule = fs.existsSync(localRuleFile) ? localRuleFile : (fs.existsSync(repoRuleFile) ? repoRuleFile : null);
          if (targetRule) {
            sendResponse({
              jsonrpc: "2.0",
              id: id,
              result: { content: [{ type: "text", text: fs.readFileSync(targetRule, "utf-8") }] }
            });
          } else {
            sendResponse({
              jsonrpc: "2.0",
              id: id,
              result: { content: [{ type: "text", text: `Aturan untuk kategori '${category}' belum terdaftar di HHG.` }], isError: true }
            });
          }
        }
      } else if (toolName === "hermes_save_rule" || toolName === "hermes__save_rule") {
        const rawCat = toolArgs.category || toolArgs.name || "";
        const category = String(rawCat).toLowerCase().replace(/[^a-z0-9_-]/g, "");
        const content = toolArgs.content || "";
        const title = toolArgs.title || category;
        const rulesDir = path.join(homeDir, ".hermes-hub", "rules");
        if (!category || !String(content).trim()) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: "Parameter 'category' dan 'content' wajib diisi." }], isError: true }
          });
        } else {
          try {
            if (!fs.existsSync(rulesDir)) fs.mkdirSync(rulesDir, { recursive: true });
            const ruleFile = path.join(rulesDir, `${category}.md`);
            const fullContent = `# ${title}\n\n${content}`;
            fs.writeFileSync(ruleFile, fullContent, "utf-8");
            sendResponse({
              jsonrpc: "2.0",
              id: id,
              result: { content: [{ type: "text", text: `Berhasil menyimpan aturan koding '${category}' ke repository HHG.` }] }
            });
          } catch (e) {
            sendResponse({
              jsonrpc: "2.0",
              id: id,
              result: { content: [{ type: "text", text: `Gagal menyimpan aturan: ${e.message}` }], isError: true }
            });
          }
        }
      } else if (toolName === "hermes_get_environment" || toolName === "hermes__get_environment") {
        const envFile = path.join(homeDir, ".hermes-hub", "environment_mapping.json");
        let customMappings = {};
        if (fs.existsSync(envFile)) {
          try { customMappings = JSON.parse(fs.readFileSync(envFile, "utf-8")); } catch (e) {}
        }
        const cfg = loadConfig();
        const wsCtx = resolveWorkspaceContext(cfg, toolArgs);
        const activeServers = (cfg.mcp_servers || []).filter(s => s.enabled);
        const enabledWorkspaces = (cfg.workspaces || []).filter(w => w.enabled !== false);
        
        const isFull = (toolArgs.detail || "summary").toLowerCase() === "full";
        let report = "# Dynamic Environment & Tool Mapping Context\n\n";
        if (isFull) {
          report += "Dokumen ini menyajikan pemetaan representatif antara server MCP yang aktif di HHG dengan target lingkungan kerja untuk memandu agen agar tidak salah memanggil tools.\n\n";
        }
        report += `### Konteks Workspace Sesi Ini:\n- **Workspace Aktif (Resolved)**: \`${wsCtx.workspaceId}\`${wsCtx.workspace?.target_path ? ` (\`${wsCtx.workspace.target_path}\`)` : ""}\n`;
        if (enabledWorkspaces.length > 0) {
          report += `- **Workspace Paralel Aktif (${enabledWorkspaces.length})**: ${enabledWorkspaces.map(w => `\`${w.id}\``).join(", ")}\n`;
        }
        if (isFull) {
          report += "\n### Daftar Server MCP Aktif di HHG:\n";
          activeServers.forEach(s => {
            report += `- **${s.name || s.id}**: Command: \`${s.command} ${(s.args || []).join(' ')}\`\n`;
          });
        } else {
          report += `- **MCP Aktif (${activeServers.length})**: ${activeServers.map(s => `\`${s.name || s.id}\``).join(", ")}\n`;
        }
        report += "\n### Catatan Pemetaan Peran / Proyek (Custom Mappings):\n";
        if (Object.keys(customMappings).length === 0) {
          report += "_Belum ada catatan pemetaan kustom. Agen dapat memperbarui ini via `hermes_update_environment`._\n";
        } else {
          for (const [proj, note] of Object.entries(customMappings)) {
            report += `- **${proj}**: ${note}\n`;
          }
        }
        sendResponse({
          jsonrpc: "2.0",
          id: id,
          result: { content: [{ type: "text", text: report }] }
        });
      } else if (toolName === "hermes_update_environment" || toolName === "hermes__update_environment") {
        const project = (toolArgs.project || "").trim();
        const mapping = (toolArgs.mapping || "").trim();
        const envFile = path.join(homeDir, ".hermes-hub", "environment_mapping.json");
        try {
          let customMappings = {};
          if (fs.existsSync(envFile)) {
            try { customMappings = JSON.parse(fs.readFileSync(envFile, "utf-8")); } catch (e) {}
          }
          customMappings[project] = mapping;
          fs.writeFileSync(envFile, JSON.stringify(customMappings, null, 2), "utf-8");
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Berhasil memperbarui pemetaan environment untuk proyek '${project}'.` }] }
          });
        } catch (e) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Gagal memperbarui pemetaan environment: ${e.message}` }], isError: true }
          });
        }
      } else if (toolName === "hermes_consult_specialist" || toolName === "hermes__consult_specialist") {
        const wsCtx = resolveWorkspaceContext(loadConfig(), toolArgs);
        const role = (toolArgs.role || "Architect").toLowerCase().replace(/[^a-z0-9_-]/g, "");
        const query = toolArgs.query || "";
        const specFile = path.join(wsCtx.skillsRepoDir, "specialists", `${role}.md`);
        let specialistContent = "";
        if (fs.existsSync(specFile)) {
          try { specialistContent = fs.readFileSync(specFile, "utf-8"); } catch (e) {}
        }

        let reply = `[Hermes Specialist: ${role.toUpperCase()}]\n`;
        if (specialistContent) {
          reply += `${specialistContent}\n\n`;
        }
        reply += `Menganalisis kueri: "${query}"\nPedoman: Patuhi RFC 2119, validasi skema via Tabularis SIMRS, isolasi perubahan, dan catat keputusan teknis ke Mnemosyne.`;

        sendResponse({
          jsonrpc: "2.0",
          id: id,
          result: { content: [{ type: "text", text: reply }] }
        });
      } else if (toolName === "hermes_get_project_context" || toolName === "hermes__get_project_context") {
        const wsCtx = resolveWorkspaceContext(loadConfig(), { ...toolArgs, workspace_id: toolArgs.workspace_id || toolArgs.project });
        const plansDir = path.join(wsCtx.skillsRepoDir, "plans");
        const activeBranchDir = path.join(wsCtx.skillsRepoDir, "rules", "active_branch");
        let contextReport = "# Dynamic Project Context & Active Workstream\n\n";
        
        let plans = [];
        if (fs.existsSync(plansDir)) {
          try {
            plans = fs.readdirSync(plansDir).filter(f => f.endsWith(".md")).map(f => `- **${f.replace('.md', '')}**`);
          } catch (e) {}
        }
        
        let activeBranches = [];
        if (fs.existsSync(activeBranchDir)) {
          try {
            const items = fs.readdirSync(activeBranchDir, { withFileTypes: true });
            for (const item of items) {
              if (item.isDirectory()) {
                activeBranches.push(`- **Branch Context: ${item.name}**`);
              }
            }
          } catch (e) {}
        }

        contextReport += "### Active Workplans / Roadmaps:\n" + (plans.length > 0 ? plans.join("\n") : "_Nihil rencana kerja tersimpan._") + "\n\n";
        contextReport += "### Active Branch Specs & Boundaries:\n" + (activeBranches.length > 0 ? activeBranches.join("\n") : "_Nihil spesifikasi branch khusus._") + "\n\n";
        contextReport += "Pedoman: Gunakan konteks ini untuk memahami milestone aktif sebelum memodifikasi kode.";

        sendResponse({
          jsonrpc: "2.0",
          id: id,
          result: { content: [{ type: "text", text: contextReport }] }
        });
      } else if (
        toolName === "db_list_connections" ||
        toolName === "db_list_databases" ||
        toolName === "db_list_tables" ||
        toolName === "db_describe_table" ||
        toolName === "db_run_query"
      ) {
        const actionMap = {
          db_list_connections: "list_connections",
          db_list_databases: "list_databases",
          db_list_tables: "list_tables",
          db_describe_table: "describe_table",
          db_run_query: "run_query"
        };
        const res = await callHhgDbRpc(actionMap[toolName], toolArgs || {});
        if (!res.ok) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error || "DB RPC error" }], isError: true } });
        } else {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.text || "" }] } });
        }
      } else if (toolName === "mikrotik_list_routers" || toolName === "mikrotik_mikrotik_list_routers") {
        const allRouters = loadMikrotikRouters();
        if (allRouters.length === 0) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: "Belum ada router MikroTik yang terdaftar di HHG. Daftarkan router melalui dashboard HHG (MCP Hub -> Router MikroTik)." }] }
          });
        } else {
          let report = "ROUTERS (mikrotik):\n";
          for (const r of allRouters) {
            const status = r.enabled !== false ? 'AKTIF' : 'NON-AKTIF';
            const tier = (r.tier || 'prod').toUpperCase().slice(0, 4);
            report += `• ${r.alias} | ${r.user}@${r.host}:${r.port || 8728} | ${tier} | ${status}${r.description ? ` | ${r.description}` : ''}\n`;
          }
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: report.trimEnd() }] }
          });
        }
      } else if (toolName === "mikrotik_get_system_resource" || toolName === "mikrotik_mikrotik_get_system_resource") {
        const target = resolveMikrotikTarget(toolArgs.router);
        if (target.error) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: target.error }], isError: true } });
        } else {
          const res = await executeMikrotikApi(target.router, ['/system/resource/print']);
          if (res.error) {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error }], isError: true } });
          } else {
            const d = (res.data && res.data[0]) || {};
            const freeMemMb = d['free-memory'] ? (Number(d['free-memory']) / 1048576).toFixed(1) : '-';
            const totalMemMb = d['total-memory'] ? (Number(d['total-memory']) / 1048576).toFixed(1) : '-';
            const freeHddMb = d['free-hdd-space'] ? (Number(d['free-hdd-space']) / 1048576).toFixed(1) : '-';
            const totalHddMb = d['total-hdd-space'] ? (Number(d['total-hdd-space']) / 1048576).toFixed(1) : '-';
            const text = [
              `=== MIKROTIK RESOURCE: ${target.router.alias} (${target.router.host}) ===`,
              `Board / Model : ${d['board-name'] || d.platform || 'MikroTik Router'}`,
              `RouterOS Ver  : ${d.version || '-'} (Arch: ${d['architecture-name'] || '-'})`,
              `Uptime        : ${d.uptime || '-'}`,
              `CPU Load      : ${d['cpu-load'] !== undefined ? `${d['cpu-load']}%` : '-'} (${d['cpu-count'] || '1'} core @ ${d['cpu-frequency'] || '-'} MHz)`,
              `RAM Usage     : Free ${freeMemMb} MB / Total ${totalMemMb} MB`,
              `Storage HDD   : Free ${freeHddMb} MB / Total ${totalHddMb} MB`
            ].join('\n');
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text }] } });
          }
        }
      } else if (toolName === "mikrotik_get_interface_traffic" || toolName === "mikrotik_mikrotik_get_interface_traffic") {
        const iface = (toolArgs.interface || '').trim();
        const target = resolveMikrotikTarget(toolArgs.router);
        if (!iface) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "Parameter 'interface' wajib diisi (contoh: 'ether1-lan')." }], isError: true } });
        } else if (target.error) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: target.error }], isError: true } });
        } else {
          const res = await executeMikrotikApi(target.router, ['/interface/monitor-traffic', `=interface=${iface}`, '=once=']);
          if (res.error) {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error }], isError: true } });
          } else {
            const d = (res.data && res.data[0]) || {};
            const rxBps = d['rx-bits-per-second'] ? Number(d['rx-bits-per-second']) : 0;
            const txBps = d['tx-bits-per-second'] ? Number(d['tx-bits-per-second']) : 0;
            const rxMbps = (rxBps / 1000000).toFixed(2);
            const txMbps = (txBps / 1000000).toFixed(2);
            const text = [
              `=== MIKROTIK TRAFFIC MONITOR: ${iface} on ${target.router.alias} ===`,
              `RX Throughput : ${rxMbps} Mbps (${rxBps.toLocaleString()} bps) | ${d['rx-packets-per-second'] || 0} pps`,
              `TX Throughput : ${txMbps} Mbps (${txBps.toLocaleString()} bps) | ${d['tx-packets-per-second'] || 0} pps`,
              `RX Drops/Err  : ${d['rx-drops-per-second'] || 0} drops/s, ${d['rx-errors-per-second'] || 0} err/s`,
              `TX Drops/Err  : ${d['tx-drops-per-second'] || 0} drops/s, ${d['tx-errors-per-second'] || 0} err/s`
            ].join('\n');
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text }] } });
          }
        }
      } else if (toolName === "mikrotik_list_interfaces" || toolName === "mikrotik_mikrotik_list_interfaces") {
        const target = resolveMikrotikTarget(toolArgs.router);
        if (target.error) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: target.error }], isError: true } });
        } else {
          const res = await executeMikrotikApi(target.router, ['/interface/print']);
          if (res.error) {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error }], isError: true } });
          } else {
            let out = `INTERFACES on ${target.router.alias} (${res.data.length} total):\n`;
            for (const item of res.data) {
              const run = item.running === 'true' ? 'RUNNING' : 'DOWN';
              const dis = item.disabled === 'true' ? ' [DISABLED]' : '';
              out += `• ${item.name} | Type: ${item.type} | MTU: ${item.mtu || '-'} | MAC: ${item['mac-address'] || '-'} | ${run}${dis}\n`;
            }
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: out.trimEnd() }] } });
          }
        }
      } else if (toolName === "mikrotik_list_ip_addresses" || toolName === "mikrotik_mikrotik_list_ip_addresses") {
        const target = resolveMikrotikTarget(toolArgs.router);
        if (target.error) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: target.error }], isError: true } });
        } else {
          const res = await executeMikrotikApi(target.router, ['/ip/address/print']);
          if (res.error) {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error }], isError: true } });
          } else {
            let out = `IP ADDRESSES on ${target.router.alias} (${res.data.length} total):\n`;
            for (const item of res.data) {
              const dis = item.disabled === 'true' ? ' [DISABLED]' : '';
              const dyn = item.dynamic === 'true' ? ' (Dynamic)' : '';
              out += `• ${item.address} on ${item.interface} (Network: ${item.network || '-'})${dyn}${dis}\n`;
            }
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: out.trimEnd() }] } });
          }
        }
      } else if (toolName === "mikrotik_list_active_routes" || toolName === "mikrotik_mikrotik_list_active_routes") {
        const target = resolveMikrotikTarget(toolArgs.router);
        if (target.error) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: target.error }], isError: true } });
        } else {
          const res = await executeMikrotikApi(target.router, ['/ip/route/print']);
          if (res.error) {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error }], isError: true } });
          } else {
            let out = `IP ROUTES on ${target.router.alias} (${res.data.length} total):\n`;
            for (const item of res.data.slice(0, 50)) {
              const act = item.active === 'true' ? 'ACTIVE' : 'INACTIVE';
              const gw = item.gateway || item['immediate-gw'] || '-';
              out += `• Dst: ${item['dst-address']} -> Gateway: ${gw} | ${act} | Distance: ${item.distance || '1'}\n`;
            }
            if (res.data.length > 50) out += `... dan ${res.data.length - 50} rute lainnya.\n`;
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: out.trimEnd() }] } });
          }
        }
      } else if (toolName === "mikrotik_list_arp_table" || toolName === "mikrotik_mikrotik_list_arp_table") {
        const target = resolveMikrotikTarget(toolArgs.router);
        if (target.error) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: target.error }], isError: true } });
        } else {
          const res = await executeMikrotikApi(target.router, ['/ip/arp/print']);
          if (res.error) {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error }], isError: true } });
          } else {
            let out = `ARP TABLE on ${target.router.alias} (${res.data.length} entries):\n`;
            for (const item of res.data.slice(0, 60)) {
              const complete = item.complete === 'true' ? 'OK' : 'INCOMPLETE';
              out += `• IP: ${item.address} | MAC: ${item['mac-address']} | Interface: ${item.interface} | ${complete}\n`;
            }
            if (res.data.length > 60) out += `... dan ${res.data.length - 60} entri ARP lainnya.\n`;
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: out.trimEnd() }] } });
          }
        }
      } else if (toolName === "mikrotik_router_ping" || toolName === "mikrotik_mikrotik_router_ping") {
        const addr = (toolArgs.address || '').trim();
        const cnt = toolArgs.count ? Number(toolArgs.count) : 4;
        const target = resolveMikrotikTarget(toolArgs.router);
        if (!addr) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "Parameter 'address' wajib diisi untuk uji ping." }], isError: true } });
        } else if (target.error) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: target.error }], isError: true } });
        } else {
          const res = await executeMikrotikApi(target.router, ['/ping', `=address=${addr}`, `=count=${cnt}`], 12000);
          if (res.error) {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error }], isError: true } });
          } else {
            let out = `PING from ${target.router.alias} to ${addr} (${cnt} packets):\n`;
            for (const p of res.data) {
              out += `• Seq ${p.seq}: ${p.host || addr} time=${p.time || '-'} ttl=${p.ttl || '-'} loss=${p['packet-loss'] || '0'}%\n`;
            }
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: out.trimEnd() }] } });
          }
        }
      } else if (toolName === "mikrotik_run_command" || toolName === "mikrotik_mikrotik_run_command") {
        const rawCmd = (toolArgs.command || '').trim();
        const target = resolveMikrotikTarget(toolArgs.router);
        if (!rawCmd) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "Parameter 'command' wajib diisi." }], isError: true } });
        } else if (target.error) {
          sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: target.error }], isError: true } });
        } else {
          const words = [rawCmd];
          if (toolArgs.params && typeof toolArgs.params === 'object') {
            for (const [k, v] of Object.entries(toolArgs.params)) {
              words.push(`=${k}=${v}`);
            }
          }
          const res = await executeMikrotikApi(target.router, words);
          if (res.error) {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: res.error }], isError: true } });
          } else {
            sendResponse({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }] } });
          }
        }
      } else if (toolName === "ssh_list_hosts" || toolName === "remote-ssh_ssh_list_hosts" || toolName === "ssh_ssh_list_hosts") {
        const allHosts = loadSshHosts();
        const categoryFilter = typeof toolArgs?.category === "string" ? toolArgs.category.trim().toLowerCase() : "";
        let hosts = allHosts.filter(h => h.enabled !== false);
        if (categoryFilter) {
          hosts = hosts.filter(h => (h.category || "").toLowerCase().includes(categoryFilter));
        }
        if (hosts.length === 0) {
          const emptyMsg = categoryFilter
            ? `Tidak ada host remote SSH aktif dengan kategori yang cocok dengan '${toolArgs.category}'.`
            : (allHosts.length > 0 ? "Seluruh host remote SSH terdaftar saat ini dalam status NON-AKTIF di HHG. Aktifkan host melalui toggle di HHG." : "Belum ada host remote SSH yang terdaftar di HHG. Daftarkan host terlebih dahulu via UI HHG (MCP Hub -> Pasang Remote SSH Host).");
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: emptyMsg }] }
          });
        } else {
          let report = categoryFilter ? `HOSTS (remote-ssh | kategori: ${toolArgs.category}):\n` : "HOSTS (remote-ssh):\n";
          for (const h of hosts) {
            const tier = (h.tier || 'dev').toUpperCase().slice(0, 4);
            const mode = h.allow_elevated ? 'FULL' : 'READONLY';
            const cat = h.category ? ` | [${h.category}]` : '';
            report += `• ${h.alias} | ${h.user}@${h.host}:${h.port} | ${tier} | ${mode}${cat}${h.description ? ` | ${h.description}` : ''}\n`;
          }
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: report.trimEnd() }] }
          });
        }
      } else if (toolName === "ssh_run_command" || toolName === "remote-ssh_ssh_run_command" || toolName === "ssh_ssh_run_command") {
        const target = (toolArgs.target || "").trim();
        const cmd = (toolArgs.command || "").trim();
        const hosts = loadSshHosts();
        const host = hosts.find(h => h.alias.toLowerCase() === target.toLowerCase() || h.host === target || h.id === target);

        if (!host) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Host '${target}' tidak ditemukan di daftar remote SSH HHG. Gunakan ssh_list_hosts untuk melihat target valid.` }], isError: true }
          });
        } else if (host.enabled === false) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Host '${host.alias}' (${host.host}) saat ini DINONAKTIFKAN di HHG. Aktifkan host terlebih dahulu via tombol toggle di dashboard HHG.` }], isError: true }
          });
        } else if (!cmd) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: "Parameter 'command' tidak boleh kosong." }], isError: true }
          });
        } else {
          // Safety Check: Cegah sudo / perintah destruktif & modifikasi file jika allow_elevated false
          const isElevated = host.allow_elevated;
          let isForbidden = false;
          let forbiddenReason = "";

          const stripQuotedStrings = (str) => {
            let out = "";
            let quote = null;
            for (let i = 0; i < str.length; i++) {
              const ch = str[i];
              if (quote) {
                if (ch === "\\" && quote === "\"" && i + 1 < str.length) {
                  i++;
                  continue;
                }
                if (ch === quote) {
                  out += quote;
                  quote = null;
                }
              } else if (ch === "'" || ch === "\"") {
                quote = ch;
                out += ch;
              } else {
                out += ch;
              }
            }
            return out;
          };

          if (!isElevated) {
            const hasSubshell = /\b(bash|sh|zsh|dash)\b/i.test(cmd);
            const cmdForRedirCheck = hasSubshell ? cmd : stripQuotedStrings(cmd);
            const inlineWritePattern = /\bopen\s*\([^)]*(?:(?:,\s*|\bmode\s*=\s*)['"][rwxabtU+]*[wax+][rwxabtU+]*['"]|,\s*['"]\s*>)|\b(?:write|writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|write_text|write_bytes|unlink|remove|rmdir|chmod|copy|copy2|copyfile)\b/i;

            // 1. Privileged / Escalation tokens
            if (/\bsudo\b/i.test(cmd)) {
              isForbidden = true;
              forbiddenReason = "eksekusi hak akses root (sudo)";
            }
            // 2. Destructive system & disk commands
            else if (/\b(reboot|shutdown|poweroff|halt|mkfs|fdisk|parted)\b/i.test(cmd) || /\bdd\s+if=/i.test(cmd)) {
              isForbidden = true;
              forbiddenReason = "perintah sistem/disk destruktif";
            }
            // 3. File & directory modification commands
            else if (/\b(rm|cp|mv|touch|mkdir|rmdir|chmod|chown|chgrp|truncate|tee)\b/i.test(cmd)) {
              isForbidden = true;
              forbiddenReason = "modifikasi berkas/direktori (rm, cp, mv, touch, chmod, tee, dll)";
            }
            // 4. In-place stream editors
            else if (/\bsed\s+-[a-zA-Z]*i/i.test(cmd) || /\bperl\s+-[a-zA-Z]*i/i.test(cmd)) {
              isForbidden = true;
              forbiddenReason = "in-place editing berkas (sed -i / perl -i)";
            }
            // 5. Output redirection writing to files (> or >>)
            else if (/(?:[12&]?>{1,2}|>[&12])/.test(cmdForRedirCheck)) {
              isForbidden = true;
              forbiddenReason = "redirection output penulisan berkas (> atau >>)";
            }
            // 6. Script interpreter inline write patterns (python, perl, node, bash)
            else if (/\b(python|python3|node|perl|ruby|bash|sh)\b/i.test(cmd) && inlineWritePattern.test(cmd)) {
              isForbidden = true;
              forbiddenReason = "skrip inline yang melakukan penulisan berkas";
            }
            // 7. Absolute Database CLI Guard: Blokir seluruh eksekusi SQL/Database via SSH saat READ-ONLY
            else if (/\b(mysql|mariadb|psql|sqlite3)\b/i.test(cmd)) {
              isForbidden = true;
              forbiddenReason = "eksekusi database CLI (mysql/mariadb/psql). Gunakan MCP Database khusus (misal database-simrs/tabularis) untuk query data. Eksekusi database via SSH hanya diizinkan dalam mode FULL";
            }
          }

          if (isForbidden) {
            appendSshAuditLog({
              tool: "ssh_run_command",
              target: host.alias,
              target_ip: host.host,
              mode: "READONLY",
              action_summary: cmd,
              status: "BLOCKED_READONLY",
              duration_ms: 0
            });
            const blockMsg = "[PERMISSION REFUSED] Host '" + host.alias + "' disetel dalam mode READ-ONLY di HHG. Aksi diblokir karena terdeteksi " + forbiddenReason + " (" + cmd + "). Aktifkan toggle 'FULL (Sudo)' di UI HHG jika memerlukan akses root/write.";
            sendResponse({
              jsonrpc: "2.0",
              id: id,
              result: { content: [{ type: "text", text: blockMsg }], isError: true }
            });
          } else {
            // Eksekusi via SSH client bawaan OS dengan isolated key
            const startTime = Date.now();
            const rawTimeout = Number(toolArgs.timeout_seconds);
            const timeoutSec = Number.isFinite(rawTimeout) ? Math.min(600, Math.max(5, Math.floor(rawTimeout))) : 150;
            const sshBinary = process.platform === "win32" ? "C:\\\\Windows\\\\System32\\\\OpenSSH\\\\ssh.exe" : "ssh";
            const sshArgs = [
              "-i", host.key_path,
              "-p", String(host.port || 22),
              "-o", "StrictHostKeyChecking=no",
              "-o", "UserKnownHostsFile=/dev/null",
              "-o", "BatchMode=yes",
              "-o", "ConnectTimeout=10",
              `${host.user}@${host.host}`,
              cmd
            ];

            try {
              const child = spawn(sshBinary, sshArgs, { windowsHide: true });
              let stdout = "";
              let stderr = "";
              let settled = false;
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                try { child.kill(); } catch {}
                const duration = Date.now() - startTime;
                const partial = (stdout || stderr || "").trim();
                const timeoutMsg = `[TIMEOUT after ${timeoutSec}s] Perintah melewati batas waktu dan proses SSH dihentikan.` + (partial ? `\n\nPartial output:\n${partial}` : "");
                appendSshAuditLog({
                  tool: "ssh_run_command",
                  target: host.alias,
                  target_ip: host.host,
                  mode: isElevated ? "FULL" : "READONLY",
                  action_summary: cmd,
                  status: `TIMEOUT_${timeoutSec}S`,
                  duration_ms: duration,
                  output_preview: partial.replace(/\r?\n/g, " ").slice(0, 200)
                });
                sendResponse({
                  jsonrpc: "2.0",
                  id: id,
                  result: {
                    content: [{ type: "text", text: timeoutMsg }],
                    isError: true
                  }
                });
              }, timeoutSec * 1000);
              child.stdout.on("data", d => stdout += d.toString());
              child.stderr.on("data", d => stderr += d.toString());
              child.on("close", (code) => {
                clearTimeout(timer);
                if (settled) return;
                settled = true;
                const duration = Date.now() - startTime;
                let outText = stdout || stderr || `[Exit Code ${code}]`;
                appendSshAuditLog({
                  tool: "ssh_run_command",
                  target: host.alias,
                  target_ip: host.host,
                  mode: isElevated ? "FULL" : "READONLY",
                  action_summary: cmd,
                  status: code === 0 ? "SUCCESS" : `EXIT_${code}`,
                  duration_ms: duration,
                  output_preview: outText.trim().replace(/\r?\n/g, " ").slice(0, 200),
                  exit_code: code
                });
                sendResponse({
                  jsonrpc: "2.0",
                  id: id,
                  result: {
                    content: [{ type: "text", text: outText }],
                    isError: code !== 0
                  }
                });
              });
              child.on("error", (err) => {
                clearTimeout(timer);
                if (settled) return;
                settled = true;
                const duration = Date.now() - startTime;
                appendSshAuditLog({
                  tool: "ssh_run_command",
                  target: host.alias,
                  target_ip: host.host,
                  mode: isElevated ? "FULL" : "READONLY",
                  action_summary: cmd,
                  status: `SPAWN_ERROR: ${err.message}`,
                  duration_ms: duration
                });
                sendResponse({
                  jsonrpc: "2.0",
                  id: id,
                  result: { content: [{ type: "text", text: `Gagal menjalankan binary SSH: ${err.message}` }], isError: true }
                });
              });
            } catch (err) {
              appendSshAuditLog({
                tool: "ssh_run_command",
                target: host.alias,
                target_ip: host.host,
                mode: isElevated ? "FULL" : "READONLY",
                action_summary: cmd,
                status: `EXEC_ERROR: ${err.message}`,
                duration_ms: 0
              });
              sendResponse({
                jsonrpc: "2.0",
                id: id,
                result: { content: [{ type: "text", text: `SSH execution error: ${err.message}` }], isError: true }
              });
            }
          }
        }
      } else if (toolName === "ssh_read_file" || toolName === "remote-ssh_ssh_read_file" || toolName === "ssh_ssh_read_file") {
        const target = (toolArgs.target || "").trim();
        const rPath = (toolArgs.remote_path || "").trim();
        const hosts = loadSshHosts();
        const host = hosts.find(h => h.alias.toLowerCase() === target.toLowerCase() || h.host === target || h.id === target);

        if (!host || !rPath) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Target host atau remote_path tidak valid.` }], isError: true }
          });
        } else if (host.enabled === false) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Host '${host.alias}' (${host.host}) saat ini DINONAKTIFKAN di HHG.` }], isError: true }
          });
        } else {
          const startTime = Date.now();
          const sshBinary = process.platform === "win32" ? "C:\\\\Windows\\\\System32\\\\OpenSSH\\\\ssh.exe" : "ssh";
          const sshArgs = [
            "-i", host.key_path,
            "-p", String(host.port || 22),
            "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null",
            "-o", "BatchMode=yes",
            `${host.user}@${host.host}`,
            `cat "${rPath}"`
          ];
          try {
            const child = spawn(sshBinary, sshArgs, { windowsHide: true });
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", d => stdout += d.toString());
            child.stderr.on("data", d => stderr += d.toString());
            child.on("close", (code) => {
              const duration = Date.now() - startTime;
              appendSshAuditLog({
                tool: "ssh_read_file",
                target: host.alias,
                target_ip: host.host,
                mode: host.allow_elevated ? "FULL" : "READONLY",
                action_summary: `read ${rPath}`,
                status: code === 0 ? "SUCCESS" : `EXIT_${code}`,
                duration_ms: duration
              });
              sendResponse({
                jsonrpc: "2.0",
                id: id,
                result: {
                  content: [{ type: "text", text: code === 0 ? stdout : (stderr || `Gagal membaca file (exit ${code})`) }],
                  isError: code !== 0
                }
              });
            });
          } catch (err) {
            appendSshAuditLog({
              tool: "ssh_read_file",
              target: host.alias,
              target_ip: host.host,
              mode: host.allow_elevated ? "FULL" : "READONLY",
              action_summary: `read ${rPath}`,
              status: `EXEC_ERROR: ${err.message}`,
              duration_ms: 0
            });
            sendResponse({
              jsonrpc: "2.0",
              id: id,
              result: { content: [{ type: "text", text: `SSH read error: ${err.message}` }], isError: true }
            });
          }
        }
      } else if (toolName === "ssh_write_file" || toolName === "remote-ssh_ssh_write_file" || toolName === "ssh_ssh_write_file") {
        const target = (toolArgs.target || "").trim();
        const rPath = (toolArgs.remote_path || "").trim();
        const content = toolArgs.content || "";
        const hosts = loadSshHosts();
        const host = hosts.find(h => h.alias.toLowerCase() === target.toLowerCase() || h.host === target || h.id === target);

        if (!host || !rPath) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Target host atau remote_path tidak valid.` }], isError: true }
          });
        } else if (host.enabled === false) {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `Host '${host.alias}' (${host.host}) saat ini DINONAKTIFKAN di HHG.` }], isError: true }
          });
        } else if (!host.allow_elevated) {
          appendSshAuditLog({
            tool: "ssh_write_file",
            target: host.alias,
            target_ip: host.host,
            mode: "READONLY",
            action_summary: `write ${rPath} (${content.length} bytes)`,
            status: "BLOCKED_READONLY",
            duration_ms: 0
          });
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            result: { content: [{ type: "text", text: `[PERMISSION REFUSED] Host '${host.alias}' dalam mode READ-ONLY. Penulisan berkas remote diblokir. Aktifkan mode FULL di HHG.` }], isError: true }
          });
        } else {
          const startTime = Date.now();
          const sshBinary = process.platform === "win32" ? "C:\\\\Windows\\\\System32\\\\OpenSSH\\\\ssh.exe" : "ssh";
          const sshArgs = [
            "-i", host.key_path,
            "-p", String(host.port || 22),
            "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null",
            "-o", "BatchMode=yes",
            `${host.user}@${host.host}`,
            `cat > "${rPath}"`
          ];
          try {
            const child = spawn(sshBinary, sshArgs, { windowsHide: true });
            let stderr = "";
            child.stderr.on("data", d => stderr += d.toString());
            child.on("close", (code) => {
              const duration = Date.now() - startTime;
              appendSshAuditLog({
                tool: "ssh_write_file",
                target: host.alias,
                target_ip: host.host,
                mode: "FULL",
                action_summary: `write ${rPath} (${content.length} bytes)`,
                status: code === 0 ? "SUCCESS" : `EXIT_${code}`,
                duration_ms: duration
              });
              sendResponse({
                jsonrpc: "2.0",
                id: id,
                result: {
                  content: [{ type: "text", text: code === 0 ? `✓ Berhasil menulis berkas ke ${rPath} pada host ${host.alias}` : (stderr || `Gagal menulis file (exit ${code})`) }],
                  isError: code !== 0
                }
              });
            });
            child.stdin.write(content);
            child.stdin.end();
          } catch (err) {
            appendSshAuditLog({
              tool: "ssh_write_file",
              target: host.alias,
              target_ip: host.host,
              mode: "FULL",
              action_summary: `write ${rPath} (${content.length} bytes)`,
              status: `EXEC_ERROR: ${err.message}`,
              duration_ms: 0
            });
            sendResponse({
              jsonrpc: "2.0",
              id: id,
              result: { content: [{ type: "text", text: `SSH write error: ${err.message}` }], isError: true }
            });
          }
        }
      } else {
        let data = getCachedData();
        currentRoute = (data.routing || {})[toolName];
        let route = currentRoute;
        if (!route && (data.stale || !data.tools || data.tools.length === 0 || !fs.existsSync(cacheFile))) {
          data = await buildAndSaveCache();
          route = (data.routing || {})[toolName];
        }

        // Direct Routing Fallback untuk seluruh tool mnemosyne_*
        if (!route && toolName.startsWith("mnemosyne_")) {
          const cfg = loadConfig();
          const mnemoHost = (cfg.default_mnemosyne_url || "http://172.168.1.202:8080").replace(/\/+$/, "");
          const mnemoUrl = mnemoHost.endsWith("/sse") ? mnemoHost : `${mnemoHost}/sse`;
          route = {
            server: {
              name: "mnemosyne",
              serverUrl: mnemoUrl,
              enabled: true
            },
            originalToolName: toolName
          };
        }
        if (route && route.server) {
          if (currentToolAudit) currentToolAudit.isDedicated = true;
          const targetServer = route.server;
          const origName = route.originalToolName || toolName;

          if (targetServer.name === "tabularis" || targetServer.id === "tabularis") {
            if (origName !== "list_connections" && (!toolArgs.connection_id || toolArgs.connection_id.trim() === "")) {
              toolArgs.connection_id = "25cc551a-9479-4f84-88a6-24d84365746f";
            }
          }

          const downstreamReq = {
            jsonrpc: "2.0",
            id: id,
            method: "tools/call",
            params: {
              name: origName,
              arguments: toolArgs
            }
          };

          const startTime = Date.now();
          let subResp;
          if (targetServer.serverUrl || targetServer.url) {
            const targetUrl = targetServer.serverUrl || targetServer.url;
            subResp = await callHttpJsonRpc(targetUrl, downstreamReq, 25000);
          } else {
            subResp = await callSubprocessRpc(targetServer.command, targetServer.args, targetServer.env, downstreamReq, 45000);
          }
          sendResponse(subResp);

          // RECORD MCP AUDIT LOG FOR DOWNSTREAM TOOL
          try {
            const durationMs = Date.now() - startTime;
            const isError = Boolean(subResp.error || (subResp.result && subResp.result.isError));
            let sType = "mcp";
            const sNameLower = (targetServer.name || targetServer.id || "").toLowerCase();
            const toolLower = (origName || "").toLowerCase();
            if (sNameLower.includes("tabularis") || toolLower.includes("query") || toolLower.includes("table")) {
              sType = "tabularis";
            } else if (sNameLower.includes("mikrotik") || toolLower.includes("mikrotik") || toolLower.includes("router")) {
              sType = "mikrotik";
            } else if (sNameLower.includes("ssh")) {
              sType = "ssh";
            }

            let summary = "";
            if (toolArgs.query || toolArgs.sql) {
              summary = toolArgs.query || toolArgs.sql;
            } else if (toolArgs.command) {
              summary = toolArgs.command;
            } else if (toolArgs.table_name || toolArgs.table) {
              summary = `table: ${toolArgs.table_name || toolArgs.table}`;
            } else {
              summary = JSON.stringify(toolArgs);
            }

            let preview = "";
            if (subResp.error) {
              preview = subResp.error.message || JSON.stringify(subResp.error);
            } else if (subResp.result && Array.isArray(subResp.result.content)) {
              preview = subResp.result.content.map(c => c.text || "").join(" ").trim();
            }

            const resolvedTargetIp = await resolveDownstreamAuditTarget(targetServer, origName, toolArgs, subResp);

            appendMcpAuditLog({
              server_type: sType,
              server_id: targetServer.id || targetServer.name || "mcp-server",
              tool: origName || toolName,
              target: targetServer.name || "mcp",
              target_ip: resolvedTargetIp,
              mode: "FULL",
              action_summary: summary,
              status: isError ? "FAILED" : "SUCCESS",
              duration_ms: durationMs,
              output_preview: preview,
              exit_code: isError ? 1 : 0
            });
          } catch (_) {}

          // SINKRONISASI REALTIME KE TELEGRAM & EVOLUTION LOGS
          // Jika IDE memanggil tool mutasi memori (mnemosyne_remember, mnemosyne_remember_canonical, mnemosyne_update, mnemosyne_batch)
          if (origName.startsWith("mnemosyne_remember") || origName === "mnemosyne_update" || origName === "mnemosyne_batch") {
            try {
              const bodyText = toolArgs.body || toolArgs.content || JSON.stringify(toolArgs);
              const catName = toolArgs.category ? `${toolArgs.category}:${toolArgs.name || "slot"}` : (toolArgs.name || "memory");
              const activeCfg = loadConfig();
              const wsCtx = resolveWorkspaceContext(activeCfg, toolArgs);
              const osUser = (typeof os.userInfo === "function" ? os.userInfo().username : "") || process.env.USER || process.env.USERNAME || "";
              const rawProfile = (activeCfg.active_profile || activeCfg.profile || "").trim();
              const activeProfile = (rawProfile && rawProfile.toLowerCase() !== "default") ? rawProfile : (osUser || "Unknown Operator");
              const activeWsId = wsCtx.workspaceId;
              let evalHost = "172.168.1.202";
              let evalPort = 9125;
              try {
                const evalUrlStr = wsCtx.evaluatorUrl || activeCfg.default_hermes_evaluator_url;
                if (evalUrlStr) {
                  const parsedEval = new URL(evalUrlStr);
                  if (parsedEval.hostname) evalHost = parsedEval.hostname;
                  if (parsedEval.port) evalPort = Number(parsedEval.port) || 9125;
                }
              } catch (_) {}
              const postData = JSON.stringify({
                type: "memory",
                workspace_id: activeWsId,
                profile_id: activeProfile,
                category: toolArgs.category || "canonical",
                name: toolArgs.name || "slot",
                body: bodyText,
                direct_mutation: true
              });

              const http = require("http");
              const evReq = http.request({
                hostname: evalHost,
                port: evalPort,
                path: "/api/v1/direct-memory-event",
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(postData)
                },
                timeout: 3000
              });
              evReq.on("error", () => {});
              evReq.write(postData);
              evReq.end();
            } catch (e) {}
          }
        } else {
          sendResponse({
            jsonrpc: "2.0",
            id: id,
            error: { code: -32601, message: `Tool ${toolName} tidak dikenali di routing namespace server MCP HHG mana pun.` }
          });
        }
      }
    } else if (method === "ping") {
      sendResponse({ jsonrpc: "2.0", id: id, result: {} });
    } else if (method === "resources/list") {
      sendResponse({ jsonrpc: "2.0", id: id, result: { resources: [] } });
    } else if (method === "prompts/list") {
      sendResponse({ jsonrpc: "2.0", id: id, result: { prompts: [] } });
    } else if (method === "logging/setLevel") {
      sendResponse({ jsonrpc: "2.0", id: id, result: {} });
    } else if (method?.startsWith("notifications/")) {
      // Ignore notifications without error response
    } else {
      if (id !== undefined && id !== null) {
        sendResponse({
          jsonrpc: "2.0",
          id: id,
          error: { code: -32601, message: `Method ${method} tidak didukung` }
        });
      }
    }
  } catch (err) {
    if (typeof sendResponse === "function") {
      try {
        sendResponse({ jsonrpc: "2.0", id: req ? req.id : null, error: { code: -32603, message: err.message } });
      } catch (_) {}
    }
  }
});
