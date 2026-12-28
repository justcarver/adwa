import { randomUUID } from 'node:crypto';
import { getExercise, getRoutine } from './library.js';
import { historicalRecord, initRevisions, markRevision, revisionFor } from './revisions.js';
import { computeRecords, computeSummary } from '../web/record-metrics.js';

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export function initTraining(db) {
  initRevisions(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      scheduled_date TEXT NOT NULL,
      scheduled_time TEXT,
      notes TEXT NOT NULL DEFAULT '',
      routine_id TEXT,
      routine_snapshot TEXT,
      status TEXT NOT NULL DEFAULT 'planned',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS schedules_owner_date ON schedules(user_id,scheduled_date);
    CREATE TABLE IF NOT EXISTS workout_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      performed_at TEXT NOT NULL,
      local_date TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      schedule_id TEXT,
      items TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workout_sessions_owner_date ON workout_sessions(user_id,local_date);
  `);
}

function object(value, label, fail) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `${label} must be a JSON object.`);
  return value;
}

function text(value, label, max, fail, required = false) {
  if (value === undefined) value = '';
  if (typeof value !== 'string') fail(400, `${label} must be text.`);
  value = value.trim();
  if ((required && !value) || value.length > max) fail(400, `${label} must contain ${required ? '1' : '0'}–${max} characters.`);
  return value;
}

function identifier(value, label, fail, optional = false) {
  if (optional && (value === null || value === undefined || value === '')) return null;
  if (typeof value !== 'string' || !UUID.test(value)) fail(400, `${label} must be a valid UUID.`);
  return value;
}

function localDate(value, label, fail) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, `${label} must be a YYYY-MM-DD date.`);
  const [year, month, day] = value.split('-').map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) fail(400, `${label} must be a real calendar date.`);
  return value;
}

function localTime(value, fail) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) fail(400, 'Scheduled time must be HH:MM, or left empty.');
  return value;
}

function timestamp(value, fail) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) {
    fail(400, 'Performed time must be an ISO timestamp with an explicit timezone.');
  }
  localDate(value.slice(0, 10), 'Performed date', fail);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) fail(400, 'Performed time must be a valid timestamp.');
  const normalized = new Date(parsed).toISOString();
  if (!/^\d{4}-/.test(normalized) || normalized.startsWith('0000-')) fail(400, 'Performed time must fall within calendar years 0001–9999.');
  return normalized;
}

function measurement(value, label, max, fail, { integer = true, min = 1 } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    fail(400, `${label} must be ${integer ? 'a whole number' : 'a number'} between ${min} and ${max}, or left empty.`);
  }
  return value;
}

function scheduleRecord(db, row) {
  return {
    id: row.id, title: row.title, scheduledDate: row.scheduled_date, scheduledTime: row.scheduled_time,
    notes: row.notes, routineId: row.routine_id, routineSnapshot: row.routine_snapshot ? JSON.parse(row.routine_snapshot) : null,
    status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
    revision: revisionFor(db, row.user_id, 'schedule', row.id),
  };
}

function sessionRecord(db, row) {
  return {
    id: row.id, title: row.title, performedAt: row.performed_at, localDate: row.local_date,
    notes: row.notes, scheduleId: row.schedule_id, items: JSON.parse(row.items),
    createdAt: row.created_at, updatedAt: row.updated_at,
    revision: revisionFor(db, row.user_id, 'session', row.id),
  };
}

export function getSchedule(db, userId, id, fail) {
  const row = db.prepare('SELECT * FROM schedules WHERE id=? AND user_id=?').get(id, userId);
  if (!row) fail(404, 'Scheduled workout not found.');
  return scheduleRecord(db, row);
}

export function getSession(db, userId, id, fail) {
  const row = db.prepare('SELECT * FROM workout_sessions WHERE id=? AND user_id=?').get(id, userId);
  if (!row) fail(404, 'Completed session not found.');
  return sessionRecord(db, row);
}

export function listSchedules(db, userId) {
  return db.prepare('SELECT * FROM schedules WHERE user_id=? ORDER BY scheduled_date,COALESCE(scheduled_time,\'\'),id').all(userId).map(row => scheduleRecord(db, row));
}

export function listSessions(db, userId) {
  return db.prepare('SELECT * FROM workout_sessions WHERE user_id=? ORDER BY performed_at DESC,id').all(userId).map(row => sessionRecord(db, row));
}

function snapshotMeaning(entity, record) {
  // Compare only definition fields. Optimistic revisions are provisional and
  // routine item IDs are regenerated by the server; neither identifies content.
  let valid = true;
  const string = (value, fallback = '') => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string') valid = false;
    return typeof value === 'string' ? value : '';
  };
  const labels = value => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 20) { valid = false; return []; }
    return value.map(item => string(item));
  };
  const metric = (value, fallback = null) => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value)) { valid = false; return null; }
    return value;
  };
  const meaning = { name: string(record.name), tags: labels(record.tags), sourceUrl: string(record.sourceUrl) };
  if (entity === 'exercise') {
    Object.assign(meaning, { instructions: string(record.instructions), equipment: labels(record.equipment),
      imageUrl: string(record.imageUrl), demoUrl: string(record.demoUrl), activityType: string(record.activityType, 'strength') });
  } else {
    meaning.description = string(record.description);
    if (!Array.isArray(record.items) || record.items.length > 100) return null;
    meaning.items = record.items.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) { valid = false; return null; }
      return { exerciseId: string(item.exerciseId), sets: metric(item.sets, 3), reps: metric(item.reps),
        weightKg: metric(item.weightKg), durationSeconds: metric(item.durationSeconds),
        distanceMeters: metric(item.distanceMeters), steps: metric(item.steps), notes: string(item.notes) };
    });
  }
  return valid ? JSON.stringify(meaning) : null;
}

function anchoredSnapshot(db, user, entity, id, candidate, fail) {
  // Submitted definitions are never trusted. A well-formed identity/revision
  // pair can only select a definition previously exposed to this same owner.
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  if (typeof candidate.id !== 'string' || !UUID.test(candidate.id) ||
      !Number.isSafeInteger(candidate.revision) || candidate.revision < 1) {
    if (candidate._pending === true) fail(409, 'The pending exercise or routine has no valid cached version. Review the pending workout before syncing.');
    return null;
  }
  if (candidate.id !== id) fail(409, 'The cached definition does not match this movement or routine. Review the pending workout before syncing.');
  const snapshot = historicalRecord(db, user.id, entity, id, candidate.revision);
  if (candidate._pending === true) {
    const meaning = snapshotMeaning(entity, candidate);
    if (meaning !== null) {
      if (snapshot && snapshotMeaning(entity, snapshot) === meaning) return snapshot;
      // Keeping a local edit after a conflict can rebase it onto a later server
      // revision. Select only a matching definition already known to this owner.
      for (const row of db.prepare('SELECT record FROM sync_history WHERE user_id=? AND entity=? AND entity_id=? ORDER BY revision DESC')
        .iterate(user.id, entity, id)) {
        const historical = JSON.parse(row.record);
        if (snapshotMeaning(entity, historical) === meaning) return historical;
      }
    }
    fail(409, 'The pending exercise or routine definition has not been synchronized or was replaced during conflict resolution. Review the pending workout before syncing; its definition has not been changed.');
  }
  if (!snapshot) fail(409, 'The cached exercise or routine version is unavailable. Review the pending workout before syncing; it has not been replaced with the current definition.');
  return snapshot;
}

function routineSnapshotFor(db, user, routineId, candidate, fail) {
  const snapshot = anchoredSnapshot(db, user, 'routine', routineId, candidate, fail);
  if (!snapshot) return getRoutine(db, user.id, routineId, fail);
  if (Array.isArray(candidate.items) && candidate.items.length > 100) fail(400, 'A cached routine may contain no more than 100 exercises.');
  const cachedItems = Array.isArray(candidate.items) ? candidate.items : [];
  return {
    ...snapshot,
    items: snapshot.items.map((item, index) => {
      const cached = cachedItems.find(value => value?.id === item.id) ??
        (candidate._pending === true && cachedItems[index]?.exerciseId === item.exerciseId ? cachedItems[index] : null) ??
        cachedItems.find(value => value?.exerciseId === item.exerciseId);
      const exercise = anchoredSnapshot(db, user, 'exercise', item.exerciseId, cached?.exercise, fail);
      // Order and prescriptions always come from the trusted parent blueprint.
      // Child identities can select a newer/older owned version that the user
      // actually saw while the unchanged parent routine retained its revision.
      return { ...item, exercise: exercise || item.exercise };
    }),
  };
}

function scheduleFields(db, user, value, existing, fail) {
  const routineId = identifier(value.routineId === undefined ? existing?.routineId : value.routineId, 'Routine ID', fail, true);
  let snapshot = existing?.routineSnapshot ?? null;
  if (!existing || routineId !== existing.routineId) snapshot = routineId ? routineSnapshotFor(db, user, routineId, value.routineSnapshot, fail) : null;
  const status = value.status === undefined ? existing?.status ?? 'planned' : value.status;
  if (!['planned', 'completed', 'skipped'].includes(status)) fail(400, 'Schedule status must be planned, completed, or skipped.');
  return {
    title: text(value.title === undefined ? existing?.title ?? snapshot?.name : value.title, 'Workout title', 120, fail, true),
    scheduledDate: localDate(value.scheduledDate === undefined ? existing?.scheduledDate : value.scheduledDate, 'Scheduled date', fail),
    scheduledTime: localTime(value.scheduledTime === undefined ? existing?.scheduledTime : value.scheduledTime, fail),
    notes: text(value.notes === undefined ? existing?.notes : value.notes, 'Schedule notes', 10000, fail),
    routineId, routineSnapshot: snapshot, status,
  };
}

function snapshotFor(db, user, exerciseId, existingItem, schedule, candidate, fail) {
  if (existingItem?.exerciseId === exerciseId) return existingItem.exerciseSnapshot;
  const planned = schedule?.routineSnapshot?.items?.find(item => item.exerciseId === exerciseId);
  if (planned?.exercise) return planned.exercise;
  const historical = anchoredSnapshot(db, user, 'exercise', exerciseId, candidate, fail);
  if (historical) return historical;
  return getExercise(db, user.id, exerciseId, fail);
}

function sessionFields(db, user, value, existing, fail) {
  const scheduleId = identifier(value.scheduleId === undefined ? existing?.scheduleId : value.scheduleId, 'Schedule ID', fail, true);
  let schedule = null;
  if (scheduleId) {
    const row = db.prepare('SELECT * FROM schedules WHERE id=? AND user_id=?').get(scheduleId, user.id);
    if (row) schedule = scheduleRecord(db, row);
    else if (!existing || scheduleId !== existing.scheduleId) fail(404, 'Scheduled workout not found.');
  }
  const items = value.items === undefined ? existing?.items : value.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) fail(400, 'A completed session must contain 1–100 exercises.');
  let totalSets = 0;
  let completedPerformance = false;
  const itemIds = new Set();
  const setIds = new Set();
  const result = {
    title: text(value.title === undefined ? existing?.title : value.title, 'Session title', 120, fail, true),
    performedAt: timestamp(value.performedAt === undefined ? existing?.performedAt : value.performedAt, fail),
    localDate: localDate(value.localDate === undefined ? existing?.localDate : value.localDate, 'Workout date', fail),
    notes: text(value.notes === undefined ? existing?.notes : value.notes, 'Session notes', 10000, fail),
    scheduleId,
    items: items.map(item => {
      object(item, 'Session exercise', fail);
      const id = identifier(item.id ?? randomUUID(), 'Session exercise ID', fail);
      if (itemIds.has(id)) fail(400, 'Session exercise IDs must be unique.');
      itemIds.add(id);
      const exerciseId = identifier(item.exerciseId, 'Exercise ID', fail);
      const old = existing?.items.find(previous => previous.id === id && previous.exerciseId === exerciseId) ?? existing?.items.find(previous => previous.exerciseId === exerciseId);
      const snapshot = snapshotFor(db, user, exerciseId, old, schedule, item.exerciseSnapshot, fail);
      if (!Array.isArray(item.sets) || item.sets.length < 1 || item.sets.length > 100) fail(400, 'Each session exercise must contain 1–100 actual sets.');
      totalSets += item.sets.length;
      if (totalSets > 1000) fail(400, 'A completed session may contain no more than 1,000 sets.');
      const sets = item.sets.map(set => {
        object(set, 'Actual set', fail);
        const setId = identifier(set.id ?? randomUUID(), 'Set ID', fail);
        if (setIds.has(setId)) fail(400, 'Set IDs must be unique within a session.');
        setIds.add(setId);
        const completed = set.completed === undefined ? true : set.completed;
        if (typeof completed !== 'boolean') fail(400, 'Set completion must be true or false.');
        const actual = {
          id: setId,
          reps: measurement(set.reps, 'Actual reps', 10000, fail),
          weightKg: measurement(set.weightKg, 'Actual weight in kg', 2000, fail, { integer: false, min: 0 }),
          durationSeconds: measurement(set.durationSeconds, 'Actual duration in seconds', 604800, fail),
          distanceMeters: measurement(set.distanceMeters, 'Actual distance in meters', 10000000, fail),
          steps: measurement(set.steps, 'Actual steps', 1000000, fail),
          completed,
        };
        if (completed && ['reps', 'weightKg', 'durationSeconds', 'distanceMeters', 'steps'].some(key => actual[key] > 0)) completedPerformance = true;
        return actual;
      });
      return { id, exerciseId, exerciseName: snapshot.name, exerciseSnapshot: snapshot, sets };
    }),
  };
  if (!completedPerformance) fail(400, 'Record at least one completed set with actual reps, weight, duration, distance, or steps. Planned targets do not count as actual performance.');
  return result;
}

/** Synchronous mutation; the HTTP or sync caller owns the transaction. */
export function applyTrainingMutation(db, user, entity, action, id, value, fail) {
  if (!['schedule', 'session'].includes(entity) || !['upsert', 'delete'].includes(action)) fail(400, 'Unsupported training operation.');
  identifier(id, 'Training record ID', fail);
  const table = entity === 'schedule' ? 'schedules' : 'workout_sessions';
  const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
  if (row && row.user_id !== user.id) fail(404, 'Training record not found.');
  if (action === 'delete') {
    if (!row) fail(404, 'Training record not found.');
    db.prepare(`DELETE FROM ${table} WHERE id=? AND user_id=?`).run(id, user.id);
    markRevision(db, user.id, entity, id, { deleted: true });
    return { ok: true };
  }
  object(value, 'Training record', fail);
  const existing = row ? (entity === 'schedule' ? scheduleRecord(db, row) : sessionRecord(db, row)) : null;
  const now = new Date().toISOString();
  if (entity === 'schedule') {
    const fields = scheduleFields(db, user, value, existing, fail);
    db.prepare(`INSERT INTO schedules(id,user_id,title,scheduled_date,scheduled_time,notes,routine_id,routine_snapshot,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      title=excluded.title,scheduled_date=excluded.scheduled_date,scheduled_time=excluded.scheduled_time,notes=excluded.notes,
      routine_id=excluded.routine_id,routine_snapshot=excluded.routine_snapshot,status=excluded.status,updated_at=excluded.updated_at`)
      .run(id, user.id, fields.title, fields.scheduledDate, fields.scheduledTime, fields.notes, fields.routineId,
        fields.routineSnapshot ? JSON.stringify(fields.routineSnapshot) : null, fields.status, existing?.createdAt ?? now, now);
  } else {
    const fields = sessionFields(db, user, value, existing, fail);
    db.prepare(`INSERT INTO workout_sessions(id,user_id,title,performed_at,local_date,notes,schedule_id,items,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,performed_at=excluded.performed_at,
      local_date=excluded.local_date,notes=excluded.notes,schedule_id=excluded.schedule_id,items=excluded.items,updated_at=excluded.updated_at`)
      .run(id, user.id, fields.title, fields.performedAt, fields.localDate, fields.notes, fields.scheduleId, JSON.stringify(fields.items), existing?.createdAt ?? now, now);
  }
  markRevision(db, user.id, entity, id, { created: !existing });
  return entity === 'schedule' ? getSchedule(db, user.id, id, fail) : getSession(db, user.id, id, fail);
}

function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = action(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

function dateFilters(url, fail) {
  const from = url.searchParams.get('from') || undefined;
  const to = url.searchParams.get('to') || undefined;
  if (from) localDate(from, 'Start date', fail);
  if (to) localDate(to, 'End date', fail);
  if (from && to && from > to) fail(400, 'Start date must be on or before end date.');
  return { from, to };
}

export async function handleTraining({ req, url, db, user, body, send, fail }) {
  if (url.pathname === '/api/records' && req.method === 'GET') {
    const filters = dateFilters(url, fail);
    const sessions = listSessions(db, user.id);
    send(200, { records: computeRecords(sessions), summary: computeSummary(sessions, filters) });
    return true;
  }
  const match = url.pathname.match(/^\/api\/(schedules|sessions)(?:\/([^/]+))?$/);
  if (!match) return false;
  const collection = match[1];
  const entity = collection === 'schedules' ? 'schedule' : 'session';
  const id = match[2];
  if (req.method === 'GET') {
    if (id) send(200, { [entity]: entity === 'schedule' ? getSchedule(db, user.id, id, fail) : getSession(db, user.id, id, fail) });
    else {
      const { from, to } = dateFilters(url, fail);
      const records = entity === 'schedule' ? listSchedules(db, user.id) : listSessions(db, user.id);
      const key = entity === 'schedule' ? 'scheduledDate' : 'localDate';
      send(200, { [collection]: records.filter(record => (!from || record[key] >= from) && (!to || record[key] <= to)) });
    }
    return true;
  }
  if ((!id && req.method === 'POST') || (id && req.method === 'PUT')) {
    const value = await body();
    // Recheck existence after reading the body; a concurrent deletion must not
    // turn a normal PUT into an accidental recreation. Sync upserts are explicit.
    const record = transaction(db, () => {
      if (id) (entity === 'schedule' ? getSchedule : getSession)(db, user.id, id, fail);
      return applyTrainingMutation(db, user, entity, 'upsert', id || randomUUID(), value, fail);
    });
    send(id ? 200 : 201, { [entity]: record });
    return true;
  }
  if (id && req.method === 'DELETE') {
    const result = transaction(db, () => applyTrainingMutation(db, user, entity, 'delete', id, null, fail));
    send(200, result);
    return true;
  }
  return false;
}
