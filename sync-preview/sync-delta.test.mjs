import {test} from 'node:test';
import assert from 'node:assert/strict';
import {applyChanges,planChanges,restorePhotos,splitPhotos} from './sync-delta.mjs';
const d='2026-12-10';
const oldPhoto='data:image/jpeg;base64,'+'AAAA'.repeat(250_000);
const newPhoto='data:image/png;base64,'+'AAAB'.repeat(25);
function fixture(){
  return {_meta:{lastModified:100,format:'legacy'},diary:{
    [d]:{glucose:[{_id:'a',time:'08:00',value:10,photos:[oldPhoto]},{_id:'b',time:'10:00',value:12}],food:[{time:'06:00',grams:5}],noteEntries:[{_id:'n',photo:oldPhoto}]},
    '2026-12-09':{water:[{time:'11:00',ml:12}]},
  },supplies:{a:{count:15}},feedingPlan:{foo:'bar'},extra:{retain:true}};
}
const q=async (l,r)=>planChanges(l.index,r,new Set(l.files.keys()));
test('legacy round trip reconstructs all entries, settings and repeated photos',async()=>{
 const f=fixture(), base=await splitPhotos(f);
 assert.equal(base.files.size,1);
 assert.deepEqual(await restorePhotos(base.index,h=>base.files.get(h)),f);
});
test('one edit sends only changed leaf and no existing photo bytes',async()=>{
 const f=fixture(),base=await splitPhotos(f);f._meta.lastModified=200;f.diary[d].glucose[0].value=15;
 const {delta,files}=await q(base,f);
 assert.deepEqual(delta.ops.map(({path})=>path),[['diary',d,'glucose',{id:'a'},'value']]);
 assert.equal(files.size,0);
 assert.ok(Buffer.byteLength(JSON.stringify(delta))<400);
 assert.deepEqual(await restorePhotos(await applyChanges(base.index,delta),h=>base.files.get(h)),f);
});
test('new photo is sent once, and deletion does not erase a shared blob',async()=>{
 const f=fixture(),base=await splitPhotos(f);
 f.diary[d].glucose[0].photos=[newPhoto];
 const {delta,files}=await q(base,f);assert.deepEqual([...files.values()],[newPhoto]);
 assert.deepEqual(await restorePhotos(await applyChanges(base.index,delta),h=>files.get(h)||base.files.get(h)),f);
});
test('deletion survives retries without resurrection',async()=>{
 const f=fixture(),base=await splitPhotos(f);f.diary[d].glucose.shift();
 const {delta,files}=await q(base,f);assert.equal(files.size,0);
 const applied=await applyChanges(base.index,delta);
 assert.deepEqual(await applyChanges(applied,delta),applied);
 assert.deepEqual(await restorePhotos(applied,h=>base.files.get(h)),f);
});
test('independent edits to distinct records from two clients merge',async()=>{
 const f=fixture(),base=await splitPhotos(f);
 let local=structuredClone(f), other=structuredClone(f);
 local.diary[d].glucose[0].value=15;local._meta.lastModified=200;
 other.diary[d].glucose[1].value=20;other._meta.lastModified=201;
 const remote=(await splitPhotos(other)).index;
 const {delta}=await q(base,local);
 const merged=await applyChanges(remote,delta);
 assert.deepEqual(merged.diary[d].glucose.map(x=>x.value),[15,20]);
 assert.equal(merged._meta.lastModified,201);
});
test('same-record conflict and delete-v-edit fail closed without mutation',async()=>{
 const f=fixture(),base=await splitPhotos(f);
 let local=structuredClone(f), other=structuredClone(f);
 local.diary[d].glucose[0].value=15;
 other.diary[d].glucose[0].value=20;
 const remote=(await splitPhotos(other)).index;
 await assert.rejects(applyChanges(remote,(await q(base,local)).delta),/conflict/);
 local.diary[d].glucose.shift();
 await assert.rejects(applyChanges(remote,(await q(base,local)).delta),/conflict/);
 assert.equal(remote.diary[d].glucose[0].value,20);
});
test('missing/invalid blobs reject restore prior to replacing legacy backup',async()=>{
 const base=await splitPhotos(fixture());
 await assert.rejects(restorePhotos(base.index,()=>undefined),/missing or damaged/);
 await assert.rejects(restorePhotos(base.index,()=>newPhoto),/missing or damaged/);
});
test('missing local IndexedDB data never becomes a valid backup',async()=>{
 const f=fixture();f.diary[d].glucose[0].photos=['idb:missing'];
 await assert.rejects(splitPhotos(f),/must be hydrated/);
});
test('old entries without stable IDs retain original array order and fields',async()=>{
 const f=fixture(),base=await splitPhotos(f);
 f.diary[d].food.push({time:'07:00',grams:10});
 f.extra.newFlag=true; f._meta.format='legacy-v2';
 const {delta}=await q(base,f);
 assert.deepEqual(await restorePhotos(await applyChanges(base.index,delta),h=>base.files.get(h)),f);
});

