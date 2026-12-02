import { createHash, randomUUID } from "node:crypto";
import { promises as fs, constants } from "node:fs";
import path from "node:path";

const LEDGER_SCHEMA = "buap-a2a-replay-ledger-v1";
const RECORD_SCHEMA = "buap-a2a-replay-record-v1";
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const now = () => new Date().toISOString();
const digest = value => createHash("sha256").update(value).digest("hex");

function validateIdentity({ principalId, requestId, fingerprint, executionId }) {
  if (typeof principalId !== "string" || !principalId.trim() || principalId.length > 2048) throw new Error("Invalid replay principal");
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 2048) throw new Error("Invalid replay request id");
  if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Invalid replay fingerprint");
  if (typeof executionId !== "string" || !executionId.trim() || executionId.length > 2048) {
    throw new Error("Invalid replay execution id");
  }
}

function keyFor(principalId, requestId) {
  return digest(`${principalId}\0${requestId}`);
}

function jsonValue(value, label, maxBytes) {
  let encoded;
  try { encoded = JSON.stringify(value); } catch { throw new Error(`${label} must be JSON serializable`); }
  if (encoded === undefined) throw new Error(`${label} must be JSON serializable`);
  if (Buffer.byteLength(encoded) > maxBytes) throw new Error(`${label} exceeds the configured size limit`);
  return JSON.parse(encoded);
}

function validateRecord(key, record) {
  if (!record || typeof record !== "object" || record.schema !== RECORD_SCHEMA ||
    typeof record.principal_id !== "string" || !record.principal_id.trim() ||
    typeof record.request_id !== "string" || !record.request_id.trim() ||
    key !== keyFor(record.principal_id, record.request_id) ||
    !/^[a-f0-9]{64}$/.test(record.fingerprint ?? "") ||
    typeof record.execution_id !== "string" || !record.execution_id ||
    !["executing", "settled"].includes(record.state) ||
    typeof record.created_at !== "string" || Number.isNaN(Date.parse(record.created_at)) ||
    typeof record.updated_at !== "string" || Number.isNaN(Date.parse(record.updated_at))) {
    throw new Error("Invalid A2A replay ledger record");
  }
  if (record.state === "settled") outcomeValue(record.outcome, 16777216);
  if (record.state === "executing" && record.outcome !== null) throw new Error("Executing A2A replay record has an outcome");
  if (record.recovery !== null) recoveryValue(record.recovery, 16777216);
}

function validateLedger(ledger, maxRecords) {
  if (!ledger || typeof ledger !== "object" || ledger.schema !== LEDGER_SCHEMA ||
    !ledger.records || typeof ledger.records !== "object" || Array.isArray(ledger.records)) {
    throw new Error("Invalid A2A replay ledger");
  }
  const entries = Object.entries(ledger.records);
  if (entries.length > maxRecords) throw new Error("A2A replay ledger exceeds its record limit");
  for (const [key, record] of entries) validateRecord(key, record);
  return ledger;
}

function outcomeValue(outcome, maxBytes) {
  const value = jsonValue(outcome, "A2A outcome", maxBytes);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    !["completed", "failed", "canceled", "rejected"].includes(value.status)) {
    throw new Error("Invalid A2A terminal outcome");
  }
  return value;
}

function recoveryValue(recovery, maxBytes) {
  if (recovery === null || recovery === undefined) return null;
  const value = jsonValue(recovery, "A2A recovery checkpoint", maxBytes);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    !value.manifest || !value.mission || !value.runtime) throw new Error("Invalid A2A recovery checkpoint");
  return value;
}

function claimResult(record, fingerprint) {
  if (record.fingerprint !== fingerprint) return { kind: "conflict" };
  if (record.state === "settled") return { kind: "replay", record: clone(record) };
  return { kind: "in_progress", record: clone(record) };
}

function makeRecord({ principalId, requestId, fingerprint, executionId }) {
  return {
    schema: RECORD_SCHEMA,
    principal_id: principalId,
    request_id: requestId,
    fingerprint,
    execution_id: executionId,
    state: "executing",
    outcome: null,
    recovery: null,
    created_at: now(),
    updated_at: now(),
  };
}

