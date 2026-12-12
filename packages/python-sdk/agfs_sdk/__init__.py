"""AGFS client: standard-library only, keep-alive pooled HTTP, bounded-memory uploads, explicit conditional writes."""
from __future__ import annotations
import hashlib, http.client, json, re, socket, ssl, threading, time, urllib.error, urllib.parse, urllib.request
from contextlib import suppress
from pathlib import Path
from typing import Any, Iterator
from .transfer import PART_SIZE, prepared_parts, resume_parts, atomic_download
from .automation import (ResourceLimitError, WorkflowError, diagnose_error, verify_webhook,
                         stage_draft, with_run, read_lines, read_json_lines)

_UNSET = object()
_UPLOAD_ID_RE = re.compile(r'upl_[\w-]+', re.ASCII)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl): return None


def _validate_origin(value: str, message: str) -> tuple[urllib.parse.SplitResult, str]:
    base = urllib.parse.urlsplit(value)
    if (base.username or base.password or base.query or base.fragment or base.path not in ('', '/')
            or not (base.scheme == 'https' or base.scheme == 'http' and base.hostname in ('localhost', '127.0.0.1', '::1'))):
        raise ValueError(message)
    return base, value.rstrip('/')


class AgfsError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class _NoDelayMixin:
    def connect(self):
        super().connect()
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)


class _KeepAliveHTTP(_NoDelayMixin, http.client.HTTPConnection): pass
class _KeepAliveHTTPS(_NoDelayMixin, http.client.HTTPSConnection): pass


class _PooledResponse:
    """Context-managed HTTPResponse wrapper that returns idle keep-alive sockets to the pool."""
    def __init__(self, client: AgfsClient, conn: http.client.HTTPConnection, resp: http.client.HTTPResponse):
        self._client, self._conn, self._resp = client, conn, resp
        self.status, self.headers, self._closed = resp.status, resp.headers, False

    def read(self, amt: int | None = None) -> bytes: return self._resp.read(amt)
    def readinto(self, b) -> int: return self._resp.readinto(b)

    def close(self) -> None:
        if self._closed: return
        self._closed = True
        conn, resp, self._conn = self._conn, self._resp, None
        if not resp.isclosed():
            if not resp.will_close:
                with suppress(Exception):
                    if len(resp.read(65537)) <= 65536 and resp.isclosed():
                        self._client._release_conn(conn); return
            conn.close(); return
        conn.close() if resp.will_close else self._client._release_conn(conn)

    def __enter__(self): return self
    def __exit__(self, exc_type, exc, tb):
        if exc_type is not None and self._conn is not None:
            self._closed = True; self._conn.close(); self._conn = None
        else:
            self.close()
        return False


