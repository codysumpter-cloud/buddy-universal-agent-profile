import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { captureMissionCheckpoint, restoreMissionCheckpoint, verifyMissionCheckpoint } from "./doctor.mjs";

const safeRevision = value => Number.isSafeInteger(value) && value >= 0;

/**
 * Optional local persistence. This is not an executor, distributed database,
 * provider budget cap, or retry engine. Use on a trusted local filesystem.
 */
export class FileMissionStore {
  constructor(filename, { maxBytes = 4 * 1024 * 1024 } = {}) {
    if (typeof filename !== "string" || !path.isAbsolute(filename)) throw new Error("checkpoint path must be absolute");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024) throw new Error("invalid checkpoint size limit");
    this.filename = path.normalize(filename);
    this.maxBytes = maxBytes;
    this.lockfile = this.filename + ".lock";
  }

  async read(options = {}) {
    let handle;
    try {
      handle = await fs.open(this.filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > this.maxBytes) throw new Error("invalid checkpoint file or size");
      const bytes = await handle.readFile();
      if (bytes.length > this.maxBytes) throw new Error("checkpoint exceeds size limit");
      const checkpoint = JSON.parse(bytes.toString("utf8"));
      verifyMissionCheckpoint(checkpoint, options);
      return checkpoint;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    } finally {
      await handle?.close();
    }
  }

  /** null means create-only; an integer requires exactly that saved revision. */
  async save(mission, { expectedRevision } = {}) {
    if (expectedRevision !== null && !safeRevision(expectedRevision)) {
      throw new Error("save requires expectedRevision (null for create-only)");
    }
    const directory = path.dirname(this.filename);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    let lock;
    try {
      lock = await fs.open(this.lockfile, "wx", 0o600);
    } catch (error) {
      if (error.code === "EEXIST") throw new Error("checkpoint store is locked; reconcile the writer before retrying", { cause: error });
      throw error;
    }
    const temporary = path.join(directory, "." + path.basename(this.filename) + "." + randomUUID() + ".tmp");
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }) + "\n");
      const current = await this.read({ profileHash: mission.runtime.profileHash, missionHash: mission.manifestHash });
      if (expectedRevision === null ? current !== null : current?.revision !== expectedRevision) {
        throw new Error("checkpoint revision conflict; reload and reconcile before saving");
      }
      const revision = current === null ? 0 : current.revision + 1;
      if (!safeRevision(revision)) throw new Error("checkpoint revision exhausted");
      const bytes = Buffer.from(JSON.stringify(captureMissionCheckpoint(mission, { revision }), null, 2) + "\n");
      if (bytes.length > this.maxBytes) throw new Error("checkpoint exceeds size limit");
      const checkpoint = JSON.parse(bytes.toString("utf8"));
      verifyMissionCheckpoint(checkpoint);
      const file = await fs.open(temporary, "wx", 0o600);
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.rename(temporary, this.filename);
      // Directory sync makes the rename durable on supporting local filesystems.
      // Windows does not support opening directories this way; rename is still atomic.
      if (process.platform !== "win32") {
        const parent = await fs.open(directory, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      }
      return checkpoint;
    } finally {
      // Only remove this invocation's temporary file and owned lock. A lock
      // left by a crashed process is never guessed stale or stolen automatically.
      try {
        await fs.rm(temporary, { force: true });
      } finally {
        try { await lock.close(); } finally { await fs.unlink(this.lockfile); }
      }
    }
  }

  async restore(mission, { minimumRevision = 0 } = {}) {
    const checkpoint = await this.read({
      minimumRevision, profileHash: mission.runtime.profileHash, missionHash: mission.manifestHash,
    });
    if (!checkpoint) throw new Error("mission checkpoint does not exist");
    return restoreMissionCheckpoint(mission, checkpoint, { minimumRevision });
  }
}
