"""Bounded, memory-only authentication probe. Emit only a fixed result code."""
import json
import math
import os
import signal
import subprocess
import sys


def bound():
    value = float(sys.argv[3])
    if not math.isfinite(value) or value <= 0 or value > 600:
        raise ValueError("Invalid bound")
    return value


def probe(limit):
    child = None
    try:
        child = subprocess.Popen(
            [sys.argv[1], "auth", "status", "--json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, start_new_session=True,
        )
        try:
            raw, _ = child.communicate(timeout=limit)
        except subprocess.TimeoutExpired:
            # Cleanup below closes stdout without reading it again: an escaped
            # descendant can retain the pipe even after the group is killed.
            return "CLAUDE_LOGIN"
        if child.returncode or len(raw) > 1048576:
            return "CLAUDE_LOGIN"
        fields = json.loads(raw)
        del raw
        if not isinstance(fields, dict) or fields.get("loggedIn") is not True:
            return "CLAUDE_LOGIN"
        tier = fields.get("subscriptionType")
        tier = tier.strip().lower() if isinstance(tier, str) else ""
        if not tier:
            tier = fields.get("planTier")
            tier = tier.strip().lower() if isinstance(tier, str) else ""
            if tier.startswith("max"):
                tier = "max"
        del fields
        if tier == sys.argv[2]:
            return "CLAUDE_READY"
        return "CLAUDE_TIER" if tier else "CLAUDE_TIER_UNKNOWN"
    except Exception:
        return "CLAUDE_LOGIN"
    finally:
        if child is not None:
            # The leader may already have exited while its group still lives.
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            finally:
                child.stdout.close()
                try:
                    child.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    pass


try:
    LIMIT = bound()
except (IndexError, ValueError):
    sys.exit(2)
print(probe(LIMIT))
