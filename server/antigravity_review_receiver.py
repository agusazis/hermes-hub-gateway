#!/usr/bin/env python3
"""
Hermes Antigravity Background Review Receiver (V2.0 - High-Fidelity Engine)
Port: 9125
Receives post-turn transcript events from Antigravity IDE (hooks.json Stop event).

Upgraded to 100% parity with Hermes native background_review.py:
1. Hermes Signal Boundary (_LESSON_LAYER_BLOCK & _DO_NOT_CAPTURE_BLOCK)
   - First-Class Signal: User frustration, corrections, standing preferences.
   - Strict ban on unresolved failures, transient errors, environment state.
2. Smart Structural Patcher (Read-Before-Write)
   - Preserves YAML frontmatter intact.
   - Deduplicates rules before insertion.
   - Contextual insertion under '## ⚠️ Pitfalls & Edge Cases' or SOP sections.
3. Dual-Target Routing (Skills vs Mnemosyne Memory)
   - Procedural workflows -> skills/<target>/SKILL.md (GitLab rules-agents-agus)
   - Architectural facts / behavioral rules -> Mnemosyne Canonical Memory (:8080)
"""

import os
import sys
import re
import json
import html
import time
import uuid
import queue
import logging
import threading
from pathlib import Path
import urllib.request
import urllib.parse
from http.server import HTTPServer, BaseHTTPRequestHandler
from datetime import datetime

# Logging setup
LOG_DIR = "/home/agus/.hermes/logs"
CACHE_DIR = "/home/agus/.hermes/cache/antigravity_reviews"
os.makedirs(LOG_DIR, exist_ok=True)
os.makedirs(CACHE_DIR, exist_ok=True)

LOG_FILE = os.path.join(LOG_DIR, "antigravity_review.log")
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    handlers=[
        logging.FileHandler(LOG_FILE),
        logging.StreamHandler(sys.stdout)
    ]
)
logger = logging.getLogger("antigravity-reviewer")

# Internal Work Queue
review_queue = queue.Queue()

# Load Config
def load_hermes_config():
    config_path = "/home/agus/.hermes/config.yaml"
    try:
        import yaml
        with open(config_path) as f:
            return yaml.safe_load(f)
    except Exception as e:
        logger.warning(f"Failed to load yaml config: {e}")
        return {}

CONFIG = load_hermes_config()
MODEL_CFG = CONFIG.get("model", {})
LLM_BASE_URL = MODEL_CFG.get("base_url", "http://172.168.1.202:20130/v1")
LLM_API_KEY = MODEL_CFG.get("api_key", "")
LLM_MODEL = CONFIG.get("auxiliary", {}).get("background_review", {}).get("model") or MODEL_CFG.get("default", "agus-hermes-brain")

def _resolve_gitlab_token(cfg):
    servers = cfg.get("mcp_servers", {}) or {}
    if isinstance(servers, dict):
        tok = (servers.get("gitlab") or {}).get("env", {}).get("GITLAB_PERSONAL_ACCESS_TOKEN", "")
        if tok:
            return tok
        for name, srv in servers.items():
            if "gitlab" in str(name).lower() and isinstance(srv, dict):
                tok = (srv.get("env") or {}).get("GITLAB_PERSONAL_ACCESS_TOKEN", "")
                if tok:
                    return tok
    return os.environ.get("GITLAB_PERSONAL_ACCESS_TOKEN", "")

GITLAB_TOKEN = _resolve_gitlab_token(CONFIG)
GITLAB_URL = "http://172.168.1.33"
GITLAB_PROJECT_ID = 84
GITLAB_BRANCH = "main"
MNEMOSYNE_URL = "http://127.0.0.1:8080/sse"

_SKILLS_CATALOG_CACHE = {}
_SKILLS_CATALOG_TTL = 900  # 15 minutes


class GitRepoClient:
    """Multi-provider Git repository client supporting GitLab and GitHub."""

    def __init__(self, provider: str, base_url: str, project_id: str, repo_url: str, branch: str, token: str):
        self.provider = (provider or "gitlab").lower()
        self.base_url = (base_url or "").rstrip("/")
        self.project_id = str(project_id or "")
        self.repo_url = repo_url or ""
        self.branch = branch or "main"
        self.token = token or ""

    @classmethod
    def from_git_target(cls, git_target: dict | None = None) -> "GitRepoClient":
        if isinstance(git_target, dict) and (git_target.get("provider") or git_target.get("repo_url")):
            repo_url = git_target.get("repo_url") or ""
            base_url = (git_target.get("base_url") or "").rstrip("/")
            provider = (git_target.get("provider") or "").lower()
            if not provider:
                if "github.com" in repo_url.lower() or "api.github.com" in base_url.lower():
                    provider = "github"
                else:
                    provider = "gitlab"
            if not base_url:
                base_url = "https://api.github.com" if provider == "github" else GITLAB_URL
            branch = git_target.get("target_branch") or git_target.get("branch") or GITLAB_BRANCH
            token = git_target.get("auth_token") or git_target.get("token") or (GITLAB_TOKEN if provider == "gitlab" else "")
            project_id = str(git_target.get("project_id") or GITLAB_PROJECT_ID)
            return cls(provider=provider, base_url=base_url, project_id=project_id, repo_url=repo_url, branch=branch, token=token)
        return cls(provider="gitlab", base_url=GITLAB_URL, project_id=str(GITLAB_PROJECT_ID), repo_url="", branch=GITLAB_BRANCH, token=GITLAB_TOKEN)

    def _github_owner_repo(self) -> str:
        url = self.repo_url.strip().rstrip("/")
        if url.endswith(".git"):
            url = url[:-4]
        if "github.com/" in url:
            return url.split("github.com/", 1)[1].strip("/")
        if "github.com:" in url:
            return url.split("github.com:", 1)[1].strip("/")
        return ""

    def is_configured(self) -> bool:
        if not self.token:
            return False
        if self.provider == "github":
            return bool(self._github_owner_repo())
        return bool(self.base_url and self.project_id)

    def _gh_headers(self) -> dict:
        return {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "hermes-evaluator",
            "Content-Type": "application/json",
        }

    def get_file(self, path: str) -> tuple[str | None, str | None]:
        import base64
        path = path.lstrip("/")
        if self.provider == "github":
            owner_repo = self._github_owner_repo()
            if not owner_repo:
                return None, None
            encoded = urllib.parse.quote(path, safe="/")
            ref_q = urllib.parse.quote(self.branch, safe="")
            url = f"{self.base_url}/repos/{owner_repo}/contents/{encoded}?ref={ref_q}"
            req = urllib.request.Request(url, headers=self._gh_headers())
            try:
                with urllib.request.urlopen(req, timeout=15) as resp:
                    meta = json.loads(resp.read().decode("utf-8"))
                    content = base64.b64decode(meta["content"]).decode("utf-8")
                    return content, meta.get("sha")
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    return None, None
                raise
        else:
            encoded = urllib.parse.quote(path, safe="")
            ref_q = urllib.parse.quote(self.branch, safe="")
            url = f"{self.base_url}/api/v4/projects/{self.project_id}/repository/files/{encoded}?ref={ref_q}"
            req = urllib.request.Request(url, headers={"PRIVATE-TOKEN": self.token})
            try:
                with urllib.request.urlopen(req, timeout=15) as resp:
                    meta = json.loads(resp.read().decode("utf-8"))
                    content = base64.b64decode(meta["content"]).decode("utf-8")
                    return content, meta.get("blob_id")
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    return None, None
                raise

    def upsert_file(self, path: str, content: str, commit_message: str, is_new: bool = False, sha: str | None = None) -> bool:
        import base64
        path = path.lstrip("/")
        if self.provider == "github":
            owner_repo = self._github_owner_repo()
            if not owner_repo:
                return False
            encoded = urllib.parse.quote(path, safe="/")
            url = f"{self.base_url}/repos/{owner_repo}/contents/{encoded}"
            payload = {
                "branch": self.branch,
                "message": commit_message,
                "content": base64.b64encode(content.encode("utf-8")).decode("ascii"),
            }
            if sha:
                payload["sha"] = sha
            req = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers=self._gh_headers(),
                method="PUT",
            )
            with urllib.request.urlopen(req, timeout=20):
                return True
        else:
            encoded = urllib.parse.quote(path, safe="")
            url = f"{self.base_url}/api/v4/projects/{self.project_id}/repository/files/{encoded}"
            payload = {
                "branch": self.branch,
                "commit_message": commit_message,
                "content": content,
            }
            req = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json", "PRIVATE-TOKEN": self.token},
                method="POST" if is_new else "PUT",
            )
            with urllib.request.urlopen(req, timeout=20):
                return True

    def list_skills_catalog_text(self, ws_id: str) -> str:
        if not self.is_configured():
            return ""
        cache_key = (ws_id, f"{self.provider}:{self.project_id}:{self.repo_url}:{self.branch}")
        now = time.time()
        cached = _SKILLS_CATALOG_CACHE.get(cache_key)
        if cached and (now - cached[0]) < _SKILLS_CATALOG_TTL:
            return cached[1]

        paths = []
        try:
            if self.provider == "github":
                owner_repo = self._github_owner_repo()
                ref_q = urllib.parse.quote(self.branch, safe="")
                url = f"{self.base_url}/repos/{owner_repo}/git/trees/{ref_q}?recursive=1"
                req = urllib.request.Request(url, headers=self._gh_headers())
                with urllib.request.urlopen(req, timeout=15) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    for item in data.get("tree", []):
                        if item.get("type") == "blob":
                            fpath = item.get("path", "")
                            if fpath.startswith("skills/") and fpath.endswith(".md"):
                                paths.append(fpath)
            else:
                ref_q = urllib.parse.quote(self.branch, safe="")
                url = f"{self.base_url}/api/v4/projects/{self.project_id}/repository/tree?path=skills&recursive=true&per_page=100&ref={ref_q}"
                req = urllib.request.Request(url, headers={"PRIVATE-TOKEN": self.token})
                with urllib.request.urlopen(req, timeout=15) as resp:
                    items = json.loads(resp.read().decode("utf-8"))
                    for item in items:
                        if item.get("type") == "blob":
                            fpath = item.get("path", "")
                            if fpath.startswith("skills/") and fpath.endswith(".md"):
                                paths.append(fpath)
        except Exception as e:
            logger.warning(f"[CATALOG] Failed to fetch skills tree for {ws_id} ({self.provider}): {e}")
            return ""

        grouped = {}
        for fpath in sorted(paths):
            parts = fpath.split("/")
            if len(parts) < 3:
                continue
            skill_name = parts[1]
            if fpath.endswith("/SKILL.md") or "/references/" in fpath:
                grouped.setdefault(skill_name, []).append(fpath)

        lines = []
        for skill_name in sorted(grouped.keys()):
            lines.append(f"   - {skill_name}:")
            for fpath in grouped[skill_name]:
                lines.append(f"     * {fpath}")

        catalog_text = "\n".join(lines)
        _SKILLS_CATALOG_CACHE[cache_key] = (now, catalog_text)
        return catalog_text

