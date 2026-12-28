import { createImportFlow } from './imports.js';
import { createTrainingUI } from './training.js';
import { createOfflineClient } from './offline.js';
import { initializePwa } from './pwa.js';
import { createIntervalTimer } from './interval-timer.js';

const $ = (selector, root = document) => root.querySelector(selector);
const app = $('#app');
const modal = $('#modal');
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const icons = {
  grid:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  layers:'<path d="m12 3 10 6-10 6L2 9zm-9 11 9 5 9-5M3 19l9 5 9-5"/>',
  plus:'<path d="M12 5v14M5 12h14"/>',
  search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  arrow:'<path d="M5 12h14m-6-6 6 6-6 6"/>',
  close:'<path d="m6 6 12 12M6 18 18 6"/>',
  edit:'<path d="m16 3 5 5-12 12-6 1 1-6zM13 6l5 5"/>',
  trash:'<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
  logout:'<path d="M9 3H4v18h5m5-14 5 5-5 5M8 12h13"/>',
  user:'<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>',
  dumbbell:'<path d="m7 7 10 10M3 8l5-5m8 18 5-5M2 5l3-3m14 20 3-3M5 11l6-6m2 14 6-6"/>',
  check:'<path d="m5 12 4 4L19 6"/>',
  up:'<path d="m6 15 6-6 6 6"/>',
  down:'<path d="m6 9 6 6 6-6"/>',
  link:'<path d="M10 13a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2"/>',
  shield:'<path d="m12 2 9 4v6c0 5-9 10-9 10S3 17 3 12V6z"/><path d="m8 12 3 3 5-6"/>'
};
const icon = (name, cls='') => `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.grid}</svg>`;
const state = { user:null, status:null, view:'exercises', exercises:[], routines:[], filtered:[], loading:false, error:'', q:'', tag:'', equipment:'', excludeEquipment:'', authMode:'login', draft:null };
let searchTimer;
let listRequest = 0;
let toastTimer;
let importFlow;
let training;
let offline;
let pwa;
let intervalTimer;
let refreshTimer;
let deferredRefresh = false;
const viewLabels = {exercises:'Exercises',routines:'Routines',plan:'Plan',history:'History',records:'Records',timer:'Timer'};
const corePath = /^\/api\/(?:exercises|routines|schedules|sessions|records)(?:\/|\?|$)/;
const onlineOnlyPath = /^\/api\/(?:imports|media|catalog|me)(?:\/|\?|$)/;

