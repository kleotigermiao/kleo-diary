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
