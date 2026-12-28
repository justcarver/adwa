import { openOfflineStore } from './offline-store.js';
import { computeRecords, computeSummary } from './record-metrics.js';

const COLLECTIONS = { exercise:'exercises', routine:'routines', schedule:'schedules', session:'sessions' };
const ENTITIES = Object.fromEntries(Object.entries(COLLECTIONS).map(([key,value]) => [value,key]));
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const copy = value => structuredClone(value);
const emptyBase = () => ({ exercises:[], routines:[], schedules:[], sessions:[] });
const error = (status,message) => Object.assign(new Error(message),{status});

function uuid() {
  if (globalThis.crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(value => value.toString(16).padStart(2,'0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

function publicUser(user) {
  if (!user || typeof user.id !== 'string' || !user.id) throw error(400,'A signed-in account is required.');
  return {id:user.id,email:user.email,displayName:user.displayName,createdAt:user.createdAt};
}

function project(owner) {
  const base = owner?.base || emptyBase();
  const maps = Object.fromEntries(Object.keys(ENTITIES).map(name => [name,new Map((base[name] || []).map(record => [record.id,copy(record)]))]));
  for (const operation of owner?.queue || []) {
    const map = maps[COLLECTIONS[operation.entity]];
    if (!map) continue;
    if (operation.action === 'delete') map.delete(operation.entityId);
    else map.set(operation.entityId,{...copy(operation.value),id:operation.entityId,revision:operation.baseRevision+1,_pending:true});
  }
  const result = Object.fromEntries(Object.entries(maps).map(([name,map]) => [name,[...map.values()]]));
  // Exercise changes update live templates; completed/session/schedule snapshots
  // are deliberately independent from these mutable definitions.
  const exercises = new Map(result.exercises.map(record => [record.id,record]));
  for (const routine of result.routines) routine.items = (routine.items || []).map(item => ({...item,exercise:copy(exercises.get(item.exerciseId) || item.exercise || {})}));
  return result;
}

function text(value,label,max=10000,required=false) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) throw error(400,`${label} must contain ${required?'1':'0'}–${max} characters.`);
  return value.trim();
}
function labels(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) throw error(400,'Use up to 20 text labels.');
  return [...new Map(value.map(item=>{const label=text(item,'Label',40,true);return [label.toLowerCase(),label];})).values()];
}
function metric(value,label,max,{min=1,integer=true,fallback=null}={}) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) throw error(400,`${label} must be ${integer?'a whole number':'a number'} from ${min} to ${max}.`);
  return value;
}
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw error(400,'Choose a valid workout date.');
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10)!==value) throw error(400,'Choose a real calendar date.');
  return value;
}
function link(value,label,{image=false}={}) {
  const raw=text(value,label,2048);
  if (!raw) return '';
  if (image && /^\/api\/media\/[\da-f-]{36}$/i.test(raw)) return raw;
  try { const url=new URL(raw); if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error(); return url.href; }
  catch { throw error(400,`${label} must be an HTTP or HTTPS URL.`); }
}
function prescription(value) {
  return {
    sets:metric(value.sets,'Sets',100,{fallback:3}), reps:metric(value.reps,'Reps',10000),
    weightKg:metric(value.weightKg,'Weight',2000,{min:0,integer:false}),
    durationSeconds:metric(value.durationSeconds,'Duration',86400), distanceMeters:metric(value.distanceMeters,'Distance',10000000),
    steps:metric(value.steps,'Steps',1000000), notes:text(value.notes,'Notes',2000),
  };
}