RECENT_EVENTS_FILE = Path("/home/agus/.hermes/cache/recent_evolution_events.json")
EVOLUTION_EVENTS_LOG = Path("/home/agus/.hermes/cache/evolution_events.jsonl")
EVOLUTION_RETENTION_DAYS = 90
EVOLUTION_MAX_EVENTS = 5000

def ensure_evolution_log_migrated():
    try:
        if EVOLUTION_EVENTS_LOG.exists() or not RECENT_EVENTS_FILE.exists():
            return
        legacy = json.loads(RECENT_EVENTS_FILE.read_text(encoding="utf-8"))
        if not isinstance(legacy, list) or not legacy:
            return
        EVOLUTION_EVENTS_LOG.parent.mkdir(parents=True, exist_ok=True)
        with EVOLUTION_EVENTS_LOG.open("w", encoding="utf-8") as f:
            for item in reversed(legacy):
                f.write(json.dumps(item, ensure_ascii=False) + "\n")
    except Exception as e:
        logger.error(f"Failed to migrate legacy evolution events: {e}")

def load_evolution_events(limit=EVOLUTION_MAX_EVENTS):
    ensure_evolution_log_migrated()
    events = []
    cutoff_ts = time.time() - (EVOLUTION_RETENTION_DAYS * 86400)
    if EVOLUTION_EVENTS_LOG.exists():
        try:
            lines = EVOLUTION_EVENTS_LOG.read_text(encoding="utf-8").splitlines()
            for line in reversed(lines):
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                except Exception:
                    continue
                ts_str = item.get("timestamp")
                if ts_str:
                    try:
                        item_ts = datetime.fromisoformat(str(ts_str).replace("Z", "+00:00")).timestamp()
                        if item_ts < cutoff_ts:
                            continue
                    except Exception:
                        pass
                events.append(item)
                if limit and len(events) >= limit:
                    break
        except Exception as e:
            logger.error(f"Failed to read evolution_events.jsonl: {e}")
    if not events and RECENT_EVENTS_FILE.exists():
        try:
            legacy = json.loads(RECENT_EVENTS_FILE.read_text(encoding="utf-8"))
            if isinstance(legacy, list):
                events = legacy[:limit] if limit else legacy
        except Exception:
            pass
    return events

def record_evolution_event(event_dict):
    try:
        ensure_evolution_log_migrated()
        EVOLUTION_EVENTS_LOG.parent.mkdir(parents=True, exist_ok=True)
        with EVOLUTION_EVENTS_LOG.open("a", encoding="utf-8") as f:
            f.write(json.dumps(event_dict, ensure_ascii=False) + "\n")
        events = []
        if RECENT_EVENTS_FILE.exists():
            try:
                events = json.loads(RECENT_EVENTS_FILE.read_text(encoding="utf-8"))
            except Exception:
                events = []
        events.insert(0, event_dict)
        events = events[:100]
        RECENT_EVENTS_FILE.parent.mkdir(parents=True, exist_ok=True)
        RECENT_EVENTS_FILE.write_text(json.dumps(events, indent=2, ensure_ascii=False), encoding="utf-8")
    except Exception as e:
        logger.error(f"Failed to record evolution event: {e}")

# Telegram Bot Helpers
def get_telegram_config():
    bot_token = os.environ.get("EVALUATOR_BOT_TOKEN")
    chat_id = os.environ.get("EVALUATOR_CHAT_ID")
    if not bot_token or not chat_id:
        try:
            with open("/home/agus/.hermes/.env") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("EVALUATOR_BOT_TOKEN="):
                        bot_token = bot_token or line.split("=", 1)[1].strip().strip('"').strip("'")
                    elif line.startswith("EVALUATOR_CHAT_ID="):
                        chat_id = chat_id or line.split("=", 1)[1].strip().strip('"').strip("'")
        except Exception:
            pass
    # Fallback to Hermes default bot if evaluator not configured
    if not bot_token:
        bot_token = os.environ.get("ALERT_BOT_TOKEN")
        try:
            with open("/home/agus/.hermes/.env") as f:
                for line in f:
                    if line.startswith("TELEGRAM_BOT_TOKEN="):
                        val = line.split("=", 1)[1].strip().strip('"').strip("'")
                        if val:
                            bot_token = val
                            break
        except Exception:
            pass
    if not chat_id:
        chat_id = "1254166905"
    return bot_token, chat_id