class AgfsClient:
    def __init__(self, token: str, base_url: str = 'https://agfs.dev', workspace: str | None = None, retries: int = 2):
        base, self.base_url = _validate_origin(base_url, 'Use an HTTPS origin (HTTP is allowed for local development)')
        self._scheme, self._host, self._netloc = base.scheme, base.hostname, base.netloc
        self._port = base.port or (443 if base.scheme == 'https' else 80)
        self._ssl_ctx = ssl.create_default_context() if base.scheme == 'https' else None
        self._pool: list[http.client.HTTPConnection] = []
        self._pool_lock = threading.Lock()
        self.token, self.workspace, self.retries = token, workspace, min(5, max(0, retries))
        self._static_auth = None if callable(token) else 'Bearer ' + token

    def _acquire_conn(self) -> tuple[http.client.HTTPConnection, bool]:
        with self._pool_lock:
            if self._pool: return self._pool.pop(), True
        if self._scheme == 'https':
            return _KeepAliveHTTPS(self._host, self._port, timeout=30, context=self._ssl_ctx), False
        return _KeepAliveHTTP(self._host, self._port, timeout=30), False

    def _release_conn(self, conn: http.client.HTTPConnection) -> None:
        with self._pool_lock:
            if len(self._pool) < 8:
                self._pool.append(conn); return
        conn.close()

    def close(self) -> None:
        with self._pool_lock:
            conns, self._pool = self._pool, []
        for conn in conns:
            with suppress(Exception): conn.close()

    def __enter__(self): return self
    def __exit__(self, *args): self.close(); return False

    def request(self, path: str, method: str = 'GET', body: bytes | None = None, headers: dict | None = None, *, authenticated: bool = True):
        if not path.startswith('/api/v1/') or urllib.parse.urlsplit(urllib.parse.urljoin(self.base_url, path)).netloc != self._netloc:
            raise ValueError('Invalid AGFS API path')
        req_headers = {'Connection': 'keep-alive', **(headers or {})}
        if authenticated:
            req_headers['Authorization'] = 'Bearer ' + self.token() if callable(self.token) else (self._static_auth if self._static_auth is not None else 'Bearer ' + self.token)
            if self.workspace: req_headers['X-AGFS-Workspace'] = self.workspace
        if body is not None and 'Content-Length' not in req_headers and 'content-length' not in req_headers:
            req_headers['Content-Length'] = str(len(body))
        retries = self.retries if method in ('GET', 'HEAD', 'PUT') or 'Idempotency-Key' in req_headers else 0
        for attempt in range(retries + 1):
            conn, reused = self._acquire_conn()
            try:
                conn.request(method, path, body=body, headers=req_headers); resp = conn.getresponse()
            except (OSError, http.client.HTTPException) as error:
                conn.close()
                if reused and isinstance(error, (http.client.RemoteDisconnected, http.client.BadStatusLine, ConnectionResetError, BrokenPipeError)):
                    conn, _ = self._acquire_conn()
                    try:
                        conn.request(method, path, body=body, headers=req_headers); resp = conn.getresponse(); error = None
                    except (OSError, http.client.HTTPException) as err2:
                        conn.close(); error = err2
                if error is not None:
                    if attempt >= retries: raise urllib.error.URLError(error) from error
                    time.sleep(.25 * 2 ** attempt); continue
            if resp.status >= 300:
                raw_err, status, reason, retry_hdr = resp.read(16384), resp.status, resp.reason, resp.headers.get('Retry-After', '0')
                conn.close() if (resp.will_close or not resp.isclosed()) else self._release_conn(conn)
                if attempt < retries and status in (429, 502, 503, 504):
                    try: retry = float(retry_hdr)
                    except ValueError: retry = 0
                    time.sleep(min(10, max(.25 * 2 ** attempt, retry))); continue
                try: message = json.loads(raw_err).get('error', f'HTTP Error {status}: {reason}')
                except (ValueError, AttributeError): message = f'HTTP Error {status}: {reason}'
                raise AgfsError(status, message)
            return _PooledResponse(self, conn, resp)

    def json(self, path: str, method: str = 'GET', body: Any = _UNSET, *, idempotency_key=None):
        headers = {**({} if body is _UNSET else {'Content-Type': 'application/json'}),
                   **({'Idempotency-Key': idempotency_key} if idempotency_key else {})}
        with self.request('/api/v1' + path, method, None if body is _UNSET else json.dumps(body).encode(), headers) as response:
            return json.loads(response.read())

    def _paginate(self, fetch_page, items_key: str, error_msg: str) -> Iterator[dict]:
        cursor = None
        while True:
            page = fetch_page(cursor); yield from page[items_key]
            next_cursor = page.get('nextCursor')
            if not next_cursor: return
            if next_cursor == cursor: raise ValueError(error_msg)
            cursor = next_cursor

    def list(self, path: str = '/'): return self.json('/fs/list?' + urllib.parse.urlencode({'path': path}))
    def mkdir(self, path: str): return self.json('/fs/mkdir', 'POST', {'path': path})
    def download(self, path: str, if_match: str | None = None):
        return self.request('/api/v1/fs/download?' + urllib.parse.urlencode({'path': path}), headers={'If-Match': if_match} if if_match else {})
    def download_file(self, remote_path: str, local_path: str | Path, *, if_match: str | None = None, chunk_size: int = 262144, on_progress=None) -> Path:
        if type(chunk_size) is not int or not 4096 <= chunk_size <= 8388608:
            raise ValueError('Chunk size must be an integer from 4096 to 8388608')
        with self.download(remote_path, if_match) as response:
            return atomic_download(response, local_path, chunk_size, on_progress)
    def read_text(self, path: str, if_match: str | None = None) -> str:
        with self.download(path, if_match) as response: return response.read().decode('utf-8')
    def search(self, **filters):
        return self.json('/platform/search?' + urllib.parse.urlencode({k: v for k, v in filters.items() if v is not None}))
    def search_all(self, **filters) -> Iterator[dict]:
        return self._paginate(lambda c: self.search(**{**filters, 'cursor': c}), 'results', 'Invalid pagination cursor')
    def pages(self, resource):
        if resource not in ('runs', 'drafts', 'snapshots'): raise ValueError('Unknown resource')
        return self._paginate(lambda c: self.json(f'/platform/{resource}' + ('?' + urllib.parse.urlencode({'cursor': c}) if c else '')), resource, 'Invalid cursor')
    def tags(self, path: str, tags: list[str]): return self.json('/platform/tags', 'PUT', {'path': path, 'tags': tags})
    def start_run(self, name: str, path: str, inputs: list[str] | None = None, metadata: dict | None = None):
        return self.json('/platform/runs', 'POST', {'name': name, 'path': path, 'inputs': inputs or [], 'metadata': metadata or {}})
    def complete_run(self, run_id: str): return self.json('/platform/runs/' + urllib.parse.quote(run_id, safe='') + '/complete', 'POST', {})
    def create_draft(self, name: str, path: str): return self.json('/platform/drafts', 'POST', {'name': name, 'path': path})
    def change_draft(self, draft_id: str, path: str, content: str | None = None, operation: str = 'write'):
        return self.json('/platform/drafts/' + urllib.parse.quote(draft_id, safe='') + '/changes', 'PUT', {'path': path, 'operation': operation, 'content': content or ''})
    def apply_draft(self, draft_id: str): return self.json('/platform/drafts/' + urllib.parse.quote(draft_id, safe='') + '/apply', 'POST', {})

    def upload_file(self, local_path: str | Path, remote_path: str, *, content_type: str = 'application/octet-stream', if_match=_UNSET, on_progress=None, prefetch: bool = True):
        """if_match=None creates only; an ETag overwrites that version; omitting it writes unconditionally."""
        if type(prefetch) is not bool: raise ValueError('prefetch must be a boolean')
        condition = {} if if_match is _UNSET else {'ifMatch': if_match}
        with open(local_path, 'rb') as file:
            file.seek(0, 2); size = file.tell(); file.seek(0)
            if not size:
                intent = self.json('/fs/upload-intents', 'POST', {'path': remote_path, 'contentType': content_type, 'size': 0, **condition})
                target, upload_id = urllib.parse.urlsplit(intent['url']), intent['uploadId']
                upload_path = '/api/v1/fs/uploads/' + urllib.parse.quote(upload_id, safe='') + '/blob'
                if not _UPLOAD_ID_RE.fullmatch(upload_id) or target.username or target.password or target.path != upload_path or target.query or target.fragment:
                    raise ValueError('Unexpected upload capability')
                with self.request(upload_path, 'PUT', b'', intent['headers'], authenticated=False) as response:
                    etag = response.headers.get('ETag', 'uploaded')
                return self.json('/fs/uploads/' + upload_id + '/commit', 'POST', {'etag': etag})['entry']
            if size > 20 * 1024 ** 3: raise ValueError('Invalid upload size')
            first = file.read(min(size, PART_SIZE))
            if len(first) != min(size, PART_SIZE): raise ValueError('Local file changed during upload')
            first_digest = hashlib.sha256(first).hexdigest()
            state = self.json('/fs/resumable', 'POST', {'path': remote_path, 'contentType': content_type, 'size': size, 'fingerprint': f'{size}:{first_digest}', **condition})
            completed, upload_id = resume_parts(state, size), state['uploadId']
            if state['status'] != 'completing':
                parts, first, transferred = prepared_parts(file, size, first, first_digest, prefetch, hash_parts=set(completed)), None, 0
                try:
                    for number, chunk, digest in parts:
                        if digest is None or completed.get(number) != digest:
                            with self.request(f'/api/v1/fs/resumable/{upload_id}/parts/{number}', 'PUT', chunk): pass
                        transferred += len(chunk)
                        if on_progress: on_progress(transferred)
                        del chunk
                finally:
                    parts.close()
            return self.json(f'/fs/resumable/{upload_id}/complete', 'POST', {})['entry']