function buildRecord(entity,id,value,previous,snapshot) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw error(400,'Provide a record object.');
  const now=new Date().toISOString();
  const common={id,createdAt:previous?.createdAt || now,updatedAt:now};
  const exerciseById=new Map(snapshot.exercises.map(record=>[record.id,record]));
  if (entity === 'exercise') {
    const activityType=value.activityType || 'strength';
    if (!['strength','walk','run','other'].includes(activityType)) throw error(400,'Choose a supported exercise type.');
    return {...common,name:text(value.name,'Exercise name',120,true),instructions:text(value.instructions,'Instructions'),
      tags:labels(value.tags),equipment:labels(value.equipment),imageUrl:link(value.imageUrl,'Image URL',{image:true}),
      sourceUrl:link(value.sourceUrl,'Source URL'),demoUrl:link(value.demoUrl,'Demonstration URL'),activityType,catalogKey:previous?.catalogKey ?? null};
  }
  if (entity === 'routine') {
    if (!Array.isArray(value.items) || value.items.length>100) throw error(400,'A routine supports up to 100 exercises.');
    return {...common,name:text(value.name,'Routine name',120,true),description:text(value.description,'Description'),tags:labels(value.tags),
      sourceUrl:link(value.sourceUrl,'Source URL'),items:value.items.map(item=>{
        const exercise=exerciseById.get(item.exerciseId);
        if(!exercise)throw error(400,'Each routine exercise must exist in your library.');
        return {id:item.id && UUID.test(item.id)?item.id:uuid(),exerciseId:exercise.id,exercise:copy(exercise),...prescription(item)};
      })};
  }
  if (entity === 'schedule') {
    const routineId=value.routineId || null;
    let routineSnapshot=previous?.routineSnapshot ?? null;
    if (routineId && (!previous || routineId!==previous.routineId)) {
      const supplied=value.routineSnapshot;
      const anchored=supplied?.id===routineId && Number.isSafeInteger(supplied.revision) && supplied.revision>0 ? supplied : null;
      const routine=anchored || snapshot.routines.find(record=>record.id===routineId);
      if(!routine)throw error(400,'Choose a routine from your library.');
      routineSnapshot=copy(routine);
    }
    if (!routineId && previous?.routineId) routineSnapshot=null;
    const status=value.status ?? previous?.status ?? 'planned';
    if(!['planned','completed','skipped'].includes(status))throw error(400,'Choose a supported plan status.');
    const scheduledTime=value.scheduledTime || null;
    if(scheduledTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(scheduledTime))throw error(400,'Choose a valid workout time.');
    return {...common,title:text(value.title || routineSnapshot?.name,'Plan title',120,true),scheduledDate:date(value.scheduledDate),scheduledTime,
      notes:text(value.notes,'Notes'),routineId,routineSnapshot,status};
  }
  if (entity === 'session') {
    if(!Array.isArray(value.items)||!value.items.length||value.items.length>100)throw error(400,'A completed workout needs 1–100 movements.');
    if(typeof value.performedAt!=='string'||!/(?:Z|[+-]\d{2}:\d{2})$/.test(value.performedAt)||!Number.isFinite(Date.parse(value.performedAt)))throw error(400,'Provide a completed-workout time with timezone.');
    const scheduleId=value.scheduleId || null;
    const schedule=snapshot.schedules.find(record=>record.id===scheduleId);
    if(scheduleId && !schedule && scheduleId!==previous?.scheduleId)throw error(400,'Choose a plan from your account.');
    let setCount=0;
    let meaningful=false;
    const usedIds=new Set();
    const identity=value=>{const candidate=value && UUID.test(value)?value:uuid();if(usedIds.has(candidate))throw error(400,'Movement and set identities must be unique.');usedIds.add(candidate);return candidate;};
    const items=value.items.map(item=>{
      const old=previous?.items.find(record=>record.id===item.id && record.exerciseId===item.exerciseId);
      const planned=schedule?.routineSnapshot?.items?.find(record=>record.exerciseId===item.exerciseId);
      const supplied=item.exerciseSnapshot;
      const anchored=supplied?.id===item.exerciseId && Number.isSafeInteger(supplied.revision) && supplied.revision>0 ? supplied : null;
      const exercise=old?.exerciseSnapshot || anchored || exerciseById.get(item.exerciseId) || planned?.exercise;
      if(!exercise)throw error(400,'Each logged movement must be in your library or the selected plan.');
      if(!Array.isArray(item.sets)||!item.sets.length||item.sets.length>100)throw error(400,'Each movement needs 1–100 actual sets.');
      setCount+=item.sets.length;
      const sets=item.sets.map(set=>{
        if(set.completed!==undefined && typeof set.completed!=='boolean')throw error(400,'Set completion must be true or false.');
        const result={id:identity(set.id),reps:metric(set.reps,'Reps',10000),weightKg:metric(set.weightKg,'Weight',2000,{min:0,integer:false}),
          durationSeconds:metric(set.durationSeconds,'Duration',604800),distanceMeters:metric(set.distanceMeters,'Distance',10000000),steps:metric(set.steps,'Steps',1000000),completed:set.completed!==false};
        if(result.completed && ['reps','weightKg','durationSeconds','distanceMeters','steps'].some(key=>result[key]>0))meaningful=true;
        return result;
      });
      return {id:identity(item.id),exerciseId:item.exerciseId,exerciseName:exercise.name,exerciseSnapshot:copy(exercise),sets};
    });
    if(setCount>1000)throw error(400,'A workout supports at most 1,000 actual sets.');
    if(!meaningful)throw error(400,'Record at least one positive measurement in a completed set.');
    return {...common,title:text(value.title,'Workout title',120,true),performedAt:new Date(value.performedAt).toISOString(),localDate:date(value.localDate),notes:text(value.notes,'Notes'),scheduleId,items};
  }
  throw error(400,'Unsupported offline record type.');
}

