// Experimental only. Not called from the diary, and does not touch Google Drive.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (o,k) => Object.hasOwn(o,k);
const cell = (o,k) => has(o,k) ? {present:true,value:o[k]} : {present:false};
const eq = (a,b) => canonical(a) === canonical(b);
const dates = (a,b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
const photoURI = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i;
const hashRE = /^[a-f0-9]{64}$/;
const set = (o,k,v) => Object.defineProperty(o,k,{value:v,writable:true,configurable:true,enumerable:true});
function canonical(x){
  if(Array.isArray(x)) return '[' + x.map(canonical).join(',') + ']';
  if(object(x)) return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';
  const s = JSON.stringify(x);
  if(s === undefined) throw new Error('not backup JSON');
  return s;
}
async function sha(x){
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(x));
  return Array.from(new Uint8Array(bytes), b=>b.toString(16).padStart(2,'0')).join('');
}
const clone = x => JSON.parse(canonical(x));
function checkEnvelope(e){
  if(!object(e) || !object(e._meta) || !object(e.diary)) throw new Error('not a diary backup');
}
export async function splitPhotos(envelope){
  checkEnvelope(envelope);
  const index=clone(envelope), files=new Map();
  const pending=new Map();
  async function ref(value){
    if(typeof value==='string' && value.startsWith('idb:')) throw new Error('photo must be hydrated before delta computation');
    if(typeof value!=='string' || !photoURI.test(value)) return value;
    if(!pending.has(value)) pending.set(value,sha(value));
    const hash=await pending.get(value);
    files.set(hash,value);
    return {kleoPhotoSHA256:hash};
  }
  for(const day of Object.values(index.diary)){
    for(const entries of Object.values(day)){
      if(!Array.isArray(entries)) continue;
      for(const entry of entries){
        if(!object(entry)) continue;
        if(has(entry,'photo')) entry.photo=await ref(entry.photo);
        if(Array.isArray(entry.photos)) entry.photos=await Promise.all(entry.photos.map(ref));
      }
    }
  }
  return {index,files};
}
export async function restorePhotos(index,loadFile){
  checkEnvelope(index);
  const out=clone(index), pending=new Map();
  async function photo(value){
    if(!object(value) || !has(value,'kleoPhotoSHA256')) return value;
    const hash=value.kleoPhotoSHA256;
    if(typeof hash!=='string' || !hashRE.test(hash) || Object.keys(value).length!==1) throw new Error('invalid photo pointer');
    if(!pending.has(hash))pending.set(hash,(async()=>{
      const text=await loadFile(hash);
      if(typeof text!=='string' || !photoURI.test(text) || await sha(text)!==hash) throw new Error('missing or damaged photo: '+hash);
      return text;
    })());
    return pending.get(hash);
  }
  for(const day of Object.values(out.diary)){
    for(const entries of Object.values(day)) {
      if(!Array.isArray(entries)) continue;
      for(const entry of entries){
        if(!object(entry)) continue;
        if(has(entry,'photo')) entry.photo=await photo(entry.photo);
        if(Array.isArray(entry.photos)) entry.photos=await Promise.all(entry.photos.map(photo));
      }
    }
  }
  return out;
}
const ids = arr => Array.isArray(arr) && arr.every(x=>object(x)&&typeof x._id==='string'&&x._id.length>0) &&
   (new Set(arr.map(x=>x._id))).size===arr.length;
export async function planChanges(base, next, knownHashes){
  const nextSplit = await splitPhotos(next);
  const ops=[];
  checkEnvelope(base);
  const baseId = await sha(canonical(base));
  async function compare(a,b,path){
    if(eq(a,b))return;
    if(!a.present || !b.present){
      if(!a.present && !b.present)return;
    }else if(object(a.value) && object(b.value)){
      for(const k of dates(a.value,b.value))await compare(cell(a.value,k),cell(b.value,k),[...path,k]);
      return;
    }else if(ids(a.value) && ids(b.value) && eq(a.value.map(x=>x._id),b.value.map(x=>x._id))){
      // An edit to a stable ID can merge with an independent edit to a different record.
      for(let i=0;i<a.value.length;i++)await compare({present:true,value:a.value[i]},{present:true,value:b.value[i]},[...path,{id:a.value[i]._id}]);
      return;
    }
    ops.push({path,expect:await sha(canonical(a)),next:b});
  }
  for(const k of dates(base,nextSplit.index))if(k!=='_meta')await compare(cell(base,k),cell(nextSplit.index,k),[k]);
  for(const k of dates(base._meta,nextSplit.index._meta)){
    if(k!=='lastModified') await compare(cell(base._meta,k),cell(nextSplit.index._meta,k),['_meta',k]);
  }
  // Timestamps are revision metadata only. They must not create false conflict between independent edits.
  const lastModified=Number(nextSplit.index._meta.lastModified||0);
  if(!Number.isSafeInteger(lastModified) || lastModified<0)throw new Error('invalid time in backup');
  const delta={kind:'kleo-delta-v1',baseId,lastModified,ops};
  const files=new Map([...nextSplit.files].filter(([hash])=>!knownHashes.has(hash)));
  return {delta,files};
}
export async function applyChanges(remote, delta){
  checkEnvelope(remote);
  if(delta.kind!=='kleo-delta-v1' || !hashRE.test(delta.baseId) || !Number.isSafeInteger(delta.lastModified) || delta.lastModified<0 || !Array.isArray(delta.ops)) throw new Error('invalid delta');
  const result=clone(remote);
  for(const {path,expect,next} of delta.ops){
    if(!Array.isArray(path) || !path.length || (path[0]==='_meta' && (path.length<2 || path[1]==='lastModified')) || !hashRE.test(expect) || typeof next?.present!=='boolean') throw new Error('invalid delta operation');
    let parent=result;
    for(const part of path.slice(0,-1)){
      if(typeof part==='string' && object(parent) && has(parent,part)) parent=parent[part];
      else if(object(part) && typeof part.id==='string' && ids(parent)) parent=parent.find(x=>x._id===part.id);
      else throw new Error('conflict: unavailable path '+JSON.stringify(path));
    }
    const last=path.at(-1);
    if(!object(parent) || typeof last!=='string') throw new Error('conflict: invalid path '+JSON.stringify(path));
    const prev=cell(parent,last);
    if(eq(prev,next))continue; // idempotent duplicate delivery
    if(await sha(canonical(prev))!==expect)throw new Error('conflict: both devices edited '+JSON.stringify(path));
    if(next.present)set(parent,last,clone(next.value));
    else delete parent[last];
  }
  if(has(result._meta,'lastModified') || delta.lastModified)result._meta.lastModified=Math.max(Number(result._meta.lastModified)||0,delta.lastModified);
  checkEnvelope(result);
  return result;
}
