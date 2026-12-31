import { parentPort, workerData } from "node:worker_threads";
import { openDb } from "../src/db.js";
import { savePiece } from "../src/pieces.js";
import type { SaveOrder } from "./savers.js";

const { path, gate } = workerData as { path: string; gate: Int32Array };
const db = openDb(path);
parentPort!.on("message", ({ piece, request, saver }: SaveOrder & { piece: string }) => {
  parentPort!.postMessage("ready");
  Atomics.wait(gate, 0, 0);
  parentPort!.postMessage(savePiece(db, piece, request, saver));
});
parentPort!.postMessage("open");