async function rawApi(path, options={}) {
  const ownerId=state.user?.id;
  const response = await fetch(path, {credentials:'same-origin', ...options, headers:{...(options.body ? {'Content-Type':'application/json'} : {}), ...options.headers, ...(ownerId?{'X-ADWA-Owner':ownerId}:{})}});
  const data = await response.json().catch(() => ({error:'The server returned an unexpected response.'}));
  // A slow response from a previous account must not update or sign out the
  // account that has since opened in this tab.
  if(ownerId && state.user?.id!==ownerId)throw new Error('The active account changed. Reopen this action in your current account.');
  if (!response.ok) {
    const error = new Error(data.error || 'Something went wrong. Please try again.');
    error.status = response.status;
    if (response.status === 401 && state.user) {
      state.user = null;
      resetLibrary();
      closeModal();
      renderAuth();
      toast('Your session ended. Please sign in again.');
    }
    throw error;
  }
  return data;
}
async function api(path, options={}) {
  if (state.user && corePath.test(path)) {
    try { return await offline.request(path,options); }
    catch(error) { if(error.status===401)updateSyncBar(); throw error; }
  }
  const ownerId=state.user?.id, sync=syncState();
  if (ownerId && onlineOnlyPath.test(path) && (sync.requiresLogin || (sync.ownerId && sync.ownerId!==ownerId))) {
    throw new Error('Sign in to this account again before using online-only actions. Pending work remains saved on this device.');
  }
  if (ownerId && !sync.online && onlineOnlyPath.test(path)) {
    throw new Error('Connect to the server to use imports, uploads, profile changes, or starter restoration. Your saved training remains available offline.');
  }
  const result=await rawApi(path,options);
  if(state.user && path==='/api/me' && options.method==='PATCH' && result.user)await offline.setUser(result.user);
  if(state.user && ['POST','PUT','PATCH','DELETE'].includes(options.method) && /^\/api\/(?:imports\/commit|catalog\/restore)/.test(path))await offline.sync();
  return result;
}
function syncState() { return offline?.getState() || {supported:false,online:navigator.onLine,pendingCount:0,conflictCount:0,syncing:false}; }
function refreshFromSync() {
  updateSyncBar();
  if(!state.user)return;
  if(modal.open){deferredRefresh=true;return;}
  clearTimeout(refreshTimer);
  const owner=state.user.id;
  refreshTimer=setTimeout(()=>{if(state.user?.id===owner && !modal.open)loadLibrary();else deferredRefresh=true;},60);
}
function updateSyncBar() {
  const bar=$('#sync-bar');if(!bar || !state.user)return;
  const sync=syncState(), install=pwa?.getState() || {};
  const pending=sync.pendingCount || 0, issues=sync.conflictCount || 0;
  bar.className=`sync-bar ${sync.online?'':'is-offline'} ${issues || sync.requiresLogin?'has-issues':''}`;
  bar.innerHTML=`<div class="sync-label"><strong>${sync.requiresLogin?'Sign-in needed':sync.syncing?'Syncing…':sync.online?'Connected':'Offline'}</strong><span>${pending?`${pending} ${pending===1?'change':'changes'} saved on this device`:sync.requiresLogin?'Sign in to synchronize this device':sync.lastSync?'Your saved changes are up to date':'Preparing your device library…'}</span></div>
    <div class="sync-actions"><button type="button" class="text-button" data-action="sync-now" ${sync.syncing?'disabled':''}>Sync now</button>${pending||issues?'<button type="button" class="text-button" data-action="sync-issues">Review pending changes</button><button type="button" class="text-button" data-action="export-pending">Export pending</button>':''}${sync.requiresLogin?'<button type="button" class="text-button" data-action="reauth">Sign in to sync</button>':''}<button type="button" class="text-button" data-action="install-app">${install.installed?'App installed':install.canInstall?'Install app':'Install & offline help'}</button>${install.updateAvailable?'<button type="button" class="text-button" data-action="pwa-update">Update available</button>':''}</div>
    ${!sync.supported?'<p class="sync-info">Offline storage is unavailable in this browser. Connect to the server before saving changes.</p>':sync.requiresLogin?'<p class="sync-info">Your saved work is retained on this device. Sign in to the same account to synchronize it.</p>':sync.error?`<p class="sync-info">${esc(sync.error)}</p>`:''}
    ${install.needsHttps?'<p class="sync-info">Use your trusted HTTPS app address for installation and offline reopening.</p>':''}`;
}
async function exportPending() {
  try {
    const json=await offline.exportPending();
    const url=URL.createObjectURL(new Blob([json],{type:'application/json'}));
    const link=document.createElement('a');link.href=url;link.download=`adwa-pending-${new Date().toISOString().slice(0,10)}.json`;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);toast('Pending changes exported. Keep this recovery file private.');
  }catch(error){toast(error.message);}
}
async function showSyncIssues() {
  const owner=state.user?.id;
  openModal(`${modalHead('SAVED ON THIS DEVICE','Pending changes')}<div class="sync-issues-content" id="sync-issues-loading">Loading saved changes…</div>`,true);
  try {
    const conflicts=await offline.getConflicts();
    if(state.user?.id!==owner || !$('#sync-issues-loading',modal))return;
    const sync=syncState();
    openModal(`${modalHead('SAVED ON THIS DEVICE','Pending changes')}<div class="sync-issues-content"><p>${sync.pendingCount || 0} changes are waiting for acknowledgment. Your local work stays here until synchronization succeeds or you explicitly discard it.</p>
      <div class="training-card-actions"><button class="button secondary" type="button" data-action="sync-now">Try synchronization</button><button class="button secondary" type="button" data-action="export-pending">Export recovery copy</button></div>
      ${conflicts.length?`<p class="field-help">Choose which version to keep. If a change has invalid values, export it before discarding, then correct and save it again.</p>${conflicts.map(issue=>`<article class="sync-issue"><h3>${esc(issue.entity)} needs review</h3><p>${esc(issue.message || 'This record changed on another device.')}</p><div class="sync-comparison"><div><strong>Your saved change</strong><pre>${esc(JSON.stringify(issue.localValue,null,2)?.slice(0,10000) || 'Delete record')}</pre></div><div><strong>Server version</strong><pre>${esc(issue.serverRecord?JSON.stringify(issue.serverRecord,null,2).slice(0,10000):'No current server record')}</pre></div></div><div class="sync-issue-actions"><button type="button" class="button secondary" data-action="resolve-sync" data-operation="${esc(issue.operationId)}" data-choice="server">Keep server version</button><button type="button" class="button primary" data-action="resolve-sync" data-operation="${esc(issue.operationId)}" data-choice="mine">Keep my edits</button></div></article>`).join('')}`:'<p class="field-help">No conflicts need a decision. Reconnect to the server or sign in to resume synchronization.</p>'}</div>`,true);
  }catch(error){if(state.user?.id===owner && $('#sync-issues-loading',modal))$('#sync-issues-loading',modal).textContent=error.message;}
}
function showInstallHelp(message) {
  const install=pwa?.getState() || {};
  openModal(`${modalHead('YOUR WORKOUTS, WITH YOU','Install ADWA')}<div class="install-guide">
    ${message?`<p>${esc(message)}</p>`:''}${install.needsHttps?'<p>Open ADWA through your trusted HTTPS address first. Browsers do not enable service workers on a normal HTTP local-network address.</p>':''}
    <ol><li>Sign in online once and let the app finish synchronizing.</li><li>On iPhone or iPad, use Safari’s Share menu and choose Add to Home Screen. On Android, use your browser’s Install app or Add to Home screen option.</li><li>Plan workouts, record completed sessions, and edit your library while offline. Saved changes synchronize when you reconnect with ADWA open.</li></ol>
    <p>Imports, uploads, external demonstration links, account changes, and first sign-in need a connection. Browser storage may be cleared by you or your device; export pending work for recovery before clearing it.</p>
    <p>When the sync bar shows a conflict, review the local and server versions. AI import never runs in the background.</p></div>`);
}
async function signOut(discardPending=false) {
  if(!syncState().online){toast('Connect to the server before signing out. Pending work remains on this device.');return;}
  await rawApi('/api/auth/logout',{method:'POST'});
  intervalTimer?.forget();
  let cleanupError='';
  try{await offline.clearUser({discardPending});}catch(error){cleanupError=`Local storage cleanup needs attention: ${error.message}`;}
  state.user=null;resetLibrary();closeModal();state.authMode='login';renderAuth();toast(cleanupError || 'Signed out. See you next time.');
  const form=$('#auth-form');
  try{const status=await rawApi('/api/status');if(!state.user && $('#auth-form')===form){state.status=status;$('#auth-options').innerHTML=authOptionsMarkup(status.needsSetup,Boolean($('[name="displayName"]',form)));}}
  catch{ /* Preserve the existing login form while the server is unavailable. */ }
}
function confirmPendingLogout() {
  openModal(`${modalHead('KEEP YOUR WORK SAFE','Unsynced changes')}<div class="install-guide"><p>You have ${syncState().pendingCount} changes saved on this device that the server has not acknowledged. Synchronize them or export a recovery copy before signing out.</p><div class="training-card-actions"><button type="button" class="button primary" data-action="logout-sync">Sync, then sign out</button><button type="button" class="button secondary" data-action="export-pending">Export recovery copy</button><button type="button" class="button danger" data-action="logout-discard">Discard pending changes and sign out</button><button type="button" class="button secondary" data-action="close">Stay signed in</button></div></div>`);
}
function toast(message) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').classList.add('visible');
  toastTimer = setTimeout(() => $('#toast').classList.remove('visible'), 4200);
}
function resetLibrary() {
  importFlow?.cancel();
  training?.cancel();
  clearTimeout(refreshTimer);
  deferredRefresh=false;
  clearTimeout(searchTimer);
  ++listRequest;
  state.exercises = []; state.routines = []; state.filtered = [];
  state.q = ''; state.tag = ''; state.equipment = ''; state.excludeEquipment = '';
  state.loading = false; state.error = '';
}
function formError(form, error) {
  const target = $('.form-error', form);
  target.textContent = error.message || String(error);
  target.hidden = false;
  target.focus();
}
function busy(form, active, label='Saving…') {
  const submit = $('button[type="submit"]', form);
  if (!submit) return;
  submit.disabled = active;
  if (active) { submit.dataset.original = submit.textContent; submit.textContent = label; }
  else submit.textContent = submit.dataset.original || 'Save';
}
function tags(values, cls='') {
  return values.map(value => `<span class="tag ${cls}">${esc(value)}</span>`).join('');
}
function field(label, name, value='', extra='', type='text') {
  return `<label class="field"><span>${label}</span><input type="${type}" name="${name}" value="${esc(value)}" ${extra}></label>`;
}
function area(label, name, value='', extra='') {
  return `<label class="field"><span>${label}</span><textarea name="${name}" rows="4" ${extra}>${esc(value)}</textarea></label>`;
}
function parseLabels(value) { return [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))]; }
function errBlock() { return '<p class="form-error" role="alert" tabindex="-1" hidden></p>'; }
function initials() { return state.user.displayName.trim().split(/\s+/).slice(0,2).map(part => part[0]).join('').toUpperCase(); }
function formatDate(value) { return new Date(value).toLocaleDateString(undefined, {month:'short',day:'numeric',year:'numeric'}); }
function authOptionsMarkup(setup, register) {
  if (setup || (!register && !state.status?.registrationEnabled)) return '';
  return `<p class="auth-switch">${register?'Already have an account?':'New around here?'} <button class="text-button" data-action="auth-toggle">${register?'Sign in':'Create an account'}</button></p>`;
}

