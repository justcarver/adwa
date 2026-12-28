import { randomUUID } from 'node:crypto';
import { markRevision } from './revisions.js';

export const CATALOG_VERSION = '2026-11-23';

// Original short movement cues. Demonstrations remain on their publisher's site;
// no third-party images, animations, or video files are redistributed by ADWA.
const entries = [
  ['push-up', 'Push-up', [], ['bodyweight', 'home', 'chest', 'triceps'], 'Set your hands under or slightly outside your shoulders and keep your trunk steady. Bend your elbows to lower your chest, then press the floor away.', 'push-up'],
  ['incline-push-up', 'Incline push-up', ['bench'], ['bodyweight', 'home', 'chest', 'beginner'], 'Place your hands on a stable raised surface and step back into a straight-body position. Lower your chest toward the surface, then push back up.', 'incline-push-up'],
  ['kneeling-push-up', 'Kneeling push-up', [], ['bodyweight', 'home', 'chest', 'beginner'], 'Support yourself on your hands and knees with your hips in line with your shoulders. Lower your torso as one unit, then press back to the start.', 'kneeling-push-up'],
  ['wall-push-up', 'Wall push-up', [], ['bodyweight', 'home', 'chest', 'beginner'], 'Stand facing a wall with your palms at shoulder height. Keep your body aligned as you bend your elbows toward the wall and push away.', 'push-up-against-wall'],
  ['bodyweight-squat', 'Bodyweight squat', [], ['bodyweight', 'home', 'legs', 'squat'], 'Stand with your feet comfortably apart and brace your trunk. Bend your knees and hips together, keep your feet planted, then stand back up.', 'air-squat'],
  ['bodyweight-lunge', 'Bodyweight lunge', [], ['bodyweight', 'home', 'legs', 'single-leg'], 'Step forward into a split stance and lower both knees under control. Push through your front foot to return, then repeat on the other side.', 'body-weight-lunge'],
  ['reverse-lunge', 'Reverse lunge', [], ['bodyweight', 'home', 'legs', 'single-leg'], 'Step one foot back and lower into a split stance while keeping your front foot planted. Drive through the front leg to stand, then change sides.', 'reverse-body-weight-lunges'],
  ['glute-bridge', 'Glute bridge', [], ['bodyweight', 'home', 'glutes'], 'Lie on your back with bent knees and your feet on the floor. Raise your hips by pushing through your feet, pause without arching your back, then lower.', 'glute-bridge'],
  ['dead-bug', 'Dead bug', [], ['bodyweight', 'home', 'core'], 'Lie on your back with your arms raised and your knees bent above your hips. Slowly extend opposite arm and leg while keeping your trunk steady, then switch sides.', 'dead-bugs'],
  ['pull-up', 'Pull-up', ['pull-up bar'], ['bodyweight', 'back', 'pull'], 'Grip a secure overhead bar with your palms facing away. Pull your body upward without swinging, then lower under control to a comfortable hang.', 'pull-up'],
  ['chin-up', 'Chin-up', ['pull-up bar'], ['bodyweight', 'back', 'biceps', 'pull'], 'Grip a secure overhead bar with your palms toward you. Draw your elbows down to lift your body, then lower steadily without using a swing.', 'chin-up'],
  ['inverted-row', 'Inverted row', ['rack', 'barbell'], ['bodyweight', 'back', 'pull'], 'Use a securely supported bar and position your body beneath it with your heels grounded. Pull your chest toward the bar while keeping your body aligned, then lower.', 'inverted-row'],
  ['back-squat', 'Back squat', ['barbell', 'rack'], ['powerlifting', 'strength', 'legs', 'squat'], 'Set the bar securely across your upper back and step clear of the rack. Brace, bend your knees and hips, then stand while keeping the bar balanced over your feet.', 'squat'],
  ['bench-press', 'Bench press', ['barbell', 'bench', 'rack'], ['powerlifting', 'strength', 'chest', 'push'], 'Lie on a stable bench with your feet planted and grip the bar evenly. Lower it under control toward your chest, then press up; use appropriate safeties or a spotter.', 'bench-press'],
  ['deadlift', 'Deadlift', ['barbell'], ['powerlifting', 'strength', 'back', 'hinge'], 'Position the bar close to your shins, hinge at your hips, and take a firm grip. Brace and stand with the bar close to your legs, then lower it under control.', 'deadlift'],
  ['overhead-press', 'Overhead press', ['barbell'], ['strength', 'shoulders', 'push'], 'Hold the bar at upper-chest height with your trunk braced. Press overhead without leaning far back, then lower smoothly to the starting position.', 'overhead-press'],
  ['barbell-row', 'Barbell row', ['barbell'], ['strength', 'back', 'pull'], 'Hinge forward with a steady trunk and let the bar hang beneath your shoulders. Pull toward your torso using your elbows, then lower without jerking your back.', 'barbell-row'],
  ['romanian-deadlift', 'Romanian deadlift', ['barbell'], ['strength', 'hamstrings', 'glutes', 'hinge'], 'Start standing with the bar close to your thighs and your knees softly bent. Move your hips backward while keeping the bar near your legs, then return to standing.', 'romanian-deadlift'],
  ['front-squat', 'Front squat', ['barbell', 'rack'], ['strength', 'legs', 'squat'], 'Support the bar across the front of your shoulders with your elbows raised. Brace and squat while keeping your torso upright, then drive through your feet to stand.', 'front-squat'],
  ['goblet-squat', 'Goblet squat', ['dumbbell'], ['strength', 'home', 'legs', 'squat'], 'Hold a dumbbell close to your chest with both hands. Sit down between your hips with your feet planted, then push the floor away to stand.', 'goblet-squat'],
  ['dumbbell-chest-press', 'Dumbbell chest press', ['dumbbell', 'bench'], ['strength', 'chest', 'push'], 'Lie on a bench with one dumbbell in each hand beside your chest. Press the weights upward with control, then lower them to a comfortable depth.', 'dumbbell-chest-press'],
  ['dumbbell-row', 'Dumbbell row', ['dumbbell', 'bench'], ['strength', 'home', 'back', 'pull'], 'Support one hand on a stable bench and hinge at the hips. Pull the dumbbell toward your side without rotating your trunk, then lower and repeat on both sides.', 'dumbbell-row'],
  ['dumbbell-shoulder-press', 'Dumbbell shoulder press', ['dumbbell'], ['strength', 'home', 'shoulders', 'push'], 'Hold the dumbbells near shoulder height and brace your trunk. Press them upward without excessive back arch, then lower steadily.', 'dumbbell-shoulder-press'],
  ['dumbbell-curl', 'Dumbbell curl', ['dumbbell'], ['strength', 'home', 'biceps'], 'Stand with a dumbbell in each hand and your upper arms near your sides. Bend your elbows to lift the weights, then lower slowly without swinging.', 'dumbbell-curl'],
  ['hammer-curl', 'Hammer curl', ['dumbbell'], ['strength', 'home', 'biceps'], 'Hold the dumbbells with your palms facing inward. Bend your elbows while keeping your upper arms still, then lower the weights under control.', 'hammer-curl'],
  ['dumbbell-lateral-raise', 'Dumbbell lateral raise', ['dumbbell'], ['strength', 'home', 'shoulders'], 'Hold light dumbbells at your sides with a slight elbow bend. Raise your arms out to the sides to a comfortable height, then lower without swinging.', 'dumbbell-lateral-raise'],
  ['step-up', 'Step-up', ['step'], ['bodyweight', 'home', 'legs', 'single-leg'], 'Place one foot fully on a stable step. Push through that foot to stand on the step, then descend carefully and repeat on both sides.', 'step-up'],
  ['sit-up', 'Sit-up', [], ['bodyweight', 'home', 'core'], 'Lie on your back with bent knees and your arms across your chest. Lift your torso toward your thighs without pulling on your neck, then lower with control.', 'sit-up'],
  ['plank', 'Plank', [], ['bodyweight', 'home', 'core', 'isometric'], 'Support yourself on your forearms and toes with your elbows below your shoulders. Keep your torso aligned and breathe steadily while holding the position.', 'plank'],
  ['side-plank', 'Side plank', [], ['bodyweight', 'home', 'core', 'isometric'], 'Lie on your side and support yourself on your forearm with your elbow below your shoulder. Raise your hips to align your torso and legs, then repeat on both sides.', 'side-plank'],
];

