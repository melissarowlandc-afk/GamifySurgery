import "../../../../../tools/economy-audit/source-loader.mjs";
import { registerHooks } from "node:module";
import { workerData } from "node:worker_threads";

const { buffer, epoch } = workerData;
const metrics = new Int32Array(buffer);
Date.now = () => epoch + Atomics.load(metrics, 2);

// Count a full evidence diff at the existing materializer. Recursion and the
// consecutive-state journal diff are outside this count. Never pull a getter.
globalThis.__recoveryReplyRootDiff = () => Atomics.add(metrics, 1, 1);
const target = new URL("../../../../../packages/game-domain/src/game-evidence-json.ts", import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== target) return loaded;
    const entry = /\bexport function evidencePatches\([^)]*\)\s*\{/;
    const source = String(loaded.source);
    if (!entry.test(source)) throw new Error("Recovery probe could not find the evidence patch materializer");
    Atomics.store(metrics, 0, 1);
    return { ...loaded, source: source.replace(entry,
      "$&\n  if (!arguments[2]?.length) globalThis.__recoveryReplyRootDiff();") };
  },
});
