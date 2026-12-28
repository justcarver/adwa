import { createHash } from 'node:crypto';
import { applyLibraryMutation, getExercise, getRoutine, librarySnapshot } from './library.js';
import { applyTrainingMutation, getSchedule, getSession, listSchedules, listSessions } from './training.js';
import { versionState } from './revisions.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ENTITIES = new Set(['exercise', 'routine', 'schedule', 'session']);

export function initSync(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sync_receipts (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    PRIMARY KEY(user_id,client_id,operation_id)
  )`);
}

function canonical(value, fail, depth = 0, count = { value: 0 }) {
  if (depth > 20 || ++count.value > 100000) fail(400, 'Sync data is too deeply nested or contains too many values.');
  if (Array.isArray(value)) return value.map(item => canonical(item, fail, depth + 1, count));
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], fail, depth + 1, count)]));
  return value;
}

function validatedOperation(value, fail) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !UUID.test(value.id) || !UUID.test(value.entityId) ||
      !ENTITIES.has(value.entity) || !['upsert', 'delete'].includes(value.action) ||
      !Number.isSafeInteger(value.baseRevision) || value.baseRevision < 0) fail(400, 'Each sync operation needs valid IDs, entity, action, and base revision.');
  if (value.action === 'upsert' && (!value.value || typeof value.value !== 'object' || Array.isArray(value.value))) fail(400, 'An upsert needs a record object.');
  const data = { entity: value.entity, action: value.action, entityId: value.entityId, baseRevision: value.baseRevision, value: value.action === 'delete' ? null : value.value };
  return { id: value.id, ...data, fingerprint: createHash('sha256').update(JSON.stringify(canonical(data, fail))).digest('hex') };
}

function currentRecord(db, userId, entity, id, fail) {
  const read = { exercise: getExercise, routine: getRoutine, schedule: getSchedule, session: getSession }[entity];
  try { return read(db, userId, id, fail); }
  catch (error) { if (error.status === 404) return null; throw error; }
}

export function syncSnapshot(db, user) {
  db.exec('BEGIN');
  try {
    const snapshot = { user, serverTime: new Date().toISOString(), ...librarySnapshot(db, user.id),
      schedules: listSchedules(db, user.id), sessions: listSessions(db, user.id) };
    db.exec('COMMIT');
    return snapshot;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function applyOperation(db, user, clientId, operation, fail) {
  const identity = { id: operation.id, entity: operation.entity, entityId: operation.entityId };
  db.exec('BEGIN IMMEDIATE');
  try {
    const receipt = db.prepare('SELECT fingerprint,result FROM sync_receipts WHERE user_id=? AND client_id=? AND operation_id=?')
      .get(user.id, clientId, operation.id);
    if (receipt) {
      db.exec('COMMIT');
      if (receipt.fingerprint !== operation.fingerprint) return { ...identity, status: 'invalid', error: 'This operation ID was already used for different data. Export or discard the pending operation before retrying.' };
      return { ...JSON.parse(receipt.result), status: 'duplicate' };
    }
    const record = currentRecord(db, user.id, operation.entity, operation.entityId, fail);
    const version = versionState(db, user.id, operation.entity, operation.entityId);
    const revision = record?.revision ?? version?.revision ?? 0;
    if (operation.baseRevision !== revision) {
      db.exec('ROLLBACK');
      return { ...identity, status: 'conflict', revision, serverRecord: record, error: record ? 'This record changed on another device. Choose which version to keep.' : 'This record was removed on another device. Review the saved local changes before recreating it.' };
    }
    const apply = operation.entity === 'exercise' || operation.entity === 'routine' ? applyLibraryMutation : applyTrainingMutation;
    const changed = apply(db, user, operation.entity, operation.action, operation.entityId, operation.value, fail);
    const result = { ...identity, status: 'applied', revision: versionState(db, user.id, operation.entity, operation.entityId)?.revision ?? changed.revision,
      record: operation.action === 'delete' ? null : changed };
    db.prepare('INSERT INTO sync_receipts(user_id,client_id,operation_id,fingerprint,result,applied_at) VALUES(?,?,?,?,?,?)')
      .run(user.id, clientId, operation.id, operation.fingerprint, JSON.stringify(result), new Date().toISOString());
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    if (Number.isInteger(error.status) && error.status < 500) return { ...identity, status: 'invalid', error: error.message };
    throw error;
  }
}

export async function handleSync({ req, url, db, user, body, send, fail }) {
  if (url.pathname === '/api/sync/bootstrap' && req.method === 'GET') {
    send(200, syncSnapshot(db, user));
    return true;
  }
  if (url.pathname === '/api/sync/push' && req.method === 'POST') {
    const input = await body();
    if (input.ownerId !== user.id) fail(403, 'These pending changes belong to a different account. Sign in as their owner to synchronize them.');
    if (!UUID.test(input.clientId) || !Array.isArray(input.operations) || input.operations.length > 50) fail(400, 'Sync needs a valid client ID and up to 50 operations.');
    const operations = input.operations.map(operation => validatedOperation(operation, fail));
    const results = [];
    let blocked = false;
    for (const operation of operations) {
      if (blocked) { results.push({ id: operation.id, entity: operation.entity, entityId: operation.entityId, status: 'blocked', error: 'Resolve the earlier pending operation first.' }); continue; }
      const result = applyOperation(db, user, input.clientId, operation, fail);
      results.push(result);
      if (['conflict', 'invalid'].includes(result.status)) blocked = true;
    }
    send(200, { results, serverTime: new Date().toISOString() });
    return true;
  }
  return false;
}
