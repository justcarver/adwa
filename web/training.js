export function createTrainingUI(helpers) {
  const { api, modal, openModal, closeModal, modalHead, esc, field, area, errBlock, formError, busy, toast,
    getExercises, getRoutines, getView, getUserId, onSaved } = helpers;
  const $ = (selector, root = modal) => root.querySelector(selector);
  const $$ = (selector, root = modal) => [...root.querySelectorAll(selector)];
  const units = { km: 1000, mi: 1609.344, m: 1 };
  let selectedDate = dayString(new Date());
  let schedules = [];
  let sessions = [];
  let draft = null;
  let generation = 0;
  let saving = false;
  let currentTarget;

  function uuid() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    return [...bytes].map((value, i) => `${[4,6,8,10].includes(i)?'-':''}${value.toString(16).padStart(2,'0')}`).join('');
  }
  function dayString(date) {
    return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
  }
  function localStamp(date) { return `${dayString(date)}T${String(date.getHours()).padStart(2,'0')}:${String(date.getMinutes()).padStart(2,'0')}`; }
  function dateLabel(value, options = {}) {
    return new Date(`${value}T12:00:00`).toLocaleDateString(undefined,{month:'short',day:'numeric',...options});
  }
  function offsetDay(value, amount) { const date=new Date(`${value}T12:00:00`); date.setDate(date.getDate()+amount); return dayString(date); }
  function distance(value) {
    if (value == null) return '—';
    return value >= 1000 ? `${Number((value/1000).toFixed(3)).toLocaleString()} km` : `${Number(value.toFixed(1)).toLocaleString()} m`;
  }
  function duration(value) {
    if (value == null) return '—';
    const hours = Math.floor(value/3600), minutes = Math.floor(value%3600/60), seconds = value%60;
    return hours ? `${hours}:${String(minutes).padStart(2,'0')}:${String(seconds).padStart(2,'0')}` : `${minutes}:${String(seconds).padStart(2,'0')}`;
  }
  function prescription(item) {
    const parts = [`${item.sets ?? 1} sets`];
    if (item.reps != null) parts.push(`${item.reps} reps`);
    if (item.weightKg != null) parts.push(`${item.weightKg} kg`);
    if (item.durationSeconds != null) parts.push(duration(item.durationSeconds));
    if (item.distanceMeters != null) parts.push(distance(item.distanceMeters));
    if (item.steps != null) parts.push(`${item.steps.toLocaleString()} steps`);
    return parts.join(' · ');
  }
  function metrics(set) {
    const parts=[];
    if(set.reps!=null)parts.push(`${set.reps} reps`);
    if(set.weightKg!=null)parts.push(`${set.weightKg} kg`);
    if(set.durationSeconds!=null)parts.push(duration(set.durationSeconds));
    if(set.distanceMeters!=null)parts.push(distance(set.distanceMeters));
    if(set.steps!=null)parts.push(`${set.steps.toLocaleString()} steps`);
    return parts.join(' · ') || 'No measurements';
  }
  function head(eyebrow, title, description, action = '') {
    return `<section class="training-intro"><div><p class="eyebrow">${esc(eyebrow)}</p><h1>${esc(title)}</h1><p class="muted">${esc(description)}</p></div>${action}</section>`;
  }
  function action(label, name, extra = '', className = 'secondary') {
    return `<button type="button" class="button ${className}" data-training-action="${name}" ${extra}>${esc(label)}</button>`;
  }
  async function render(view, target) {
    currentTarget = target;
    const token = ++generation, owner = getUserId();
    target.innerHTML = '<div class="loading-state" role="status"><span class="spinner"></span>Loading your training…</div>';
    try {
      const [planData, sessionData] = await Promise.all([api('/api/schedules'),api('/api/sessions')]);
      if (token !== generation || !target.isConnected || getView() !== view || owner !== getUserId()) return;
      schedules = planData.schedules; sessions = sessionData.sessions;
      if (view === 'plan') renderPlan(target);
      else if (view === 'history') renderHistory(target);
      else await renderRecords(target, token, owner);
    } catch (error) {
      if (token !== generation || !target.isConnected || owner !== getUserId()) return;
      target.innerHTML = `${head('YOUR TRAINING','Your training is still here.','We could not load this view.')}<p class="form-error" role="alert">${esc(error.message)}</p>${action('Try again','reload')}`;
    }
  }
  function renderPlan(target) {
    const start = offsetDay(selectedDate,-((new Date(`${selectedDate}T12:00:00`).getDay()+6)%7));
    const dates = Array.from({length:7},(_,i)=>offsetDay(start,i));
    const today = dayString(new Date());
    const entries = schedules.filter(plan=>plan.scheduledDate===selectedDate).sort((a,b)=>(a.scheduledTime||'').localeCompare(b.scheduledTime||''));
    target.innerHTML = `${head('MAKE SOME ROOM','Plan your next session.','A routine, a walk, or a run. Give it a day and make it yours.',action('Plan a workout','new-plan','','primary'))}
      <div class="plan-toolbar"><label class="field"><span>Workout day</span><input id="plan-date" type="date" value="${selectedDate}" required></label><div class="toolbar-actions">${action('Previous week','week','data-shift="-7"')}${action('Today','today')}${action('Next week','week','data-shift="7"')}</div></div>
      <nav class="week-grid" aria-label="Workout week">${dates.map(date=>`<button type="button" data-training-action="day" data-date="${date}" class="week-day ${date===selectedDate?'selected':''}" ${date===selectedDate?'aria-current="date"':''}><span>${esc(new Date(`${date}T12:00:00`).toLocaleDateString(undefined,{weekday:'short'}))}</span><strong>${new Date(`${date}T12:00:00`).getDate()}</strong><small>${schedules.filter(plan=>plan.scheduledDate===date).length} planned${date===today?' · today':''}</small></button>`).join('')}</nav>
      <section class="day-plans" aria-label="Plans for selected day"><div class="training-section-title"><h2>${esc(dateLabel(selectedDate,{weekday:'long',year:'numeric'}))}</h2><span class="muted">${entries.length} ${entries.length===1?'plan':'plans'}</span></div>${entries.length?entries.map(planCard).join(''):`<div class="training-empty"><h3>A little room to move.</h3><p>Plan a saved routine, or add a walk, run, or other workout by name.</p>${action('Add a plan','new-plan','','primary')}</div>`}</section>`;
    $('#plan-date',target).addEventListener('change',event=>{if(event.target.value){selectedDate=event.target.value;renderPlan(target);}});
  }
  function planCard(plan) {
    const status=plan.status || 'planned';
    return `<article class="plan-card"><div class="plan-card-heading"><div><span class="training-status status-${esc(status)}">${esc(status)}</span><h3>${esc(plan.title)}</h3><p class="muted">${plan.scheduledTime?esc(plan.scheduledTime):'Any time'}${plan.routineSnapshot?` · ${plan.routineSnapshot.items?.length || 0} movements`:''}</p></div>${action('Edit','edit-plan',`data-id="${esc(plan.id)}"`)}</div>${plan.notes?`<p class="preserve-lines">${esc(plan.notes)}</p>`:''}${plan.routineSnapshot?.items?.length?`<p class="plan-preview">${plan.routineSnapshot.items.map(item=>esc(item.exercise?.name||item.exerciseName||'Movement')).join(' · ')}</p>`:''}<div class="training-card-actions">${action('Log performance','log-plan',`data-id="${esc(plan.id)}"`,'primary')}${status==='planned'?action('Skip','skip-plan',`data-id="${esc(plan.id)}"`):action('Mark planned','reopen-plan',`data-id="${esc(plan.id)}"`)}${action('Delete plan','delete-plan',`data-id="${esc(plan.id)}"`,'danger')}</div></article>`;
  }
  function renderHistory(target) {
    const sorted=[...sessions].sort((a,b)=>b.performedAt.localeCompare(a.performedAt));
    target.innerHTML = `${head('THE WORK YOU DID','Every session counts.','Record what actually happened. Your completed history stays separate from routine templates.',action('Log a workout','new-session','','primary'))}
      <div class="quick-activities"><span>Out for some movement?</span>${action('Log a walk','quick-activity','data-activity="walk"')}${action('Log a run','quick-activity','data-activity="run"')}</div>
      <div class="training-section-title"><h2>Completed sessions</h2><span class="muted">${sorted.length} ${sorted.length===1?'session':'sessions'}</span></div>
      ${sorted.length?`<div class="history-list">${sorted.map(session=>`<article class="history-card"><button type="button" class="history-open" data-training-action="session-detail" data-id="${esc(session.id)}"><span class="eyebrow">${esc(dateLabel(session.localDate,{year:'numeric'}))}</span><h3>${esc(session.title)}</h3><p>${session.items.length} movements · ${session.items.reduce((sum,item)=>sum+item.sets.filter(set=>set.completed!==false).length,0)} completed sets</p><p class="muted">${session.items.map(item=>esc(item.exerciseName)).join(' · ')}</p></button><div class="training-card-actions">${action('View','session-detail',`data-id="${esc(session.id)}"`)}${action('Correct log','edit-session',`data-id="${esc(session.id)}"`)}</div></article>`).join('')}</div>`:`<div class="training-empty"><h3>Your first completed session starts here.</h3><p>Log weights, reps, timed work, steps, or distance. Planned targets are reminders; actual measurements are yours to enter.</p>${action('Log a workout','new-session','','primary')}</div>`}`;
  }
  async function renderRecords(target, token, owner) {
    const data=await api('/api/records');
    if(token!==generation || !target.isConnected || owner!==getUserId() || getView()!=='records')return;
    const {records,summary}=data;
    target.innerHTML=`${head('LOOK AT YOU GO','Your personal records.','Best completed efforts from your logs. Correcting or deleting a log updates these results.')}
      <section class="summary-grid" aria-label="Logged activity totals"><div><span>Completed sessions</span><strong>${summary.sessionCount.toLocaleString()}</strong></div><div><span>Logged steps</span><strong>${summary.totalSteps.toLocaleString()}</strong></div><div><span>Logged distance</span><strong>${distance(summary.totalDistanceMeters)}</strong></div><div><span>Recorded movement time</span><strong>${duration(summary.totalDurationSeconds)}</strong></div></section>
      <p class="field-help">Totals include completed sets. Steps and distance are manually entered; recorded movement time excludes unlogged rest.</p>
      ${dailyChart(summary.daily)}
      <section class="record-list" aria-label="All-time exercise records">${records.length?records.map(recordCard).join(''):'<div class="training-empty"><h3>Make a little history.</h3><p>Complete and save a workout to start seeing your records here.</p></div>'}</section>`;
  }
  function dailyChart(daily) {
    const days=daily.slice(-14);
    if(!days.length)return '';
    const max=Math.max(...days.map(day=>day.distanceMeters),1);
    return `<section class="activity-overview"><h2>Recent activity days</h2><p class="muted">Distance on your last ${days.length} logged ${days.length===1?'day':'days'}.</p><svg class="activity-chart" viewBox="0 0 700 140" role="img" aria-label="Logged distance by day">${days.map((day,index)=>{const width=660/days.length;const height=100*day.distanceMeters/max;return `<g><title>${esc(day.date)}: ${esc(distance(day.distanceMeters))}</title><rect x="${20+index*width}" y="${110-height}" width="${Math.max(6,width-10)}" height="${Math.max(1,height)}" rx="3"></rect><text x="${22+index*width}" y="132">${esc(day.date.slice(5))}</text></g>`;}).join('')}</svg><div class="table-scroll"><table class="activity-table"><caption class="sr-only">Recent activity totals</caption><thead><tr><th scope="col">Day</th><th scope="col">Sessions</th><th scope="col">Steps</th><th scope="col">Distance</th></tr></thead><tbody>${[...days].reverse().map(day=>`<tr><th scope="row">${esc(dateLabel(day.date))}</th><td>${day.sessionCount}</td><td>${day.steps.toLocaleString()}</td><td>${distance(day.distanceMeters)}</td></tr>`).join('')}</tbody></table></div></section>`;
  }
  function best(label,entry,format) {
    return entry?`<div class="record-metric"><span>${esc(label)}</span><strong>${esc(format(entry.value))}</strong><button type="button" class="text-button" data-training-action="session-detail" data-id="${esc(entry.sessionId)}">View source log</button></div>`:'';
  }
  function recordCard(record) {
    return `<article class="record-card"><h3>${esc(record.exerciseName)}</h3><div class="record-metrics">${best('Heaviest recorded weight',record.maxWeight,value=>`${value} kg`)}${best('Most reps in one set',record.maxReps,value=>`${value} reps`)}${best('Longest timed effort',record.maxDuration,duration)}${best('Farthest single effort',record.maxDistance,distance)}${best('Most steps in one effort',record.maxSteps,value=>value.toLocaleString())}</div>${record.fastestTimes.length?`<h4>Fastest time at each distance</h4><ul class="fastest-list">${record.fastestTimes.map(effort=>`<li><div><strong>${distance(effort.distanceMeters)} · ${duration(effort.durationSeconds)}</strong><span>${duration(Math.round(effort.paceSecondsPerKm))} / km · ${esc(dateLabel(sessions.find(session=>session.id===effort.sessionId)?.localDate || effort.performedAt.slice(0,10)))}</span></div>${action('View log','session-detail',`data-id="${esc(effort.sessionId)}"`)}</li>`).join('')}</ul>`:''}</article>`;
  }

  function openSchedule(record, routine) {
    draft={kind:'schedule',record, title:record?.title || routine?.name || '',scheduledDate:record?.scheduledDate || selectedDate,
      scheduledTime:record?.scheduledTime || '',notes:record?.notes || '',routineId:record?.routineId || routine?.id || '',status:record?.status || 'planned'};
    openModal(`${modalHead('GIVE IT A DAY',record?'Edit your plan':'Plan a workout')}<form id="schedule-form" class="editor-form training-form">
      <label class="field"><span>Saved routine (optional)</span><select name="routineId" id="schedule-routine"><option value="">Ad-hoc workout, walk, or run</option>${getRoutines().map(value=>`<option value="${esc(value.id)}" ${draft.routineId===value.id?'selected':''}>${esc(value.name)}</option>`).join('')}${draft.routineId && !getRoutines().some(value=>value.id===draft.routineId)?`<option value="${esc(draft.routineId)}" selected>Original routine (snapshot retained)</option>`:''}</select></label>
      ${field('Workout name *','title',draft.title,'required maxlength="120" placeholder="e.g. Evening walk"')}
      <div class="form-grid">${field('Workout day *','scheduledDate',draft.scheduledDate,'required','date')}${field('Time (optional)','scheduledTime',draft.scheduledTime,'','time')}</div>
      <label class="field"><span>Status</span><select name="status">${['planned','completed','skipped'].map(value=>`<option value="${value}" ${draft.status===value?'selected':''}>${value}</option>`).join('')}</select></label>
      ${area('Plan notes','notes',draft.notes,'maxlength="10000"')}
      <p class="field-help">The selected routine is captured in this plan. Later template edits do not change the saved plan.</p>${errBlock()}<div class="modal-actions">${action('Cancel','close')}<button class="button primary" type="submit">${record?'Save plan':'Add plan'}</button></div></form>`);
    $('#schedule-routine').addEventListener('change',event=>{const routine=getRoutines().find(value=>value.id===event.target.value);if(routine && !$('#schedule-form [name=title]').value.trim())$('#schedule-form [name=title]').value=routine.name;});
    $('#schedule-form').addEventListener('submit',saveSchedule);
  }
  async function saveSchedule(event) {
    event.preventDefault();if(saving)return;
    const form=event.currentTarget, values=Object.fromEntries(new FormData(form)), record=draft.record;
    const routine=getRoutines().find(value=>value.id===values.routineId);
    const value={...record,...values,title:values.title.trim(),routineId:values.routineId || null,scheduledTime:values.scheduledTime || null,
      routineSnapshot:record?.routineId===values.routineId?record.routineSnapshot:routine?structuredClone(routine):null};
    saving=true;busy(form,true);
    try {await api(`/api/schedules${record?`/${record.id}`:''}`,{method:record?'PUT':'POST',body:JSON.stringify(value)});saving=false;closeModal();await onSaved('plan');toast('Plan saved.');}
    catch(error){saving=false;formError(form,error);busy(form,false);}
  }
  function blankSet() {return {id:uuid(),reps:null,weightKg:null,durationSeconds:null,distanceMeters:null,steps:null,completed:true,distanceUnit:'km'};}
  function sessionItem(exercise, prescribed) {
    return {id:uuid(),exerciseId:exercise.id,exerciseName:exercise.name,exerciseSnapshot:structuredClone(exercise),prescribed,
      sets:Array.from({length:Math.max(1,Math.min(100,prescribed?.sets || 1))},blankSet)};
  }
  function openSession({record=null,schedule=null,routine=null,exercise=null}={}) {
    const template=schedule?.routineSnapshot || routine;
    let items=record?structuredClone(record.items).map(item=>({...item,sets:item.sets.map(set=>({...set,distanceUnit:'km'}))})):
      template?.items?.map(item=>sessionItem(item.exercise,item)) || [];
    if(exercise)items=[sessionItem(exercise)];
    if(schedule && !items.length){const match=getExercises().find(value=>value.name.toLowerCase()===schedule.title.trim().toLowerCase());if(match)items=[sessionItem(match)];}
    const date=record?new Date(record.performedAt):new Date();
    draft={kind:'session',record,schedule,title:record?.title || schedule?.title || routine?.name || exercise?.name || '',
      performedLocal:localStamp(date),localDate:record?.localDate || dayString(date),notes:record?.notes || '',scheduleId:record?.scheduleId || schedule?.id || null,items};
    renderSessionEditor();
  }
  function renderSessionEditor() {
    openModal(`${modalHead('RECORD THE WORK YOU DID',draft.record?'Correct completed session':'Log completed workout')}<form id="session-form" class="editor-form training-form">
      ${field('Session name *','title',draft.title,'required maxlength="120"')}
      <div class="form-grid">${field('Performed at *','performedLocal',draft.performedLocal,'required','datetime-local')}${field('Workout day *','localDate',draft.localDate,'required','date')}</div>
      ${area('Session notes','notes',draft.notes,'maxlength="10000"')}
      <p class="actual-help">Enter actual performance below. Targets are shown as a reminder and are never copied into your measurements. Steps and distance are manual entries.</p>
      <div id="session-items">${draft.items.map((item,index)=>sessionEditorItem(item,index)).join('') || '<p class="builder-empty">Choose an exercise below to start your log.</p>'}</div>
      <div class="exercise-picker"><label class="field"><span>Add an exercise</span><select id="session-exercise-picker"><option value="">Choose from your library…</option>${getExercises().map(value=>`<option value="${esc(value.id)}">${esc(value.name)}</option>`).join('')}</select></label>${action('Add movement','session-add-item')}</div>
      ${errBlock()}<div class="modal-actions">${action('Cancel','close')}<button class="button primary" type="submit" id="session-save">${draft.record?'Save corrections':'Save completed session'}</button></div></form>`,true);
    $('#session-form').addEventListener('submit',saveSession);
    $$('.set-distance-unit').forEach(select=>select.addEventListener('change',event=>{
      captureSession();const [itemIndex,setIndex]=event.target.dataset.position.split(':').map(Number);draft.items[itemIndex].sets[setIndex].distanceUnit=event.target.value;renderSessionEditor();
    }));
  }
  function numericField(label,name,value,min,max,extra='') {return field(label,name,value ?? '',`min="${min}" max="${max}" inputmode="numeric" ${extra}`,'number');}
  function sessionEditorItem(item,index) {
    return `<fieldset class="session-item" data-session-item="${index}"><legend>${esc(item.exerciseName)}</legend><div class="session-item-tools">${action('Move up','session-up',`data-index="${index}" ${index===0?'disabled':''}`)}${action('Move down','session-down',`data-index="${index}" ${index===draft.items.length-1?'disabled':''}`)}${action('Remove movement','session-remove-item',`data-index="${index}"`,'danger')}</div>
      ${item.prescribed?`<p class="prescribed-target">Planned target: ${esc(prescription(item.prescribed))}${item.prescribed.notes?` · ${esc(item.prescribed.notes)}`:''}</p>`:''}
      ${item.sets.map((set,setIndex)=>`<fieldset class="actual-set" data-session-set="${setIndex}"><legend>${item.exerciseSnapshot?.activityType==='walk'||item.exerciseSnapshot?.activityType==='run'?'Effort':'Set'} ${setIndex+1}</legend><div class="actual-grid">
        ${numericField('Reps','reps',set.reps,1,10000,'step="1"')}${numericField('Weight (kg)','weightKg',set.weightKg,0,2000,'step="0.01" inputmode="decimal"')}
        ${numericField('Time (minutes)','durationMinutes',set.durationSeconds==null?'':Math.floor(set.durationSeconds/60),0,10080,'step="1"')}${numericField('Extra seconds','durationSeconds',set.durationSeconds==null?'':set.durationSeconds%60,0,59,'step="1"')}
        <label class="field"><span>Distance</span><input type="number" name="distanceValue" min="0.001" max="10000000" step="any" inputmode="decimal" value="${set.distanceMeters==null?'':Number((set.distanceMeters/units[set.distanceUnit]).toFixed(5))}"></label>
        <label class="field"><span>Distance unit</span><select class="set-distance-unit" name="distanceUnit" data-position="${index}:${setIndex}">${[['km','Kilometers'],['mi','Miles'],['m','Meters']].map(([value,label])=>`<option value="${value}" ${set.distanceUnit===value?'selected':''}>${label}</option>`).join('')}</select></label>
        ${numericField('Steps','steps',set.steps,1,1000000,'step="1"')}
      </div><div class="set-completion"><label><input type="checkbox" name="completed" ${set.completed!==false?'checked':''}> Completed effort</label>${action('Remove set','session-remove-set',`data-index="${index}" data-set="${setIndex}" ${item.sets.length===1?'disabled':''}`,'danger')}</div></fieldset>`).join('')}
      ${action('Add actual set','session-add-set',`data-index="${index}" ${item.sets.length>=100?'disabled':''}`)}</fieldset>`;
  }
  function captureSession() {
    const form=$('#session-form');if(!form || draft?.kind!=='session')return;
    for(const name of ['title','performedLocal','localDate','notes'])draft[name]=$(`:scope > .field [name="${name}"], :scope > .form-grid .field [name="${name}"]`,form).value;
    $$('[data-session-item]').forEach(node=>{
      const item=draft.items[Number(node.dataset.sessionItem)];
      $$('[data-session-set]',node).forEach(setNode=>{
        const set=item.sets[Number(setNode.dataset.sessionSet)];
        const input=name=>$(`[name="${name}"]`,setNode);
        for(const name of ['reps','weightKg','steps'])set[name]=input(name).value===''?null:Number(input(name).value);
        const minutes=input('durationMinutes').value, seconds=input('durationSeconds').value;
        set.durationSeconds=minutes===''&&seconds===''?null:Number(minutes||0)*60+Number(seconds||0);
        set.distanceMeters=input('distanceValue').value===''?null:Math.round(Number(input('distanceValue').value)*units[set.distanceUnit]);
        set.completed=input('completed').checked;
      });
    });
  }
  async function saveSession(event) {
    event.preventDefault();if(saving)return;
    const form=event.currentTarget;captureSession();
    if(!draft.items.length){formError(form,new Error('Add at least one exercise.'));return;}
    if(!draft.items.some(item=>item.sets.some(set=>set.completed&&['reps','weightKg','durationSeconds','distanceMeters','steps'].some(name=>set[name]>0)))){formError(form,new Error('Record at least one positive measurement in a completed effort.'));return;}
    const value={revision:draft.record?.revision,title:draft.title.trim(),performedAt:new Date(draft.performedLocal).toISOString(),localDate:draft.localDate,notes:draft.notes,scheduleId:draft.scheduleId,
      items:draft.items.map(({id,exerciseId,exerciseName,exerciseSnapshot,sets})=>({id,exerciseId,exerciseName,exerciseSnapshot,sets:sets.map(({distanceUnit,...set})=>set)}))};
    const record=draft.record, plan=draft.schedule;
    saving=true;busy(form,true,'Saving session…');
    try {
      await api(`/api/sessions${record?`/${record.id}`:''}`,{method:record?'PUT':'POST',body:JSON.stringify(value)});
      let planWarning='';
      if(plan && plan.status!=='completed'){
        try{await api(`/api/schedules/${plan.id}`,{method:'PUT',body:JSON.stringify({...plan,status:'completed'})});}
        catch{planWarning=' The session is saved; the plan status still needs updating.';}
      }
      saving=false;closeModal();await onSaved('history');toast(`Completed session saved.${planWarning}`);
    }catch(error){saving=false;formError(form,error);busy(form,false);}
  }
  function sessionDetails(record) {
    openModal(`${modalHead('COMPLETED SESSION',record.title)}<div class="detail-body"><p>${esc(dateLabel(record.localDate,{year:'numeric'}))} · ${esc(new Date(record.performedAt).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}))}</p>${record.notes?`<p class="preserve-lines session-detail-notes">${esc(record.notes)}</p>`:''}${record.items.map(item=>`<section class="session-detail-item"><h3>${esc(item.exerciseName)}</h3><ol>${item.sets.map(set=>`<li class="${set.completed===false?'incomplete-effort':''}">${esc(metrics(set))}${set.completed===false?' · not completed':''}</li>`).join('')}</ol>${item.exerciseSnapshot?.instructions?`<details><summary>Saved movement instructions</summary><p class="preserve-lines">${esc(item.exerciseSnapshot.instructions)}</p></details>`:''}</section>`).join('')}<p class="field-help">These movement details belong to this historical log. Editing a routine or exercise does not rewrite them.</p></div><div class="modal-actions">${action('Delete log','delete-session',`data-id="${esc(record.id)}"`,'danger')}${action('Correct this log','edit-session',`data-id="${esc(record.id)}"`,'primary')}</div>`,true);
  }
  async function removeRecord(kind,id) {
    const record=(kind==='schedules'?schedules:sessions).find(value=>value.id===id);if(!record)return;
    if(!confirm(`Delete “${record.title}”? ${kind==='sessions'?'Its performance will be removed from your records.':'Completed session history will be kept.'}`))return;
    try{await api(`/api/${kind}/${id}`,{method:'DELETE',baseRevision:record.revision});closeModal();await onSaved(kind==='sessions'?'history':'plan');toast(kind==='sessions'?'Completed log deleted.':'Plan deleted.');}catch(error){toast(error.message);}
  }
  async function handleAction(event) {
    const button=event.target.closest('[data-training-action]');if(!button || button.disabled)return;
    const name=button.dataset.trainingAction,id=button.dataset.id;
    if(name==='close'){closeModal();return;}
    if(name==='new-plan'){openSchedule();return;}
    if(name==='edit-plan'){const record=schedules.find(value=>value.id===id);if(record)openSchedule(record);return;}
    if(name==='log-plan'){const schedule=schedules.find(value=>value.id===id);if(schedule)openSession({schedule});return;}
    if(name==='new-session'){openSession();return;}
    if(name==='quick-activity'){
      const exercise=getExercises().find(value=>value.activityType===button.dataset.activity || value.name.toLowerCase()===button.dataset.activity);
      if(exercise)openSession({exercise});else toast('Add or restore the walking/running exercise in your library first.');return;
    }
    if(name==='edit-session'||name==='session-detail'){
      const record=sessions.find(value=>value.id===id);if(record)name==='edit-session'?openSession({record}):sessionDetails(record);return;
    }
    if(name==='delete-plan'){removeRecord('schedules',id);return;}
    if(name==='delete-session'){removeRecord('sessions',id);return;}
    if(name==='skip-plan'||name==='reopen-plan'){
      const record=schedules.find(value=>value.id===id);if(!record)return;
      try{await api(`/api/schedules/${id}`,{method:'PUT',body:JSON.stringify({...record,status:name==='skip-plan'?'skipped':'planned'})});await onSaved('plan');toast('Plan updated.');}catch(error){toast(error.message);}return;
    }
    if(['day','today','week'].includes(name)){
      selectedDate=name==='day'?button.dataset.date:name==='today'?dayString(new Date()):offsetDay(selectedDate,Number(button.dataset.shift));
      if(currentTarget?.isConnected)renderPlan(currentTarget);return;
    }
    if(name==='reload'){if(currentTarget?.isConnected)render(getView(),currentTarget);return;}
    if(name.startsWith('session-') && draft?.kind==='session'){
      captureSession();const index=Number(button.dataset.index),setIndex=Number(button.dataset.set);
      if(name==='session-add-item'){
        const exercise=getExercises().find(value=>value.id===$('#session-exercise-picker').value);if(!exercise)return;
        if(draft.items.length>=100){toast('A session can contain up to 100 movements.');return;}draft.items.push(sessionItem(exercise));
      }else if(name==='session-remove-item')draft.items.splice(index,1);
      else if(name==='session-add-set')draft.items[index].sets.push(blankSet());
      else if(name==='session-remove-set')draft.items[index].sets.splice(setIndex,1);
      else if(name==='session-up'&&index>0)[draft.items[index-1],draft.items[index]]=[draft.items[index],draft.items[index-1]];
      else if(name==='session-down'&&index<draft.items.length-1)[draft.items[index+1],draft.items[index]]=[draft.items[index],draft.items[index+1]];
      renderSessionEditor();
    }
  }
  document.addEventListener('click',handleAction);
  return {render,planRoutine:routine=>openSchedule(null,routine),logRoutine:routine=>openSession({routine}),
    cancel(){draft=null;++generation;},canClose:()=>!saving};
}