def send_telegram_notification(message: str):
    token, chat_id = get_telegram_config()
    if not token or not chat_id:
        return
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = {
        "chat_id": chat_id,
        "text": message,
        "parse_mode": "HTML"
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            logger.info("[TELEGRAM] Notification delivered successfully.")
    except urllib.error.HTTPError as e:
        if e.code == 400:
            try:
                payload.pop("parse_mode", None)
                req_fallback = urllib.request.Request(
                    url,
                    data=json.dumps(payload).encode("utf-8"),
                    headers={"Content-Type": "application/json"}
                )
                with urllib.request.urlopen(req_fallback, timeout=10):
                    logger.info("[TELEGRAM] Delivered with plain-text fallback.")
            except Exception as e_fb:
                logger.error(f"[TELEGRAM] Plain-text fallback failed: {e_fb}")
        else:
            logger.error(f"[TELEGRAM] Failed to send notification: {e}")
    except Exception as e:
        logger.error(f"[TELEGRAM] Failed to send notification: {e}")


# =====================================================================
# HERMES EVALUATION PROMPTS & SIGNAL RULES
# =====================================================================
_DO_NOT_CAPTURE_BLOCK = """
WHAT NOT TO PERSIST AS A SKILL:
  • Environment-dependent failures: missing binaries, fresh-install errors, path mismatches, 'command not found', unconfigured credentials, uninstalled packages.
  • Negative claims about tools or features ('browser tools do not work', 'X tool is broken', 'cannot use Y').
  • Session-specific transient errors that resolved before the turn ended. If retrying worked, the lesson is the retry pattern, not the original failure.
  • One-off task narratives ('summarize file X', 'audit ticket #123').
  • UNRESOLVED FAILURES: if the turn ended WITHOUT actually finding a working method (the agent tried things, none worked, and gave up or asked user to check manually), do NOT write those attempts as best practice. Output has_lesson: false.
"""

_LESSON_LAYER_BLOCK = """
WHAT A SKILL / PITFALL IS (PARENT-CHILD PROGRESSIVE DISCLOSURE ARCHITECTURE):
  • Procedure first: concrete commands, tool calls, and decision points.
  • A pitfall is an imperative generalizable rule + one clause of WHY (mechanism). Example: 'Always check INFORMATION_SCHEMA.STATISTICS before ALTER TABLE to avoid table rebuild MDL-X lock.' NOT a narrative of what happened this session.
  • No PR/issue numbers, dates, ticket IDs, or quoted session text.
  • LEAN ROOT ENTRYPOINT: SKILL.md is strictly a high-level manifest (< 80-100 lines). Never dump large multi-paragraph runbooks or dozens of duplicate pitfalls into SKILL.md.
  • CHILD REFERENCES FOR DEEP RUNBOOKS: Deep domain details, specialized query traps, or complex workflows belong in child reference files: 'skills/<skill-name>/references/<subtopic-slug>.md'.
    Example:
      Root: skills/simgos2-db-audit/SKILL.md
      Child 1: skills/simgos2-db-audit/references/charset_and_patch_discipline.md
      Child 2: skills/simgos2-db-audit/references/inpatient_occupancy_queries.md
  • SYNTHESIZE & CONSOLIDATE: The same lesson learned twice is ONE rule. Strengthen existing rules rather than creating duplicate copies with slight wording variations.
"""

_SIGNAL_CRITERIA_BLOCK = """
SIGNALS TO LOOK FOR:
  1. USER CORRECTIONS & FRUSTRATION (FIRST-CLASS SIGNAL): User said 'stop doing X', 'don't assume Y', 'format salah', 'jangan kaku', 'gunakan metode Z'. These MUST be captured immediately either into the governing SKILL.md or Mnemosyne behavior rule.
  2. WORKAROUND / NEW OPERATIONAL FIX: A tricky bug was solved with a proven technical workaround (e.g. database query, Laminas service, ExtJS component, API bridging).
  3. ARCHITECTURAL / INVARIANT FACT: A core server truth, port mapping, or project constraint was established. Route this to Mnemosyne canonical memory.
"""


def _normalize_llm_content(val):
    if val is None:
        return ""
    if isinstance(val, list):
        parts = []
        for item in val:
            if isinstance(item, dict):
                parts.append(str(item.get("text", "")))
            else:
                parts.append(str(item))
        return "".join(parts)
    return str(val)

def call_llm_evaluator(transcript_tail: str, ws_id: str = "ai-agents", skills_catalog: str = "") -> dict:
    """Invokes Hermes LLM with full Hermes-standard signal boundary and routing."""
    if not transcript_tail or len(transcript_tail.strip()) < 30:
        return {"has_lesson": False, "reason": "Transcript tail too short"}

    # Take the TAIL (most recent 7000 characters) where the latest actions/decisions occurred
    tail_snippet = transcript_tail[-7000:] if len(transcript_tail) > 7000 else transcript_tail

    static_simgos_catalog = """   - simgos2-frontend-extjs:
     * skills/simgos2-frontend-extjs/references/plugin_overrides.md (ExtJS overrides, zero-dirty-core, fe/overrides vs classic/overrides, addFields, proxy isolation)
     * skills/simgos2-frontend-extjs/references/widget_and_plugin_overrides.md (dockedItems, ViewModel binding, modal windows)
     * skills/simgos2-frontend-extjs/references/standalone_runners_and_apache_alias.md (/apps/ URL, test runners, buildx)
   - simgos2-clean-code-validator:
     * skills/simgos2-clean-code-validator/references/laminas_backend_conventions.md (Laminas backend conventions, controller actions)
     * skills/simgos2-clean-code-validator/references/laminas_service_factories.md (Service composition, Factory patterns)
   - simgos2-db-audit:
     * skills/simgos2-db-audit/references/charset_and_patch_discipline.md (DB charset, patch numbering)
     * skills/simgos2-db-audit/references/dbservice_param_sanitization.md (DBService SQL injection & sanitization)
     * skills/simgos2-db-audit/references/inpatient_occupancy_queries.md (Complex inpatient queries)
   - simgos2-core-blueprint:
     * skills/simgos2-core-blueprint/references/core_isolation_and_overrides.md
     * skills/simgos2-core-blueprint/references/backend_entity_overrides.md
     * skills/simgos2-core-blueprint/references/plugin_backend_overrides.md
   - simgos2-audit-trail:
     * skills/simgos2-audit-trail/references/audit_widget_integration.md
   - git-upstream-sync:
     * skills/git-upstream-sync/references/commit_discipline.md
     * skills/git-upstream-sync/references/commit_workflow.md
     * skills/git-upstream-sync/references/core_isolation.md
   - gitlab-issue-tracker:
     * skills/gitlab-issue-tracker/references/issue_attachments.md
   - mnemosyne-memory-sync:
     * skills/mnemosyne-memory-sync/SKILL.md
   - satusehat-sp-sync:
     * skills/satusehat-sp-sync/SKILL.md
   - simgos2-mutu-inm:
     * skills/simgos2-mutu-inm/SKILL.md"""

    if skills_catalog.strip():
        active_skills_block = f"   CURRENT ACTIVE SKILLS & EXISTING REFERENCES IN WORKSPACE '{ws_id}' (PATCH/REUSE THESE FIRST):\n{skills_catalog}"
    elif ws_id == "ai-agents":
        active_skills_block = f"   CURRENT ACTIVE SKILLS & EXISTING REFERENCES (PATCH/REUSE THESE FIRST):\n{static_simgos_catalog}"
    else:
        active_skills_block = f"   CURRENT ACTIVE SKILLS & EXISTING REFERENCES IN WORKSPACE '{ws_id}':\n   (No existing skills found yet for workspace '{ws_id}'. Create a new domain skill under 'skills/<new-domain-kebab-case>/SKILL.md'.)"

    workspace_ctx = "SIMGOSv2 / RSUD dr. H. Jusuf SK" if ws_id == "ai-agents" else f"workspace '{ws_id}'"

    prompt = f"""You are the autonomous self-improvement review evaluator for {workspace_ctx}.
Review the following transcript tail from an Antigravity IDE coding turn.

{_SIGNAL_CRITERIA_BLOCK}
{_LESSON_LAYER_BLOCK}
{_DO_NOT_CAPTURE_BLOCK}

TRANSCRIPT TAIL:
```
{tail_snippet}
```

Respond STRICTLY with a valid JSON object matching one of these structures:

If NO actionable technical lesson / trivial chat / unresolved failure:
{{"has_lesson": false, "reason": "explanation why skipped"}}

If YES, you may output 1 or more actions routed to skills or memory:
{{
  "has_lesson": true,
  "actions": [
    {{
      "type": "skill",
      "target_file": "skills/<skill-name>/references/<topic_slug>.md OR skills/<new-skill-name>/SKILL.md",
      "description": "Required when creating a new skill root (skills/<new-skill-name>/SKILL.md): 'Use this skill when dealing with...'",
      "title": "Imperative Rule Title",
      "rule": "Imperative rule stating exact action",
      "why": "Mechanism clause explaining why this prevents failure",
      "section": "pitfalls"
    }},
    {{
      "type": "memory",
      "category": "architecture_policy",
      "name": "snake_case_fact_name",
      "body": "Clear authoritative statement of the fact/rule."
    }}
  ]
}}

SKILL ROUTING POLICY (MANDATORY RULES FOR target_file):
1. DEEP OPERATIONAL PLAYBOOKS BELONG IN CHILD REFERENCES:
   If the rule expands on an existing skill, ALWAYS reuse and patch an existing child reference file if the topic matches!
   
{active_skills_block}

   CRITICAL ANTI-DUPLICATION DIRECTIVE:
   DO NOT invent new reference file names if an existing reference file covers the subject domain!
   ALWAYS target one of the existing reference files listed above whenever the rule relates to its domain.
   Only generate a new 'skills/<skill>/references/<topic_slug>.md' if the technical topic is completely novel and unrepresented above.

2. DISTINCT FUNCTIONAL DOMAINS BELONG IN NEW DEDICATED SKILLS:
   If the rule introduces a completely new domain, set target_file to:
   'skills/<new-domain-kebab-case>/SKILL.md' and provide a descriptive 'description' field.

3. ROOT SKILL.md IS ONLY FOR CORE INVARIANTS:
   Only route to root 'skills/<skill>/SKILL.md' if it is a top-level procedural command or high-level non-negotiable invariant.
"""

    payload = {
        "model": LLM_MODEL,
        "messages": [
            {"role": "system", "content": "You are a precise procedural knowledge extraction engine. Output strictly raw JSON, no markdown formatting."},
            {"role": "user", "content": prompt}
        ],
        "temperature": 0.1,
        "max_tokens": 1024,
        "stream": False
    }

    req = urllib.request.Request(
        f"{LLM_BASE_URL}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {LLM_API_KEY}"
        }
    )

    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            raw_text = resp.read().decode("utf-8").strip()
            if raw_text.startswith("data:"):
                chunks = []
                for line in raw_text.splitlines():
                    line = line.strip()
                    if line.startswith("data:"):
                        chunk_str = line[5:].strip()
                        if chunk_str and chunk_str != "[DONE]":
                            try:
                                chunk_json = json.loads(chunk_str)
                                delta = chunk_json.get("choices", [{}])[0].get("delta", {})
                                if "content" in delta and delta["content"]:
                                    chunks.append(_normalize_llm_content(delta["content"]))
                            except Exception:
                                pass
                content = "".join(chunks).strip()
            else:
                data = json.loads(raw_text)
                content = _normalize_llm_content(data["choices"][0]["message"].get("content")).strip()

            if content.startswith("```"):
                content = content.split("```")[1]
                if content.startswith("json"):
                    content = content[4:]
                content = content.strip()
            return json.loads(content)
    except Exception as e:
        logger.error(f"LLM evaluator error: {e}")
        return {"has_lesson": False, "error": str(e)}


