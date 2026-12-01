"""Ekko ToDo 会话禁止写 memory。

pre_tool_call 里若当前调用是 memory 工具（含经 tool_call 间接调用），且属于
Ekko ToDo 的会话（会话 cwd 或进程 cwd 在插件数据目录之下，或 session_id 命中插件库的
总管/执行者/审查者会话列），则直接拦截。记忆仍照常注入提示词，即只读。
插件库打不开或查询出错时不因异常拦截（fail-open），只记 WARNING；cwd 判定不受影响。
"""
import logging
import os
import sqlite3
import threading
import time
from pathlib import Path

logger = logging.getLogger(__name__)

DATA_ROOT = Path.home() / ".hermes-web-ui" / "plugins" / "global" / "plugin-data" / "ekko-todo"
DB_PATH = DATA_ROOT / "ekko-todo.sqlite"
CACHE_TTL = 2.0

# #173: Hermes 把拦截结果原样作为 {"error": BLOCK_MSG} 交给模型，模型容易当成可重试的失败。
# 文案明确「不要重试这个工具」；插件侧在同一工具连续被拒（默认 3 次）时停轮，
# 但该行为可由插件配置 refusedToolLoopStop 关闭，所以这里只写「可能被停轮」，不承诺一定停。
BLOCK_MSG = ("memory 已拒绝：Ekko ToDo 的会话不写宿主记忆（记忆照常注入，只能读），本次调用没有执行。"
             "记进度用 update_topic_brief，记团队规则用 manage_memory。"
             "不要重试这个工具：重试只会再次被拒，并可能被停轮。")

_QUERY = ("SELECT 1 FROM topics WHERE chief_session_id = ? "
          "UNION SELECT 1 FROM todos WHERE build_session_id = ? "
          "UNION SELECT 1 FROM todos WHERE review_session_id = ? LIMIT 1")

_lock = threading.Lock()
_cache = {}  # session_id -> (expires_at, bool)


def _is_memory_name(name):
    return isinstance(name, str) and (name == "memory" or name.startswith("memory_"))


def _touches_memory(tool_name, args):
    if _is_memory_name(tool_name):
        return True
    if tool_name == "tool_call" and isinstance(args, dict):
        calls = args.get("calls")
        if isinstance(calls, list):
            for c in calls:
                if isinstance(c, dict) and _is_memory_name(c.get("name")):
                    return True
    return False


def _under_root(raw):
    try:
        return bool(raw) and Path(raw).expanduser().resolve().is_relative_to(DATA_ROOT.resolve())
    except Exception:
        return False


def _session_cwd():
    # Studio 的 agent bridge 在同一进程里托管多个会话，进程 cwd 是家目录；
    # 每个会话的工作目录记在宿主的上下文变量里。
    try:
        from agent.runtime_cwd import scoped_session_cwd
        return scoped_session_cwd()
    except Exception:
        return ""


def _cwd_in_scope():
    try:
        proc_cwd = os.getcwd()
    except Exception:
        proc_cwd = ""
    return _under_root(_session_cwd()) or _under_root(proc_cwd)


def _session_in_scope(session_id):
    if not session_id:
        return False
    now = time.monotonic()
    with _lock:
        hit = _cache.get(session_id)
        if hit and hit[0] > now:
            return hit[1]
    found = False
    try:
        conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=1.0)
        try:
            found = conn.execute(_QUERY, (session_id, session_id, session_id)).fetchone() is not None
        finally:
            conn.close()
    except Exception as exc:
        logger.warning("ekko-todo-memory-guard db lookup failed (fail-open): %s", exc)
        return False
    with _lock:
        _cache[session_id] = (now + CACHE_TTL, found)
    return found


def on_pre_tool_call(tool_name="", args=None, session_id="", **_):
    try:
        if not _touches_memory(tool_name, args):
            return None
        sid = str(session_id or "")
        if _cwd_in_scope() or _session_in_scope(sid):
            logger.info("ekko-todo-memory-guard blocked memory session=%s", sid[:8])
            return {"action": "block", "message": BLOCK_MSG}
    except Exception as exc:
        logger.warning("ekko-todo-memory-guard hook error (pass): %s", exc)
    return None


def register(ctx):
    ctx.register_hook("pre_tool_call", on_pre_tool_call)