function renderAuth() {
  intervalTimer?.setOwner(null);
  const setup = state.status?.needsSetup;
  const register = setup || state.authMode === 'register';
  app.innerHTML = `<main id="main" class="auth-page">
    <section class="auth-story" aria-label="About ADWA"><a class="wordmark" href="/">adwa<span>↗</span></a><span class="eyebrow">ANOTHER DAMNED WORKOUT APP</span><h1>Make room<br>for <em>your</em><br>kind of strong.</h1><p>A home for the exercises you love.<br>Build your library. Put it to work.</p><div class="auth-mark" aria-hidden="true"><span>01</span>${icon('dumbbell')}<span>∞</span></div><div class="auth-foot">${icon('shield')} Self-hosted. Private. Yours.</div></section>
    <section class="auth-panel"><div class="auth-box"><span class="eyebrow">${setup ? 'YOUR FIRST REP' : register ? 'JOIN YOUR INSTANCE' : 'PICK UP WHERE YOU LEFT OFF'}</span><h2>${setup ? 'Welcome home.' : register ? 'Make it yours.' : 'Good to see you.'}</h2><p class="muted">${setup ? 'Create the first account on your ADWA instance.' : register ? 'Create an account for your personal workout library.' : 'Sign in to your exercise and routine library.'}</p>
    <form id="auth-form">${setup && state.status?.setupCodeRequired ? field('Setup code from the server’s setup-code.txt','setupCode','','required autocomplete="off" autocapitalize="none" spellcheck="false"','password') : ''}${register ? field('Your name','displayName','','required maxlength="80" autocomplete="name" placeholder="What should we call you?"') : ''}${field('Email address','email','','required maxlength="254" autocomplete="username" placeholder="you@example.com"','email')}${field('Password','password','',`required ${register ? 'minlength="10"' : ''} maxlength="256" autocomplete="${register ? 'new-password' : 'current-password'}" placeholder="${register ? 'At least 10 characters' : 'Your password'}"`,'password')}${errBlock()}<button class="button primary full" type="submit">${register ? 'Create your account' : 'Sign in'}${icon('arrow')}</button></form>
    <div id="auth-options">${authOptionsMarkup(setup,register)}</div><p class="auth-note">Your library lives on this server.<br>No AI account. No subscription. Just you, showing up.</p></div></section></main>`;
  $('#auth-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    busy(form,true,register ? 'Creating account…' : 'Signing in…');
    try {
      const result = await api(`/api/auth/${register ? 'register' : 'login'}`, {method:'POST',body:JSON.stringify(values)});
      resetLibrary();
      state.user = result.user;
      state.status = {...state.status,needsSetup:false};
      await offline.setUser(result.user);
      state.q = ''; state.tag = ''; state.equipment = ''; state.excludeEquipment = '';
      await loadLibrary();
      toast(register ? 'Your library is ready. Start with the common exercises or add your own.' : `Welcome back, ${state.user.displayName}.`);
    } catch (error) { formError(form,error); busy(form,false); }
  });
}

