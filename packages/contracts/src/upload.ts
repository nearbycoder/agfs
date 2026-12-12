const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const UPLOAD_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** Shared browser/CLI transfer loop. Re-read and hash every part before trusting a resumable part. */
export async function uploadResumable(input: {
  path: string; contentType: string; size: number; fingerprint: string;
  ifMatch?: string | null; concurrency?: number;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  read: (start: number, end: number) => Promise<ArrayBuffer>;
  progress?: (bytes: number) => void;
}) {
  const json = async (path: string, body: unknown) => {
    const response = await input.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error ?? "Upload failed");
    return value;
  };
  if (input.size === 0) {
    const intent = (await json("/api/v1/fs/upload-intents", { path: input.path, contentType: input.contentType, size: 0, ifMatch: input.ifMatch })) as {
      uploadId: string; headers?: Record<string, string>;
    };
    const token = intent.headers?.["X-AGFS-Upload-Token"] ?? intent.headers?.["x-agfs-upload-token"];
    if (!UPLOAD_ID_RE.test(intent.uploadId) || !token) throw new Error("Invalid upload response");
    const upload = await input.request(`/api/v1/fs/uploads/${intent.uploadId}/blob`, {
      method: "PUT", headers: { "content-type": input.contentType, "x-agfs-upload-token": token, "content-length": "0" }, body: new Uint8Array(0),
    });
    if (!upload.ok) throw new Error((await upload.json().catch(() => ({}))).error ?? "Upload failed");
    const committed = await json(`/api/v1/fs/uploads/${intent.uploadId}/commit`, { etag: upload.headers.get("etag") ?? "uploaded" });
    input.progress?.(0);
    return committed;
  }
  const state = (await json("/api/v1/fs/resumable", {
    path: input.path, contentType: input.contentType, size: input.size, fingerprint: input.fingerprint, ifMatch: input.ifMatch,
  })) as { uploadId: string; partSize: number; status: string; parts: { partNumber: number; digest: string }[] };
  if (state.partSize !== 8 * 1024 * 1024 || !UPLOAD_ID_RE.test(state.uploadId)) throw new Error("Invalid upload response");
  if (state.status !== "completing") {
    const existing = new Map(state.parts.map((p) => [p.partNumber, p.digest]));
    const totalParts = Math.ceil(input.size / state.partSize);
    const workers = Math.min(Math.max(1, Math.min(6, input.concurrency ?? 4)), totalParts);
    let nextPart = 1, uploadedBytes = 0, failed = false, firstError: unknown;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (!failed) {
        const partNumber = nextPart++;
        if (partNumber > totalParts) return;
        try {
          const start = (partNumber - 1) * state.partSize, end = Math.min(input.size, start + state.partSize);
          const bytes = await input.read(start, end);
          if (bytes.byteLength !== end - start) throw new Error("Local file changed during upload");
          const expectedDigest = existing.get(partNumber);
          let needsUpload = expectedDigest === undefined;
          if (!needsUpload) {
            const hashBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
            let digest = "";
            for (let i = 0; i < hashBytes.length; i++) digest += HEX[hashBytes[i]];
            needsUpload = expectedDigest !== digest;
          }
          if (needsUpload) {
            for (let attempt = 0; ; attempt++) {
              try {
                const res = await input.request(`/api/v1/fs/resumable/${state.uploadId}/parts/${partNumber}`, {
                  method: "PUT", headers: { "content-length": String(bytes.byteLength) }, body: bytes,
                });
                if (!res.ok) throw new Error((await res.json()).error ?? "Part upload failed");
                break;
              } catch (error) {
                if (attempt >= 2) throw error;
                await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
              }
            }
          }
          uploadedBytes += end - start;
          input.progress?.(uploadedBytes);
        } catch (error) { if (!failed) { failed = true; firstError = error; } return; }
      }
    }));
    if (failed) throw firstError;
  }
  return json(`/api/v1/fs/resumable/${state.uploadId}/complete`, {});
}