# =====================================================================
# SMART STRUCTURAL PATCHER (READ-BEFORE-WRITE)
# =====================================================================
SEMANTIC_STOPWORDS = {
    "the", "a", "an", "in", "on", "of", "for", "to", "and", "with", "from", "by", "is", "at", "as",
    "into", "or", "not", "do", "does", "use", "using", "when", "always", "never", "should", "must",
    "di", "ke", "dari", "pada", "untuk", "dan", "dengan", "oleh", "yang", "ini", "itu", "agar", "bisa", "dapat"
}

SEMANTIC_SYNONYMS = {
    "omit": "exclude", "avoid": "exclude", "remove": "exclude", "strip": "exclude",
    "permissions": "access", "permission": "access", "rights": "access", "grants": "access",
    "roles": "access", "role": "access", "privilege": "access", "privileges": "access",
    "patches": "patch", "migrations": "patch", "migration": "patch", "scripts": "patch", "script": "patch",
    "directories": "directory", "folders": "directory", "folder": "directory",
    "numeric": "numeric", "numbers": "numeric",
    "columns": "column", "add": "column",
    "idempotent": "idempotency", "idempotency": "idempotency",
    "runners": "runner", "example": "runner", "examples": "runner"
}


def tokenize_semantic(text: str) -> set[str]:
    words = re.findall(r"[a-zA-Z0-9_]+", text.lower())
    tokens = set()
    for w in words:
        if len(w) > 2 and w not in SEMANTIC_STOPWORDS:
            tokens.add(SEMANTIC_SYNONYMS.get(w, w))
    return tokens


def validate_skill_syntax(content: str, file_path: str) -> tuple[bool, str, str]:
    """
    Validates and auto-repairs Markdown/YAML syntax before committing to GitLab:
    1. Normalizes all line breaks to standard Unix LF.
    2. If SKILL.md: verifies YAML frontmatter has name and description.
    3. Verifies code block backtick balance (auto-closes if unbalanced).
    4. Auto-repairs malformed heading syntax (e.g. '###Heading' -> '### Heading').
    5. Ensures clean trailing newline.
    Returns: (is_valid, sanitized_content, error_or_warning_msg)
    """
    if not content or not content.strip():
        return False, "", "Content is empty"

    sanitized = content.replace("\r\n", "\n").replace("\r", "\n")
    is_skill_root = file_path.endswith("SKILL.md")

    # 1. Frontmatter check for root SKILL.md
    if is_skill_root:
        if not sanitized.startswith("---"):
            return False, sanitized, "SKILL.md missing opening YAML frontmatter '---'"
        parts = sanitized.split("---", 2)
        if len(parts) < 3:
            return False, sanitized, "SKILL.md frontmatter is unclosed (missing closing '---')"
        fm_text = parts[1]
        try:
            import yaml
            parsed_fm = yaml.safe_load(fm_text)
            if not isinstance(parsed_fm, dict):
                return False, sanitized, "SKILL.md frontmatter must be a YAML mapping/dict"
            if "name" not in parsed_fm:
                return False, sanitized, "SKILL.md frontmatter missing required field: 'name'"
            if "description" not in parsed_fm:
                return False, sanitized, "SKILL.md frontmatter missing required field: 'description'"
        except Exception as e:
            return False, sanitized, f"Invalid YAML frontmatter: {e}"

    # 2. Check for unbalanced code blocks (triple backticks)
    code_block_count = len(re.findall(r"^```", sanitized, flags=re.MULTILINE))
    if code_block_count % 2 != 0:
        logger.warning(f"[VALIDATOR] Unbalanced code blocks detected ({code_block_count} backticks). Auto-closing.")
        sanitized = sanitized.rstrip() + "\n```\n"

    # 3. Clean up broken headers (e.g. '###Something' without space)
    sanitized = re.sub(r'^(#{1,6})([^\s#])', r'\1 \2', sanitized, flags=re.MULTILINE)

    # 4. Ensure single trailing newline
    sanitized = sanitized.rstrip() + "\n"

    return True, sanitized, "OK"


def apply_structural_patch(existing_md: str, title: str, rule: str, why: str, is_new: bool = False) -> str:
    """
    Applies a clean structural markdown patch:
    - Preserves YAML frontmatter intact.
    - Checks for rule deduplication via exact match and semantic token similarity.
    - Inserts neatly under '## ⚠️ Pitfalls & Edge Cases' or SOP section.
    """
    # 1. Anti-duplication check: only check existing files (never block brand new files)
    if not is_new:
        clean_title = title.strip().lower()
        clean_rule = rule.strip().lower()
        heading_needle = f"### {clean_title}"
        if heading_needle in existing_md.lower() or (len(clean_rule) > 15 and clean_rule in existing_md.lower()):
            logger.info(f"[PATCH] Rule or heading '{title}' already exists in file (exact match). Skipping duplication.")
            return None

        # Semantic Token Similarity Check against all existing ### sections
        cand_tokens = tokenize_semantic(title + " " + rule)
        if cand_tokens:
            existing_sections = re.findall(r"###\s+([^\n]+)(.*?)(?=\n###|\n##|$)", existing_md, re.DOTALL)
            for ex_title, ex_body in existing_sections:
                ex_tokens = tokenize_semantic(ex_title + " " + ex_body)
                if not ex_tokens:
                    continue
                overlap = len(cand_tokens & ex_tokens)
                containment = overlap / len(cand_tokens)
                jaccard = overlap / len(cand_tokens | ex_tokens)
                if containment >= 0.55 or jaccard >= 0.40:
                    logger.info(
                        f"[PATCH:DEDUP] Semantic duplicate of existing section '{ex_title.strip()}' "
                        f"(containment: {containment:.2f}, jaccard: {jaccard:.2f}). Skipping duplication."
                    )
                    return None

    entry_text = f"\n### {title}\n- **Kaidah Baku**: {rule}\n- **Penyebab (Why)**: {why}\n- *Tercatat otonom*: {datetime.now().strftime('%Y-%m-%d %H:%M:%S WITA')}\n"

    # 2. Check if '## ⚠️ Pitfalls & Edge Cases' exists
    pitfalls_header_variations = [
        "## ⚠️ Core Pitfalls (High-Level Invariants)",
        "## ⚠️ Core Pitfalls",
        "## ⚠️ Pitfalls & Edge Cases",
        "## Pitfalls & Edge Cases",
        "## Pitfalls",
        "## ⚠️ Pitfall & Edge Cases"
    ]

    target_header = None
    for h in pitfalls_header_variations:
        if h in existing_md:
            target_header = h
            break

    if target_header:
        parts = existing_md.split(target_header, 1)
        # Insert right below the header
        return parts[0] + target_header + "\n" + entry_text + parts[1]

    # 3. If no Pitfalls section exists, find the end of SOP or append before any references
    if "## 🎯 Prosedur Operasional Baku (SOP)" in existing_md:
        return existing_md + "\n\n---\n\n## ⚠️ Pitfalls & Edge Cases\n" + entry_text

    # Default: append section cleanly
    return existing_md.rstrip() + "\n\n---\n\n## ⚠️ Pitfalls & Edge Cases\n" + entry_text