function navigationMarkup() {
  return Object.entries(viewLabels).map(([view,label])=>`<button class="nav-item ${state.view===view?'active':''}" data-action="view" data-view="${view}" ${state.view===view?'aria-current="page"':''}>${icon(view==='exercises'?'grid':view==='routines'?'layers':view==='records'?'check':'dumbbell')}<span>${label}</span>${view==='exercises'||view==='routines'?`<span class="nav-count">${state[view].length}</span>`:''}</button>`).join('');
}
function libraryMarkup() {
  return `<section class="page-intro"><div><span class="eyebrow">THE WORK STARTS HERE</span><h1>${state.view==='exercises'?'Build your<br><em>kind of strong.</em>':'Good exercises.<br><em>Great together.</em>'}</h1><p>${state.view==='exercises'?'Keep the movements that move you. Your exercises, your way.':'Turn your favorite movements into something worth repeating.'}</p></div><div class="intro-actions"><button class="button secondary import-button" data-action="import">${icon('arrow')} Import workout</button><button class="button primary new-button" data-action="new">${icon('plus')} New ${state.view==='exercises'?'exercise':'routine'}</button></div></section>
    <section class="library-section" aria-labelledby="library-title"><div class="section-heading"><div><h2 id="library-title">${state.view==='exercises'?'Exercise library':'Your routines'}</h2><span id="result-count" class="muted"></span></div><div class="section-tools">${state.view==='exercises'?'<button class="text-button restore-starter" data-action="restore-starter">Restore starter exercises</button>':''}<span class="section-index">${state.view==='exercises'?'01':'02'} / YOUR LIBRARY</span></div></div><div class="filter-bar"><label class="search-box">${icon('search')}<span class="sr-only">Search ${state.view}</span><input id="search" type="search" placeholder="Search ${state.view}…" value="${esc(state.q)}" autocomplete="off"></label>${state.view==='exercises' ? `<label class="filter-select"><span class="sr-only">Filter by tag</span><select id="tag-filter"><option value="">All tags</option>${uniqueLabels('tags').map(label=>`<option value="${esc(label)}" ${state.tag===label?'selected':''}>${esc(label)}</option>`).join('')}</select></label><label class="filter-select"><span class="sr-only">Required equipment</span><select id="equipment-filter"><option value="">Any equipment</option>${uniqueLabels('equipment').map(label=>`<option value="${esc(label)}" ${state.equipment===label?'selected':''}>${esc(label)}</option>`).join('')}</select></label><button class="button subtle filter-toggle ${state.excludeEquipment?'filter-on':''}" data-action="toggle-exclude" aria-expanded="${Boolean(state.excludeEquipment)}">Equipment exclusions${state.excludeEquipment?' •':''}</button>`:''}</div>${state.view==='exercises'?`<div id="exclusion-panel" class="exclusion-panel" ${state.excludeEquipment?'':'hidden'}><label class="field"><span>Equipment you don’t have</span><input id="exclude-filter" value="${esc(state.excludeEquipment)}" placeholder="e.g. barbell, pull-up bar" list="equipment-options"><small>Separate items with commas. Exercises requiring any of these will be hidden.</small></label><datalist id="equipment-options">${uniqueLabels('equipment').map(label=>`<option value="${esc(label)}"></option>`).join('')}</datalist></div>`:''}<div id="library-results" aria-live="polite"></div></section><footer class="page-footer"><span>Made for showing up.</span><span>ADWA / YOUR PACE. YOUR PLACE.</span></footer>`;
}
function renderShell() {
  if (!state.user) return;
  intervalTimer.setOwner(state.user.id);
  const isTimer=state.view==='timer';
  const isTraining=['plan','history','records'].includes(state.view);
  app.innerHTML = `<div class="app-shell"><aside class="sidebar"><a class="wordmark" href="/" aria-label="ADWA home">adwa<span>↗</span></a><p class="brand-caption">ANOTHER DAMNED<br>WORKOUT APP</p><span class="nav-label">YOUR SPACE</span><nav aria-label="ADWA navigation">${navigationMarkup()}</nav><div class="sidebar-bottom"><div class="small-motto">A little better.<br>Every damn day.</div><div class="instance-badge"><span class="status-dot"></span>YOUR SELF-HOSTED LIBRARY</div></div></aside>
    <div class="workspace"><header class="topbar"><div class="breadcrumb">Your space <span>/</span> <strong>${esc(viewLabels[state.view])}</strong></div><button class="profile-button" data-action="profile" aria-label="Edit profile for ${esc(state.user.displayName)}"><span class="profile-name">${esc(state.user.displayName)}</span><span class="avatar">${esc(initials())}</span></button></header><div id="sync-bar" class="sync-bar" role="status" aria-live="polite"></div>
    <div id="timer-strip" class="timer-strip" hidden></div><main id="main" class="main-content">${isTimer?'<div id="timer-content"></div>':isTraining?'<div id="training-content"></div>':libraryMarkup()}</main></div></div>`;
  updateSyncBar();
  intervalTimer.paint();
  if(isTimer){intervalTimer.render($('#timer-content'));return;}
  if(isTraining){training.render(state.view,$('#training-content'));return;}
  $('#search').addEventListener('input', event => {state.q=event.target.value;queueFilter();});
  $('#tag-filter')?.addEventListener('change', event => {state.tag=event.target.value;refreshFiltered();});
  $('#equipment-filter')?.addEventListener('change', event => {state.equipment=event.target.value;refreshFiltered();});
  $('#exclude-filter')?.addEventListener('input', event => {state.excludeEquipment=event.target.value;queueFilter();});
  renderResults();
}
function uniqueLabels(key) {
  return [...new Set(state.exercises.flatMap(exercise=>exercise[key]))].sort((a,b)=>a.localeCompare(b));
}
function queueFilter() { clearTimeout(searchTimer); searchTimer=setTimeout(refreshFiltered,240); }
async function loadLibrary() {
  clearTimeout(searchTimer);
  const request = ++listRequest;
  const userId = state.user?.id;
  state.loading=true; state.error=''; renderShell();
  try {
    const [exerciseData,routineData]=await Promise.all([api('/api/exercises'),api('/api/routines')]);
    if (request !== listRequest || state.user?.id !== userId) return;
    state.exercises=exerciseData.exercises; state.routines=routineData.routines;
    state.loading=false;
    state.filtered=state.view==='exercises'?state.exercises:state.routines;
    renderShell();
    if (state.q || state.tag || state.equipment || state.excludeEquipment) await refreshFiltered();
  } catch(error) {if (request === listRequest && state.user?.id === userId) {state.loading=false;state.error=error.message;renderResults();}}
}
async function refreshFiltered() {
  if (!state.user) return;
  const request=++listRequest;
  const view=state.view;
  const query=new URLSearchParams({q:state.q});
  if(view==='exercises') {query.set('tag',state.tag);query.set('equipment',state.equipment);query.set('excludeEquipment',state.excludeEquipment);}
  state.loading=true;state.error='';renderResults();
  try {
    const data=await api(`/api/${view}?${query}`);
    if(request!==listRequest || state.view!==view) return;
    state.filtered=data[view];state.loading=false;renderResults();
  } catch(error) {if(request===listRequest){state.loading=false;state.error=error.message;renderResults();}}
}
function renderResults() {
  const target=$('#library-results');if(!target || !state.user)return;
  const noun=state.view==='exercises'?'exercise':'routine';
  const total=state.view==='exercises'?state.exercises.length:state.routines.length;
  $('#result-count').textContent=state.loading?'Loading…':`${state.filtered.length} ${state.filtered.length===1?noun:state.view}${state.filtered.length!==total?` of ${total}`:''}`;
  if(state.error){target.innerHTML=`<div class="empty-state error-state">${icon('close')}<h3>Couldn’t load your library</h3><p>${esc(state.error)}</p><button class="button secondary" data-action="retry">Try again</button></div>`;return;}
  if(state.loading){target.innerHTML='<div class="loading-state"><span class="spinner"></span>Getting your library ready…</div>';return;}
  if(!state.filtered.length){const filtered=Boolean(state.q || (state.view==='exercises' && (state.tag||state.equipment||state.excludeEquipment)));target.innerHTML=`<div class="empty-state"><div class="empty-icon">${icon(state.view==='exercises'?'dumbbell':'layers')}</div><span class="eyebrow">${filtered?'KEEP LOOKING':'START SOMEWHERE GOOD'}</span><h3>${filtered?'No matches. Plenty of possibilities.':state.view==='exercises'?'Every strong routine starts with one exercise.':'Your next favorite routine starts here.'}</h3><p>${filtered?'Try another search or loosen your filters.':state.view==='exercises'?'Add a movement, the equipment it needs, and a few notes for future you.':'Bring your exercises together in an order that works for you.'}</p><button class="button ${filtered?'secondary':'primary'}" data-action="${filtered?'clear-filters':'new'}">${icon(filtered?'search':'plus')}${filtered?'Clear filters':`Add your first ${noun}`}</button></div>`;return;}
  target.innerHTML=`<div class="card-grid ${state.view==='routines'?'routine-grid':''}">${state.filtered.map((record,index)=>state.view==='exercises'?exerciseCard(record,index):routineCard(record,index)).join('')}</div>`;
}
function exerciseCard(exercise,index) {
  return `<article class="exercise-card"><button class="card-open" data-action="detail" data-id="${esc(exercise.id)}" aria-label="View ${esc(exercise.name)}"><div class="exercise-art ${exercise.imageUrl?'has-image':`art-${index%4}`}">${exercise.imageUrl?`<img src="${esc(exercise.imageUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`:`<div class="movement-symbol">${icon('dumbbell')}</div><span class="art-label">${esc(exercise.equipment[0]||'BODYWEIGHT')}</span>`}<span class="card-arrow">${icon('arrow')}</span></div><div class="card-body"><div class="card-kicker">${esc(exercise.equipment.length?exercise.equipment.join(' / '):'No equipment needed')}</div><h3>${esc(exercise.name)}</h3><p>${esc(exercise.instructions||'Your movement. Your instructions. Add notes to make it yours.')}</p><div class="tags">${exercise.catalogKey?'<span class="tag starter-tag">Starter</span>':''}${tags(exercise.tags.slice(0,3))}${exercise.tags.length>3?`<span class="tag">+${exercise.tags.length-3}</span>`:''}</div></div></button><div class="card-bottom"><span>${exercise.equipment.length?`${exercise.equipment.length} equipment ${exercise.equipment.length===1?'item':'items'}`:'Bodyweight'}</span><button class="icon-button" data-action="edit" data-id="${esc(exercise.id)}" aria-label="Edit ${esc(exercise.name)}">${icon('edit')}</button></div></article>`;
}
function routineCard(routine,index) {
  return `<article class="routine-card"><button class="card-open" data-action="detail" data-id="${esc(routine.id)}"><div class="routine-card-top"><span class="routine-number">${String(index+1).padStart(2,'0')}</span><span class="card-arrow">${icon('arrow')}</span></div><div class="card-body"><div class="card-kicker">${routine.items.length} ${routine.items.length===1?'EXERCISE':'EXERCISES'}</div><h3>${esc(routine.name)}</h3><p>${esc(routine.description||'A routine built around the way you train.')}</p><div class="routine-preview">${routine.items.slice(0,3).map((item,i)=>`<span><b>${String(i+1).padStart(2,'0')}</b>${esc(item.exercise.name)}</span>`).join('')}${routine.items.length>3?`<span class="muted">+ ${routine.items.length-3} more</span>`:''}</div><div class="tags">${tags(routine.tags.slice(0,3))}</div></div></button><div class="card-bottom"><span>${routine.items.reduce((sum,item)=>sum+item.sets,0)} sets total</span><button class="icon-button" data-action="edit" data-id="${esc(routine.id)}" aria-label="Edit ${esc(routine.name)}">${icon('edit')}</button></div></article>`;
}

