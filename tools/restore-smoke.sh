#!/usr/bin/env bash
# Use only disposable volumes and synthetic data. No host ports or live credentials.
set -euo pipefail
engine=${ENGINE:-docker}
image=${1:?Supply a local ADWA image tag}
previous=${2:-$image}
scratch=$(mktemp -d)
volumes=()
container=
cleanup() {
  if [[ -n $container ]]; then "$engine" rm -f "$container"; fi
  for volume in "${volumes[@]}"; do "$engine" volume rm "$volume"; done
  rm -f "$scratch/archive.tar.gz"
  rmdir "$scratch"
}
trap cleanup EXIT
for i in 1 2; do
  volume=$("$engine" volume create "adwa-smoke-$(basename "$scratch")-$i")
  volumes+=("$volume")
done
check_volume() {
  container=$("$engine" run -d --network none -v "$1:/app/data" "$3")
  "$engine" exec -i "$container" node --input-type=module - "$2" <<'JS'
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
const base='http://127.0.0.1:3000/api/';
for(let i=0;i<100;i++){
  if(await fetch(base+'health').then(r=>r.ok,()=>false)) break;
  await sleep(100);
}
let cookie='';
async function api(route,body){
  const r=await fetch(base+route,{headers:{cookie,'content-type':'application/json'},
    method:body?'POST':'GET',body:JSON.stringify(body)});
  assert.ok(r.ok,route+' '+r.status+' '+(!r.ok?await r.text():''));
  if(r.headers.has('set-cookie')) cookie=r.headers.get('set-cookie').split(';')[0];
  return route.startsWith('media/')?Buffer.from(await r.arrayBuffer()).toString('base64'):r.json();
}
const account={email:'restore@example.test',password:'synthetic-test-only'};
const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6O4sAAAAASUVORK5CYII=';
if(process.argv[2]==='seed'){
  await api('auth/register',{...account,displayName:'Restore',setupCode:readFileSync('/app/data/setup-code.txt','utf8').trim()});
  const {url}=await api('media',{filename:'test.png',data});
  const {exercise}=await api('exercises',{name:'Restore run',activityType:'run',imageUrl:url});
  await api('sessions',{title:'Smoke test',performedAt:'2026-11-24T01:00:00Z',localDate:'2026-11-24',
    items:[{exerciseId:exercise.id,sets:[{distanceMeters:5000,durationSeconds:1800,steps:6000}]}]});
} else await api('auth/login',account);
assert.equal((await api('sessions')).sessions[0].items[0].sets[0].steps,6000);
const item=(await api('exercises')).exercises.find(e=>e.name==='Restore run');
assert.equal(await api(item.imageUrl.slice('/api/'.length)),data);
console.log(process.argv[2]+' verified');
JS
  "$engine" stop "$container" >/dev/null
  "$engine" rm "$container" >/dev/null
  container=
}
check_volume "${volumes[0]}" seed "$previous"
check_volume "${volumes[0]}" recreate "$previous"
run_tool() {
  "$engine" run --rm -i --network none --user root -v "$1:/app/data" --entrypoint sh "$image" -c "$2"
}
run_tool "${volumes[0]}" 'tar -czf - -C /app/data .' > "$scratch/archive.tar.gz"
run_tool "${volumes[1]}" 'tar -xzf - -C /app/data && chown -R node:node /app/data' < "$scratch/archive.tar.gz"
if [[ "$previous" != "$image" ]]; then
  check_volume "${volumes[0]}" upgrade "$image"
fi
check_volume "${volumes[1]}" restore "$previous"