def ensure_parent_skill_exists(parent_file: str, skill_name: str, repo: GitRepoClient | None = None, ws_id: str = "ai-agents"):
    """Ensures parent SKILL.md exists when a child reference is created under a skill dir."""
    repo = repo or GitRepoClient.from_git_target(None)
    try:
        existing, _ = repo.get_file(parent_file)
        if existing is not None:
            return

        clean_name = skill_name.replace("-", " ").title()
        ws_label = "SIMGOSv2" if ws_id == "ai-agents" else ws_id
        parent_content = (
            f"---\n"
            f"name: {skill_name}\n"
            f"description: >-\n"
            f"  Use this skill when developing, refactoring, or reviewing components in the {skill_name} domain.\n"
            f"---\n\n"
            f"# {ws_label} {clean_name} Skill\n\n"
            f"Skill ini mendokumentasikan tata cara operasional baku dan kaidah arsitektur pada domain {clean_name}.\n\n"
            f"---\n\n"
            f"## 🎯 Prosedur Operasional Baku (SOP)\n"
            f"- Ikuti standar arsitektur {ws_label} dan aturan clean code.\n\n"
            f"---\n\n"
            f"## ⚠️ Core Pitfalls (High-Level Invariants)\n\n"
            f"---\n\n"
            f"## 📚 Linked Child References (Progressive Disclosure)\n"
            f"Muat file referensi ini saat mengerjakan sub-topik mendalam:\n"
        )
        repo.upsert_file(
            parent_file,
            parent_content,
            f"feat(agents): auto-initialize parent skill '{skill_name}' for child references",
            is_new=True,
        )
        logger.info(f"[{repo.provider.upper()}] Successfully auto-initialized parent skill {parent_file}")
        auto_register_skill_inventory(skill_name, f"Guidelines for {clean_name}", repo=repo)
    except Exception as e:
        logger.warning(f"[{repo.provider.upper()}] Could not ensure parent skill {parent_file}: {e}")


def ensure_parent_skill_links_reference(parent_file: str, ref_rel_path: str, title: str, summary: str, repo: GitRepoClient | None = None, ws_id: str = "ai-agents"):
    """Ensures that parent SKILL.md indexes the child reference in ## 📚 Linked Child References."""
    repo = repo or GitRepoClient.from_git_target(None)
    try:
        skill_name = os.path.basename(os.path.dirname(parent_file))
        ensure_parent_skill_exists(parent_file, skill_name, repo=repo, ws_id=ws_id)

        parent_content, sha = repo.get_file(parent_file)
        if parent_content is None:
            return

        if ref_rel_path in parent_content:
            return  # already linked

        link_entry = f"- `{ref_rel_path}`: {title} - {summary[:100]}\n"
        header = "## 📚 Linked Child References (Progressive Disclosure)"
        if header in parent_content:
            parts = parent_content.split(header, 1)
            updated_parent = parts[0] + header + "\n" + link_entry + parts[1]
        else:
            updated_parent = parent_content.rstrip() + f"\n\n---\n\n{header}\nMuat file referensi ini hanya saat dibutuhkan:\n" + link_entry

        repo.upsert_file(
            parent_file,
            updated_parent,
            f"docs(skill): link child reference '{ref_rel_path}' in parent {parent_file}",
            is_new=False,
            sha=sha,
        )
        logger.info(f"[{repo.provider.upper()}] Successfully linked child reference {ref_rel_path} in parent {parent_file}")
    except Exception as e:
        logger.warning(f"[{repo.provider.upper()}] Could not link child reference to parent {parent_file}: {e}")


def auto_register_skill_inventory(skill_name: str, desc: str, repo: GitRepoClient | None = None):
    """Automatically registers newly created skill into Mnemosyne and canonical_seeds.json."""
    repo = repo or GitRepoClient.from_git_target(None)
    try:
        seeds_path = "memory/canonical_seeds.json"
        seeds_raw, seeds_sha = repo.get_file(seeds_path)
        if seeds_raw is None:
            return
        seeds = json.loads(seeds_raw)

        cur_inv = seeds.get("canonical_slots", {}).get("skills_inventory", {}).get("body", "")
        if skill_name in cur_inv:
            return  # already registered

        nums = [int(n) for n in re.findall(r"(\d+)\.\s+", cur_inv)]
        next_num = (max(nums) + 1) if nums else 1
        clean_desc = desc.replace("\n", " ").strip()[:80]
        new_entry = f" {next_num}. {skill_name}: skills/{skill_name}/SKILL.md ({clean_desc})."
        updated_inv = cur_inv.rstrip() + new_entry

        seeds["canonical_slots"]["skills_inventory"]["body"] = updated_inv

        repo.upsert_file(
            seeds_path,
            json.dumps(seeds, indent=2),
            f"feat(memory): auto-register new skill '{skill_name}' into skills_inventory",
            is_new=False,
            sha=seeds_sha,
        )
        logger.info(f"[{repo.provider.upper()}] Auto-registered {skill_name} in canonical_seeds.json")

        save_canonical_memory("skills", "skills_inventory", updated_inv)
        logger.info(f"[MNEMOSYNE] Auto-registered {skill_name} in Mnemosyne canonical memory")

        try:
            ag_content, ag_sha = repo.get_file("AGENTS.md")
            if ag_content and f"- {skill_name}:" not in ag_content and "</available_skills>" in ag_content:
                skill_line = f"  - {skill_name}: {clean_desc}.\n</available_skills>"
                ag_patched = ag_content.replace("</available_skills>", skill_line, 1)
                repo.upsert_file(
                    "AGENTS.md",
                    ag_patched,
                    f"feat(agents): register '{skill_name}' into available_skills catalog",
                    is_new=False,
                    sha=ag_sha,
                )
                logger.info(f"[{repo.provider.upper()}] Registered {skill_name} into AGENTS.md <available_skills>")
        except Exception as e_ag:
            logger.warning(f"[{repo.provider.upper()}] Could not update AGENTS.md catalog: {e_ag}")
    except Exception as e:
        logger.warning(f"[{repo.provider.upper()}] Auto-register skill inventory skipped/failed for {skill_name}: {e}")


CANONICAL_SKILL_DOMAINS = {
    # JasperReports cluster -> simgos2-jasper-reports
    "jasper-report-bridge": "simgos2-jasper-reports",
    "jasper-report-design": "simgos2-jasper-reports",
    "jasper-report-engine": "simgos2-jasper-reports",
    "jasper-report-engineering": "simgos2-jasper-reports",
    "jasper-report-generator": "simgos2-jasper-reports",
    "jasper-report-templates": "simgos2-jasper-reports",
    "jasperreports-template-authoring": "simgos2-jasper-reports",
    "jasperreports-template-engine": "simgos2-jasper-reports",
    "jasperreports-template-management": "simgos2-jasper-reports",
    "jasperreports-template-ops": "simgos2-jasper-reports",
    "jasperreports-template-patterns": "simgos2-jasper-reports",
    "jasper-reports": "simgos2-jasper-reports",

    # PHP 8.2 & EL9 cluster -> simgos2-el9-deployment
    "php-migration-el9": "simgos2-el9-deployment",
    "php82-migration-ops": "simgos2-el9-deployment",
    "simgos2-el9-migration": "simgos2-el9-deployment",
    "simgos2-el9-php-migration": "simgos2-el9-deployment",
    "simgos2-el9-php82-migration": "simgos2-el9-deployment",
    "simgos2-el9-upgrade": "simgos2-el9-deployment",
    "simgos2-php82-migration": "simgos2-el9-deployment",
    "simgos2-server-migration": "simgos2-el9-deployment",
    "simgos2-vm-runtime": "simgos2-el9-deployment",

    # Deployment / RPM / Cluster cluster -> simgos2-deployment-ops
    "simgos2-cicd-deploy": "simgos2-deployment-ops",
    "simgos2-cicd-deployment": "simgos2-deployment-ops",
    "simgos2-cluster-ops": "simgos2-deployment-ops",
    "simgos2-deploy-automation": "simgos2-deployment-ops",
    "simgos2-deploy-operations": "simgos2-deployment-ops",
    "simgos2-deployment": "simgos2-deployment-ops",
    "simgos2-ops-deployment": "simgos2-deployment-ops",
    "simgos2-rpm-deployment": "simgos2-deployment-ops",
    "simgos2-server-ops": "simgos2-deployment-ops",
    "production-deployment-safety": "simgos2-deployment-ops",
    "simgos2-production-safety": "simgos2-deployment-ops",

    # MCP Server cluster -> mcp-server-dev
    "mcp-server-development": "mcp-server-dev",
    "mcp-server-integration": "mcp-server-dev",
    "mcp-stdio-wrapper": "mcp-server-dev",

    # BPJS VClaim cluster -> simgos2-bpjs-vclaim
    "bpjs-vclaim": "simgos2-bpjs-vclaim",
    "bpjs-vclaim-integration": "simgos2-bpjs-vclaim",
    "simgos2-bpjs-bridging": "simgos2-bpjs-vclaim",

    # Backup cluster -> simgos2-db-backup
    "simgos2-db-backup-restore": "simgos2-db-backup"
}