function openModal(contents, wide=false) {
  modal.className=wide?'wide':'';
  modal.innerHTML=contents;
  if(!modal.open)modal.showModal();
  const focus=$('input,textarea,select,button',modal);
  focus?.focus();
}
function closeModal(){
  if((importFlow && !importFlow.canClose()) || (training && !training.canClose())){toast('Your changes are being saved. Please wait a moment.');return;}
  importFlow?.cancel();training?.cancel();if(modal.open)modal.close();modal.innerHTML='';state.draft=null;
  if(deferredRefresh && state.user){deferredRefresh=false;refreshFromSync();}
}
function modalHead(eyebrow,title) {return `<div class="modal-heading"><div><span class="eyebrow">${eyebrow}</span><h2 id="modal-title">${esc(title)}</h2></div><button type="button" class="icon-button" data-action="close" aria-label="Close dialog">${icon('close')}</button></div>`;}
function modalActions(label, record) {return `<div class="modal-actions">${record?`<button type="button" class="button danger" data-action="delete" data-id="${esc(record.id)}">${icon('trash')}Delete</button>`:'<span></span>'}<div><button type="button" class="button secondary" data-action="close">Cancel</button><button type="submit" class="button primary">${label}${icon('check')}</button></div></div>`;}
function editExercise(record) {
  openModal(`${modalHead(record?'MAKE IT YOURS':'ADD A MOVEMENT',record?'Edit exercise':'New exercise')}<form id="exercise-form" class="editor-form">${field('Exercise name <span class="required">*</span>','name',record?.name,'required maxlength="120" placeholder="e.g. Bulgarian split squat"')}<label class="field"><span>Activity type</span><select name="activityType">${[['strength','Strength / bodyweight'],['walk','Walk'],['run','Run'],['other','Other activity']].map(([value,label])=>`<option value="${value}" ${(record?.activityType || 'strength')===value?'selected':''}>${label}</option>`).join('')}</select></label>${area('How to do it','instructions',record?.instructions,'maxlength="10000" placeholder="Setup, movement, and the cues that help you…"')}<div class="form-grid">${field('Equipment','equipment',record?.equipment?.join(', '),'placeholder="e.g. dumbbells, bench"')}${field('Tags','tags',record?.tags?.join(', '),'placeholder="e.g. legs, strength, home"')}</div><p class="field-help">Separate equipment and tags with commas. Leave equipment empty for bodyweight.</p><fieldset class="image-fields"><legend>Show the movement</legend>${field('Image or GIF URL','imageUrl',record?.imageUrl,'maxlength="2048" placeholder="https://… or upload below"')}<label class="upload-zone">${icon('plus')}<span>Upload an image or GIF<small>JPEG, PNG, WebP or GIF · up to 5 MB</small></span><input type="file" name="imageFile" accept="image/jpeg,image/png,image/webp,image/gif" aria-label="Upload exercise image"></label><p id="file-chosen" class="field-help"></p></fieldset>${field('Technique video or animation link','demoUrl',record?.demoUrl,'maxlength="2048" placeholder="https://…"','url')}<p class="field-help">Link to a demonstration video, animation, or technique page. It opens only when selected.</p>${field('Source link','sourceUrl',record?.sourceUrl,'maxlength="2048" placeholder="https://…"','url')}${errBlock()}${modalActions(record?'Save changes':'Add exercise',record)}</form>`);
  $('input[name="imageFile"]',modal).addEventListener('change',event=>{$('#file-chosen').textContent=event.target.files[0]?.name||'';});
  $('#exercise-form').addEventListener('submit',async event=>{
    event.preventDefault();const form=event.currentTarget;const data=new FormData(form);busy(form,true);
    try {
      let imageUrl=data.get('imageUrl').trim();
      const file=data.get('imageFile');
      if(file?.size){
        if(file.size>5*1024*1024)throw new Error('Please choose an image under 5 MB.');
        const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(new Error('The image could not be read. Please choose it again.'));reader.readAsDataURL(file);});
        busy(form,false);busy(form,true,'Uploading image…');
        imageUrl=(await api('/api/media',{method:'POST',body:JSON.stringify({filename:file.name,data:base64})})).url;
        busy(form,false);busy(form,true);
      }
      const values={revision:record?.revision,name:data.get('name').trim(),activityType:data.get('activityType'),instructions:data.get('instructions').trim(),tags:parseLabels(data.get('tags')),equipment:parseLabels(data.get('equipment')),imageUrl,demoUrl:data.get('demoUrl').trim(),sourceUrl:data.get('sourceUrl').trim()};
      await api(`/api/exercises${record?`/${record.id}`:''}`,{method:record?'PUT':'POST',body:JSON.stringify(values)});
      closeModal();await loadLibrary();toast(record?'Exercise updated.':'Exercise added. One more in your corner.');
    }catch(error){formError(form,error);busy(form,false);}
  });
}
function numberInput(label,name,value,min,max,step='1') {return field(label,name,value??'',`${name==='sets'?'required ':''}min="${min}" max="${max}" step="${step}" inputmode="${step==='1'?'numeric':'decimal'}"`,'number');}
function editRoutine(record) {
  state.draft={record,items:(record?.items||[]).map(item=>({...item})),name:record?.name||'',description:record?.description||'',sourceUrl:record?.sourceUrl||'',tags:record?.tags?.join(', ')||''};
  renderRoutineEditor();
}
function renderRoutineEditor() {
  const draft=state.draft;
  openModal(`${modalHead(draft.record?'FINE-TUNE THE PLAN':'BETTER TOGETHER',draft.record?'Edit routine':'New routine')}<form id="routine-form" class="editor-form">${field('Routine name <span class="required">*</span>','name',draft.name,'required maxlength="120" placeholder="e.g. The living room leg day"')}${area('A few words about this routine','description',draft.description,'maxlength="10000" placeholder="What’s the focus? Anything to remember?"')}${field('Tags','tags',draft.tags,'placeholder="e.g. strength, full body, home"')}${field('Original workout source','sourceUrl',draft.sourceUrl,'maxlength="2048" placeholder="https://… (optional)"','url')}<div class="routine-builder"><div class="builder-heading"><h3>The lineup</h3><span>${draft.items.length} / 100 exercises</span></div><p class="field-help">Add movements in order. Set reps, time, weight, or any combination that fits.</p><div id="routine-items">${draft.items.map((item,index)=>routineEditorItem(item,index,draft.items.length)).join('')||'<div class="builder-empty">Your lineup is open. Add an exercise below.</div>'}</div><div class="exercise-picker"><label class="field"><span>Add from your library</span><select id="exercise-picker" ${state.exercises.length?'':'disabled'}><option value="">${state.exercises.length?'Choose an exercise…':'Create an exercise in your library first'}</option>${[...state.exercises].sort((a,b)=>a.name.localeCompare(b.name)).map(exercise=>`<option value="${esc(exercise.id)}">${esc(exercise.name)}</option>`).join('')}</select></label><button class="button secondary" type="button" data-action="add-item" ${state.exercises.length && draft.items.length<100?'':'disabled'}>${icon('plus')}Add</button></div></div>${errBlock()}${modalActions(draft.record?'Save changes':'Create routine',draft.record)}</form>`,true);
  $('#routine-form').addEventListener('submit',saveRoutine);
}
function routineEditorItem(item,index,total) {
  const exercise=state.exercises.find(value=>value.id===item.exerciseId);
  return `<fieldset class="routine-item" data-index="${index}"><legend><span class="item-number">${String(index+1).padStart(2,'0')}</span>${esc(exercise?.name||item.exercise?.name||'Exercise')}</legend><div class="item-tools"><button type="button" class="icon-button" data-action="move-up" data-index="${index}" aria-label="Move ${esc(exercise?.name||'exercise')} up" ${index===0?'disabled':''}>${icon('up')}</button><button type="button" class="icon-button" data-action="move-down" data-index="${index}" aria-label="Move ${esc(exercise?.name||'exercise')} down" ${index===total-1?'disabled':''}>${icon('down')}</button><button type="button" class="icon-button" data-action="remove-item" data-index="${index}" aria-label="Remove ${esc(exercise?.name||'exercise')}">${icon('close')}</button></div><div class="prescription-grid">${numberInput('Sets *','sets',item.sets,1,100)}${numberInput('Reps','reps',item.reps,1,10000)}${numberInput('Time (sec)','durationSeconds',item.durationSeconds,1,86400)}${numberInput('Weight (kg)','weightKg',item.weightKg,0,2000,'0.01')}${numberInput('Distance (meters)','distanceMeters',item.distanceMeters,1,10000000)}${numberInput('Steps','steps',item.steps,1,1000000)}</div>${field('Notes','notes',item.notes,'maxlength="2000" placeholder="e.g. 60 seconds rest, slow on the way down"')}</fieldset>`;
}
function captureRoutineDraft() {
  const form=$('#routine-form');if(!form)return;
  const values=new FormData(form);
  Object.assign(state.draft,{name:values.get('name'),description:values.get('description'),sourceUrl:values.get('sourceUrl'),tags:values.get('tags')});
  $$('#routine-items .routine-item').forEach((node,index)=>{
    const item=state.draft.items[index];
    ['sets','reps','durationSeconds','weightKg','distanceMeters','steps'].forEach(key=>{const value=$(`[name="${key}"]`,node).value;item[key]=value===''?null:Number(value);});
    item.notes=$('[name="notes"]',node).value;
  });
}
function $$(selector,root=document){return [...root.querySelectorAll(selector)];}
async function saveRoutine(event) {
  event.preventDefault();const form=event.currentTarget;captureRoutineDraft();const draft=state.draft;busy(form,true);
  try {
    const items=draft.items.map(({exerciseId,sets,reps,durationSeconds,weightKg,distanceMeters,steps,notes})=>({exerciseId,sets,reps,durationSeconds,weightKg,distanceMeters,steps,notes}));
    await api(`/api/routines${draft.record?`/${draft.record.id}`:''}`,{method:draft.record?'PUT':'POST',body:JSON.stringify({revision:draft.record?.revision,name:draft.name.trim(),description:draft.description.trim(),sourceUrl:draft.sourceUrl.trim(),tags:parseLabels(draft.tags),items})});
    const editing=Boolean(draft.record);closeModal();await loadLibrary();toast(editing?'Routine updated.':'Routine created. A little structure for your strong.');
  }catch(error){formError(form,error);busy(form,false);}
}
function externalLink(url, label, className='source-link') {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
    return `<a class="${className}" href="${esc(parsed.href)}" target="_blank" rel="noopener noreferrer">${icon('link')}${esc(label)}${icon('arrow')}</a>`;
  } catch { return ''; }
}
function details(record) {
  const exercise = state.view === 'exercises';
  const movement = exercise ? `
    ${record.imageUrl ? `<img class="detail-image" src="${esc(record.imageUrl)}" alt="${esc(record.name)}" referrerpolicy="no-referrer">` : ''}
    ${record.catalogKey ? '<span class="tag starter-tag">From your starter library · editable</span>' : ''}
    <div class="detail-section"><h3>Equipment</h3><div class="tags">${record.equipment.length ? tags(record.equipment,'equipment-tag') : '<span class="tag equipment-tag">Bodyweight · no equipment</span>'}</div></div>
    <div class="detail-section"><h3>The movement</h3><p class="preserve-lines">${esc(record.instructions || 'No instructions added yet. Edit this exercise to add your cues.')}</p></div>
    ${externalLink(record.demoUrl, 'Watch technique demonstration', 'source-link technique-link')}
    ${externalLink(record.sourceUrl, 'Original source')}` : `
    ${record.description ? `<p class="preserve-lines detail-description">${esc(record.description)}</p>` : ''}
    ${externalLink(record.sourceUrl, 'Original workout source')}
    <div class="detail-lineup">${record.items.map((item,index) => `
      <article class="lineup-item"><span class="item-number">${String(index+1).padStart(2,'0')}</span><div>
        <h3>${esc(item.exercise.name)}</h3><p>${esc(prescription(item))}</p>
        ${item.notes ? `<p class="preserve-lines item-note">${esc(item.notes)}</p>` : ''}
        ${item.exercise.instructions ? `<details><summary>Movement instructions</summary><p class="preserve-lines">${esc(item.exercise.instructions)}</p></details>` : ''}
        ${externalLink(item.exercise.demoUrl, 'Watch technique', 'source-link technique-link')}
      </div></article>`).join('') || '<p class="muted">No movements yet. Edit this routine to build your lineup.</p>'}</div>`;
  openModal(`${modalHead(exercise?'EXERCISE LIBRARY':'YOUR ROUTINE',record.name)}<div class="detail-body">${movement}<div class="tags detail-tags">${tags(record.tags)}</div><p class="detail-date">Added ${esc(formatDate(record.createdAt))}</p></div>${!exercise?`<div class="training-card-actions detail-body"><button type="button" class="button secondary" data-action="plan-routine" data-id="${esc(record.id)}">Plan this routine</button><button type="button" class="button primary" data-action="log-routine" data-id="${esc(record.id)}">Log completed workout</button></div>`:''}<div class="modal-actions"><button class="button danger" data-action="delete" data-id="${esc(record.id)}">${icon('trash')}Delete</button><button class="button primary" data-action="edit" data-id="${esc(record.id)}">${icon('edit')}Edit ${exercise?'exercise':'routine'}</button></div>`,!exercise);
}
async function restoreStarterLibrary(button) {
  if (!confirm('Restore missing starter exercises? Your existing exercises and changes will be kept.')) return;
  const userId = state.user?.id;
  button.disabled = true;
  try {
    const result = await api('/api/catalog/restore', {method:'POST', body:'{}'});
    if (state.user?.id !== userId) return;
    await loadLibrary();
    toast(result.added ? `${result.added} starter ${result.added===1?'exercise':'exercises'} restored.` : 'Your starter library is already up to date.');
  } catch (error) { button.disabled = false; toast(error.message); }
}
function prescription(item) {
  const values=[`${item.sets} ${item.sets===1?'set':'sets'}`];
  if(item.reps!=null)values.push(`${item.reps} reps`);
  if(item.durationSeconds!=null)values.push(`${item.durationSeconds} sec`);
  if(item.weightKg!=null)values.push(`${item.weightKg} kg`);
  if(item.distanceMeters!=null)values.push(`${item.distanceMeters} meters`);
  if(item.steps!=null)values.push(`${item.steps} steps`);
  return values.join(' · ');
}
function profile() {
  openModal(`${modalHead('YOUR CORNER','Your profile')}<form id="profile-form" class="editor-form">${field('Your name','displayName',state.user.displayName,'required maxlength="80" autocomplete="name"')}${field('Email address','email',state.user.email,'disabled','email')}<p class="field-help">Your email is your sign-in identity. Your library is private to your account.</p>${errBlock()}<div class="modal-actions"><button type="button" class="button danger" data-action="logout">${icon('logout')}Sign out</button><button type="submit" class="button primary">Save profile${icon('check')}</button></div></form>`);
  $('#profile-form').addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget;busy(form,true);try{const result=await api('/api/me',{method:'PATCH',body:JSON.stringify({displayName:new FormData(form).get('displayName').trim()})});state.user=result.user;closeModal();renderShell();toast('Profile updated.');}catch(error){formError(form,error);busy(form,false);}});
}
async function deleteRecord(id) {
  const record=(state.view==='exercises'?state.exercises:state.routines).find(item=>item.id===id);
  if(!record || !confirm(`Delete “${record.name}”? This cannot be undone.`))return;
  try{await api(`/api/${state.view}/${id}`,{method:'DELETE',baseRevision:record.revision});closeModal();await loadLibrary();toast(`${state.view==='exercises'?'Exercise':'Routine'} deleted.`);}catch(error){const form=$('form',modal);if(form)formError(form,error);else toast(error.message);}
}