export const STARTER_EXERCISES = Object.freeze([...entries.map(([catalogKey, name, equipment, tags, instructions, slug]) => Object.freeze({
  catalogKey, name, instructions,
  activityType: 'strength',
  equipment: Object.freeze(equipment), tags: Object.freeze(tags),
  imageUrl: '', sourceUrl: `https://www.strengthlog.com/${slug}/`,
  demoUrl: `https://www.strengthlog.com/${slug}/`,
})),
  Object.freeze({ catalogKey: 'walk', name: 'Walk', activityType: 'walk', equipment: Object.freeze([]), tags: Object.freeze(['cardio', 'walking', 'outdoors']),
    instructions: 'Walk at a comfortable pace on your chosen route. Log your measured distance, elapsed time, and step count when you finish; leave measurements you did not record blank.',
    imageUrl: '', demoUrl: '', sourceUrl: 'https://www.nhs.uk/live-well/exercise/walking-for-health/' }),
  Object.freeze({ catalogKey: 'run', name: 'Run', activityType: 'run', equipment: Object.freeze([]), tags: Object.freeze(['cardio', 'running', 'outdoors']),
    instructions: 'Run your chosen route and record the distance and elapsed time you actually completed. Add a measured step count if available; use separate entries for efforts you want compared individually.',
    imageUrl: '', demoUrl: '', sourceUrl: 'https://www.nhs.uk/better-health/get-active/get-running-with-couch-to-5k/' }),
]);

