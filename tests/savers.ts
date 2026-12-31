import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { Saver, SaveRequest, SaveResult } from "../src/pieces.js";

export interface SaveOrder {
  request: SaveRequest;
  saver: Saver;
}

/** Threads that each have their own connection to one database, and save at the same moment. */
export async function startSavers(path: string, count: number) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const threads = Array.from({ length: count }, () => new Worker(new URL("./saver-thread.ts", import.meta.url), { workerData: { path, gate }, execArgv: ["--import", "tsx"] }));
  const next = async (thread: Worker) => (await once(thread, "message"))[0] as unknown; // rejects if the thread fails
  await Promise.all(threads.map(next)); // each says when its connection is open
  return {
    async saveAtOnce(piece: string, orders: SaveOrder[]): Promise<SaveResult[]> {
      Atomics.store(gate, 0, 0);
      const ready = threads.map(next);
      orders.forEach((order, i) => threads[i].postMessage({ piece, ...order }));
      await Promise.all(ready);
      const results = threads.map(next);
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      return (await Promise.all(results)) as SaveResult[];
    },
    close: () => Promise.all(threads.map((t) => t.terminate())),
  };
}