import {makePrivateDriveStore,publishDelta,replayDeltas,syncNamespace} from './sync-delta.mjs';
import {createHash} from 'node:crypto';
function fakeDrive(){
 const stored=[];
 let failAt=null;
 const calls=[];
 const drive=async (url,opt={})=>{
  const u=new URL(url), values=u.searchParams;
  const send=(data,status=200)=>new Response(typeof data==='string'?data:JSON.stringify(data),{status});
  calls.push([opt.method||'GET',u.pathname,values.get('q')]);
  if(u.pathname.startsWith('/upload/')){
    assert.equal(opt.method,'POST');
    const parts=opt.body.split('--'+opt.headers['Content-Type'].split('boundary=')[1]);
    const meta=JSON.parse(parts[1].split('\r\n\r\n')[1].trim());
    assert.deepEqual(meta.parents,['appDataFolder']);
    if(failAt&&meta.name.includes(failAt))return send({},503);
    const body=parts[2].split('\r\n\r\n')[1].slice(0,-2);
    const file={name:meta.name,id:'blob-'+stored.length,sha256Checksum:createHash('sha256').update(body).digest('hex')};
    stored.push({file,body});return send(file);
  }
  if(values.has('alt'))return send(stored.find(x=>u.pathname.endsWith('/'+x.file.id)).body);
  assert.equal(values.get('spaces'),'appDataFolder');
  const q=values.get('q'),term=q.split("'")[1];
  const files=stored.map(x=>x.file).filter(f=>q.includes('contains')?f.name.startsWith(term):f.name===term);
  const offset=Number(values.get('pageToken')||0);
  return send({files:files.slice(offset,offset+1),...(offset+1<files.length?{nextPageToken:String(offset+1)}:{})});
 };
 return {store:makePrivateDriveStore(drive),stored,calls,fail:v=>{failAt=v;}};
}
test('private store confirms photo before delta and never updates legacy Drive files',async()=>{
 const {store,stored,calls}=fakeDrive(), base=await splitPhotos(fixture());
 const next=fixture();next.diary[d].glucose[0].photos=[newPhoto];
 const ns=await syncNamespace(base.index), plan=await q(base,next);
 const id=await publishDelta(store,ns,new Set(),plan);
 assert.equal(await publishDelta(store,ns,new Set(),plan),id);
 assert.deepEqual(stored.map(x=>x.file.name.includes('-photo-')), [true,false]);
 assert(stored.every(x=>!x.body.includes(oldPhoto)));
 assert(calls.every(([method])=>method!=='PATCH'&&method!=='DELETE'));
 const rebuilt=await replayDeltas(store,base.index);
 assert.deepEqual(await restorePhotos(rebuilt.index,h=>base.files.get(h)||store.get(ns,'photo',h)),next);
});
test('failed photo upload leaves no published journal entry',async()=>{
 const {store,stored,fail}=fakeDrive(),base=await splitPhotos(fixture());
 const f=fixture();f.diary[d].glucose[0].photos=[newPhoto];fail('-photo-');
 await assert.rejects(publishDelta(store,await syncNamespace(base.index),new Set(),await q(base,f)),/append failed/);
 assert.equal(stored.length,0);
});
test('journal replays full paginated list, then rejects a missing parent',async()=>{
 const {store,stored}=fakeDrive(),base=await splitPhotos(fixture()),ns=await syncNamespace(base.index);
 const f=fixture();f.diary[d].glucose[0].value=17;
 const first=await publishDelta(store,ns,new Set(),await q(base,f));
 const r=await replayDeltas(store,base.index);
 f.diary[d].glucose[1].value=21;
 await publishDelta(store,ns,r.observed,await planChanges(r.index,f,new Set(base.files.keys())));
 assert.equal((await replayDeltas(store,base.index)).index.diary[d].glucose[1].value,21);
 stored.splice(stored.findIndex(x=>x.file.sha256Checksum===first),1);
 await assert.rejects(replayDeltas(store,base.index),/history incomplete/);
});
