import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { Scene } from '../src/scene.js';
import { initRecent } from '../src/recent.js';
import { loadImageInto, renderToCanvas } from '../src/io.js';
import { encodeSceneChunk } from '../src/png-meta.js';
import { register, typeFor } from '../src/registry.js';
import rect from '../src/tools/rect.js';
import cloud from '../src/tools/revcloud.js';
import linear from '../src/tools/linear.js';
import balloon from '../src/tools/balloon.js';
import { tool as select } from '../src/tools/select.js';
import bg from '../src/tools/bgremove.js';

// No real app windows, clipboard, user images or persistence are touched.
const timers = new Map(); let timerId = 0;
globalThis.setTimeout = (fn, ms = 0) => { const id = ++timerId; timers.set(id, {fn, ms}); return id; };
globalThis.clearTimeout = id => timers.delete(id);
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
async function runTimers(ms) {
  const due = [...timers.entries()].filter(([, t]) => t.ms === ms);
  for (const [id, t] of due) { if (!timers.delete(id)) continue; await t.fn(); }
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
const basePng = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
let arcs = [];
function makeCanvas() {
  const cv = { width: 4, height: 4, tag: 'canvas' };
  const ctx = new Proxy({ canvas: cv,
    measureText: s => ({ width: String(s).length * 10 }),
    getImageData: (x,y,w,h) => ({data: new Uint8ClampedArray(w*h*4).fill(255),width:w,height:h}),
    arc: (x,y,r) => arcs.push({x,y,r}),
  }, {get(t,k) { return k in t ? t[k] : (()=>{}); }});
  cv.getContext = () => ctx;
  cv.toBlob = fn => queueMicrotask(() => fn(new Blob([basePng], {type:'image/png'})));
  cv.toDataURL = () => 'data:image/png;base64,' + Buffer.from(basePng).toString('base64');
  return cv;
}
const elements = new Map();
function el(id) { if (!elements.has(id)) elements.set(id, {textContent:id, hidden:false, disabled:false, handlers:{}, addEventListener(e,fn){this.handlers[e]=fn;}}); return elements.get(id); }
globalThis.document = { createElement: () => makeCanvas(), getElementById: el };
globalThis.ImageData = class { constructor(w,h) {this.width=w; this.height=h; this.data=new Uint8ClampedArray(w*h*4);} };
globalThis.Image = class { constructor(){this.naturalWidth=200; this.naturalHeight=100;this.tag='new-image';} set src(v){ this.source=v;queueMicrotask(()=>this.onload?.());} };
const allocatedUrls = []; const revokedUrls = [];
URL.createObjectURL = () => { const url='blob:probe-'+allocatedUrls.length; allocatedUrls.push(url); return url; };
URL.revokeObjectURL = url => revokedUrls.push(url);
for (const m of [rect, cloud, linear, balloon]) register(m);
const style = {lineWidth:1.4,textSize:15,color:'#E5342B'};
function rectangle() {return {kind:'rect',x:0,y:0,w:100,h:100,style:{...style}};}
function recentFor(scene) {
  const writes = []; let id = 0;
  globalThis.window = {mechmarkHost:{recent:{save:async payload => {
    const content = JSON.parse(new TextDecoder().decode(payload.png));
    writes.push({id:payload.id,content});
    return {ok:true,entry:{id:payload.id || 'entry-'+(++id)}};
  }}}};
  const api = initRecent({scene,loadFromBlob:async()=>{},getFilename:()=> 'probe.png',
    encodeScene:async ({scene}) => ({png:new TextEncoder().encode(JSON.stringify({image:scene.baseImage?.tag,objects:scene.objects})),thumb:new Uint8Array(),orig:null})});
  return {api,writes};
}
const results = [];
async function probe(name,fn) {
  timers.clear();
  try {const evidence=await fn();results.push({name,reproduced:true,evidence});}
  catch(e){results.push({name,reproduced:false,error:e.stack});process.exitCode=1;}
}
await probe('open-picker keeps prior annotations and loses pending history', async()=>{
  const scene = new Scene();scene.setImage({tag:'old-image'},100,100);
  const {api,writes}=recentFor(scene);await api.beginNew('old.png');
  scene.commit();scene.add(rectangle());
  const source=fs.readFileSync(new URL('../src/main.js',import.meta.url),'utf8');
  const start=source.indexOf("fileOpenInput.addEventListener('change', async () => {");
  const end=source.indexOf('\n});',start)+4;
  let handler;
  const input={files:[new Blob(['image'],{type:'image/jpeg'})],value:'x',addEventListener:(name,fn)=>handler=fn};
  vm.runInNewContext(source.slice(start,end),{fileOpenInput:input,scene,loadImageInto,afterImage:()=>api.beginNew('new.png')});
  await handler();
  assert.equal(scene.objects.length,1);
  assert.equal(writes[0].content.objects.length,0);
  assert.equal(writes[1].content.objects.length,1);
  assert.equal(writes[1].content.image,'new-image');
  scene.undo();assert.equal(scene.baseImage.tag,'old-image');
  api.detach();
  return {oldSavedAnnotations:writes[0].content.objects.length,newImageAnnotations:writes[1].content.objects.length,undoReturnsImage:scene.baseImage.tag};
});
await probe('long drag final position is not autosaved',async()=>{
  const scene=new Scene();const obj=scene.add(rectangle());
  const {api,writes}=recentFor(scene);await api.beginNew('drag.png');
  const ids=new Set([obj.id]);
  const env={scene,typeFor,px:n=>n,hitTest:()=>({obj,part:'body'}),selection:{has:id=>ids.has(id),list:()=>[...ids],ids,set(){},add(){},clear(){}},requestRender(){}};
  select.reset();select.onPointerDown({x:50,y:50},env,{});
  select.onPointerMove({x:60,y:50},env,{altKey:true});
  await runTimers(2000);
  const savedX=writes.at(-1).content.objects[0].x;
  select.onPointerMove({x:90,y:50},env,{altKey:true});select.onPointerUp({x:90,y:50},env);
  const before=writes.length;await api.flush();
  assert.equal(savedX,10);assert.equal(obj.x,40);assert.equal(writes.length,before);
  api.detach();return {savedX,finalX:obj.x,flushAddedWrites:writes.length-before};
});
await probe('double-click label recenter has no undo or change event',async()=>{
  const scene=new Scene();const obj=scene.add({kind:'linear',style:{...style},a:{x:0,y:0},b:{x:100,y:0},axis:'horizontal',level:30,text:'100',labelT:140});
  let events=0;scene.onChange(()=>events++);
  select.onDoubleClick({x:140,y:30},{scene,typeFor,hitTest:()=>({obj,part:'handle',id:'label'}),requestRender(){}});
  assert.equal(obj.labelT,null);assert.equal(scene.canUndo,false);assert.equal(events,0);
  return {labelT:obj.labelT,canUndo:scene.canUndo,changeEvents:events};
});
await probe('rectangle and cloud resize drift after crossing opposite corner',async()=>{
  const evidence=[];
  for(const module of [rect,cloud]) {
    const o=rectangle();module.type.moveHandle(o,'nw',{x:120,y:120});module.type.moveHandle(o,'nw',{x:130,y:130});
    assert.equal(Math.min(o.x,o.x+o.w),120);
    evidence.push({kind:module.id,expectedFixedCorner:100,actualFixedCorner:Math.min(o.x,o.x+o.w)});
  }return evidence;
});
await probe('cancelled background preview can remain in saved history',async()=>{
  const scene=new Scene();scene.setImage({tag:'original'},4,4);
  const {api,writes}=recentFor(scene);await api.beginNew('bg.png');
  bg.api.mountPanel({scene,app:{requestRender(){}},toast(){}});
  scene.commit();scene.add(rectangle());
  el('bg-auto').handlers.click();await runTimers(0);
  assert.equal(bg.api.isPreviewOpen(),true);
  await api.flush();const savedImage=writes.at(-1).content.image;
  bg.api.cancelPreview();const before=writes.length;await api.flush();
  assert.equal(savedImage,'canvas');assert.equal(scene.baseImage.tag,'original');assert.equal(writes.length,before);
  api.detach();return {savedImage,liveImageAfterCancel:scene.baseImage.tag,flushAddedWrites:writes.length-before};
});
await probe('long balloon text extends outside export canvas',async()=>{
  arcs=[];const scene=new Scene();scene.add({kind:'balloon',style:{...style},center:{x:100,y:100},arrow:false,text:'ABCDEFGHIJKLMNOPQRST'});
  const cv=renderToCanvas(scene);
  const r=arcs.at(-1).r;
  assert.ok(cv.width/2 < r*2);
  return {worldExportWidth:cv.width/2,actualBalloonDiameter:r*2};
});
await probe('malformed editable PNG mutates scene before rejecting',async()=>{
  const scene=new Scene();scene.setImage({tag:'original'},4,4);scene.add(rectangle());
  const bytes=encodeSceneChunk(basePng,JSON.stringify({app:'mechmark',version:1,image:null,objects:[null]}));
  await assert.rejects(()=>loadImageInto(scene,new Blob([bytes],{type:'image/png'})));
  assert.equal(scene.baseImage,null);assert.equal(scene.objects[0],null);
  return {imageAfterFailure:scene.baseImage,objectsAfterFailure:scene.objects};
});
console.log(JSON.stringify(results,null,2));
