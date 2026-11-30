/** Stop scheduling after failure; wait for in-flight work before rejecting. */
export async function mapConcurrent<T, R>(
  items: T[], limit: number, work: (item: T, index: number) => Promise<R>, signal?: AbortSignal,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error("Concurrency must be 1–8");
  const output: R[] = new Array(items.length);
  let next = 0, failed = false, failure: unknown;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      const i = next++;
      if (i >= items.length) return;
      try { signal?.throwIfAborted(); output[i] = await work(items[i], i); }
      catch (error) { if (!failed) failure = error; failed = true; }
    }
  }));
  if (failed) throw failure;
  return output;
}

/** Ordered lazy mapping with at most `limit` inputs/results retained. */
export async function* mapConcurrentIterable<T, R>(
  items: Iterable<T> | AsyncIterable<T>, limit: number, work: (item: T, index: number) => Promise<R>, signal?: AbortSignal,
): AsyncGenerator<R> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error("Concurrency must be 1–8");
  const asyncIter = (items as AsyncIterable<T>)[Symbol.asyncIterator];
  const iterator = asyncIter ? asyncIter.call(items) : (items as Iterable<T>)[Symbol.iterator]();
  type Task = { promise: Promise<void>; result?: { value: R } | { error: unknown } };
  const pending: Task[] = [];
  let index = 0, exhausted = false, stopped = false, failed = false, propagated = false, failure: unknown;
  let pulling: Promise<void> | undefined;
  const fail = (error: unknown) => { if (!failed) failure = error; failed = true; };
  const pull = () => {
    if (pulling || exhausted || stopped || failed || pending.length >= limit) return;
    pulling = Promise.resolve().then(() => { signal?.throwIfAborted(); return iterator.next(); }).then((next) => {
      if (next.done) { exhausted = true; return; }
      if (stopped || failed) return;
      const position = index++, task: Task = { promise: Promise.resolve() };
      task.promise = Promise.resolve().then(() => { signal?.throwIfAborted(); return work(next.value, position); })
        .then((value) => { task.result = { value }; }, (error) => { fail(error); task.result = { error }; });
      pending.push(task);
    }, fail).catch(fail).finally(() => { pulling = undefined; });
  };
  try {
    for (;;) {
      signal?.throwIfAborted();
      if (failed) throw failure;
      const head = pending[0];
      if (head?.result) {
        pending.shift();
        if ("error" in head.result) throw head.result.error;
        yield head.result.value;
        continue;
      }
      pull();
      if (head) await Promise.race(pulling ? [head.promise, pulling] : [head.promise]);
      else if (pulling) await pulling;
      else return;
    }
  } catch (error) {
    fail(error); propagated = true; throw failure;
  } finally {
    stopped = true;
    await Promise.all(pending.map((t) => t.promise));
    let closeFailure: unknown, closeFailed = false, closing: Promise<unknown> = Promise.resolve();
    try {
      if (!exhausted) closing = Promise.resolve(iterator.return?.()).catch((e) => { closeFailed = true; closeFailure = e; });
    } catch (e) { closeFailed = true; closeFailure = e; }
    await Promise.all([pulling, closing]);
    if (failed && !propagated) throw failure;
    if (!failed && closeFailed) throw closeFailure;
  }
}