/** Process-local implementation. Replays survive only while this object remains alive. */
export class MemoryA2AReplayStore {
  constructor({ maxRecords = 10000, maxRecordBytes = 1048576 } = {}) {
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 100000) throw new Error("Invalid replay record limit");
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1024 || maxRecordBytes > 16777216) throw new Error("Invalid replay record byte limit");
    this.maxRecords = maxRecords;
    this.maxRecordBytes = maxRecordBytes;
    this.durable = false;
    this.records = new Map();
  }

  async claim(input) {
    validateIdentity(input);
    const key = keyFor(input.principalId, input.requestId);
    const previous = this.records.get(key);
    if (previous) return claimResult(previous, input.fingerprint);
    if (this.records.size >= this.maxRecords) return { kind: "full" };
    const record = makeRecord(input);
    this.records.set(key, record);
    return { kind: "created", record: clone(record) };
  }

  async checkpoint(input) {
    validateIdentity(input);
    const key = keyFor(input.principalId, input.requestId);
    const record = this.records.get(key);
    if (!record || record.fingerprint !== input.fingerprint || record.execution_id !== input.executionId || record.state !== "executing") {
      throw new Error("A2A replay checkpoint identity or state conflict");
    }
    record.recovery = recoveryValue(input.recovery, this.maxRecordBytes);
    record.updated_at = now();
    return clone(record);
  }

  async settle(input) {
    validateIdentity(input);
    const key = keyFor(input.principalId, input.requestId);
    const record = this.records.get(key);
    if (!record || record.fingerprint !== input.fingerprint || record.execution_id !== input.executionId || record.state !== "executing") {
      throw new Error("A2A replay settlement identity or state conflict");
    }
    record.outcome = outcomeValue(input.outcome, this.maxRecordBytes);
    if (input.recovery !== undefined) record.recovery = recoveryValue(input.recovery, this.maxRecordBytes);
    record.state = "settled";
    record.updated_at = now();
    return clone(record);
  }

  async updateRecovery(input) {
    validateIdentity(input);
    const key = keyFor(input.principalId, input.requestId);
    const record = this.records.get(key);
    if (!record || record.fingerprint !== input.fingerprint || record.execution_id !== input.executionId) {
      throw new Error("A2A replay recovery identity conflict");
    }
    record.recovery = recoveryValue(input.recovery, this.maxRecordBytes);
    record.updated_at = now();
    return clone(record);
  }

  async inspect({ principalId, requestId }) {
    if (typeof principalId !== "string" || typeof requestId !== "string") throw new Error("Invalid replay lookup");
    const record = this.records.get(keyFor(principalId, requestId));
    return record ? clone(record) : null;
  }

  async list({ state } = {}) {
    if (state !== undefined && !["executing", "settled"].includes(state)) throw new Error("Invalid replay state filter");
    return [...this.records.values()].filter(record => state === undefined || record.state === state).map(clone);
  }
}

/**
 * Atomic local replay ledger. A crash leaves an executing record in place; it is never
 * stolen or retried automatically. Use only on a trusted local filesystem.
 */
