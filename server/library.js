import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { catalogSnapshot, restoreStarterLibrary } from './catalog.js';
import { initRevisions, revisionFor, markRevision, rememberRevision } from './revisions.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MEDIA_PATH = /^\/api\/media\/([a-f0-9-]{36})$/i;

export function initLibrary(db) {
  initRevisions(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS exercises (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      instructions TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      equipment TEXT NOT NULL DEFAULT '[]',
      image_url TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL DEFAULT '',
      demo_url TEXT NOT NULL DEFAULT '',
      catalog_key TEXT,
      activity_type TEXT NOT NULL DEFAULT 'strength',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS exercises_user ON exercises(user_id);
    CREATE TABLE IF NOT EXISTS routines (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      source_url TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS routines_user ON routines(user_id);
    CREATE TABLE IF NOT EXISTS routine_items (
      id TEXT PRIMARY KEY,
      routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
      exercise_id TEXT NOT NULL REFERENCES exercises(id) ON DELETE RESTRICT,
      position INTEGER NOT NULL,
      sets INTEGER NOT NULL,
      reps INTEGER,
      duration_seconds INTEGER,
      weight_kg REAL,
      distance_meters INTEGER,
      steps INTEGER,
      notes TEXT NOT NULL DEFAULT '',
      UNIQUE(routine_id, position)
    );
    CREATE INDEX IF NOT EXISTS routine_items_exercise ON routine_items(exercise_id);
    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS media_user ON media(user_id);
  `);
  // Existing installations retain their records while gaining the new fields.
  const exerciseColumns = new Set(db.prepare('PRAGMA table_info(exercises)').all().map(row => row.name));
  if (!exerciseColumns.has('demo_url')) db.exec("ALTER TABLE exercises ADD COLUMN demo_url TEXT NOT NULL DEFAULT ''");
  if (!exerciseColumns.has('catalog_key')) db.exec('ALTER TABLE exercises ADD COLUMN catalog_key TEXT');
  if (!exerciseColumns.has('activity_type')) db.exec("ALTER TABLE exercises ADD COLUMN activity_type TEXT NOT NULL DEFAULT 'strength'");
  const routineColumns = new Set(db.prepare('PRAGMA table_info(routines)').all().map(row => row.name));
  if (!routineColumns.has('source_url')) db.exec("ALTER TABLE routines ADD COLUMN source_url TEXT NOT NULL DEFAULT ''");
  const itemColumns = new Set(db.prepare('PRAGMA table_info(routine_items)').all().map(row => row.name));
  if (!itemColumns.has('distance_meters')) db.exec('ALTER TABLE routine_items ADD COLUMN distance_meters INTEGER');
  if (!itemColumns.has('steps')) db.exec('ALTER TABLE routine_items ADD COLUMN steps INTEGER');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS exercises_catalog_key ON exercises(user_id,catalog_key) WHERE catalog_key IS NOT NULL');
}

function object(value, fail) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Send a JSON object.');
  return value;
}

function text(value, label, max, fail, { required = false, trim = true } = {}) {
  if (value === undefined) value = '';
  if (typeof value !== 'string') fail(400, `${label} must be text.`);
  if (trim) value = value.trim();
  if (required && !value) fail(400, `${label} is required.`);
  if (value.length > max) fail(400, `${label} must be ${max} characters or fewer.`);
  return value;
}

function labels(value, label, fail) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) fail(400, `${label} must be an array of up to 20 labels.`);
  const seen = new Set();
  return value.map(v => text(v, label, 40, fail, { required: true })).filter(v => {
    const key = v.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function safeUrl(value, label, fail, { db, user, image = false } = {}) {
  value = text(value, label, 2048, fail);
  if (!value) return '';
  if (image && MEDIA_PATH.test(value)) {
    const id = value.match(MEDIA_PATH)[1];
    if (!db.prepare('SELECT id FROM media WHERE id = ? AND user_id = ?').get(id, user.id)) {
      fail(400, 'Choose an image uploaded to your account.');
    }
    return value;
  }
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
    return parsed.href;
  } catch {
    fail(400, `${label} must be an http or https URL${image ? ', or one of your uploaded images' : ''}.`);
  }
}

function exerciseFields(value, db, user, fail) {
  object(value, fail);
  const activityType = value.activityType === undefined ? 'strength' : value.activityType;
  if (!['strength', 'walk', 'run', 'other'].includes(activityType)) fail(400, 'Choose strength, walk, run, or other activity type.');
  return {
    activityType,
    name: text(value.name, 'Exercise name', 120, fail, { required: true }),
    instructions: text(value.instructions, 'Instructions', 10000, fail),
    tags: labels(value.tags, 'Tags', fail),
    equipment: labels(value.equipment, 'Equipment', fail),
    imageUrl: safeUrl(value.imageUrl, 'Image URL', fail, { db, user, image: true }),
    sourceUrl: safeUrl(value.sourceUrl, 'Source URL', fail),
    demoUrl: safeUrl(value.demoUrl, 'Demonstration URL', fail),
  };
}

function exerciseRecord(row, db) {
  const record = {
    id: row.id, name: row.name, instructions: row.instructions,
    tags: JSON.parse(row.tags), equipment: JSON.parse(row.equipment),
    imageUrl: row.image_url, sourceUrl: row.source_url, demoUrl: row.demo_url,
    catalogKey: row.catalog_key ?? null,
    activityType: row.activity_type || 'strength',
    revision: revisionFor(db, row.user_id, 'exercise', row.id),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
  rememberRevision(db, row.user_id, 'exercise', record);
  return record;
}

export function getExercise(db, userId, id, fail) {
  const row = db.prepare('SELECT * FROM exercises WHERE id = ? AND user_id = ?').get(id, userId);
  if (!row) fail(404, 'Exercise not found.');
  return exerciseRecord(row, db);
}

function number(value, label, max, fail, { fallback = null, min = 1, integer = true } = {}) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    fail(400, `${label} must be ${integer ? 'a whole number' : 'a number'} between ${min} and ${max}.`);
  }
  return value;
}

function routineFields(value, db, user, fail) {
  object(value, fail);
  const items = value.items === undefined ? [] : value.items;
  if (!Array.isArray(items) || items.length > 100) fail(400, 'A routine may contain up to 100 exercises.');
  return {
    name: text(value.name, 'Routine name', 120, fail, { required: true }),
    description: text(value.description, 'Description', 10000, fail),
    tags: labels(value.tags, 'Tags', fail),
    sourceUrl: safeUrl(value.sourceUrl, 'Source URL', fail),
    items: items.map(item => {
      object(item, fail);
      const exerciseId = text(item.exerciseId, 'Exercise ID', 100, fail, { required: true });
      if (!db.prepare('SELECT id FROM exercises WHERE id = ? AND user_id = ?').get(exerciseId, user.id)) {
        fail(400, 'Every routine exercise must exist in your library.');
      }
      return {
        exerciseId,
        sets: number(item.sets, 'Sets', 100, fail, { fallback: 3 }),
        reps: number(item.reps, 'Reps', 10000, fail),
        durationSeconds: number(item.durationSeconds, 'Duration in seconds', 86400, fail),
        weightKg: number(item.weightKg, 'Weight in kg', 2000, fail, { min: 0, integer: false }),
        distanceMeters: number(item.distanceMeters, 'Distance in meters', 10000000, fail),
        steps: number(item.steps, 'Steps', 1000000, fail),
        notes: text(item.notes, 'Exercise notes', 2000, fail),
      };
    }),
  };
}

function routineRecord(db, row, userId, fail) {
  const record = {
    id: row.id, name: row.name, description: row.description,
    tags: JSON.parse(row.tags), sourceUrl: row.source_url,
    revision: revisionFor(db, userId, 'routine', row.id),
    createdAt: row.created_at, updatedAt: row.updated_at,
    items: db.prepare('SELECT * FROM routine_items WHERE routine_id = ? ORDER BY position').all(row.id).map(item => ({
      id: item.id, exerciseId: item.exercise_id, sets: item.sets,
      reps: item.reps, durationSeconds: item.duration_seconds, weightKg: item.weight_kg,
      distanceMeters: item.distance_meters ?? null, steps: item.steps ?? null,
      notes: item.notes, exercise: getExercise(db, userId, item.exercise_id, fail),
    })),
  };
  rememberRevision(db, userId, 'routine', record);
  return record;
}

export function getRoutine(db, userId, id, fail) {
  const row = db.prepare('SELECT * FROM routines WHERE id = ? AND user_id = ?').get(id, userId);
  if (!row) fail(404, 'Routine not found.');
  return routineRecord(db, row, userId, fail);
}

function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function insertItems(db, routineId, items) {
  const insert = db.prepare(`INSERT INTO routine_items
    (id, routine_id, exercise_id, position, sets, reps, duration_seconds, weight_kg, distance_meters, steps, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  items.forEach((item, position) => insert.run(randomUUID(), routineId, item.exerciseId, position,
    item.sets, item.reps, item.durationSeconds, item.weightKg, item.distanceMeters ?? null, item.steps ?? null, item.notes));
}

function failure(status, message) { throw Object.assign(new Error(message), { status }); }

export function librarySnapshot(db, userId) {
  return {
    exercises: db.prepare('SELECT * FROM exercises WHERE user_id=? ORDER BY name COLLATE NOCASE,id').all(userId).map(row => exerciseRecord(row, db)),
    routines: db.prepare('SELECT * FROM routines WHERE user_id=? ORDER BY name COLLATE NOCASE,id').all(userId).map(row => routineRecord(db, row, userId, failure)),
  };
}

/** Synchronous mutation shared by HTTP and the atomic sync receipt path. */
export function applyLibraryMutation(db, user, entity, action, id, value, fail) {
  if (!['exercise', 'routine'].includes(entity) || !['upsert', 'delete'].includes(action)) fail(400, 'Unsupported library operation.');
  const table = entity === 'exercise' ? 'exercises' : 'routines';
  const existing = db.prepare(`SELECT * FROM ${table} WHERE id=? AND user_id=?`).get(id, user.id);
  if (action === 'delete') {
    if (!existing) fail(404, `${entity === 'exercise' ? 'Exercise' : 'Routine'} not found.`);
    if (entity === 'exercise' && db.prepare('SELECT id FROM routine_items WHERE exercise_id=? LIMIT 1').get(id)) fail(409, 'Remove this exercise from its routines before deleting it.');
    db.prepare(`DELETE FROM ${table} WHERE id=? AND user_id=?`).run(id, user.id);
    markRevision(db, user.id, entity, id, { deleted: true });
    return { ok: true };
  }
  if (!existing && db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(id)) fail(404, 'Record not found.');
  const now = new Date().toISOString();
  if (entity === 'exercise') {
    const fields = exerciseFields(value, db, user, fail);
    if (existing) {
      db.prepare(`UPDATE exercises SET name=?,instructions=?,tags=?,equipment=?,image_url=?,source_url=?,demo_url=?,activity_type=?,updated_at=? WHERE id=? AND user_id=?`)
        .run(fields.name, fields.instructions, JSON.stringify(fields.tags), JSON.stringify(fields.equipment), fields.imageUrl, fields.sourceUrl, fields.demoUrl, fields.activityType, now, id, user.id);
    } else {
      db.prepare(`INSERT INTO exercises(id,user_id,name,instructions,tags,equipment,image_url,source_url,demo_url,activity_type,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, user.id, fields.name, fields.instructions, JSON.stringify(fields.tags), JSON.stringify(fields.equipment), fields.imageUrl, fields.sourceUrl, fields.demoUrl, fields.activityType, now, now);
    }
    markRevision(db, user.id, entity, id, { created: !existing });
    return getExercise(db, user.id, id, fail);
  }
  const fields = routineFields(value, db, user, fail);
  if (existing) {
    db.prepare('UPDATE routines SET name=?,description=?,tags=?,source_url=?,updated_at=? WHERE id=? AND user_id=?')
      .run(fields.name, fields.description, JSON.stringify(fields.tags), fields.sourceUrl, now, id, user.id);
    db.prepare('DELETE FROM routine_items WHERE routine_id=?').run(id);
  } else {
    db.prepare('INSERT INTO routines(id,user_id,name,description,tags,source_url,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, user.id, fields.name, fields.description, JSON.stringify(fields.tags), fields.sourceUrl, now, now);
  }
  insertItems(db, id, fields.items);
  markRevision(db, user.id, entity, id, { created: !existing });
  return getRoutine(db, user.id, id, fail);
}

/** Commit a reviewed import without making any provider or source requests. */
export function saveImportedRoutine(db, user, draft, fail) {
  object(draft, fail);
  if (!Array.isArray(draft.items) || draft.items.length < 1 || draft.items.length > 50) {
    fail(400, 'An import must contain 1–50 exercises.');
  }
  const name = text(draft.name, 'Routine name', 120, fail, { required: true });
  const description = text(draft.description, 'Description', 10000, fail);
  const routineTags = labels(draft.tags, 'Tags', fail);
  const sourceUrl = safeUrl(draft.sourceUrl, 'Source URL', fail);

  return transaction(db, () => {
    const created = new Map();
    const now = new Date().toISOString();
    const items = draft.items.map(item => {
      object(item, fail);
      let exerciseId;
      if (item.exerciseId !== undefined && item.exerciseId !== null && item.exerciseId !== '') {
        exerciseId = text(item.exerciseId, 'Exercise ID', 100, fail, { required: true });
        getExercise(db, user.id, exerciseId, fail);
        // Existing definitions belong to the user and are never rewritten by
        // an import. Only the routine prescription below is added.
      } else {
        const fields = exerciseFields({ ...item, sourceUrl: item.sourceUrl || sourceUrl }, db, user, fail);
        const key = fields.name.toLocaleLowerCase('en-US');
        exerciseId = created.get(key);
        if (!exerciseId) {
          exerciseId = randomUUID();
          db.prepare(`INSERT INTO exercises
            (id,user_id,name,instructions,tags,equipment,image_url,source_url,demo_url,activity_type,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(exerciseId, user.id, fields.name, fields.instructions,
              JSON.stringify(fields.tags), JSON.stringify(fields.equipment), fields.imageUrl,
              fields.sourceUrl, fields.demoUrl, fields.activityType, now, now);
          markRevision(db, user.id, 'exercise', exerciseId, { created: true });
          created.set(key, exerciseId);
        }
      }
      return {
        exerciseId,
        sets: number(item.sets, 'Sets', 100, fail, { fallback: 3 }),
        reps: number(item.reps, 'Reps', 10000, fail),
        durationSeconds: number(item.durationSeconds, 'Duration in seconds', 86400, fail),
        weightKg: number(item.weightKg, 'Weight in kg', 2000, fail, { min: 0, integer: false }),
        distanceMeters: number(item.distanceMeters, 'Distance in meters', 10000000, fail),
        steps: number(item.steps, 'Steps', 1000000, fail),
        notes: text(item.notes, 'Exercise notes', 2000, fail),
      };
    });
    const id = randomUUID();
    db.prepare('INSERT INTO routines(id,user_id,name,description,tags,source_url,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, user.id, name, description, JSON.stringify(routineTags), sourceUrl, now, now);
    insertItems(db, id, items);
    markRevision(db, user.id, 'routine', id, { created: true });
    return getRoutine(db, user.id, id, fail);
  });
}

function imageType(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      bytes.subarray(12, 16).toString('ascii') === 'IHDR' && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
      bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) return 'image/jpeg';
  if (bytes.length >= 14 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')) &&
      bytes.readUInt16LE(6) > 0 && bytes.readUInt16LE(8) > 0 && bytes.at(-1) === 0x3b) return 'image/gif';
  if (bytes.length >= 20 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP' && bytes.readUInt32LE(4) === bytes.length - 8 &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.subarray(12, 16).toString('ascii'))) return 'image/webp';
  return null;
}

async function createMedia({ body, db, user, dataDir, mediaQuotaBytes, send, fail }) {
  const value = object(await body(), fail);
  text(value.filename, 'Filename', 255, fail, { required: true });
  if (typeof value.data !== 'string' || !value.data.length) fail(400, 'Image data is required.');
  if (value.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) fail(413, 'Images must be 5 MB or smaller.');
  if (value.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) {
    fail(400, 'Image data must be valid base64.');
  }
  const bytes = Buffer.from(value.data, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) fail(413, 'Images must be 5 MB or smaller.');
  if (bytes.toString('base64') !== value.data) fail(400, 'Image data must be valid base64.');
  const mime = imageType(bytes);
  if (!mime) fail(400, 'Upload a valid PNG, JPEG, GIF, or WebP image.');
  const id = randomUUID();
  const directory = path.join(dataDir, 'uploads');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const location = path.join(directory, id);
  await writeFile(location, bytes, { flag: 'wx', mode: 0o600 });
  try {
    // Check and reserve in one statement so simultaneous uploads share the limit.
    const result = db.prepare(`INSERT INTO media (id, user_id, mime_type, byte_length, created_at)
      SELECT ?, ?, ?, ?, ? WHERE ? = 0 OR
        (SELECT COALESCE(SUM(byte_length), 0) FROM media WHERE user_id = ?) + ? <= ?`)
      .run(id, user.id, mime, bytes.length, new Date().toISOString(),
        mediaQuotaBytes, user.id, bytes.length, mediaQuotaBytes);
    if (!result.changes) fail(413, 'Account image storage limit reached. Contact the instance owner.');
  } catch (error) {
    await unlink(location).catch(() => {});
    throw error;
  }
  send(201, { url: `/api/media/${id}` });
}

/** Owner-scoped library API. The app authenticates before invoking this handler. */
export async function handleLibrary(context) {
  const { req, res, url, db, user, dataDir, body, send, fail } = context;
  const method = req.method;
  const pathname = url.pathname;
  if (pathname === '/api/catalog' && method === 'GET') {
    send(200, catalogSnapshot());
    return true;
  }
  if (pathname === '/api/catalog/restore' && method === 'POST') {
    await body();
    const added = transaction(db, () => restoreStarterLibrary(db, user.id));
    send(200, { added });
    return true;
  }
  if (pathname === '/api/media' && method === 'POST') {
    await createMedia(context);
    return true;
  }
  const mediaMatch = pathname.match(MEDIA_PATH);
  if (mediaMatch && method === 'GET') {
    const row = db.prepare('SELECT * FROM media WHERE id = ? AND user_id = ?').get(mediaMatch[1], user.id);
    if (!row) fail(404, 'Image not found.');
    let bytes;
    try {
      bytes = await readFile(path.join(dataDir, 'uploads', row.id));
    } catch (error) {
      if (error.code === 'ENOENT') fail(404, 'Image file not found.');
      throw error;
    }
    res.writeHead(200, { 'Content-Type': row.mime_type, 'Content-Length': bytes.length,
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(bytes);
    return true;
  }
  if (pathname === '/api/exercises' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const tag = (url.searchParams.get('tag') || '').trim().toLowerCase();
    const equipment = (url.searchParams.get('equipment') || '').trim().toLowerCase();
    const excluded = (url.searchParams.get('excludeEquipment') || '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
    const exercises = db.prepare('SELECT * FROM exercises WHERE user_id = ? ORDER BY name COLLATE NOCASE, id').all(user.id)
      .map(row => exerciseRecord(row, db)).filter(exercise => {
        const tags = exercise.tags.map(v => v.toLowerCase());
        const required = exercise.equipment.map(v => v.toLowerCase());
        return (!q || [exercise.name, exercise.instructions, ...tags, ...required].join(' ').toLowerCase().includes(q)) &&
          (!tag || tags.includes(tag)) && (!equipment || required.includes(equipment)) &&
          !excluded.some(v => required.includes(v));
      });
    send(200, { exercises });
    return true;
  }
  if (pathname === '/api/exercises' && method === 'POST') {
    const value = await body();
    const id = randomUUID();
    const exercise = transaction(db, () => applyLibraryMutation(db, user, 'exercise', 'upsert', id, value, fail));
    send(201, { exercise });
    return true;
  }
  const exerciseMatch = pathname.match(/^\/api\/exercises\/([^/]+)$/);
  if (exerciseMatch && ['GET', 'PUT', 'DELETE'].includes(method)) {
    const id = exerciseMatch[1];
    getExercise(db, user.id, id, fail);
    if (method === 'GET') send(200, { exercise: getExercise(db, user.id, id, fail) });
    if (method === 'PUT') {
      const value = await body();
      const exercise = transaction(db, () => {
        getExercise(db, user.id, id, fail);
        return applyLibraryMutation(db, user, 'exercise', 'upsert', id, value, fail);
      });
      send(200, { exercise });
    }
    if (method === 'DELETE') {
      send(200, transaction(db, () => applyLibraryMutation(db, user, 'exercise', 'delete', id, null, fail)));
    }
    return true;
  }
  if (pathname === '/api/routines' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const routines = db.prepare('SELECT * FROM routines WHERE user_id = ? ORDER BY name COLLATE NOCASE, id').all(user.id)
      .filter(row => !q || [row.name, row.description, ...JSON.parse(row.tags)].join(' ').toLowerCase().includes(q))
      .map(row => routineRecord(db, row, user.id, fail));
    send(200, { routines });
    return true;
  }
  if (pathname === '/api/routines' && method === 'POST') {
    const value = await body();
    const id = randomUUID();
    const routine = transaction(db, () => applyLibraryMutation(db, user, 'routine', 'upsert', id, value, fail));
    send(201, { routine });
    return true;
  }
  const routineMatch = pathname.match(/^\/api\/routines\/([^/]+)$/);
  if (routineMatch && ['GET', 'PUT', 'DELETE'].includes(method)) {
    const id = routineMatch[1];
    getRoutine(db, user.id, id, fail);
    if (method === 'GET') send(200, { routine: getRoutine(db, user.id, id, fail) });
    if (method === 'PUT') {
      const value = await body();
      const routine = transaction(db, () => {
        getRoutine(db, user.id, id, fail);
        return applyLibraryMutation(db, user, 'routine', 'upsert', id, value, fail);
      });
      send(200, { routine });
    }
    if (method === 'DELETE') {
      send(200, transaction(db, () => applyLibraryMutation(db, user, 'routine', 'delete', id, null, fail)));
    }
    return true;
  }
  return false;
}