function filtered(snapshot,name,query) {
  let records=snapshot[name] || [];
  const q=(query.get('q')||'').trim().toLowerCase();
  if(name==='exercises') {
    const tag=(query.get('tag')||'').toLowerCase();
    const equipment=(query.get('equipment')||'').toLowerCase();
    const excluded=(query.get('excludeEquipment')||'').split(',').map(value=>value.trim().toLowerCase()).filter(Boolean);
    records=records.filter(record=>{
      const tags=(record.tags||[]).map(value=>value.toLowerCase());
      const required=(record.equipment||[]).map(value=>value.toLowerCase());
      return (!q||[record.name,record.instructions,...tags,...required].join(' ').toLowerCase().includes(q)) &&
        (!tag||tags.includes(tag)) && (!equipment||required.includes(equipment)) && !excluded.some(value=>required.includes(value));
    });
  } else if(name==='routines') records=records.filter(record=>!q||[record.name,record.description,...(record.tags||[])].join(' ').toLowerCase().includes(q));
  else {
    const from=query.get('from'),to=query.get('to');
    if(from)date(from);if(to)date(to);
    records=records.filter(record=>{const day=name==='schedules'?record.scheduledDate:record.localDate;return (!from||day>=from)&&(!to||day<=to);});
  }
  const byName=(a,b)=>a.name.localeCompare(b.name,undefined,{sensitivity:'base'});
  if(name==='exercises'||name==='routines')records.sort(byName);
  else if(name==='sessions')records.sort((a,b)=>b.performedAt.localeCompare(a.performedAt));
  else records.sort((a,b)=>`${a.scheduledDate} ${a.scheduledTime||''}`.localeCompare(`${b.scheduledDate} ${b.scheduledTime||''}`));
  return records;
}