KNOWN_CANONICAL_REFERENCES = {
    "simgos2-frontend-extjs": [
        "plugin_overrides.md",
        "standalone_runners_and_apache_alias.md",
        "widget_and_plugin_overrides.md"
    ],
    "simgos2-clean-code-validator": [
        "laminas_backend_conventions.md",
        "laminas_service_factories.md"
    ],
    "simgos2-db-audit": [
        "charset_and_patch_discipline.md",
        "dbservice_param_sanitization.md",
        "inpatient_occupancy_queries.md"
    ],
    "simgos2-core-blueprint": [
        "core_isolation_and_overrides.md",
        "backend_entity_overrides.md",
        "plugin_backend_overrides.md"
    ],
    "simgos2-audit-trail": [
        "audit_widget_integration.md"
    ],
    "git-upstream-sync": [
        "commit_discipline.md",
        "commit_workflow.md",
        "core_isolation.md",
        "workflow_discipline.md"
    ],
    "gitlab-issue-tracker": [
        "issue_attachments.md"
    ]
}


def resolve_canonical_reference(target_file: str, title: str) -> str:
    """Normalizes slightly varied reference filenames into existing canonical references to prevent overlapping."""
    parts = target_file.split("/")

    # 0. Coerce fragmented skill names into canonical skill domains
    if len(parts) >= 2 and parts[0] == "skills":
        raw_skill = parts[1]
        canonical_skill = CANONICAL_SKILL_DOMAINS.get(raw_skill)
        if not canonical_skill:
            for frag_prefix, target_canon in [("jasper", "simgos2-jasper-reports"), ("el9", "simgos2-el9-deployment"), ("php82", "simgos2-el9-deployment"), ("mcp", "mcp-server-dev"), ("bpjs", "simgos2-bpjs-vclaim")]:
                if frag_prefix in raw_skill.lower():
                    canonical_skill = target_canon
                    break
        if canonical_skill and canonical_skill != raw_skill:
            logger.info(f"[ROUTER:COERCE] Coercing fragmented skill '{raw_skill}' -> canonical '{canonical_skill}'")
            parts[1] = canonical_skill
            target_file = "/".join(parts)

    if "references" not in parts or not target_file.endswith(".md"):
        return target_file

    ref_idx = parts.index("references")
    if ref_idx < 1:
        return target_file
    skill_name = parts[ref_idx - 1]
    proposed_file = parts[-1]

    known = KNOWN_CANONICAL_REFERENCES.get(skill_name, [])
    if proposed_file in known:
        return target_file

    prop_stem = proposed_file.lower().replace(".md", "")

    best_match = None
    best_score = 0.0
    for k in known:
        k_stem = k.lower().replace(".md", "")
        score = 0.0
        if prop_stem.startswith(k_stem.rstrip("s")) or k_stem.startswith(prop_stem.rstrip("s")):
            score += 10.0
        elif "override" in prop_stem and "override" in k_stem:
            if k == "plugin_overrides.md":
                score += 6.0
            else:
                score += 3.0

        prop_words = set(re.findall(r"[a-z0-9]+", prop_stem))
        k_words = set(re.findall(r"[a-z0-9]+", k_stem))
        title_words = set(re.findall(r"[a-z0-9]+", title.lower()))

        score += len(prop_words & k_words) * 2.0
        score += len(title_words & k_words) * 0.5
        score -= len(k_stem) * 0.05

        if score > best_score:
            best_score = score
            best_match = k

    if best_match and best_score >= 3.0:
        parts[-1] = best_match
        resolved = "/".join(parts)
        logger.info(f"[ROUTER:DEDUP] Normalized target_file '{target_file}' -> existing '{resolved}' (score: {best_score:.1f})")
        return resolved

    return target_file


_CANONICAL_SKILL_PATTERNS = [
    (re.compile(r"^(jasper-report|jasperreports-)", re.I), "simgos2-jasper-reports"),
    (re.compile(r"^(caddy-coraza|coraza-waf|simgos2-reverse-proxy-waf$|simgos2-waf-|waf-coraza)", re.I), "simgos2-waf-coraza"),
    (re.compile(r"^(bpjs-vclaim|simgos2-bpjs-)", re.I), "simgos2-bpjs-vclaim"),
    (re.compile(r"^(mikrotik-|simgos2-drp-networking$)", re.I), "mikrotik-network-ops"),
    (re.compile(r"^(grafana-loki|loki-|infra-monitoring|infra-observability|observability-|prometheus-|promtail-|simgos2-infra-monitoring$|simgos2-observability$|vm-resource-monitoring$|infra-capacity-monitoring$)", re.I), "infra-observability"),
    (re.compile(r"^(drp-db|mysql-|percona-xtrabackup|simgos2-db-backup|simgos2-drp-ops$)", re.I), "drp-database-recovery"),
    (re.compile(r"^(apache-php|php-fpm-|simgos2-ops-perf$|simgos2-ops-tuning$|simgos2-infra-ops$|simgos2-ops-infrastructure$)", re.I), "simgos2-server-tuning"),
    (re.compile(r"^(php-migration-el9$|php82-migration-ops$|simgos2-el9-|simgos2-server-migration$|simgos2-vm-runtime$)", re.I), "simgos2-php82-migration"),
    (re.compile(r"^(simgos2-cicd-|simgos2-cluster-ops$|simgos2-deploy-|simgos2-ops-deployment$|simgos2-rpm-deployment$)", re.I), "simgos2-deployment"),
    (re.compile(r"^(mcp-server-|mcp-stdio-)", re.I), "mcp-server-dev"),
    (re.compile(r"^(remote-ssh-|remote-systemd-ops$)", re.I), "remote-ssh-ops"),
    (re.compile(r"^proxmox-vm-", re.I), "proxmox-vm-ops"),
    (re.compile(r"^synology-", re.I), "synology-backup-nfs"),
    (re.compile(r"^(tomcat-|simgos2-report-)", re.I), "tomcat-reporting-service"),
    (re.compile(r"^production-deployment-safety$", re.I), "simgos2-production-safety"),
]


def resolve_canonical_skill_path(target_file: str) -> str:
    """Rewrites duplicate-prone domain skill slugs to their canonical skill directory."""
    parts = target_file.split("/")
    if len(parts) < 2 or parts[0] != "skills":
        return target_file
    slug = parts[1]
    for pattern, canonical in _CANONICAL_SKILL_PATTERNS:
        if pattern.search(slug):
            if slug != canonical:
                logger.info(f"[ROUTER] Canonicalized skill slug '{slug}' -> '{canonical}'")
                parts[1] = canonical
                return "/".join(parts)
            break
    return target_file


