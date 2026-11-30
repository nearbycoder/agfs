"""Local integration process owner. Linux only; no application imports or network."""
import ctypes, errno, json, os, selectors, signal, subprocess, sys, time
from pathlib import Path


def verify_capabilities():
    if sys.platform != "linux" or not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise RuntimeError("Integration guardian requires Linux pidfds and child subreaping")
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    libc, subreaper = ctypes.CDLL(None, use_errno=True), ctypes.c_int(0)
    if libc.prctl(36, 1, 0, 0, 0) != 0 or libc.prctl(37, ctypes.byref(subreaper), 0, 0, 0) != 0 or subreaper.value != 1:
        raise RuntimeError("Cannot establish and verify integration child-subreaper ownership")
    children_path = Path(f"/proc/self/task/{os.getpid()}/children")
    if children_path.read_text().split():
        raise RuntimeError("Guardian capability check requires no existing children")
    own_fd = os.pidfd_open(os.getpid())
    try: signal.pidfd_send_signal(own_fd, 0)
    finally: os.close(own_fd)
    for sig in (signal.SIGTERM, signal.SIGKILL):
        rfd, wfd = os.pipe()
        try: pid = os.fork()
        except BaseException: os.close(rfd); os.close(wfd); raise
        if pid == 0:
            try:
                os.close(rfd); os.close(0); os.close(3)
                signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
                os.write(wfd, b"1"); os.close(wfd); time.sleep(0.25)
            finally: os._exit(90)
        os.close(wfd)
        pidfd, reaped = None, False
        def wait_probe():
            nonlocal reaped
            dl = time.monotonic() + 1
            while time.monotonic() < dl:
                found, st = os.waitpid(pid, os.WNOHANG)
                if found: reaped = True; return os.waitstatus_to_exitcode(st)
                time.sleep(0.005)
            raise RuntimeError("Internal capability probe did not exit; no workload may launch")
        try:
            with selectors.DefaultSelector() as ready:
                ready.register(rfd, selectors.EVENT_READ)
                if not ready.select(1) or os.read(rfd, 1) != b"1": raise RuntimeError("Capability probe not ready")
            if pid not in [int(v) for v in children_path.read_text().split()]: raise RuntimeError("Proc missing child")
            pidfd = os.pidfd_open(pid)
            signal.pidfd_send_signal(pidfd, sig)
            if wait_probe() != (0 if sig == signal.SIGTERM else -signal.SIGKILL): raise RuntimeError("Signal not delivered")
        finally:
            os.close(rfd)
            if pidfd is not None: os.close(pidfd)
            if not reaped: wait_probe()
    if children_path.read_text().split(): raise RuntimeError("Capability probes left unreaped children")
    return children_path


def main():
    grace, kill_wait = min(max(int(sys.argv[1]), 0), 30000) / 1000, min(max(int(sys.argv[2]), 100), 10000) / 1000
    children_path, owned, command_pid, child = None, {}, None, None
    command_exited = stopping = requested_stop = failed = False
    telemetry_open, buf, started, deadline = True, b"", time.monotonic(), None
    sel = selectors.DefaultSelector()
    os.set_blocking(0, False); os.set_blocking(3, False); sel.register(0, selectors.EVENT_READ)

    def send(rec):
        nonlocal telemetry_open, requested_stop, failed
        if not telemetry_open: return
        try: os.write(3, (json.dumps(rec, separators=(",", ":")) + "\n").encode())
        except OSError: telemetry_open, requested_stop, failed = False, True, True

    def request_stop(_s=None, _f=None):
        nonlocal requested_stop; requested_stop = True

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP): signal.signal(sig, request_stop)
    def begin_stop():
        nonlocal stopping, deadline
        if not stopping: stopping, deadline = True, time.monotonic() + grace

    def reap():
        nonlocal command_exited
        while True:
            try: pid, st = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError: return
            if pid == 0: return
            rec = owned.pop(pid, None)
            if rec is not None: os.close(rec["fd"])
            if pid == command_pid and not command_exited:
                command_exited = True; code = os.waitstatus_to_exitcode(st); child.returncode = code
                send({"type": "exit", "code": code if code >= 0 else None, "signal": signal.Signals(-code).name if code < 0 else None, "terminationSignals": rec["signals"] if rec else []})
                begin_stop()

    def signal_children(force):
        for t in children_path.read_text().split():
            p = int(t)
            if p not in owned: owned[p] = {"fd": os.pidfd_open(p), "term": False, "kill": False, "signals": []}
        key, sig = ("kill", signal.SIGKILL) if force else ("term", signal.SIGTERM)
        for rec in owned.values():
            if not rec[key]:
                try: signal.pidfd_send_signal(rec["fd"], sig)
                except ProcessLookupError: pass
                else: rec["signals"].append(signal.Signals(sig).name)
                rec[key] = True

    try: children_path = verify_capabilities()
    except Exception as e:
        send({"type": "failure", "code": "PREREQUISITE", "error": f"{type(e).__name__}: {str(e)[:200]}"})
        sel.close(); return 1
    send({"type": "guardian", "pid": os.getpid(), "ready": True})
    try:
        while True:
            reap()
            if requested_stop: begin_stop()
            if not command_pid and not stopping and time.monotonic() - started > 2:
                failed = True; send({"type": "failure", "error": "Guardian startup control deadline exceeded"}); begin_stop()
            if stopping:
                signal_children(time.monotonic() >= deadline); reap()
                if not children_path.read_text().split():
                    send({"type": "stopped", "commandExited": command_exited, "childrenReaped": True})
                    return 1 if failed else 0
                if time.monotonic() >= deadline + kill_wait:
                    send({"type": "failure", "error": "Owned descendants did not exit before guardian deadline"}); return 1
            for _, _ in sel.select(0.02):
                data = os.read(0, 65536)
                if not data: sel.unregister(0); begin_stop(); break
                buf += data
                if len(buf) > 65536: raise ValueError("Guardian control record exceeds its bound")
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1); msg = json.loads(line)
                    if msg.get("type") == "stop": begin_stop()
                    elif msg.get("type") == "start" and command_pid is None and not stopping and not requested_stop:
                        try: child = subprocess.Popen([msg["command"], *msg["args"]], stdin=subprocess.DEVNULL, close_fds=True)
                        except OSError as e: failed = True; send({"type": "spawn-error", "code": errno.errorcode.get(e.errno, "SPAWN"), "error": e.strerror}); begin_stop()
                        else: command_pid = child.pid; send({"type": "spawn", "pid": child.pid})
                    elif msg.get("type") != "start" or not stopping: raise ValueError("Invalid or repeated guardian control record")
    except Exception as e:
        failed = True; send({"type": "failure", "error": f"{type(e).__name__}: {str(e)[:200]}"}); begin_stop()
        while time.monotonic() < deadline + kill_wait:
            signal_children(time.monotonic() >= deadline); reap()
            if not children_path.read_text().split():
                send({"type": "stopped", "commandExited": command_exited, "childrenReaped": True}); return 1
            time.sleep(0.02)
        return 1
    finally:
        sel.close()
        for rec in owned.values(): os.close(rec["fd"])


if __name__ == "__main__":
    raise SystemExit(main())