async function handleAction(event) {
  const button=event.target.closest('[data-action]');if(!button || button.disabled)return;
  const action=button.dataset.action;
  if(action==='close'){closeModal();return;}
  if(action==='auth-toggle'){state.authMode=state.authMode==='register'?'login':'register';renderAuth();return;}
  if(action==='profile'){profile();return;}
  if(action==='import'){
    const sync=syncState();
    if(!sync.online){toast('Connect to the server to import a workout. Manual planning and logging work offline.');return;}
    if(sync.pendingCount || sync.requiresLogin){toast('Sync your pending changes or sign in before importing a workout.');return;}
    importFlow.open();return;
  }
  if(action==='restore-starter'){restoreStarterLibrary(button);return;}
  if(action==='view'){
    clearTimeout(searchTimer);++listRequest;state.view=button.dataset.view;state.q='';state.tag='';state.equipment='';state.excludeEquipment='';state.error='';state.loading=false;state.filtered=state.view==='exercises'?state.exercises:state.routines;renderShell();return;
  }
  if(action==='plan-routine'||action==='log-routine'){
    const routine=state.routines.find(value=>value.id===button.dataset.id);
    if(routine)action==='plan-routine'?training.planRoutine(routine):training.logRoutine(routine);return;
  }
  if(action==='retry'){loadLibrary();return;}
  if(action==='clear-filters'){clearTimeout(searchTimer);++listRequest;state.q='';state.tag='';state.equipment='';state.excludeEquipment='';state.error='';state.loading=false;state.filtered=state.view==='exercises'?state.exercises:state.routines;renderShell();return;}
  if(action==='toggle-exclude'){const panel=$('#exclusion-panel');panel.hidden=!panel.hidden;button.setAttribute('aria-expanded',String(!panel.hidden));if(!panel.hidden)$('#exclude-filter').focus();return;}
  if(action==='new'){state.view==='exercises'?editExercise():editRoutine();return;}
  if(action==='edit'||action==='detail'){
    const record=(state.view==='exercises'?state.exercises:state.routines).find(item=>item.id===button.dataset.id);
    if(record)action==='detail'?details(record):state.view==='exercises'?editExercise(record):editRoutine(record);return;
  }
  if(action==='delete'){deleteRecord(button.dataset.id);return;}
  if(action==='logout'){
    if(syncState().syncing){toast('Wait for the current synchronization to finish before signing out.');return;}
    if(syncState().pendingCount){confirmPendingLogout();return;}
    button.disabled=true;try{await signOut();}catch(error){button.disabled=false;toast(error.message);}return;
  }
  if(action==='logout-sync'){
    button.disabled=true;
    try{await offline.sync();if(syncState().pendingCount){toast('Resolve or export your pending changes before signing out.');button.disabled=false;return;}await signOut();}
    catch(error){button.disabled=false;toast(error.message);}return;
  }
  if(action==='logout-discard'){
    if(syncState().syncing){toast('Wait for synchronization to finish before discarding pending changes.');return;}
    if(!confirm('Discard the unsynced changes from this device and sign out? Export a recovery copy first if you want to keep them.'))return;
    button.disabled=true;try{await signOut(true);}catch(error){button.disabled=false;toast(error.message);}return;
  }
  if(action==='sync-now'){
    button.disabled=true;try{await offline.sync();await pwa.checkForUpdate(true);updateSyncBar();if(modal.open && $('.sync-issues-content',modal))showSyncIssues();else if(!modal.open)await loadLibrary();toast(syncState().pendingCount?'Some changes still need attention.':'Synchronization finished.');}
    catch(error){toast(error.message);}finally{button.disabled=false;}return;
  }
  if(action==='sync-issues'){showSyncIssues();return;}
  if(action==='export-pending'){exportPending();return;}
  if(action==='resolve-sync'){
    button.disabled=true;try{await offline.resolveConflict(button.dataset.operation,button.dataset.choice);await showSyncIssues();}
    catch(error){button.disabled=false;toast(error.message);}return;
  }
  if(action==='reauth'){
    if(modal.open){toast('Save or close your current draft before signing in again.');return;}
    state.user=null;resetLibrary();state.status={...state.status,needsSetup:false};state.authMode='login';renderAuth();toast('Sign in to the same account to synchronize your saved changes.');return;
  }
  if(action==='install-app'){
    try{const result=await pwa?.install();if(!result?.installed)showInstallHelp(result?.instructions);}
    catch(error){showInstallHelp(error.message);}return;
  }
  if(action==='pwa-update'){
    if(intervalTimer.isActive()){toast('Finish or reset your interval timer before applying an app update.');return;}
    if(modal.open){toast('Finish and save your current draft before updating.');return;}
    if(confirm('Reload ADWA to apply the update? Saved pending changes will be kept.'))await pwa?.applyUpdate?.();return;
  }
  if(action==='add-item'){
    const id=$('#exercise-picker').value;if(!id){$('#exercise-picker').focus();return;}captureRoutineDraft();state.draft.items.push({exerciseId:id,sets:['walk','run'].includes(state.exercises.find(value=>value.id===id)?.activityType)?1:3,reps:null,durationSeconds:null,weightKg:null,distanceMeters:null,steps:null,notes:''});renderRoutineEditor();return;
  }
  if(['move-up','move-down','remove-item'].includes(action)){
    captureRoutineDraft();const index=Number(button.dataset.index);const items=state.draft.items;
    if(action==='remove-item')items.splice(index,1);else{const other=index+(action==='move-up'?-1:1);[items[index],items[other]]=[items[other],items[index]];}
    renderRoutineEditor();return;
  }
}
document.addEventListener('click',handleAction);
modal.addEventListener('click',event=>{if(event.target===modal){const bounds=modal.getBoundingClientRect();if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)closeModal();}});
modal.addEventListener('cancel',event=>{event.preventDefault();closeModal();});

