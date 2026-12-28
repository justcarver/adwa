// Run directly: node tests/offline-browser.mjs (requires local Chromium).
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/app.js';
import { openBrowser } from '../tools/browser.mjs';

const directory=await mkdtemp(join(tmpdir(),'adwa-offline-browser-'));
const app=createApp({dataDir:directory,allowSignup:true,seedCatalog:false});
const serve=app.server.listeners('request')[0];
app.server.removeListener('request',serve);
app.server.on('request',(req,res)=>{
  if(req.url==='/offline-test'){res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><title>Offline storage test</title><link rel="icon" href="/icon.svg"><p>Isolated offline-client test</p>');}
  else serve(req,res);
});
let browser;
try {
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  browser=await openBrowser();
  const {send,until}=browser;
  const evaluate=source=>browser.evaluate(`(async()=>{${!source.includes(';')||source.trim().startsWith('(async()=>')?`return (${source});`:source}})()`);
  await send('Page.navigate',{url:`http://127.0.0.1:${app.server.address().port}/offline-test`});
  await until('document.readyState==="complete"');
  await evaluate(`(async()=>{
    window.createOfflineClient=(await import('/offline.js')).createOfflineClient;
    window.networkDisabled=false;window.dropPushResponse=false;
    window.testFetch=async(path,options)=>{
      if(window.networkDisabled)throw new TypeError('Simulated disconnection');
      const result=await fetch(path,options);
      if(path==='/api/sync/push'&&window.dropPushResponse){window.dropPushResponse=false;await result.text();throw new TypeError('Response lost after commit');}
      return result;
    };
    window.direct=async(path,method='GET',body)=>{
      const result=await fetch(path,{method,headers:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
      if(!result.ok)throw new Error('Direct API '+result.status+': '+await result.text());
      return result.json();
    };
    window.alice=(await direct('/api/auth/register','POST',{displayName:'Alice',email:'alice@offline.test',password:'a-long-offline-password'})).user;
    window.client=createOfflineClient({fetchImpl:testFetch});await client.initialize();await client.setUser(alice);
    window.exercise=(await client.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'Test run',activityType:'run',tags:['running'],equipment:[]})})).exercise;
    window.routine=(await client.request('/api/routines',{method:'POST',body:JSON.stringify({name:'Five kilometer plan',items:[{exerciseId:exercise.id,sets:1,distanceMeters:5000,durationSeconds:1800}]})})).routine;
    window.plan=(await client.request('/api/schedules',{method:'POST',body:JSON.stringify({title:'Run tomorrow',scheduledDate:'2026-11-24',scheduledTime:'07:00',routineId:routine.id})})).schedule;
    window.makeLog=(title='Offline run')=>({title,performedAt:'2026-11-23T12:00:00Z',localDate:'2026-11-23',scheduleId:plan.id,items:[{exerciseId:exercise.id,sets:[{completed:true,distanceMeters:5000,durationSeconds:1500,steps:6200}]}]});
  })()`);
  assert.equal(await evaluate('client.getState().pendingCount'),0);

  await evaluate(`(async()=>{
    networkDisabled=true;
    window.logged=(await client.request('/api/sessions',{method:'POST',body:JSON.stringify(makeLog())})).session;
    await client.request('/api/schedules/'+plan.id,{method:'PUT',body:JSON.stringify({...plan,status:'completed'})});
    window.fresh=createOfflineClient({fetchImpl:testFetch});await fresh.initialize();
  })()`);
  assert.equal(await evaluate('logged._pending'),true);
  assert.equal(await evaluate('fresh.getState().pendingCount'),2,'queue survives new client reconstruction');
  assert.equal(await evaluate('(await fresh.getCachedUser()).id'),await evaluate('alice.id'));
  assert.equal(await evaluate('(await fresh.request("/api/records")).summary.totalSteps'),6200);
  assert.equal(await evaluate('(await fresh.request("/api/records")).records[0].fastestTimes[0].distanceMeters'),5000);
  assert.equal(await evaluate('(await direct("/api/sessions")).sessions.length'),0,'offline writes not yet on server');
  await evaluate('networkDisabled=false;await fresh.sync()');
  assert.equal(await evaluate('fresh.getState().pendingCount'),0);
  assert.equal(await evaluate('(await direct("/api/sessions")).sessions.length'),1);
  assert.equal(await evaluate('(await direct("/api/schedules/"+plan.id)).schedule.status'),'completed');

  await evaluate(`window.client=fresh;dropPushResponse=true;window.ambiguous=(await client.request('/api/sessions',{method:'POST',body:JSON.stringify(makeLog('Ambiguous response'))})).session;`);
  assert.equal(await evaluate('(await direct("/api/sessions")).sessions.length'),2);
  assert.equal(await evaluate('client.getState().pendingCount'),1,'lost acknowledgement leaves frozen op queued');
  await evaluate('await client.sync()');
  assert.equal(await evaluate('client.getState().pendingCount'),0);
  assert.equal(await evaluate('(await direct("/api/sessions")).sessions.length'),2,'receipt replay does not duplicate log');

  await evaluate(`(async()=>{
    networkDisabled=true;
    await client.request('/api/exercises/'+exercise.id,{method:'PUT',body:JSON.stringify({...exercise,name:'My offline run'})});
    await client.request('/api/sessions',{method:'POST',body:JSON.stringify(makeLog('Independent queued run'))});
    await direct('/api/exercises/'+exercise.id,'PUT',{...exercise,name:'Server run'});
    networkDisabled=false;await client.sync();
  })()`);
  assert.equal(await evaluate('client.getState().conflictCount'),1);
  assert.equal(await evaluate('(await client.request("/api/exercises/"+exercise.id)).exercise.name'),'My offline run','bootstrap preserves local intent');
  assert.equal(await evaluate('client.getState().pendingCount'),2,'dependent FIFO remains queued after conflict');
  await evaluate('await client.resolveConflict((await client.getConflicts())[0].operationId,"server")');
  assert.equal(await evaluate('client.getState().pendingCount'),0);
  assert.equal(await evaluate('(await direct("/api/sessions")).sessions.length'),3,'unrelated queued log survives conflict resolution');
  assert.equal(await evaluate('(await client.request("/api/exercises/"+exercise.id)).exercise.name'),'Server run');

  await evaluate(`(async()=>{
    window.latest=(await client.request('/api/exercises/'+exercise.id)).exercise;
    networkDisabled=true;
    await client.request('/api/exercises/'+exercise.id,{method:'PUT',body:JSON.stringify({...latest,name:'Keep my run'})});
    await direct('/api/exercises/'+exercise.id,'PUT',{...latest,name:'Another device run'});
    networkDisabled=false;await client.sync();
    await client.resolveConflict((await client.getConflicts())[0].operationId,'mine');
  })()`);
  assert.equal(await evaluate('(await direct("/api/exercises/"+exercise.id)).exercise.name'),'Keep my run');
  assert.equal(await evaluate('client.getState().pendingCount'),0);

  await evaluate(`(async()=>{
    window.stale=(await client.request('/api/exercises/'+exercise.id)).exercise;
    await direct('/api/exercises/'+exercise.id,'PUT',{...stale,name:'Changed while form open'});
    await client.sync();
  })()`);
  assert.equal(await evaluate(`await client.request('/api/exercises/'+exercise.id,{method:'PUT',body:JSON.stringify({...stale,name:'Stale form intent'})}).then(()=>0,failure=>failure.status)`),409,'original form revision protects against background refresh overwrites');
  assert.equal(await evaluate('(await direct("/api/exercises/"+exercise.id)).exercise.name'),'Changed while form open');
  await evaluate('await client.resolveConflict((await client.getConflicts())[0].operationId,"server")');

  await evaluate(`(async()=>{
    window.free=(await client.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'Free movement'})})).exercise;
    networkDisabled=true;
    await client.request('/api/exercises/'+free.id,{method:'PUT',body:JSON.stringify({...free,name:'Recreated explicitly'})});
    await direct('/api/exercises/'+free.id,'DELETE');networkDisabled=false;await client.sync();
    await client.resolveConflict((await client.getConflicts())[0].operationId,'mine');
  })()`);
  assert.equal(await evaluate('(await direct("/api/exercises/"+free.id)).exercise.name'),'Recreated explicitly','explicit mine may recreate tombstone');

  await evaluate(`(async()=>{
    networkDisabled=true;
    await client.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'Alice pending private exercise'})});
    networkDisabled=false;
    window.bob=(await direct('/api/auth/register','POST',{displayName:'Bob',email:'bob@offline.test',password:'another-long-offline-password'})).user;
    await client.setUser(bob);
  })()`);
  assert.equal(await evaluate('(await client.request("/api/exercises")).exercises.length'),0,'second owner does not see prior owner data');
  assert.equal(await evaluate('(await client.exportPending()).includes("Alice pending private exercise")'),false,'second owner cannot export prior queue');
  assert.equal(await evaluate('(await direct("/api/exercises")).exercises.length'),0,'prior owner pending data not uploaded with second owner cookie');
  await evaluate(`(async()=>{
    await direct('/api/auth/login','POST',{email:'alice@offline.test',password:'a-long-offline-password'});await client.setUser(alice);
  })()`);
  assert.ok(await evaluate('(await direct("/api/exercises")).exercises.some(record=>record.name==="Alice pending private exercise")'),'prior queue survives owner switch and syncs under matching login');

  await evaluate(`(async()=>{
    networkDisabled=true;await client.request('/api/sessions',{method:'POST',body:JSON.stringify(makeLog('Expired session pending'))});
    await direct('/api/auth/logout','POST');networkDisabled=false;await client.sync();
  })()`);
  assert.equal(await evaluate('client.getState().requiresLogin'),true);
  assert.equal(await evaluate('client.getState().pendingCount'),1,'401 retains pending performance');
  await evaluate(`(async()=>{
    await direct('/api/auth/login','POST',{email:'alice@offline.test',password:'a-long-offline-password'});await client.setUser(alice);
    networkDisabled=true;await client.request('/api/sessions',{method:'POST',body:JSON.stringify(makeLog('Export me'))});
  })()`);
  assert.equal(await evaluate('client.getState().pendingCount'),1);
  assert.equal(await evaluate('await client.clearUser().then(()=>0,failure=>failure.status)'),409,'logout never silently discards queued work');
  assert.ok(await evaluate('(await client.exportPending()).includes("Export me")'));
  await evaluate('await client.clearUser({discardPending:true})');
  assert.equal(await evaluate('await client.getCachedUser()'),null,'explicit logout clears cached identity');
  assert.equal(await evaluate('client.getState().pendingCount'),0);

  await evaluate(`(async()=>{
    await client.setUser(alice);networkDisabled=true;
    window.newWalk=(await client.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'New offline walk',activityType:'walk'})})).exercise;
    window.newRoutine=(await client.request('/api/routines',{method:'POST',body:JSON.stringify({name:'Offline plan template',items:[{exerciseId:newWalk.id,sets:1,distanceMeters:400}]})})).routine;
    window.newPlan=(await client.request('/api/schedules',{method:'POST',body:JSON.stringify({title:'New offline plan',scheduledDate:'2026-11-25',routineId:newRoutine.id,routineSnapshot:newRoutine})})).schedule;
    await client.request('/api/sessions',{method:'POST',body:JSON.stringify({title:'Fully offline-created walk',performedAt:'2026-11-25T10:00:00Z',localDate:'2026-11-25',scheduleId:newPlan.id,items:[{exerciseId:newWalk.id,exerciseSnapshot:newWalk,sets:[{distanceMeters:400,steps:500,durationSeconds:600,completed:true}]}]})});
  })()`);
  assert.equal(await evaluate('client.getState().pendingCount'),4,'cross-entity dependency chain remains durable');
  await evaluate('networkDisabled=false;await client.sync()');
  assert.equal(await evaluate('client.getState().pendingCount'),0,'creates sync in dependency order');
  assert.ok(await evaluate('(await direct("/api/sessions")).sessions.some(record=>record.title==="Fully offline-created walk")'));

  // Delay delivery of actual IndexedDB results, rather than using timer races.
  // The write still commits to the original owner while a newer login proceeds.
  await evaluate(`(async()=>{
    networkDisabled=true;
    const openStore=(await import('/offline-store.js')).openOfflineStore;
    window.storageGate=null;
    window.armStorageGate=(method,id,{before=false}={})=>{
      let enter,release;
      window.gateEntered=new Promise(resolve=>enter=resolve);
      const released=new Promise(resolve=>release=resolve);
      window.releaseStorageGate=release;
      storageGate={method,id,before,enter,released,used:false};
    };
    window.raceClient=createOfflineClient({fetchImpl:testFetch,openStore:async()=>{
      window.realStore=await openStore();
      return Object.fromEntries(Object.entries(realStore).map(([name,operation])=>[name,async(...args)=>{
        const gate=storageGate;
        const delayed=gate&&!gate.used&&gate.method===name&&(gate.id===undefined||gate.id===args[0]);
        if(delayed)gate.used=true;
        if(delayed&&gate.before){gate.enter();await gate.released;}
        const result=await operation(...args);
        if(delayed&&!gate.before){gate.enter();await gate.released;}
        return result;
      }]));
    }});
    await raceClient.setUser(alice);
    await raceClient.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'Private delayed Alice work'})});
    window.switchRaceOwner=async()=>{
      const switching=raceClient.setUser(bob);
      while(raceClient.getState().ownerId!==bob.id)await new Promise(resolve=>setTimeout(resolve,0));
      releaseStorageGate();await switching;
    };
  })()`);
  for(const [name,operation] of [
    ['GET',`raceClient.request('/api/exercises')`],
    ['write read',`raceClient.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'Never queued after stale read'})})`],
    ['conflicts',`raceClient.getConflicts()`],
    ['export',`raceClient.exportPending()`],
    ['logout',`raceClient.clearUser({discardPending:true})`],
    ['sync',`raceClient.sync()`],
  ]) {
    await evaluate(`await raceClient.setUser(alice);armStorageGate('getOwner',alice.id);window.delayedResult=(${operation}).then(value=>({value}),failure=>({status:failure.status}));await gateEntered;await switchRaceOwner();window.finishedRace=await delayedResult;`);
    assert.equal(await evaluate('raceClient.getState().ownerId'),await evaluate('bob.id'),`${name}: delayed Alice read cannot replace Bob`);
    assert.equal(await evaluate('(await raceClient.getCachedUser()).id'),await evaluate('bob.id'),`${name}: cached identity remains Bob`);
    assert.equal(await evaluate('raceClient.getState().pendingCount'),0,`${name}: Bob never receives Alice queue`);
    assert.equal(await evaluate('(await raceClient.exportPending()).includes("Private delayed Alice work")'),false,`${name}: export remains account-scoped`);
    assert.ok(await evaluate('(await realStore.getOwner(alice.id)).queue.some(operation=>operation.value?.name==="Private delayed Alice work")'),`${name}: Alice pending work remains durable`);
    if(['GET','write read','export','logout'].includes(name))assert.equal(await evaluate('finishedRace.status'),401,`${name}: caller must not receive the old account result`);
    if(name==='conflicts')assert.deepEqual(await evaluate('finishedRace.value'),[]);
  }
  await evaluate(`await raceClient.setUser(alice);armStorageGate('mutateOwner',alice.id);window.delayedResult=raceClient.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'Committed to Alice during switch'})}).then(()=>0,failure=>failure.status);await gateEntered;await switchRaceOwner();`);
  assert.equal(await evaluate('await delayedResult'),401,'late durable write reports account switch');
  assert.equal(await evaluate('raceClient.getState().ownerId'),await evaluate('bob.id'));
  assert.ok(await evaluate('(await realStore.getOwner(alice.id)).queue.some(operation=>operation.value?.name==="Committed to Alice during switch")'),'late write remains under Alice for recovery');
  assert.equal(await evaluate('raceClient.getState().pendingCount'),0);

  for(const [method,id,before] of [['mutateOwner','alice.id',false],['setMeta',`'activeOwner'`,true]]) {
    await evaluate(`armStorageGate('${method}',${id},{before:${before}});window.olderSignIn=raceClient.setUser(alice);await gateEntered;await raceClient.setUser(bob);releaseStorageGate();await olderSignIn;`);
    assert.equal(await evaluate('raceClient.getState().ownerId'),await evaluate('bob.id'),'concurrent setUser keeps latest identity');
    assert.equal(await evaluate('await realStore.getMeta("activeOwner")'),await evaluate('bob.id'),'concurrent setUser keeps latest durable identity');
  }

  await evaluate(`await raceClient.setUser(alice);armStorageGate('getOwner',alice.id);window.delayedResult=raceClient.request('/api/exercises').then(()=>0,failure=>failure.status);await gateEntered;await raceClient.setUser(alice);releaseStorageGate();`);
  assert.equal(await evaluate('await delayedResult'),401,'epoch guards also reject delayed results after same-account reauthentication');
  await evaluate(`armStorageGate('getOwner',alice.id);window.sender=new BroadcastChannel('adwa-offline-events');sender.postMessage({kind:'data',ownerId:alice.id});await gateEntered;await switchRaceOwner();await new Promise(resolve=>setTimeout(resolve,20));sender.close();`);
  assert.equal(await evaluate('raceClient.getState().ownerId'),await evaluate('bob.id'),'late broadcast read cannot replace current account');
  assert.equal(await evaluate('raceClient.getState().pendingCount'),0);

  await evaluate(`(async()=>{
    await raceClient.setUser(alice);
    armStorageGate('clearOwner',alice.id,{before:true});
    window.delayedLogout=raceClient.clearUser({discardPending:true});await gateEntered;
    await raceClient.setUser(alice);releaseStorageGate();await delayedLogout;
  })()`);
  assert.equal(await evaluate('(await raceClient.getCachedUser()).id'),await evaluate('alice.id'),'new sign-in supersedes a delayed logout');
  assert.ok(await evaluate('(await realStore.getOwner(alice.id)).queue.length>0'),'superseded logout preserves recovered pending work');
  assert.equal(await evaluate('await realStore.getMeta("activeOwner")'),await evaluate('alice.id'));

  await evaluate(`(async()=>{
    await direct('/api/auth/login','POST',{email:'alice@offline.test',password:'a-long-offline-password'});
    armStorageGate('mutateOwner',alice.id);
    networkDisabled=false;window.delayedSync=raceClient.sync();await gateEntered;
    await direct('/api/auth/login','POST',{email:'bob@offline.test',password:'another-long-offline-password'});
    await switchRaceOwner();await delayedSync;
  })()`);
  assert.equal(await evaluate('raceClient.getState().ownerId'),await evaluate('bob.id'),'late acknowledgement cannot replace Bob');
  assert.equal(await evaluate('raceClient.getState().pendingCount'),0);
  assert.equal(await evaluate('(await realStore.getOwner(alice.id)).queue.length'),0,'original-owner acknowledgement remains durably applied');
  assert.equal(await evaluate('(await raceClient.request("/api/exercises")).exercises.length'),0,'acknowledged Alice data never enters Bob projection');

  // Return the online fallback check to the authenticated Alice fixture.
  await evaluate(`await direct('/api/auth/login','POST',{email:'alice@offline.test',password:'a-long-offline-password'});`);

  await evaluate(`(async()=>{
    networkDisabled=false;
    Object.defineProperty(window,'indexedDB',{value:undefined,configurable:true});
    window.fallback=createOfflineClient({fetchImpl:testFetch});await fallback.initialize();await fallback.setUser(alice);
  })()`);
  assert.equal(await evaluate('fallback.getState().supported'),false);
  assert.ok(await evaluate('(await fallback.request("/api/exercises")).exercises.length>0'),'no-IDB browser can still work online');
  await evaluate(`await direct('/api/auth/login','POST',{email:'bob@offline.test',password:'another-long-offline-password'});`);
  assert.equal(await evaluate(`await fallback.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'Must never enter Bob account'})}).then(()=>0,failure=>failure.status)`),403,'no-IDB stale owner cannot mutate the new cookie owner');
  assert.equal(await evaluate('(await direct("/api/exercises")).exercises.length'),0,'owner header protects Bob online data');
  await evaluate(`(async()=>{
    await direct('/api/auth/login','POST',{email:'alice@offline.test',password:'a-long-offline-password'});
    let enter,release;
    window.responseEntered=new Promise(resolve=>enter=resolve);
    const released=new Promise(resolve=>release=resolve);window.releaseResponse=release;
    window.fallbackLate=createOfflineClient({fetchImpl:async(path,options)=>{
      const response=await testFetch(path,options);enter();await released;return response;
    }});
    await fallbackLate.setUser(alice);
    window.lateResponse=fallbackLate.request('/api/exercises').then(()=>0,failure=>failure.status);
    await responseEntered;await fallbackLate.setUser(bob);releaseResponse();
  })()`);
  assert.equal(await evaluate('await lateResponse'),401,'no-IDB late response is rejected after owner switch');
  assert.equal(await evaluate('fallbackLate.getState().ownerId'),await evaluate('bob.id'));
  await evaluate('networkDisabled=true');
  assert.equal(await evaluate('await fallback.request("/api/exercises",{method:"POST",body:JSON.stringify({name:"Must not pretend saved"})}).then(()=>false,()=>true)'),true,'no-IDB offline write fails visibly');
  // The stale-cookie regression intentionally receives one network-level 403.
  assert.equal(browser.errors.filter(message=>message.includes('403 (Forbidden)')).length,1);
  assert.deepEqual(browser.errors.filter(message=>!message.includes('403 (Forbidden)')),[]);
  console.log('Offline browser checks passed: durable queue, records projection, lost-ack retry, server/mine/tombstone/stale-form conflicts, dependency chains, account isolation, reauth retention, export, logout protection, delayed IndexedDB account isolation, concurrent sign-ins, and no-IDB online fallback.');
} finally {
  await browser?.close();await app.close();await rm(directory,{recursive:true,force:true});
}
