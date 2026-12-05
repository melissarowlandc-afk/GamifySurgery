import { gameEvidenceSnapshotPatches, type GameEvidenceCheckpoint, type GameEvidenceDelta, type GameState } from "@gamify-surgery/game-domain";
import { applyOperationalStatePatch, type OperationalStatePatch } from "./operationalStatePatch";
import { freezeOperationalValue as freeze } from "./operationalFreeze";

type Snapshot = GameEvidenceCheckpoint["snapshot"];
type Archive = GameEvidenceCheckpoint["evidence"];
type RecordRow = Archive["records"][number];
type Log = { parent: Log | null; added: readonly RecordRow[]; length: number; flat?: readonly RecordRow[] };

function materialize(log: Log): readonly RecordRow[] {
  if (log.flat) return log.flat;
  const chunks: (readonly RecordRow[])[] = [];
  let cursor: Log | null = log;
  while (cursor && !cursor.flat) {
    chunks.push(cursor.added);
    cursor = cursor.parent;
  }
  const rows: RecordRow[] = [...(cursor?.flat ?? [])];
  for (let i = chunks.length - 1; i >= 0; i--) for (const row of chunks[i]!) rows.push(row);
  log.flat = Object.freeze(rows);
  return log.flat;
}

/** Each published prefix shares the visible state and owns only its new evidence
 * records. Reading the checkpoint token or its head keeps both arrays lazy. */
export class OperationalEvidenceMirror {
  private constructor(readonly checkpoint: GameEvidenceCheckpoint, private readonly log: Log) {}

  static create(checkpoint: GameEvidenceCheckpoint, owned = false): OperationalEvidenceMirror {
    const copy = freeze(owned ? checkpoint : structuredClone(checkpoint)), records = copy.evidence.records;
    return new OperationalEvidenceMirror(copy, { parent: null, added: records, length: records.length, flat: records });
  }

  advanceFromState(state: GameState, delta: GameEvidenceDelta): OperationalEvidenceMirror {
    const { version, campaignId, gameSchemaVersion } = this.checkpoint.snapshot;
    if (state.campaignId !== campaignId || state.schemaVersion !== gameSchemaVersion) throw Error("Recovery mirror state mismatch");
    const log = this.append(delta), evidence = this.archive(log);
    let publishedState: GameState | undefined = state;
    let patches: Snapshot["patches"] | undefined;
    const snapshot = Object.freeze({ version, campaignId, gameSchemaVersion,
      get patches() {
        if (publishedState) {
          patches = gameEvidenceSnapshotPatches(publishedState, evidence);
          publishedState = undefined;
        }
        return patches!;
      },
      head: delta.head });
    return new OperationalEvidenceMirror(Object.freeze({ snapshot, evidence }), log);
  }

  /** Consume an explicitly inspected processor snapshot diff. */
  advance(patch: OperationalStatePatch | undefined, delta: GameEvidenceDelta): OperationalEvidenceMirror {
    const log = this.append(delta), previous = this.checkpoint.snapshot;
    const snapshot = applyOperationalStatePatch(previous, patch, true);
    if (!Array.isArray(snapshot.patches) || snapshot.campaignId !== previous.campaignId || snapshot.gameSchemaVersion !== previous.gameSchemaVersion ||
        snapshot.version !== previous.version || snapshot.head.sequence !== delta.head.sequence || snapshot.head.transitionId !== delta.head.transitionId)
      throw Error("Recovery mirror snapshot mismatch");
    return new OperationalEvidenceMirror(Object.freeze({ snapshot, evidence: this.archive(log) }), log);
  }

  private append(delta: GameEvidenceDelta): Log {
    if (delta.fromSequence !== this.checkpoint.snapshot.head.sequence || delta.fromRecord !== this.log.length)
      throw Error("Recovery mirror prefix mismatch");
    const records = freeze(delta.records);
    return { parent: this.log, added: records, length: this.log.length + records.length };
  }

  private archive(log: Log): Archive {
    const { version, campaignId, baseline } = this.checkpoint.evidence;
    return Object.freeze({ version, campaignId, baseline, get records() { return materialize(log); } });
  }
}