async function init(){
  await offline.initialize();
  try {
    state.status=await rawApi('/api/status');
    try {state.user=(await rawApi('/api/me')).user;}catch(error){if(error.status!==401)throw error;}
    if(state.user){await offline.setUser(state.user);await loadLibrary();}else renderAuth();
  }catch(error){
    if(error.status===401){state.user=null;state.status={...state.status,needsSetup:false};renderAuth();return;}
    const cached=await offline.getCachedUser();
    if(cached && !error.status){
      resetLibrary();state.user=cached;state.status={needsSetup:false,registrationEnabled:false};await offline.setUser(cached);await loadLibrary();toast('Offline mode. Saved changes stay on this device until you reconnect.');return;
    }
    app.innerHTML=`<main id="main" class="boot"><span class="wordmark">adwa<span>↗</span></span><h1>We couldn’t connect.</h1><p>${esc(error.message)}</p><p>First sign-in needs a connection. Previously synchronized accounts can reopen their library offline.</p><button class="button primary" data-action="reload">Try again</button></main>`;
    $('[data-action="reload"]').addEventListener('click',init);
  }
}
intervalTimer=createIntervalTimer({esc,getRoutines:()=>state.routines,toast});
offline=createOfflineClient({onChange:updateSyncBar,onDataChange:refreshFromSync});
pwa=initializePwa({onChange:updateSyncBar});
training=createTrainingUI({
  api,modal,openModal,closeModal,modalHead,esc,field,area,errBlock,formError,busy,toast,
  getExercises:()=>state.exercises,getRoutines:()=>state.routines,getView:()=>state.view,getUserId:()=>state.user?.id,
  onSaved:async(view)=>{if(view)state.view=view;await loadLibrary();},
});

importFlow = createImportFlow({
  api, modal, openModal, closeModal, modalHead, icon, esc, field, area,
  parseLabels, errBlock, formError, busy, toast,
  getExercises: () => state.exercises,
  getUserId: () => state.user?.id,
  onSaved: async () => {
    state.view = 'routines';
    state.q = ''; state.tag = ''; state.equipment = ''; state.excludeEquipment = '';
    await loadLibrary();
  },
});
init();