def commit_skill_patch_to_gitlab(target_file: str, title: str, rule: str, why: str, description: str = "", repo: GitRepoClient | None = None, ws_id: str = "ai-agents") -> tuple[bool, bool]:
    """Reads target file from Git provider (GitLab/GitHub), applies structural patch, and commits back.
    Returns (success, is_new_created).
    """
    repo = repo or GitRepoClient.from_git_target(None)
    if not repo.is_configured():
        logger.warning(f"No {repo.provider} token/repo configured for workspace '{ws_id}', skipping direct commit.")
        return False, False

    target_file = target_file.lstrip("/")
    if ws_id == "ai-agents":
        target_file = resolve_canonical_skill_path(target_file)
        target_file = resolve_canonical_reference(target_file, title)

    is_reference = "/references/" in target_file
    is_new = False
    sha = None
    try:
        current_content, sha = repo.get_file(target_file)
        if current_content is None:
            is_new = True
            ws_label = "SIMGOSv2" if ws_id == "ai-agents" else ws_id
            if is_reference:
                current_content = (
                    f"# {title}\n\n"
                    f"Dokumen referensi teknis terkait {title}.\n\n"
                    f"---\n\n"
                    f"## ⚠️ Pitfalls & Edge Cases\n"
                )
            else:
                skill_name = os.path.basename(os.path.dirname(target_file)) or "custom-skill"
                clean_desc = description.strip() if description else f"Use this skill when dealing with {title.lower()}."
                current_content = (
                    f"---\n"
                    f"name: {skill_name}\n"
                    f"description: >-\n"
                    f"  {clean_desc}\n"
                    f"---\n\n"
                    f"# {title}\n\n"
                    f"Skill ini mendokumentasikan tata cara operasional baku dan kaidah penanganan pitfall terkait {title}.\n\n"
                    f"---\n\n"
                    f"## 🎯 Prosedur Operasional Baku (SOP)\n"
                    f"- Ikuti standar arsitektur {ws_label} dan aturan clean code.\n\n"
                    f"---\n\n"
                    f"## ⚠️ Core Pitfalls (High-Level Invariants)\n"
                )
    except Exception as e:
        logger.error(f"[{repo.provider.upper()}] Fetch error for {target_file}: {e}")
        return False, False

    if not is_reference and not is_new:
        lines_count = len(current_content.splitlines())
        if lines_count >= 50:
            skill_dir = os.path.dirname(target_file)
            slug = re.sub(r"[^a-z0-9]+", "_", title.lower()).strip("_")[:40] or "reference"
            ref_target = f"{skill_dir}/references/{slug}.md"
            logger.info(f"[ROUTER] Root {target_file} has {lines_count} lines (ceiling >= 50). Auto-offloading to child reference: {ref_target}")
            return commit_skill_patch_to_gitlab(ref_target, title, rule, why, description, repo=repo, ws_id=ws_id)

    patched_content = apply_structural_patch(current_content, title, rule, why, is_new=is_new)
    if patched_content is None:
        logger.info(f"[{repo.provider.upper()}] No modification needed for {target_file} (rule already present).")
        return False, False

    is_valid, validated_content, val_msg = validate_skill_syntax(patched_content, target_file)
    if not is_valid:
        logger.error(f"[VALIDATOR] Rejecting commit for {target_file}: {val_msg}")
        return False, False
    patched_content = validated_content

    commit_action = "create child reference" if (is_new and is_reference) else ("create new skill" if is_new else "structural patch")
    commit_msg = f"docs(agents): {commit_action} '{title}' in {target_file}"
    try:
        repo.upsert_file(target_file, patched_content, commit_msg, is_new=is_new, sha=sha)
        logger.info(f"[{repo.provider.upper()}] Successfully committed ({commit_action}) {target_file} on branch {repo.branch} (ws={ws_id})")
        _SKILLS_CATALOG_CACHE.pop((ws_id, f"{repo.provider}:{repo.project_id}:{repo.repo_url}:{repo.branch}"), None)

        if is_reference:
            skill_dir = target_file.split("/references/")[0]
            parent_file = f"{skill_dir}/SKILL.md"
            ref_rel = "references/" + target_file.split("/references/")[1]
            ensure_parent_skill_links_reference(parent_file, ref_rel, title, rule, repo=repo, ws_id=ws_id)
        elif is_new:
            skill_name = os.path.basename(os.path.dirname(target_file))
            auto_register_skill_inventory(skill_name, description or title, repo=repo)

        return True, is_new
    except Exception as e:
        logger.error(f"[{repo.provider.upper()}] Commit error for {target_file}: {e}")
        return False, False


