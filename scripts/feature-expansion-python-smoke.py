"""Local fixture integration only; invoked by smoke-expansion.mjs."""
import sys
if sys.flags.optimize:
    raise SystemExit("Feature integration refuses optimized Python; assertions must remain enabled")

import hashlib, hmac, json, os, time
from urllib.parse import urlsplit
from agfs_sdk import (AgfsClient, WorkflowError, diagnose_error, read_json_lines,
                      read_lines, stage_draft, verify_webhook, with_run)

base, root, cases = os.environ["AGFS_BASE_URL"], os.environ["AGFS_FEATURE_ROOT"], []
assert urlsplit(base).scheme == "http" and urlsplit(base).hostname in ("localhost", "127.0.0.1")
assert os.environ.get("AGFS_TEST_STATE"), "Disposable integration state is required"


def expect(exc, fn):
    try: fn()
    except exc as err: return err
    raise AssertionError(f"Expected {exc}")


class ObservedClient(AgfsClient):
    def __init__(self):
        super().__init__(os.environ["AGFS_TOKEN"], base_url=base, retries=0)
        self.calls = []
    def request(self, path, method="GET", body=None, headers=None, **options):
        self.calls.append((method, path))
        return super().request(path, method, body, headers, **options)


client = ObservedClient()
lines = read_lines(client, f"{root}/lines.txt")
first = next(lines); lines.close()
assert first["text"] == "雪🌱" and first["checkpoint"]["offset"] == len("雪🌱\r\n".encode())
tail = list(read_lines(client, f"{root}/lines.txt", checkpoint=first["checkpoint"]))
assert [r["text"] for r in tail] == ["second", "final\r"] and tail[-1]["line"] == 3 and len(client.calls) == 4
cases.append("UTF-8 resume against real range GET")

before = len(client.calls)
expect((TypeError, ValueError), lambda: list(read_lines(client, f"{root}/lines.txt", checkpoint={k: v for k, v in first["checkpoint"].items() if k != "offset"})))
assert len(client.calls) == before
cases.append("Incomplete checkpoint refuses before transport")

records = list(read_json_lines(client, f"{root}/records.jsonl"))
assert [r["value"]["id"] for r in records] == [1, 2] and records[0]["value"]["name"] == "雪"
cases.append("JSONL actual Worker byte decoding")

diag = diagnose_error(expect(Exception, lambda: client.json("/platform/runs/missing-fixture-run")))
assert diag["category"] == "not_found" and diag["exitCode"] == 4 and os.environ["AGFS_TOKEN"] not in json.dumps(diag)
cases.append("Structured missing-resource diagnosis excludes credentials")

stamp, secret, body = str(int(time.time())), "synthetic-python-hmac", '{"text":"雪"}'.encode()
sig = hmac.new(secret.encode(), stamp.encode() + b"." + body, hashlib.sha256).hexdigest()
headers = {"timestamp": stamp, "signature": f"v1={'0' * 64},v1={sig}"}
assert verify_webhook(secret, body, **headers) and not verify_webhook(secret, body + b" ", **headers) and not verify_webhook(secret, body, **headers, now_seconds=int(stamp) + 301)
cases.append("Offline rotating HMAC exact bytes and replay bound")

batch = {"name": "Python human review", "path": root, "changes": [{"path": f"{root}/python-staged.txt", "operation": "write", "content": "human review required"}]}
before = len(client.calls)
expect((TypeError, ValueError), lambda: stage_draft(client, {**batch, "changes": batch["changes"] + [{"path": "/outside", "operation": "write", "content": "no"}]}))
assert len(client.calls) == before
staged = stage_draft(client, batch)
assert staged["completed"] == 1 and len(client.calls) == before + 2
assert not any("/apply" in p or "/review" in p for _, p in client.calls)
assert not any(e["path"] == f"{root}/python-staged.txt" for e in client.list(root)["entries"])
cases.append("Draft prevalidation and unapplied staging")

invocations, before = [], len(client.calls)
result = with_run(client, "Python managed run", f"{root}/tree", lambda r: invocations.append(r["id"]) or "done")
assert result["value"] == "done" and invocations == [result["id"]] and len(client.calls) == before + 2
cases.append("Managed run invokes once and completes")

err = expect(WorkflowError, lambda: with_run(client, "Python interruption", root, lambda _r: (_ for _ in ()).throw(KeyboardInterrupt("synthetic local interruption"))))
diag = diagnose_error(err)
assert diag["category"] == "cancelled" and diag["exitCode"] == 130 and diag["resourceId"] and isinstance(err.__cause__, KeyboardInterrupt)
cases.append("Interrupted run preserves recovery ID and original cause")

print(json.dumps({"suite": "Feature Python integration", "passed": len(cases), "cases": cases, "requests": len(client.calls)}, ensure_ascii=False))
