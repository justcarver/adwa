// Importing is deliberately a preview -> review -> explicit save workflow.
// Provider configuration and credentials stay on the server.
export function createImportFlow(helpers) {
  const {
    api, modal, openModal, closeModal, modalHead, icon, esc, field, area,
    parseLabels, errBlock, formError, busy, toast, getExercises, getUserId, onSaved,
  } = helpers;
  const $ = selector => modal.querySelector(selector);
  const $$ = selector => [...modal.querySelectorAll(selector)];
  let generation = 0;
  let controller;
  let flow = freshFlow();

  function freshFlow() {
    return { active:false, phase:'source', status:null, kind:'url', url:'', text:'', file:null, useAi:false, working:false, saving:false, draft:null, warnings:[], method:'' };
  }
  function cancel() {
    ++generation;
    controller?.abort();
    controller = null;
    flow = freshFlow();
  }
  function current(token, userId) {
    return token === generation && flow.active && getUserId() === userId;
  }
  async function open() {
    cancel();
    flow.active = true;
    const token = generation;
    const userId = getUserId();
    openModal(`${modalHead('BRING YOUR WORKOUT HOME', 'Import a workout')}<div class="import-loading" role="status"><span class="spinner"></span>Checking import options…</div>`, true);
    try {
      const status = await api('/api/imports/status');
      if (!current(token, userId)) return;
      flow.status = status;
      renderSource();
    } catch (error) {
      if (!current(token, userId)) return;
      openModal(`${modalHead('BRING YOUR WORKOUT HOME', 'Import a workout')}<div class="import-loading"><p class="form-error" role="alert">${esc(error.message)}</p><button type="button" class="button secondary" data-import-action="retry">Try again</button></div>`, true);
    }
  }

  function captureSource() {
    const form = $('#import-source-form');
    if (!form) return;
    const data = new FormData(form);
    flow.url = String(data.get('url') ?? flow.url ?? '');
    flow.text = String(data.get('text') ?? flow.text ?? '');
    flow.useAi = Boolean($('#import-use-ai')?.checked);
    const file = data.get('imageFile');
    if (file?.size) flow.file = file;
  }

  function sourceRequirements() {
    const status = flow.status;
    if (flow.kind === 'image' && (!status.enabled || !status.visionEnabled)) {
      return 'Photo import needs an enabled vision model. You can still paste text or import structured workout data without AI.';
    }
    if (flow.kind === 'video' && (!status.enabled || !status.videoEnabled)) {
      return 'Video import needs AI, a transcription model, and the server’s video tools. You can paste a video transcript in the Text tab and retain its source link.';
    }
    return '';
  }

  function statusPanel() {
    const status = flow.status;
    const enabled = status.enabled;
    const provider = status.mode === 'cloud' ? 'Cloud provider' : 'Local model';
    const remaining = Math.min(status.usage?.totalRemaining ?? 0, status.usage?.userRemaining ?? 0);
    return `<section class="import-provider" id="import-ai-status" aria-label="AI configuration">
      <div class="import-provider-title"><span class="status-dot ${enabled?'':'status-off'}"></span><strong>${enabled?provider:'AI is off'}</strong>${enabled?`<span class="import-model">${esc(status.model || '')}</span>`:''}</div>
      <p>${enabled?`${remaining} provider requests available to you today · resets at midnight UTC.`:'Structured workout data and simple exercise lists can be imported without a model.'}</p>
      ${enabled?`<p class="field-help">Daily limits: ${esc(status.limits?.perUserDaily ?? '—')} per account, ${esc(status.limits?.daily ?? '—')} across this instance. Failed requests can count too. Request limits are not a currency budget.</p>`:''}
      ${!enabled || sourceRequirements()?`<details class="import-config"><summary>About optional AI setup</summary><p>The instance owner controls the provider on the server. Set <code>ADWA_AI_MODE</code>, <code>ADWA_AI_BASE_URL</code>, and <code>ADWA_AI_MODEL</code>. Cloud providers also need an API key. Photo and video support must be enabled separately. Manual editing continues to work without AI.</p></details>`:''}
    </section>`;
  }

  function sourceFields() {
    if (flow.kind === 'image') {
      return `<label class="upload-zone import-photo">${icon('plus')}<span>Choose a workout screenshot or photo<small>PNG, JPEG, or WebP · up to 5 MB</small></span><input type="file" name="imageFile" id="import-image" accept="image/png,image/jpeg,image/webp" aria-label="Workout screenshot or photo" ${sourceRequirements()?'disabled':''}></label><p class="field-help" id="import-file-name">${esc(flow.file?.name || 'The photo is sent only when you press Extract.')}</p>${field('Original source link (optional)', 'url', flow.url, 'maxlength="2048" placeholder="https://…"', 'url')}`;
    }
    if (flow.kind === 'text') {
      return `${area('Workout text or structured JSON', 'text', flow.text, 'id="import-text" required maxlength="50000" rows="7" placeholder="Push-up: 3 x 12\nPlank: 3 x 45 sec"')}<p class="field-help">Simple exercise lists and structured workout data work without AI. For prose or a video transcript, opt into AI when a provider is available.</p>${field('Original source link (optional)', 'url', flow.url, 'maxlength="2048" placeholder="https://…"', 'url')}`;
    }
    return `${field(flow.kind==='video'?'Public video link':'Workout page link', 'url', flow.url, 'id="import-url" required maxlength="2048" placeholder="https://…"', 'url')}<p class="field-help">${flow.kind==='video'?'Short public clips are transcribed, then extracted into a workout. Restricted or sign-in-only videos may need a pasted transcript or screenshots instead.':'ADWA checks public workout data first. Optional AI can interpret page text when structured data is unavailable. Some sites may need pasted text or a screenshot.'}</p>`;
  }

  function renderSource() {
    const status = flow.status;
    const requirements = sourceRequirements();
    const calls = flow.kind === 'video' ? 2 : 1;
    const aiRequired = ['image','video'].includes(flow.kind);
    const remaining = Math.min(status.usage?.totalRemaining ?? 0, status.usage?.userRemaining ?? 0);
    const budgetBlocked = flow.useAi && remaining < calls;
    const disabled = flow.working || requirements || budgetBlocked || (aiRequired && !flow.useAi);
    const consent = status.mode === 'cloud'
      ? `Allow up to ${calls} ${calls===1?'request':'requests'} to the configured cloud provider for this extraction. Source content leaves this server and provider charges may apply.`
      : `Allow up to ${calls} ${calls===1?'request':'requests'} to the configured local model for this extraction.`;
    openModal(`${modalHead('EXTRACT → REVIEW → SAVE', 'Import a workout')}
      <div class="import-source-content">${statusPanel()}
        <div class="import-tabs" role="group" aria-label="Import source">${[['url','Link'],['text','Text'],['image','Photo'],['video','Video']].map(([kind,label])=>`<button type="button" class="${flow.kind===kind?'active':''}" data-import-kind="${kind}" aria-pressed="${flow.kind===kind}" ${flow.working?'disabled':''}>${label}</button>`).join('')}</div>
        <form id="import-source-form" class="editor-form import-source-form">
          ${sourceFields()}
          ${requirements?`<p class="import-notice" role="note">${esc(requirements)}</p>`:''}
          <label class="import-consent"><input id="import-use-ai" type="checkbox" name="useAi" ${flow.useAi?'checked':''} ${!status.enabled || requirements || flow.working?'disabled':''}><span>${status.enabled?esc(consent):'AI is unavailable on this instance. Import without AI or enter exercises manually.'}</span></label>
          <p class="field-help">${aiRequired?'Photo and video extraction require this explicit AI permission.':'Leave AI unchecked to use structured data or simple text extraction only.'} Saving a reviewed draft never calls a model.</p>
          ${budgetBlocked?'<p class="import-notice">There are not enough provider requests remaining for this extraction. For links or text, you can leave AI unchecked.</p>':''}
          ${flow.working?`<div class="import-working" role="status"><span class="spinner"></span><div><strong>${flow.kind==='video'?'Preparing and transcribing the clip…':'Extracting your workout…'}</strong><p>Nothing has been added to your library.${flow.useAi?' A provider request already sent can still count if you close this preview.':''}</p></div></div>`:''}
          ${errBlock()}
          <div class="modal-actions"><button type="button" class="button secondary" data-action="close">${flow.working?'Cancel preview':'Cancel'}</button><button type="submit" class="button primary" id="import-extract" ${disabled?'disabled':''}>${flow.working?'Extracting…':'Extract workout'}${icon('arrow')}</button></div>
        </form>
      </div>`, true);
    $('#import-source-form').addEventListener('submit', extract);
    $('#import-use-ai').addEventListener('change', () => { captureSource(); renderSource(); });
    $('#import-image')?.addEventListener('change', event => {
      flow.file = event.target.files[0] || null;
      $('#import-file-name').textContent = flow.file?.name || 'No photo selected.';
    });
  }

  async function fileData(file) {
    if (!file) throw new Error('Choose a workout photo or screenshot first.');
    if (file.size > 5 * 1024 * 1024) throw new Error('Choose an image of 5 MB or smaller.');
    if (!['image/png','image/jpeg','image/webp'].includes(file.type)) throw new Error('Choose a PNG, JPEG, or WebP image.');
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('This image could not be read. Please choose it again.'));
      reader.readAsDataURL(file);
    });
    return { filename:file.name, data };
  }

  async function extract(event) {
    event.preventDefault();
    if (flow.working) return;
    captureSource();
    const token = generation;
    const userId = getUserId();
    const input = {kind:flow.kind, url:flow.url.trim(), text:flow.text, useAi:flow.useAi};
    const file = flow.file;
    flow.working = true;
    renderSource();
    controller = new AbortController();
    try {
      if (input.kind === 'image') input.image = await fileData(file);
      if (!current(token,userId)) return;
      const result = await api('/api/imports/preview', {method:'POST', body:JSON.stringify(input), signal:controller.signal});
      if (!current(token,userId)) return;
      flow.draft = normalizeDraft(result.draft);
      flow.warnings = Array.isArray(result.warnings)?result.warnings:[];
      flow.method = result.method || '';
      flow.phase = 'review';
      flow.working = false;
      try {
        const status = await api('/api/imports/status');
        if (current(token,userId)) flow.status = status;
      } catch { /* A failed status refresh cannot discard a successful extraction. */ }
      if (current(token,userId)) renderReview();
    } catch (error) {
      if (!current(token,userId) || error.name === 'AbortError') return;
      flow.working = false;
      try {
        const status = await api('/api/imports/status');
        if (current(token,userId)) flow.status = status;
      } catch { /* Preserve the extraction error when status is unavailable. */ }
      if (!current(token,userId)) return;
      renderSource();
      formError($('#import-source-form'),error);
    }
  }

  function normalizeDraft(draft) {
    if (!draft || !Array.isArray(draft.items) || draft.items.length > 50) throw new Error('The import did not return a usable workout. Try pasted text or a screenshot.');
    return {
      name:String(draft.name || ''), description:String(draft.description || ''),
      tags:Array.isArray(draft.tags)?draft.tags:[], sourceUrl:String(draft.sourceUrl || ''),
      items:draft.items.map(item => ({
        exerciseId:getExercises().some(exercise=>exercise.id===item.exerciseId)?item.exerciseId:'',
        name:String(item.name || ''), instructions:String(item.instructions || ''),
        activityType:['strength','walk','run','other'].includes(item.activityType)?item.activityType:'strength',
        tags:Array.isArray(item.tags)?item.tags:[], equipment:Array.isArray(item.equipment)?item.equipment:[],
        imageUrl:String(item.imageUrl || ''), sourceUrl:String(item.sourceUrl || draft.sourceUrl || ''), demoUrl:String(item.demoUrl || ''),
        sets:item.sets ?? 3, reps:item.reps ?? null, durationSeconds:item.durationSeconds ?? null,
        weightKg:item.weightKg ?? null, distanceMeters:item.distanceMeters ?? null, steps:item.steps ?? null, notes:String(item.notes || ''),
      })),
    };
  }

  function numberField(label, name, value, min, max, step='1') {
    return field(label,name,value ?? '',`${name==='sets'?'required ':''}min="${min}" max="${max}" step="${step}" inputmode="${step==='1'?'numeric':'decimal'}"`,'number');
  }
  function itemEditor(item,index,total) {
    const saved = getExercises().find(exercise=>exercise.id===item.exerciseId);
    const movement = saved || item;
    const disabled = saved?'disabled':'';
    return `<fieldset class="import-item" data-import-index="${index}">
      <legend><span class="item-number">${String(index+1).padStart(2,'0')}</span>${esc(movement.name || 'New exercise')}</legend>
      <div class="import-item-tools"><button type="button" class="icon-button" data-import-action="up" data-index="${index}" aria-label="Move exercise ${index+1} up" ${index===0?'disabled':''}>${icon('up')}</button><button type="button" class="icon-button" data-import-action="down" data-index="${index}" aria-label="Move exercise ${index+1} down" ${index===total-1?'disabled':''}>${icon('down')}</button><button type="button" class="icon-button" data-import-action="remove" data-index="${index}" aria-label="Remove exercise ${index+1}">${icon('close')}</button></div>
      <label class="field"><span>Exercise in your library</span><select class="import-exercise-choice" name="exerciseId" data-index="${index}"><option value="">Create a new exercise</option>${getExercises().map(exercise=>`<option value="${esc(exercise.id)}" ${saved?.id===exercise.id?'selected':''}>${esc(exercise.name)}</option>`).join('')}</select></label>
      ${saved?'<p class="field-help reuse-note">Uses your saved exercise without changing its instructions, equipment, or links.</p>':''}
      <div class="prescription-grid">${numberField('Sets *','sets',item.sets,1,100)}${numberField('Reps','reps',item.reps,1,10000)}${numberField('Time (sec)','durationSeconds',item.durationSeconds,1,86400)}${numberField('Weight (kg)','weightKg',item.weightKg,0,2000,'0.01')}${numberField('Distance (meters)','distanceMeters',item.distanceMeters,1,10000000)}${numberField('Steps','steps',item.steps,1,1000000)}</div>
      ${field('Session notes','notes',item.notes,'maxlength="2000"')}
      <details class="import-movement-details" ${saved?'':'open'}><summary>${saved?'Saved movement details':'Review movement details'}</summary>
        ${field('Exercise name *','name',movement.name,`${disabled} required maxlength="120"`)}
        <label class="field"><span>Activity type</span><select name="activityType" ${disabled}>${[['strength','Strength / bodyweight'],['walk','Walk'],['run','Run'],['other','Other activity']].map(([value,label])=>`<option value="${value}" ${(movement.activityType || 'strength')===value?'selected':''}>${label}</option>`).join('')}</select></label>
        ${area('Instructions','instructions',movement.instructions,`${disabled} maxlength="10000"`)}
        <div class="form-grid">${field('Equipment','equipment',movement.equipment?.join(', '),`${disabled} placeholder="Comma-separated"`)}${field('Exercise tags','tags',movement.tags?.join(', '),`${disabled} placeholder="Comma-separated"`)}</div>
        ${field('Technique video or animation link','demoUrl',movement.demoUrl,`${disabled} maxlength="2048"`,'url')}
        ${field('Exercise source link','sourceUrl',movement.sourceUrl,`${disabled} maxlength="2048"`,'url')}
        ${field('Exercise image URL (optional)','imageUrl',movement.imageUrl,`${disabled} maxlength="2048"`)}
      </details>
    </fieldset>`;
  }

  function renderReview() {
    const draft = flow.draft;
    const createdNames = new Set(draft.items.filter(item=>!item.exerciseId).map(item=>item.name.trim().toLowerCase()));
    const reused = draft.items.filter(item=>item.exerciseId).length;
    openModal(`${modalHead('NOTHING SAVED YET', 'Review your imported workout')}
      <form id="import-review-form" class="editor-form import-review-form">
        <p class="import-review-intro">Check the movements and measurements before saving. Missing reps, time, weight, distance, and steps stay unspecified. Existing exercises can be reused without changing your library.</p>
        ${flow.warnings.length?`<div class="import-notice" role="note"><strong>Review notes</strong><ul>${flow.warnings.slice(0,20).map(warning=>`<li>${esc(warning)}</li>`).join('')}</ul></div>`:''}
        ${field('Routine name *','name',draft.name,'required maxlength="120"')}
        ${area('Description','description',draft.description,'maxlength="10000"')}
        ${field('Routine tags','tags',draft.tags.join(', '),'placeholder="Comma-separated"')}
        ${field('Original workout source','sourceUrl',draft.sourceUrl,'maxlength="2048" placeholder="https://… (optional)"','url')}
        <div class="builder-heading"><h3>Your imported lineup</h3><span>${draft.items.length} / 50 exercises</span></div>
        <div id="import-items">${draft.items.map((item,index)=>itemEditor(item,index,draft.items.length)).join('') || '<p class="builder-empty">No exercises in this draft. Add one below.</p>'}</div>
        <button type="button" class="button secondary" data-import-action="add" ${draft.items.length>=50?'disabled':''}>${icon('plus')}Add an exercise</button>
        <p class="field-help import-save-summary">Saving creates one routine and up to ${createdNames.size} new ${createdNames.size===1?'exercise':'exercises'}; ${reused} ${reused===1?'entry reuses':'entries reuse'} your existing library.</p>
        ${errBlock()}
        <div class="modal-actions"><button type="button" class="button secondary" data-import-action="discard">Discard draft</button><button type="submit" class="button primary" id="import-save">Save routine${icon('check')}</button></div>
      </form>`,true);
    $('#import-review-form').addEventListener('submit',save);
    $$('.import-exercise-choice').forEach(select=>select.addEventListener('change', event=>{
      captureReview();
      flow.draft.items[Number(event.target.dataset.index)].exerciseId = event.target.value;
      renderReview();
    }));
  }

  function captureReview() {
    const form = $('#import-review-form');
    if (!form) return;
    // Repeated item names intentionally use item-scoped lookups below.
    const top = name => form.querySelector(`:scope > .field [name="${name}"]`).value;
    Object.assign(flow.draft, {name:top('name'),description:top('description'),tags:parseLabels(top('tags')),sourceUrl:top('sourceUrl')});
    $$('[data-import-index]').forEach(node=>{
      const item = flow.draft.items[Number(node.dataset.importIndex)];
      const input = name => node.querySelector(`[name="${name}"]`);
      for (const key of ['sets','reps','durationSeconds','weightKg','distanceMeters','steps']) item[key] = input(key).value === '' ? null : Number(input(key).value);
      item.notes = input('notes').value;
      // The fieldset still displays old exercise details while a reuse selector
      // changes. Capture editable values before updating the selected identity.
      if (!item.exerciseId) {
        for (const key of ['name','instructions','activityType','imageUrl','sourceUrl','demoUrl']) item[key] = input(key).value;
        item.tags = parseLabels(input('tags').value);
        item.equipment = parseLabels(input('equipment').value);
      }
    });
  }

  async function save(event) {
    event.preventDefault();
    if (flow.saving) return;
    const form = event.currentTarget;
    captureReview();
    const token = generation;
    const userId = getUserId();
    const draft = structuredClone(flow.draft);
    draft.name = draft.name.trim();
    draft.description = draft.description.trim();
    draft.sourceUrl = draft.sourceUrl.trim();
    draft.items.forEach(item=>{ if (!item.exerciseId) delete item.exerciseId; });
    flow.saving = true;
    busy(form,true,'Saving routine…');
    form.querySelectorAll('button:not([type="submit"]),select,input,textarea').forEach(control=>control.disabled=true);
    try {
      await api('/api/imports/commit', {method:'POST',body:JSON.stringify({draft})});
      if (!current(token,userId)) return;
      flow.saving = false;
      closeModal();
      await onSaved();
      toast('Imported routine saved. Ready when you are.');
    } catch (error) {
      if (!current(token,userId)) return;
      flow.saving = false;
      renderReview();
      formError($('#import-review-form'),error);
    }
  }

  modal.addEventListener('click', event=>{
    if (!flow.active || flow.saving) return;
    const kind = event.target.closest('[data-import-kind]');
    if (kind && !kind.disabled) {
      captureSource();
      flow.kind = kind.dataset.importKind;
      flow.useAi = false;
      renderSource();
      return;
    }
    const button = event.target.closest('[data-import-action]');
    if (!button || button.disabled) return;
    const action = button.dataset.importAction;
    if (action === 'retry') { open(); return; }
    if (action === 'discard') { closeModal(); return; }
    if (!flow.draft) return;
    captureReview();
    const index = Number(button.dataset.index);
    const items = flow.draft.items;
    if (action === 'add') {
      items.push({exerciseId:'',name:'',activityType:'strength',instructions:'',equipment:[],tags:[],imageUrl:'',sourceUrl:flow.draft.sourceUrl,demoUrl:'',sets:3,reps:null,durationSeconds:null,weightKg:null,distanceMeters:null,steps:null,notes:''});
    } else if (action === 'remove') items.splice(index,1);
    else if (action === 'up' && index>0) [items[index-1],items[index]]=[items[index],items[index-1]];
    else if (action === 'down' && index<items.length-1) [items[index+1],items[index]]=[items[index],items[index+1]];
    renderReview();
  });

  return { open, cancel, canClose:() => !flow.active || !flow.saving };
}
