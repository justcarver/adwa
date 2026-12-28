// Shared by the server and offline client. These functions never mutate logs.
const metrics = [
  ['weightKg', 'maxWeight', 'kg', true],
  ['reps', 'maxReps', 'reps', false],
  ['durationSeconds', 'maxDuration', 's', false],
  ['distanceMeters', 'maxDistance', 'm', false],
  ['steps', 'maxSteps', 'steps', false],
];

const validNumber = (value, zero = false) => typeof value === 'number' && Number.isFinite(value) && (zero ? value >= 0 : value > 0);
const completedSets = item => (Array.isArray(item?.sets) ? item.sets : []).filter(set => set && set.completed !== false);
const hasPerformance = set => metrics.some(([key]) => validNumber(set[key]));
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function chronological(sessions) {
  return (Array.isArray(sessions) ? [...sessions] : []).filter(session => session && Array.isArray(session.items)).sort((a, b) => {
    const difference = Date.parse(a.performedAt) - Date.parse(b.performedAt);
    return (Number.isFinite(difference) ? difference : 0) || compareText(String(a.id), String(b.id));
  });
}

export function computeRecords(sessions) {
  const groups = new Map();
  for (const session of chronological(sessions)) {
    for (const item of session.items) {
      if (!item?.exerciseId) continue;
      const sets = completedSets(item).filter(hasPerformance);
      if (!sets.length) continue;
      let record = groups.get(item.exerciseId);
      if (!record) {
        record = {
          exerciseId: item.exerciseId,
          exerciseName: item.exerciseName || item.exerciseSnapshot?.name || 'Exercise',
          maxWeight: null, maxReps: null, maxDuration: null, maxDistance: null, maxSteps: null,
          fastestTimes: new Map(),
        };
        groups.set(item.exerciseId, record);
      }
      for (const set of sets) {
        for (const [key, field, unit, zero] of metrics) {
          if (!validNumber(set[key], zero)) continue;
          if (record[field] === null || set[key] > record[field].value) {
            record[field] = { value: set[key], unit, sessionId: session.id, performedAt: session.performedAt };
          }
        }
        if (validNumber(set.distanceMeters) && validNumber(set.durationSeconds)) {
          const previous = record.fastestTimes.get(set.distanceMeters);
          if (!previous || set.durationSeconds < previous.durationSeconds) {
            record.fastestTimes.set(set.distanceMeters, {
              distanceMeters: set.distanceMeters,
              durationSeconds: set.durationSeconds,
              paceSecondsPerKm: set.durationSeconds * 1000 / set.distanceMeters,
              sessionId: session.id,
              performedAt: session.performedAt,
            });
          }
        }
      }
    }
  }
  return [...groups.values()].map(record => ({
    ...record,
    fastestTimes: [...record.fastestTimes.values()].sort((a, b) => a.distanceMeters - b.distanceMeters),
  })).sort((a, b) => compareText(a.exerciseName.toLowerCase(), b.exerciseName.toLowerCase()) || compareText(a.exerciseId, b.exerciseId));
}

export function computeSummary(sessions, { from, to } = {}) {
  const result = { sessionCount: 0, totalSteps: 0, totalDistanceMeters: 0, totalDurationSeconds: 0, daily: [] };
  const days = new Map();
  for (const session of chronological(sessions)) {
    const date = session.localDate;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || (from && date < from) || (to && date > to)) continue;
    const sets = session.items.flatMap(completedSets);
    if (!sets.some(hasPerformance)) continue;
    let day = days.get(date);
    if (!day) {
      day = { date, sessionCount: 0, steps: 0, distanceMeters: 0, durationSeconds: 0 };
      days.set(date, day);
    }
    day.sessionCount++;
    result.sessionCount++;
    for (const set of sets) {
      for (const [field, total] of [['steps', 'totalSteps'], ['distanceMeters', 'totalDistanceMeters'], ['durationSeconds', 'totalDurationSeconds']]) {
        if (!validNumber(set[field])) continue;
        day[field] += set[field];
        result[total] += set[field];
      }
    }
  }
  result.daily = [...days.values()].sort((a, b) => compareText(a.date, b.date));
  return result;
}