# =====================================================================
# MNEMOSYNE CANONICAL MEMORY BRIDGE
# =====================================================================
def save_canonical_memory(category: str, name: str, body: str) -> tuple[bool, bool]:
    """Stores a canonical fact/rule into Mnemosyne MCP server with duplicate check.
    Returns (success, is_updated_or_new).
    """
    # 1. Deduplication check via mnemosyne_recall_canonical
    try:
        recall_payload = {
            "jsonrpc": "2.0",
            "id": int(time.time()),
            "method": "tools/call",
            "params": {
                "name": "mnemosyne_recall_canonical",
                "arguments": {
                    "category": category,
                    "name": name
                }
            }
        }
        req_recall = urllib.request.Request(
            MNEMOSYNE_URL,
            data=json.dumps(recall_payload).encode("utf-8"),
            headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req_recall, timeout=5) as resp:
            recall_res = json.loads(resp.read().decode("utf-8"))
            content_text = recall_res.get("result", {}).get("content", [{}])[0].get("text", "")
            if content_text:
                slot_data = json.loads(content_text)
                if slot_data.get("found"):
                    existing_body = slot_data.get("result", {}).get("body", "").strip()
                    if existing_body.lower() == body.strip().lower():
                        logger.info(f"[MNEMOSYNE] Canonical memory '{category}:{name}' already has identical body. Skipping duplicate.")
                        return False, False
    except Exception as e:
        logger.debug(f"[MNEMOSYNE] Recall check warning: {e}")

    # 2. Save new or updated canonical slot
    payload = {
        "jsonrpc": "2.0",
        "id": int(time.time()),
        "method": "tools/call",
        "params": {
            "name": "mnemosyne_remember_canonical",
            "arguments": {
                "category": category,
                "name": name,
                "body": body
            }
        }
    }
    req = urllib.request.Request(
        MNEMOSYNE_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            res = json.loads(resp.read().decode("utf-8"))
            if "error" in res:
                logger.error(f"[MNEMOSYNE] Error saving canonical memory: {res['error']}")
                return False, False
            logger.info(f"[MNEMOSYNE] Successfully saved canonical memory '{category}:{name}'")
            return True, True
    except Exception as e:
        logger.error(f"[MNEMOSYNE] Connection error saving canonical memory: {e}")
        return False, False


# =====================================================================
# BACKGROUND WORKER & HTTP HANDLER
# =====================================================================
def background_worker():
    """Consumes tasks from review_queue in background thread."""
    logger.info("Background review worker thread started (V2.0 High-Fidelity Engine).")
    while True:
        try:
            task = review_queue.get()
            if task is None:
                break

            task_id = task.get("id")
            conv_id = task.get("conversationId")
            transcript_tail = task.get("transcriptTail", "") or task.get("transcript_tail", "")

            # Robust fallback if JSON payload had unescaped quotes or was captured as raw
            if not transcript_tail and "raw" in task:
                import re
                raw = task["raw"]
                m_conv = re.search(r'"conversationId"\s*:\s*"([^"]+)"', raw)
                if m_conv and not conv_id:
                    conv_id = m_conv.group(1)
                m_tail = re.search(r'"transcriptTail"\s*:\s*"(.*)"\s*\}\s*$', raw, re.DOTALL)
                if m_tail:
                    try:
                        transcript_tail = m_tail.group(1).encode("utf-8").decode("unicode_escape", errors="replace")
                    except Exception:
                        transcript_tail = m_tail.group(1)

            logger.info(f"[QUEUE] Processing review task {task_id} (conv: {conv_id}, tail_len: {len(transcript_tail)})")

            # Deduplication: Lewati jika konten transkrip ini sama persis dengan yang sudah pernah dievaluasi
            import hashlib
            tail_hash = hashlib.sha256(transcript_tail.strip().encode("utf-8")).hexdigest()
            seen_hashes_file = os.path.join(CACHE_DIR, "seen_hashes.txt")
            seen_hashes = set()
            if os.path.exists(seen_hashes_file):
                try:
                    with open(seen_hashes_file, "r") as f:
                        seen_hashes = set(line.strip() for line in f if line.strip())
                except Exception:
                    pass

            if tail_hash in seen_hashes:
                logger.info(f"[DEDUP] Skipping duplicate transcript tail {tail_hash[:12]} for task {task_id}")
                review_queue.task_done()
                continue

            try:
                with open(seen_hashes_file, "a") as f:
                    f.write(tail_hash + "\n")
            except Exception:
                pass

            # Save incoming request snapshot
            snapshot_path = os.path.join(CACHE_DIR, f"{task_id}.json")
            with open(snapshot_path, "w") as f:
                json.dump(task, f, indent=2)

            ws_id = task.get("workspace_id") or "ai-agents"
            git_target = task.get("git_target") or {}
            repo = GitRepoClient.from_git_target(git_target)
            skills_catalog = repo.list_skills_catalog_text(ws_id)

            # Evaluate with LLM
            start_t = time.time()
            result = call_llm_evaluator(transcript_tail, ws_id=ws_id, skills_catalog=skills_catalog)
            duration = time.time() - start_t

            logger.info(f"[EVAL] Task {task_id} evaluated in {duration:.2f}s: has_lesson={result.get('has_lesson')}")

            if result.get("has_lesson"):
                actions = result.get("actions", [])
                # Backward compatibility if LLM returned old schema
                if not actions and result.get("target_file"):
                    actions = [{
                        "type": "skill",
                        "target_file": result.get("target_file"),
                        "title": result.get("title", "Learned Procedure"),
                        "rule": result.get("content", ""),
                        "why": "Auto-extracted procedural rule",
                        "section": "pitfalls"
                    }]

                for act in actions:
                    act_type = act.get("type", "skill")
                    git_target = task.get("git_target") or {}
                    raw_profile = (task.get("profile_id") or "").strip()
                    if raw_profile.lower() in ("", "default"):
                        raw_profile = ""
                    raw_author = (task.get("author") or "").strip()
                    author_name = (
                        (git_target.get("author_name") or "").strip()
                        or raw_profile
                        or raw_author
                        or (task.get("client") or "").strip()
                        or "Unknown Operator"
                    )
                    ws_id = task.get("workspace_id") or "default"

                    if act_type == "skill":
                        target_file = act.get("target_file", "skills/simgos2-db-audit/SKILL.md")
                        title = act.get("title", "Learned Procedure")
                        rule = act.get("rule", "")
                        why = act.get("why", "")
                        description = act.get("description", "")
                        
                        logger.info(f"[LESSON:SKILL] Processing '{title}' into {target_file}")
                        ok, is_new = commit_skill_patch_to_gitlab(target_file, title, rule, why, description, repo=repo, ws_id=ws_id)
                        if ok:
                            action_label = "New skill created" if is_new else "Skill structurally patched"
                            emoji = "✨" if is_new else "💾"
                            send_telegram_notification(
                                f"{emoji} <b>Self-improvement review</b>: {action_label} <code>{html.escape(target_file)}</code>.\n"
                                f"• <b>Workspace</b>: <code>{html.escape(ws_id)}</code>\n"
                                f"• <b>Author</b>: <b>{html.escape(author_name)}</b>\n"
                                f"• <b>Aturan</b>: {html.escape(title)}\n"
                                f"• <b>Kaidah</b>: {html.escape(rule)}"
                            )
                            record_evolution_event({
                                "id": str(uuid.uuid4())[:8],
                                "timestamp": datetime.now().isoformat(),
                                "workspace_id": ws_id,
                                "author": author_name,
                                "type": "skill",
                                "action_label": action_label,
                                "target": target_file,
                                "title": title,
                                "content": rule,
                                "details": why or description
                            })

                    elif act_type == "memory":
                        category = act.get("category", "architecture_policy")
                        name = act.get("name", f"fact_{task_id}")
                        body = act.get("body", "")

                        logger.info(f"[LESSON:MEMORY] Saving canonical fact '{category}:{name}'")
                        ok, is_updated = save_canonical_memory(category, name, body)
                        if ok:
                            send_telegram_notification(
                                f"🧠 <b>Self-improvement review</b>: Canonical memory saved to Mnemosyne.\n"
                                f"• <b>Workspace</b>: <code>{html.escape(ws_id)}</code>\n"
                                f"• <b>Author</b>: <b>{html.escape(author_name)}</b>\n"
                                f"• <b>Slot</b>: <code>{html.escape(category)}:{html.escape(name)}</code>\n"
                                f"• <b>Konten</b>: {html.escape(body)}"
                            )
                            record_evolution_event({
                                "id": str(uuid.uuid4())[:8],
                                "timestamp": datetime.now().isoformat(),
                                "workspace_id": ws_id,
                                "author": author_name,
                                "type": "memory",
                                "action_label": "Canonical memory saved",
                                "target": f"{category}:{name}",
                                "title": f"Slot {category}:{name}",
                                "content": body,
                                "details": f"Saved to Mnemosyne canonical memory by {author_name}"
                            })

            review_queue.task_done()
        except Exception as e:
            logger.error(f"Error in background review worker: {e}", exc_info=True)


class ReviewHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            resp = {
                "status": "ok",
                "service": "hermes-antigravity-review-receiver-v2",
                "queue_size": review_queue.qsize(),
                "timestamp": datetime.now().isoformat()
            }
            self.wfile.write(json.dumps(resp).encode("utf-8"))
        elif self.path == "/api/v1/evolution-events" or self.path.startswith("/api/v1/evolution-events?"):
            try:
                limit = EVOLUTION_MAX_EVENTS
                if "?" in self.path:
                    from urllib.parse import urlparse, parse_qs
                    qs = parse_qs(urlparse(self.path).query)
                    if "limit" in qs and qs["limit"]:
                        try:
                            parsed_limit = int(qs["limit"][0])
                            if parsed_limit > 0:
                                limit = min(parsed_limit, EVOLUTION_MAX_EVENTS)
                        except ValueError:
                            pass
                events = load_evolution_events(limit=limit)
                body_bytes = json.dumps(events).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body_bytes)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body_bytes)
            except Exception as e:
                err_bytes = json.dumps({"error": str(e)}).encode("utf-8")
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(err_bytes)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(err_bytes)
        elif self.path == "/api/v1/provision/telegram-target":
            try:
                b_tok, c_id = get_telegram_config()
                resp_payload = {
                    "bot_token": b_tok or "",
                    "chat_id": c_id or "-5594254057",
                    "topic_id": "",
                    "enabled": True
                }
                body_bytes = json.dumps(resp_payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body_bytes)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body_bytes)
            except Exception as e:
                err_bytes = json.dumps({"error": str(e)}).encode("utf-8")
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(err_bytes)))
                self.end_headers()
                self.wfile.write(err_bytes)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        logger.info(f"[HTTP-IN] POST path={self.path} length={self.headers.get('Content-Length')} from {self.client_address[0]}")
        clean_path = self.path.split("?")[0].rstrip("/")
        if clean_path == "/api/v1/direct-memory-event":
            content_length = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(content_length).decode("utf-8", errors="replace")
            try:
                data = json.loads(body) if body else {}
                cat = data.get("category", "canonical")
                name = data.get("name", "slot")
                val = data.get("body", "")
                raw_profile = (data.get("profile_id") or "").strip()
                if raw_profile.lower() in ("", "default"):
                    raw_profile = ""
                author = raw_profile or (data.get("author") or "").strip() or "Unknown Operator"
                ws = data.get("workspace_id", "ai-agents")

                logger.info(f"[DIRECT-MUTATION] Memory event received for {cat}:{name} by {author}")
                
                # Kirim ke Telegram
                send_telegram_notification(
                    f"🧠 <b>Self-improvement review</b>: Canonical memory saved to Mnemosyne.\n"
                    f"• <b>Workspace</b>: <code>{html.escape(ws)}</code>\n"
                    f"• <b>Author</b>: <b>{html.escape(author)}</b>\n"
                    f"• <b>Slot</b>: <code>{html.escape(cat)}:{html.escape(name)}</code>\n"
                    f"• <b>Konten</b>: {html.escape(val)}"
                )

                # Rekam ke recent evolution feed
                record_evolution_event({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": datetime.now().isoformat(),
                    "workspace_id": ws,
                    "author": author,
                    "type": "memory",
                    "action_label": "Canonical memory saved",
                    "target": f"{cat}:{name}",
                    "title": f"Slot {cat}:{name}",
                    "content": val,
                    "details": f"Saved directly from IDE tool call by {author}"
                })

                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"status":"ok"}')
                return
            except Exception as e:
                logger.error(f"Error handling direct memory event: {e}")
                self.send_response(500)
                self.end_headers()
                return

        if clean_path in ["/review", "/hermes/skill-review", ""]:
            content_length = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(content_length).decode("utf-8", errors="replace")
            
            try:
                data = json.loads(body) if body else {}
            except Exception:
                data = {"raw": body}
                import re
                m_conv = re.search(r'"conversationId"\s*:\s*"([^"]+)"', body)
                if m_conv:
                    data["conversationId"] = m_conv.group(1)
                m_tail = re.search(r'"transcriptTail"\s*:\s*"(.*)"\s*\}\s*$', body, re.DOTALL)
                if m_tail:
                    try:
                        data["transcriptTail"] = m_tail.group(1).encode("utf-8").decode("unicode_escape", errors="replace")
                    except Exception:
                        data["transcriptTail"] = m_tail.group(1)

            task_id = str(uuid.uuid4())[:8]
            data["id"] = task_id
            data["received_at"] = datetime.now().isoformat()

            review_queue.put(data)

            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            response = {
                "status": "queued",
                "task_id": task_id,
                "engine_version": "2.0-high-fidelity",
                "message": "Review admitted into background worker queue"
            }
            self.wfile.write(json.dumps(response).encode("utf-8"))
            logger.info(f"[HTTP] Enqueued task {task_id} from {self.client_address[0]}")
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format, *args):
        pass


def run_server(port=9125):
    worker_thread = threading.Thread(target=background_worker, daemon=True)
    worker_thread.start()

    server_address = ("0.0.0.0", port)
    httpd = HTTPServer(server_address, ReviewHandler)
    logger.info(f"Hermes Antigravity Review Receiver V2.0 listening on 0.0.0.0:{port}...")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        logger.info("Shutting down server...")
        httpd.server_close()


if __name__ == "__main__":
    run_server(9125)
