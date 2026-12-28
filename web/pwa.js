export function initializePwa({onChange}={}) {
  const secure=globalThis.isSecureContext===true;
  const supported=secure && 'serviceWorker' in navigator;
  const display=globalThis.matchMedia?.('(display-mode: standalone)');
  const state={supported,installed:Boolean(display?.matches || navigator.standalone),canInstall:false,updateAvailable:false,needsHttps:!secure};
  let prompt=null;
  let registration=null;
  let lastUpdateCheck=0;
  let checking=null;
  const getState=()=>({...state});
  const notify=()=>{try{onChange?.(getState());}catch{}};
  globalThis.addEventListener('beforeinstallprompt',event=>{
    event.preventDefault();prompt=event;state.canInstall=true;notify();
  });
  globalThis.addEventListener('appinstalled',()=>{
    prompt=null;state.installed=true;state.canInstall=false;notify();
  });
  display?.addEventListener?.('change',event=>{state.installed=event.matches || Boolean(navigator.standalone);notify();});
  if(supported) {
    navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'none'}).then(result=>{
      registration=result;
      state.updateAvailable=Boolean(result.waiting && navigator.serviceWorker.controller);notify();
      result.addEventListener('updatefound',()=>{
        const worker=result.installing;
        worker?.addEventListener('statechange',()=>{
          if(worker.state==='installed' && navigator.serviceWorker.controller){state.updateAvailable=true;notify();}
        });
      });
    }).catch(()=>{state.supported=false;notify();});
    globalThis.addEventListener('online',()=>checkForUpdate(true));
    globalThis.addEventListener('focus',()=>{if(!document.hidden)checkForUpdate();});
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)checkForUpdate();});
  }
  async function checkForUpdate(force=false) {
    if(!registration || navigator.onLine===false || checking || (!force && Date.now()-lastUpdateCheck<60000))return false;
    lastUpdateCheck=Date.now();
    checking=registration.update().then(()=>true,()=>false).finally(()=>{checking=null;});
    return checking;
  }
  async function install() {
    if(state.installed)return {installed:true};
    if(!prompt) return {installed:false,instructions:state.needsHttps
      ? 'Open ADWA through a trusted HTTPS address to install it and enable offline reopening.'
      : /iPhone|iPad|iPod/.test(navigator.userAgent)
        ? 'In Safari, tap Share, then Add to Home Screen. Open ADWA online once before using it offline.'
        : 'Use your browser’s Install app or Add to Home Screen menu. Open ADWA online once before using it offline.'};
    const pending=prompt;prompt=null;state.canInstall=false;notify();
    await pending.prompt();
    const choice=await pending.userChoice;
    return {installed:choice.outcome==='accepted'};
  }
  async function applyUpdate() {
    if(!registration?.waiting)return false;
    // Called only by an explicit UI action after unsaved-form confirmation.
    navigator.serviceWorker.addEventListener('controllerchange',()=>location.reload(),{once:true});
    registration.waiting.postMessage({type:'ACTIVATE_UPDATE'});
    return true;
  }
  queueMicrotask(notify);
  return {getState,install,applyUpdate,checkForUpdate};
}
