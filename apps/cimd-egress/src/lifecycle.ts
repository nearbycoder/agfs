/** Buffer metadata bodies inside the DO so the Container SDK releases its inflight counter before destroy. */
export class MetadataRequestLifecycle {
  private activeRequests = 0;
  private stopping: Promise<void> | undefined;
  private readonly forward: (request: Request) => Promise<Response>;
  private readonly stop: () => Promise<void>;

  constructor(forward: (request: Request) => Promise<Response>, stop: () => Promise<void>) {
    this.forward = forward;
    this.stop = stop;
  }

  async fetch(request: Request): Promise<Response> {
    if (this.stopping) await this.stopping;
    this.activeRequests++;
    try {
      const upstream = await this.forward(request);
      const body = await upstream.arrayBuffer();
      const noBody = request.method === "HEAD" || upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
      return new Response(noBody ? null : body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
    } finally {
      if (--this.activeRequests === 0) {
        const stopping = Promise.resolve().then(() => this.stop());
        this.stopping = stopping;
        try { await stopping; } finally { if (this.stopping === stopping) this.stopping = undefined; }
      }
    }
  }
}