export function initCatalog(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS starter_library_users (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    seeded_at TEXT NOT NULL,
    version TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS activity_starter_users (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    seeded_at TEXT NOT NULL
  )`);
}

export function catalogSnapshot() {
  return { version: CATALOG_VERSION, count: STARTER_EXERCISES.length,
    exercises: STARTER_EXERCISES.map(entry => ({ ...entry, equipment: [...entry.equipment], tags: [...entry.tags] })) };
}

// Synchronous and transaction-compatible: callers own the transaction. The
// once-per-user marker ensures deleted or renamed starters are never silently
// reintroduced by a restart. Explicit restore is the only restoration path.
export function seedStarterLibrary(db, userId) {
  if (db.prepare('SELECT user_id FROM starter_library_users WHERE user_id=?').get(userId)) {
    if (db.prepare('SELECT user_id FROM activity_starter_users WHERE user_id=?').get(userId)) return 0;
    const added = restoreStarterLibrary(db, userId, STARTER_EXERCISES.filter(entry => ['walk', 'run'].includes(entry.activityType)));
    db.prepare('INSERT INTO activity_starter_users(user_id,seeded_at) VALUES(?,?)').run(userId, new Date().toISOString());
    return added;
  }
  const added = restoreStarterLibrary(db, userId);
  db.prepare('INSERT INTO starter_library_users(user_id,seeded_at,version) VALUES(?,?,?)')
    .run(userId, new Date().toISOString(), CATALOG_VERSION);
  db.prepare('INSERT OR IGNORE INTO activity_starter_users(user_id,seeded_at) VALUES(?,?)').run(userId, new Date().toISOString());
  return added;
}

export function restoreStarterLibrary(db, userId, selectedEntries = STARTER_EXERCISES) {
  const existing = db.prepare('SELECT name,catalog_key FROM exercises WHERE user_id=?').all(userId);
  const names = new Set(existing.map(row => row.name.trim().toLocaleLowerCase('en-US')));
  const keys = new Set(existing.map(row => row.catalog_key).filter(Boolean));
  const insert = db.prepare(`INSERT INTO exercises
    (id,user_id,name,instructions,tags,equipment,image_url,source_url,demo_url,catalog_key,activity_type,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const now = new Date().toISOString();
  let added = 0;
  for (const entry of selectedEntries) {
    const name = entry.name.toLocaleLowerCase('en-US');
    if (keys.has(entry.catalogKey) || names.has(name)) continue;
    const id = randomUUID();
    insert.run(id, userId, entry.name, entry.instructions, JSON.stringify(entry.tags),
      JSON.stringify(entry.equipment), '', entry.sourceUrl, entry.demoUrl, entry.catalogKey, entry.activityType, now, now);
    markRevision(db, userId, 'exercise', id, { created: true });
    keys.add(entry.catalogKey); names.add(name); added++;
  }
  return added;
}