export class FileA2AReplayStore {
  constructor(filename, { maxBytes = 16 * 1024 * 1024, maxRecords = 10000, maxRecordBytes = 1048576, lockWaitMs = 500 } = {}) {
    if (typeof filename !== "string" || !path.isAbsolute(filename)) throw new Error("replay ledger path must be absolute");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 67108864) throw new Error("Invalid replay ledger byte limit");
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 100000) throw new Error("Invalid replay record limit");
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1024 || maxRecordBytes > maxBytes) throw new Error("Invalid replay record byte limit");
    if (!Number.isSafeInteger(lockWaitMs) || lockWaitMs < 0 || lockWaitMs > 5000) throw new Error("Invalid replay lock wait limit");
    this.lockWaitMs = lockWaitMs;
    this.filename = path.normalize(filename);
    this.lockfile = `${this.filename}.lock`;
    this.maxBytes = maxBytes;
    this.maxRecords = maxRecords;
    this.maxRecordBytes = maxRecordBytes;
    this.durable = true;
  }

  async #readLedger() {
    let handle;
    try {
      handle = await fs.open(this.filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > this.maxBytes) throw new Error("Invalid A2A replay ledger file or size");
      const bytes = await handle.readFile();
      if (bytes.length > this.maxBytes) throw new Error("A2A replay ledger exceeds its size limit");
      return validateLedger(JSON.parse(bytes.toString("utf8")), this.maxRecords);
    } catch (error) {
      if (error.code === "ENOENT") return { schema: LEDGER_SCHEMA, records: {} };
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async #writeLedger(ledger) {
    validateLedger(ledger, this.maxRecords);
    const directory = path.dirname(this.filename);
    const temporary = path.join(directory, `.${path.basename(this.filename)}.${randomUUID()}.tmp`);
    const bytes = Buffer.from(`${JSON.stringify(ledger, null, 2)}\n`);
    if (bytes.length > this.maxBytes) throw new Error("A2A replay ledger exceeds its size limit");
    try {
      const file = await fs.open(temporary, "wx", 0o600);
      try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
      await fs.rename(temporary, this.filename);
      if (process.platform !== "win32") {
        const parent = await fs.open(directory, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  async #mutate(operation) {
    const directory = path.dirname(this.filename);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    let lock;
    const deadline = Date.now() + this.lockWaitMs;
    while (!lock) {
      try {
        lock = await fs.open(this.lockfile, "wx", 0o600);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (Date.now() >= deadline) throw new Error("A2A replay store is locked; reconcile the writer before retrying", { cause: error });
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    try {
      await lock.writeFile(`${JSON.stringify({ pid: process.pid, created_at: now() })}\n`);
      const ledger = await this.#readLedger();
      const result = operation(ledger);
      await this.#writeLedger(ledger);
      return clone(result);
    } finally {
      try { await lock.close(); } finally { await fs.unlink(this.lockfile); }
    }
  }

  async claim(input) {
    validateIdentity(input);
    return this.#mutate(ledger => {
      const key = keyFor(input.principalId, input.requestId);
      const previous = ledger.records[key];
      if (previous) return claimResult(previous, input.fingerprint);
      if (Object.keys(ledger.records).length >= this.maxRecords) return { kind: "full" };
      const record = makeRecord(input);
      ledger.records[key] = record;
      return { kind: "created", record };
    });
  }

  async checkpoint(input) {
    validateIdentity(input);
    return this.#mutate(ledger => {
      const record = ledger.records[keyFor(input.principalId, input.requestId)];
      if (!record || record.fingerprint !== input.fingerprint || record.execution_id !== input.executionId || record.state !== "executing") {
        throw new Error("A2A replay checkpoint identity or state conflict");
      }
      record.recovery = recoveryValue(input.recovery, this.maxRecordBytes);
      record.updated_at = now();
      return record;
    });
  }

  async settle(input) {
    validateIdentity(input);
    return this.#mutate(ledger => {
      const record = ledger.records[keyFor(input.principalId, input.requestId)];
      if (!record || record.fingerprint !== input.fingerprint || record.execution_id !== input.executionId || record.state !== "executing") {
        throw new Error("A2A replay settlement identity or state conflict");
      }
      record.outcome = outcomeValue(input.outcome, this.maxRecordBytes);
      if (input.recovery !== undefined) record.recovery = recoveryValue(input.recovery, this.maxRecordBytes);
      record.state = "settled";
      record.updated_at = now();
      return record;
    });
  }

  async updateRecovery(input) {
    validateIdentity(input);
    return this.#mutate(ledger => {
      const record = ledger.records[keyFor(input.principalId, input.requestId)];
      if (!record || record.fingerprint !== input.fingerprint || record.execution_id !== input.executionId) {
        throw new Error("A2A replay recovery identity conflict");
      }
      record.recovery = recoveryValue(input.recovery, this.maxRecordBytes);
      record.updated_at = now();
      return record;
    });
  }

  async inspect({ principalId, requestId }) {
    if (typeof principalId !== "string" || typeof requestId !== "string") throw new Error("Invalid replay lookup");
    const ledger = await this.#readLedger();
    const record = ledger.records[keyFor(principalId, requestId)];
    return record ? clone(record) : null;
  }

  async list({ state } = {}) {
    if (state !== undefined && !["executing", "settled"].includes(state)) throw new Error("Invalid replay state filter");
    const ledger = await this.#readLedger();
    return Object.values(ledger.records).filter(record => state === undefined || record.state === state).map(clone);
  }
}