export function createOfflineClient({onChange,onDataChange,fetchImpl=globalThis.fetch.bind(globalThis),openStore=openOfflineStore}={}) {
  let store,initializing,owner=null,clientId,flight=null;
  let epoch=0;
  let accountChanged=false;
  const instanceId=uuid();
  const status={supported:Boolean(globalThis.indexedDB),online:globalThis.navigator?.onLine!==false,syncing:false,error:null,requiresLogin:false,lastSync:null};
  const broadcast=globalThis.BroadcastChannel?new BroadcastChannel('adwa-offline-events'):null;
  const getState=()=>({...status,ownerId:owner?.id ?? null,pendingCount:owner?.queue.length || 0,conflictCount:owner?.queue.filter(operation=>operation.issue).length || 0});
  const notify=()=>{try{onChange?.(getState());}catch{ /* Rendering must not compromise durable writes. */ }};
  const changed=()=>{try{Promise.resolve(onDataChange?.()).catch(()=>{});}catch{}};
  const announce=()=>broadcast?.postMessage({kind:'data',ownerId:owner?.id});
  const active=(id,token)=>owner?.id===id && token===epoch;
  const updateOwner=async(id,token,modify)=>{
    const saved=await store.mutateOwner(id,record=>record?modify(record):undefined);
    if(saved && active(id,token))owner=saved;
    return saved;
  };

  async function initialize() {
    if(initializing)return initializing;
    initializing=(async()=>{
      try {
        store=await openStore();
        clientId=await store.clientId(uuid);
        const id=await store.getMeta('activeOwner');
        if(id)owner=await store.getOwner(id);
        status.lastSync=owner?.lastSync ?? null;
      } catch {
        status.supported=false;
        status.error='Offline storage is unavailable. Online use still works; changes cannot be saved while disconnected.';
      }
      notify();
    })();
    return initializing;
  }

  async function fetchJson(path,options={},ownerId=owner?.id) {
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),10000);
    try {
      const headers=new Headers(options.headers);
      if(options.body && !headers.has('Content-Type'))headers.set('Content-Type','application/json');
      if(ownerId)headers.set('X-ADWA-Owner',ownerId);
      const response=await fetchImpl(path,{...options,credentials:'same-origin',cache:'no-store',signal:controller.signal,headers});
      const body=await response.json().catch(()=>({error:'The server returned an unreadable response.'}));
      if(!response.ok)throw error(response.status,body.error || 'The server could not complete this request.');
      return body;
    } finally {clearTimeout(timeout);}
  }

  async function setUser(user) {
    await initialize();
    const safe=publicUser(user);
    const token=++epoch;
    // Hide the previous account before any asynchronous storage operation.
    owner=null;accountChanged=false;status.syncing=false;status.lastSync=null;
    status.requiresLogin=false;status.error=status.supported?null:status.error;
    notify();
    if(!status.supported){owner={id:safe.id,user:safe,base:emptyBase(),queue:[]};notify();return;}
    const loaded=await store.mutateOwner(safe.id,existing=>({...existing,id:safe.id,user:safe,base:existing?.base || emptyBase(),queue:existing?.queue || [],lastSync:existing?.lastSync || null}));
    if(token!==epoch)return;
    owner=loaded;
    // Check inside the metadata transaction too: a newer sign-in may start
    // after this call has queued its IndexedDB write.
    await store.setMeta('activeOwner',safe.id,()=>active(safe.id,token));
    if(!active(safe.id,token))return;
    status.lastSync=loaded.lastSync;
    broadcast?.postMessage({kind:'owner',ownerId:safe.id});notify();
    if(globalThis.navigator?.storage?.persist)navigator.storage.persist().catch(()=>{});
    // An older owner's in-flight request may finish after a new sign-in. Its
    // acknowledgements remain scoped to that owner; bootstrap this owner next.
    if(flight)await flight.catch(()=>{});
    if(active(safe.id,token) && globalThis.navigator?.onLine!==false)await sync();
  }

  async function synchronize() {
    await initialize();
    if(!owner || !status.supported || globalThis.navigator?.onLine===false || accountChanged)return getState();
    const id=owner.id,token=epoch;
    if(!await store.acquireLease(instanceId))return getState();
    try {
      if(!active(id,token))return getState();
      status.syncing=true;status.error=null;notify();
      const storedId=await store.getMeta('activeOwner');
      if(!active(id,token))return getState();
      if(storedId!==id)throw error(403,'The account changed in another tab. Sign in again before syncing.');
      for(;;) {
        if(!active(id,token))return getState();
        const loaded=await store.getOwner(id);
        if(!active(id,token) || !loaded)return getState();
        owner=loaded;
        const first=owner.queue[0];
        if(!first || first.issue)break;
        if(!await store.acquireLease(instanceId) || !active(id,token))return getState();
        const batch=owner.queue.slice(0,50);
        const operations=batch.map(({id,entity,action,entityId,baseRevision,value})=>({id,entity,action,entityId,baseRevision,value}));
        const result=await fetchJson('/api/sync/push',{method:'POST',body:JSON.stringify({ownerId:id,clientId,operations})},id);
        if(!Array.isArray(result.results))throw error(502,'The server returned an invalid sync acknowledgement. Your changes remain saved on this device.');
        const sent=new Set(batch.map(operation=>operation.id));
        await updateOwner(id,token,record=>{
          const acknowledged=new Set();
          for(const item of result.results) {
            if(!sent.has(item.id))continue;
            const operation=record.queue.find(value=>value.id===item.id);
            if(!operation)continue;
            const collection=COLLECTIONS[operation.entity];
            if(['applied','duplicate'].includes(item.status)) {
              acknowledged.add(item.id);
              record.base[collection]=record.base[collection].filter(value=>value.id!==operation.entityId);
              if(operation.action!=='delete' && item.record?.id===operation.entityId)record.base[collection].push(copy(item.record));
              else if(operation.action!=='delete')record.base[collection].push({...copy(operation.value),revision:item.revision ?? operation.baseRevision+1,_pending:false});
            } else if(['conflict','invalid'].includes(item.status)) {
              operation.issue={status:item.status,message:item.error || 'This change needs your review.',serverRecord:item.serverRecord===undefined?undefined:copy(item.serverRecord),serverRevision:item.revision ?? item.serverRecord?.revision ?? operation.baseRevision};
            }
          }
          record.queue=record.queue.filter(operation=>!acknowledged.has(operation.id));
          return record;
        });
        if(!active(id,token))return getState();
        status.online=true;status.requiresLogin=false;
        if(!result.results.some(item=>['applied','duplicate'].includes(item.status)))break;
        if(result.results.some(item=>['conflict','invalid'].includes(item.status)))break;
      }
      if(!active(id,token))return getState();
      const bootstrap=await fetchJson('/api/sync/bootstrap',{},id);
      if(!active(id,token))return getState();
      if(bootstrap.user?.id!==id)throw error(403,'The account changed. Sign in to the matching account to sync these changes.');
      if(Object.keys(ENTITIES).some(name=>!Array.isArray(bootstrap[name])))throw error(502,'The server returned an incomplete offline snapshot.');
      await updateOwner(id,token,record=>{
        record.base=Object.fromEntries(Object.keys(ENTITIES).map(name=>[name,copy(bootstrap[name])]));
        record.user=publicUser(bootstrap.user);record.lastSync=bootstrap.serverTime || new Date().toISOString();
        return record;
      });
      if(active(id,token)) {
        status.online=true;status.requiresLogin=false;status.lastSync=owner.lastSync;
        status.error=owner.queue.some(operation=>operation.issue)?'Some saved changes need review before they can sync.':null;
        announce();changed();
      }
    } catch(failure) {
      if(active(id,token)) {
        if(failure.status===401 || failure.status===403){status.online=true;status.requiresLogin=true;status.error='Sign in to the same account to sync your saved changes.';}
        else if(!failure.status || failure.status>=500){status.online=false;status.error='The server is unavailable. Saved changes will sync when it can be reached again.';}
        else {status.online=true;status.error=failure.message;}
      }
    } finally {
      await store.releaseLease(instanceId).catch(()=>{});
      if(active(id,token)){status.syncing=false;notify();}
    }
    return getState();
  }

  function sync() {
    if(flight)return flight;
    flight=synchronize().finally(()=>{flight=null;});
    return flight;
  }

  async function request(path,options={}) {
    await initialize();
    if(!owner || accountChanged)throw error(401,'Sign in before accessing your library.');
    const id=owner.id,token=epoch;
    const url=new URL(path,globalThis.location.origin);
    if(url.origin!==globalThis.location.origin)throw error(400,'Offline requests must stay on this installation.');
    if(!status.supported){
      const result=await fetchJson(path,options,id);
      if(!active(id,token))throw error(401,'The account changed. Sign in again.');
      return result;
    }
    const route=url.pathname.match(/^\/api\/(exercises|routines|schedules|sessions)(?:\/([^/]+))?$/);
    const method=(options.method || 'GET').toUpperCase();
    const loaded=await store.getOwner(id);
    if(!active(id,token) || !loaded)throw error(401,'The account changed. Sign in again.');
    owner=loaded;
    const snapshot=project(owner);
    if(url.pathname==='/api/records' && method==='GET')return {records:computeRecords(snapshot.sessions),summary:computeSummary(snapshot.sessions,{from:url.searchParams.get('from'),to:url.searchParams.get('to')})};
    if(!route)throw error(400,'This action requires an online connection.');
    const [,collection,recordId]=route,entity=ENTITIES[collection];
    if(method==='GET') {
      if(recordId){const record=snapshot[collection].find(record=>record.id===recordId);if(!record)throw error(404,'Record not found.');return {[entity]:copy(record)};}
      return {[collection]:copy(filtered(snapshot,collection,url.searchParams))};
    }
    if(!['POST','PUT','DELETE'].includes(method)||(method==='POST'&&recordId)||(method!=='POST'&&!recordId))throw error(405,'Unsupported record operation.');
    let value={};
    if(method!=='DELETE') {
      try {value=typeof options.body==='string'?JSON.parse(options.body):options.body;}catch{throw error(400,'Provide valid JSON.');}
    }
    const entityId=recordId || uuid();
    if(!UUID.test(entityId))throw error(400,'Invalid record identity.');
    const operationId=uuid();
    let localRecord;
    try {
      const saved=await store.mutateOwner(id,record=>{
        if(!record)throw error(401,'The offline account is no longer available.');
        const currentSnapshot=project(record);
        const previous=currentSnapshot[collection].find(value=>value.id===entityId);
        if(method!=='POST'&&!previous)throw error(404,'Record not found.');
        const troubled=record.queue.find(operation=>operation.entity===entity&&operation.entityId===entityId&&operation.issue);
        if(troubled?.issue.status==='conflict')throw error(409,'Resolve this record’s sync conflict before editing it again. Your local changes are still saved.');
        if(method==='DELETE' && entity==='exercise' && currentSnapshot.routines.some(routine=>routine.items.some(item=>item.exerciseId===entityId)))throw error(409,'Remove this exercise from its routines before deleting it.');
        const suppliedRevision=options.baseRevision ?? (method!=='POST'?value?.revision:undefined);
        if(suppliedRevision!==undefined && (!Number.isSafeInteger(suppliedRevision)||suppliedRevision<1))throw error(400,'The original record revision is invalid. Reload the record before editing.');
        let baseRevision=suppliedRevision ?? previous?.revision ?? 0;
        const troubledPosition=troubled?record.queue.findIndex(operation=>operation.id===troubled.id):-1;
        if(troubled){baseRevision=troubled.baseRevision;record.queue=record.queue.filter(operation=>operation.entity!==entity||operation.entityId!==entityId);}
        localRecord=method==='DELETE'?null:buildRecord(entity,entityId,value,previous,currentSnapshot);
        const operation={id:operationId,entity,action:method==='DELETE'?'delete':'upsert',entityId,baseRevision,value:localRecord?copy(localRecord):null};
        if(troubled)record.queue.splice(Math.max(0,troubledPosition),0,operation);else record.queue.push(operation);
        return record;
      });
      if(active(id,token))owner=saved;
    } catch(failure) {
      if(!failure.status){const message='This device could not save the change. Free browser storage or export pending work, then try again.';if(active(id,token)){status.error=message;notify();}throw error(507,message);}
      throw failure;
    }
    if(!active(id,token))throw error(401,'The account changed; this change remains saved under its original account.');
    notify();announce();changed();
    if(status.online && globalThis.navigator?.onLine!==false && !status.requiresLogin)await sync();
    const saved=await store.getOwner(id);
    if(!active(id,token) || !saved)throw error(401,'The account changed; this change remains saved under its original account.');
    owner=saved;
    const pending=owner.queue.find(operation=>operation.id===operationId);
    if(pending?.issue)throw error(pending.issue.status==='conflict'?409:400,pending.issue.message);
    if(method==='DELETE')return {ok:true,_pending:Boolean(pending)};
    const projected=project(owner)[collection].find(record=>record.id===entityId);
    return {[entity]:copy(projected || {...localRecord,revision:(localRecord.revision || 0)+1,_pending:true})};
  }

  async function getConflicts() {
    await initialize();
    if(!owner || !store)return [];
    const id=owner.id,token=epoch;
    const loaded=await store.getOwner(id);
    if(!active(id,token))return [];
    owner=loaded;
    return (loaded?.queue || []).filter(operation=>operation.issue).map(operation=>({
      operationId:operation.id,entity:operation.entity,entityId:operation.entityId,message:operation.issue.message,
      localValue:copy(operation.value),serverRecord:copy(operation.issue.serverRecord),serverRevision:operation.issue.serverRevision,
    }));
  }

  async function resolveConflict(operationId,choice) {
    await initialize();
    if(!owner || !store)throw error(401,'Sign in to review pending changes.');
    if(!['server','mine'].includes(choice))throw error(400,'Choose the server version or your local version.');
    const id=owner.id,token=epoch;
    await updateOwner(id,token,record=>{
      const index=record.queue.findIndex(operation=>operation.id===operationId&&operation.issue);
      if(index<0)throw error(404,'That sync issue has already been resolved.');
      const first=record.queue[index],issue=first.issue;
      const related=record.queue.filter(operation=>operation.entity===first.entity&&operation.entityId===first.entityId);
      const last=related.at(-1);
      record.queue=record.queue.filter(operation=>operation.entity!==first.entity||operation.entityId!==first.entityId);
      const collection=COLLECTIONS[first.entity];
      if(issue.serverRecord!==undefined){record.base[collection]=record.base[collection].filter(value=>value.id!==first.entityId);if(issue.serverRecord)record.base[collection].push(copy(issue.serverRecord));}
      if(choice==='mine')record.queue.splice(index,0,{id:uuid(),entity:first.entity,action:last.action,entityId:first.entityId,baseRevision:issue.serverRevision ?? first.baseRevision,value:copy(last.value)});
      return record;
    });
    if(!active(id,token))throw error(401,'The account changed. Sign in again.');
    status.error=null;notify();announce();changed();
    if(globalThis.navigator?.onLine!==false)await sync();
  }

  async function exportPending() {
    await initialize();
    const id=owner?.id,token=epoch;
    const loaded=id&&store?await store.getOwner(id):owner;
    if(token!==epoch || owner?.id!==id)throw error(401,'The account changed. Export from the matching account.');
    if(loaded)owner=loaded;
    return JSON.stringify({format:'adwa-pending-v1',exportedAt:new Date().toISOString(),owner:loaded?.user ?? null,clientId,operations:loaded?.queue || []},null,2);
  }

  async function clearUser({discardPending=false}={}) {
    await initialize();
    const id=owner?.id,token=epoch;
    const current=()=>token===epoch && owner?.id===id;
    if(flight)await flight.catch(()=>{});
    if(!current())throw error(401,'The account changed. Sign out from the current account.');
    const loaded=id&&store?await store.getOwner(id):owner;
    if(!current())throw error(401,'The account changed. Sign out from the current account.');
    if(loaded?.queue.length&&!discardPending)throw error(409,'Saved changes are still pending. Sync or export them before signing out, or explicitly discard them.');
    const clearedToken=++epoch;
    owner=null;accountChanged=false;status.syncing=false;
    if(id&&store)await store.clearOwner(id,()=>epoch===clearedToken && !owner);
    if(epoch!==clearedToken)return;
    status.requiresLogin=false;status.lastSync=null;status.error=status.supported?null:status.error;
    broadcast?.postMessage({kind:'owner',ownerId:null});notify();changed();
  }

  broadcast?.addEventListener('message',async event=>{
    if(!store || !owner)return;
    if(event.data.kind==='owner' && event.data.ownerId!==owner.id){++epoch;accountChanged=true;status.syncing=false;status.requiresLogin=true;status.error='The account changed in another tab. Sign in again.';notify();return;}
    if(event.data.kind==='data' && event.data.ownerId===owner.id){
      const id=owner.id,token=epoch;
      const loaded=await store.getOwner(id);
      if(loaded && active(id,token)){owner=loaded;status.lastSync=loaded.lastSync;notify();changed();}
    }
  });
  globalThis.addEventListener?.('offline',()=>{status.online=false;notify();});
  const reconnect=()=>{if(owner&&!accountChanged)sync().catch(()=>{});};
  globalThis.addEventListener?.('online',reconnect);
  globalThis.addEventListener?.('focus',()=>{if(!globalThis.document?.hidden)reconnect();});
  globalThis.document?.addEventListener('visibilitychange',()=>{if(!document.hidden)reconnect();});

  return {initialize,getState,getCachedUser:async()=>{await initialize();return owner&&!accountChanged?copy(owner.user):null;},setUser,request,sync,getConflicts,resolveConflict,exportPending,clearUser};
}
