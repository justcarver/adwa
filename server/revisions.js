export function initRevisions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sync_versions (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(user_id,entity,entity_id)
  ); CREATE TABLE IF NOT EXISTS sync_history (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY(user_id,entity,entity_id,revision)
  )`);
}

export function rememberRevision(db, userId, entity, record) {
  db.prepare('INSERT OR IGNORE INTO sync_history(user_id,entity,entity_id,revision,record) VALUES(?,?,?,?,?)')
    .run(userId, entity, record.id, record.revision, JSON.stringify(record));
}

export function historicalRecord(db, userId, entity, id, revision) {
  const row = db.prepare('SELECT record FROM sync_history WHERE user_id=? AND entity=? AND entity_id=? AND revision=?')
    .get(userId, entity, id, revision);
  return row ? JSON.parse(row.record) : null;
}

export function versionState(db, userId, entity, id) {
  const row = db.prepare('SELECT revision,deleted FROM sync_versions WHERE user_id=? AND entity=? AND entity_id=?').get(userId, entity, id);
  return row ? { revision: row.revision, deleted: Boolean(row.deleted) } : null;
}

export function revisionFor(db, userId, entity, id) {
  return versionState(db, userId, entity, id)?.revision ?? 1;
}

// Callers own the transaction; deleted records retain their revision tombstone.
export function markRevision(db, userId, entity, id, { created = false, deleted = false } = {}) {
  const previous = versionState(db, userId, entity, id)?.revision ?? (created ? 0 : 1);
  const revision = previous + 1;
  db.prepare(`INSERT INTO sync_versions(user_id,entity,entity_id,revision,deleted) VALUES(?,?,?,?,?)
    ON CONFLICT(user_id,entity,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted`)
    .run(userId, entity, id, revision, deleted ? 1 : 0);
  return revision;
}
