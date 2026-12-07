// Real Electron/CSP/IPC integration. The caller supplies a fresh userData and
// output directory; clipboard writes are intercepted to preserve user data.
import '../../electron/main.js';
import { app, BrowserWindow, clipboard, nativeImage, screen } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { suspendFloatingImagesForCapture } from '../../electron/main.js';
import * as capture from '../../electron/capture.js';

const output = process.env.MECHMARK_TEST_OUTPUT;
if (!output || !process.env.MECHMARK_USER_DATA) throw new Error('Use an isolated test profile and output directory');
const errors = [];
const timeout = setTimeout(() => { console.error('FAIL: Electron test timeout'); app.exit(1); }, 90000);
app.on('web-contents-created', (_event, contents) => contents.on('console-message', (_e, level, message) => {
  if (level >= 3) errors.push(message);
}));
async function wait(predicate, message, duration = 15000) {
  const end = Date.now() + duration;
  while (Date.now() < end) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 40)); }
  throw new Error(message);
}
const pins = () => BrowserWindow.getAllWindows().filter(win => win.webContents.getURL().endsWith('/floating-image.html'));
const run = (win, fn) => win.webContents.executeJavaScript(`(${fn.toString()})()`, true);
let main;
let clipboardImage;
const originalWrite = clipboard.writeImage;
let originalCursor;
clipboard.writeImage = image => { clipboardImage = image; };

// Real renderer mouse events exercise hit targets, pointer capture and IPC.
// Only the main-process cursor read is stubbed; the OS pointer is never moved.
async function resizeCorner(win, corner, delta) {
  win.focus();
  const before = win.getBounds();
  const handle = await win.webContents.executeJavaScript(`(() => {
    const el=document.querySelector('[data-corner="${corner}"]');
    const r=el.getBoundingClientRect();
    return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),cursor:getComputedStyle(el).cursor};
  })()`);
  if (!handle.cursor.endsWith('-resize')) throw new Error('Corner has no resize cursor');
  let cursor = { x: before.x + handle.x, y: before.y + handle.y };
  screen.getCursorScreenPoint = () => ({ ...cursor });
  try {
    win.webContents.sendInputEvent({ type:'mouseMove', x:handle.x, y:handle.y });
    win.webContents.sendInputEvent({ type:'mouseDown', x:handle.x, y:handle.y, button:'left', clickCount:1 });
    await wait(()=>run(win,()=>document.body.classList.contains('resizing')),'corner did not start resize');
    // Wait for the start invoke before changing the trusted cursor sample.
    await run(win,()=>window.floatingHost.getState());
    cursor = { x:cursor.x+delta.x, y:cursor.y+delta.y };
    win.webContents.sendInputEvent({ type:'mouseMove', x:handle.x+delta.x, y:handle.y+delta.y });
    await wait(()=>win.getBounds().width!==before.width||win.getBounds().height!==before.height,'corner did not resize window');
    const current=win.getBounds();
    win.webContents.sendInputEvent({ type:'mouseUp', x:Math.round(cursor.x-current.x), y:Math.round(cursor.y-current.y), button:'left', clickCount:1 });
    await wait(()=>run(win,()=>!document.body.classList.contains('resizing')),'release did not end resize');
    const after=win.getBounds(), east=corner.endsWith('e'), south=corner.startsWith('s');
    if(after.x+(east?0:after.width)!==before.x+(east?0:before.width)||after.y+(south?0:after.height)!==before.y+(south?0:before.height)) throw new Error(`${corner}: opposite corner drifted`);
    await wait(()=>run(win,()=>{
      const viewport=document.getElementById('viewport'), image=document.getElementById('image');
      return viewport.scrollWidth<=viewport.clientWidth&&viewport.scrollHeight<=viewport.clientHeight&&image.clientWidth<=viewport.clientWidth&&image.clientHeight<=viewport.clientHeight;
    }),`${corner}: resized image was cropped or scrollable`);
  } finally { screen.getCursorScreenPoint = originalCursor; }
}

async function opacityAutoHide(win) {
  win.focus();
  await wait(()=>BrowserWindow.getFocusedWindow()===win,'floating window did not receive focus');
  // CDP preserves the browser's native pressed-button state for range dragging.
  win.webContents.debugger.attach('1.3');
  try {
  const geometry = await run(win, () => {
    window.opacityInputTrace=[];
    for (const type of ['pointerdown','pointermove','pointerup','pointerleave','lostpointercapture','input']) {
      document.addEventListener(type,event=>{
        window.opacityInputTrace.push({type,target:event.target.id,buttons:event.buttons,x:event.clientX,y:event.clientY,value:document.getElementById('opacity').value,hidden:document.getElementById('opacity-panel').hidden});
      },true);
    }
    const point = id => { const r=document.getElementById(id).getBoundingClientRect(); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}; };
    const panel=document.getElementById('opacity-panel');
    if (panel.hidden) document.getElementById('opacity-toggle').click();
    const r=panel.getBoundingClientRect();
    const slider=document.getElementById('opacity'),sr=slider.getBoundingClientRect();
    const fraction=(Number(slider.value)-Number(slider.min))/(Number(slider.max)-Number(slider.min));
    return {slider:point('opacity'),thumb:{x:Math.round(sr.left+8+(sr.width-16)*fraction),y:Math.round(sr.y+sr.height/2)},toggle:point('opacity-toggle'),outside:{x:Math.round(r.left-12),y:Math.round(r.y+r.height/2)}};
  });
  const mouse = (type,point,buttons=0) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,...point,button:buttons||type==='mouseReleased'?'left':'none',buttons,clickCount:type==='mouseMoved'?0:1});
  const move = (point,buttons=0) => mouse('mouseMoved',point,buttons);
  const click = async point => {
    await move(point);
    await mouse('mousePressed',point,1);
    await mouse('mouseReleased',point);
  };
  await move(geometry.slider);
  await wait(()=>run(win,()=>document.getElementById('opacity-panel').matches(':hover')),'pointer did not enter opacity panel');
  await move(geometry.outside);
  await wait(()=>run(win,()=>document.getElementById('opacity-panel').hidden&&!document.body.classList.contains('panel-open')&&document.getElementById('opacity-toggle').getAttribute('aria-expanded')==='false'),'leaving opacity panel did not hide it');
  if (Math.abs(win.getOpacity()-.4)>.02) throw new Error('Auto-hide changed opacity');
  await click(geometry.toggle);
  await wait(()=>run(win,()=>!document.getElementById('opacity-panel').hidden),'opacity panel did not reopen');
  await move(geometry.thumb);
  await wait(()=>run(win,()=>document.getElementById('opacity-panel').matches(':hover')),'pointer did not reenter opacity panel');
  await mouse('mousePressed',geometry.thumb,1);
  await wait(()=>run(win,()=>window.opacityInputTrace.some(event=>event.type==='pointerdown'&&event.target==='opacity'&&event.buttons===1)),'range press was not processed before dragging');
  await move(geometry.outside,1);
  try { await wait(()=>Math.abs(win.getOpacity()-.2)<.02,'dragging opacity did not reach the last value'); }
  catch (error) { throw new Error(error.message+'\n'+JSON.stringify(await run(win,()=>window.opacityInputTrace))); }
  if(await run(win,()=>document.getElementById('opacity-panel').hidden)) throw new Error('Opacity panel hid during an active drag');
  await mouse('mouseReleased',geometry.outside);
  await wait(()=>run(win,()=>document.getElementById('opacity-panel').hidden),'release outside did not hide opacity panel');
  if(Math.abs(win.getOpacity()-.2)>.02) throw new Error('Closing panel discarded final drag opacity');
  await click(geometry.toggle);
  await wait(()=>run(win,()=>!document.getElementById('opacity-panel').hidden),'opacity panel did not reopen after drag');
  await move(geometry.slider);
  await wait(()=>run(win,()=>document.getElementById('opacity-panel').matches(':hover')),'pointer did not enter panel before window leave');
  await move({x:-1,y:-1});
  await wait(()=>run(win,()=>document.getElementById('opacity-panel').hidden&&document.activeElement!==document.getElementById('opacity')),'window leave did not hide panel/release slider focus');
  await wait(()=>run(win,()=>Number(getComputedStyle(document.getElementById('controls')).opacity)===0),'slider focus kept the toolbar visible after leaving');
  await run(win,()=>{const slider=document.getElementById('opacity');slider.value='40';slider.dispatchEvent(new Event('input',{bubbles:true}));});
  await wait(()=>Math.abs(win.getOpacity()-.4)<.02,'opacity restoration unavailable');
  console.log('PASS: opacity panel auto-hide on pointer/window leave, active drag stays open, release outside hides, final opacity and toolbar focus');
  } finally { win.webContents.debugger.detach(); }
}

(async () => {
  await app.whenReady();
  originalCursor = screen.getCursorScreenPoint;
  await wait(async () => {
    main = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().endsWith('/index.html'));
    return main && run(main, () => !!window.mechmark).catch(() => false);
  }, 'main renderer unavailable');
  const initial = await run(main, () => ({ disabled: document.getElementById('btn-pin').disabled, hidden: document.getElementById('btn-pin').hidden, text: document.getElementById('btn-pin').textContent.trim() }));
  if (!initial.disabled || initial.hidden || initial.text) throw new Error('Pin button must be an enabled-host, icon-only, disabled-empty control');
  const fixture = await run(main, async () => {
    const cv = document.createElement('canvas'); cv.width = 1600; cv.height = 1000;
    const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0,0,cv.width,cv.height);
    ctx.strokeStyle = '#3a4150'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.roundRect(200,230,1200,540,60); ctx.stroke();
    for (const [x,y,r] of [[800,500,145],[340,370,37],[1260,370,37],[340,630,37],[1260,630,37]]) { ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.stroke(); }
    ctx.strokeStyle='#e5342b';ctx.fillStyle='#e5342b';ctx.lineWidth=2;
    ctx.beginPath();ctx.moveTo(200,150);ctx.lineTo(1400,150);ctx.moveTo(200,130);ctx.lineTo(200,210);ctx.moveTo(1400,130);ctx.lineTo(1400,210);ctx.stroke();
    ctx.font='30px sans-serif';ctx.fillText('120 +/-0.1 mm',700,130);
    const url=cv.toDataURL('image/png'); await window.mechmark.loadImage(url);
    const blob = await new Promise(resolve => cv.toBlob(resolve, 'image/png'));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  writeFileSync(join(output,'fixture.png'),Buffer.from(fixture));
  main.show(); main.restore(); main.focus();
  const failedPin=await run(main,()=>window.mechmarkHost.pinImage({png:new Uint8Array(40)}));
  if(failedPin.ok||main.isMinimized()||!main.isVisible()) throw new Error('Failed pin minimized or hid the editor');
  await run(main, () => document.getElementById('btn-pin').click());
  await wait(() => pins().length===1 && pins()[0].isVisible() && main.isMinimized(), 'pin did not decode/show and minimize the editor');
  const first = pins()[0];
  if (!first.isAlwaysOnTop()) throw new Error('Pin is not always on top');
  const editorState=await run(main,()=>({size:window.mechmark.scene.imageSize,objects:window.mechmark.scene.objects.length}));
  if(editorState.size.w!==1600||editorState.size.h!==1000||editorState.objects!==0) throw new Error('Minimizing altered the editor document');
  console.log('PASS: successful visible pin minimizes the editor; failed pin leaves it visible; document remains intact');
  const firstState = await run(first, () => window.floatingHost.getState());
  if (!firstState.ok || firstState.width!==1600 || firstState.height!==1000) throw new Error('Pin lost full-resolution pixels');
  await run(first, () => { document.getElementById('opacity-toggle').click();const slider=document.getElementById('opacity');slider.value='40';slider.dispatchEvent(new Event('input',{bubbles:true})); });
  await wait(() => Math.abs(first.getOpacity()-.4)<.02,'opacity slider did not change native opacity');
  await opacityAutoHide(first);
  await run(first, () => document.getElementById('copy').click());
  await wait(() => !!clipboardImage, 'copy did not reach native clipboard bridge');
  if (!clipboardImage.toBitmap().equals(nativeImage.createFromBuffer(Buffer.from(fixture)).toBitmap())) throw new Error('Opacity/copy altered source pixels');
  await run(first, () => document.getElementById('zoom-in').click());
  await wait(async () => (await run(first,()=>window.floatingHost.getState())).zoom>firstState.zoom, 'zoom did not resize image');
  await run(first, () => document.getElementById('fit').click());
  await wait(async () => Math.abs((await run(first,()=>window.floatingHost.getState())).zoom-firstState.fitZoom)<.001,'fit did not finish');
  for (const corner of ['nw','ne','sw','se']) {
    await resizeCorner(first,corner,{x:corner.endsWith('e')?-64:64,y:corner.startsWith('s')?-40:40});
    const resized=await run(first,()=>window.floatingHost.getState());
    if(resized.zoom>=firstState.zoom||resized.width!==1600||resized.height!==1000||Math.abs(first.getOpacity()-.4)>.02) throw new Error('Corner resize lost scale/source dimensions/opacity');
    await run(first,()=>window.floatingHost.fit());
    await wait(async () => Math.abs((await run(first,()=>window.floatingHost.getState())).zoom-firstState.fitZoom)<.001,'corner fit reset did not finish');
  }
  await run(first,()=>document.getElementById('copy').click());
  if (!clipboardImage.toBitmap().equals(nativeImage.createFromBuffer(Buffer.from(fixture)).toBitmap())) throw new Error('Corner resize altered clipboard pixels');
  console.log('PASS: all four real renderer corner drags, stable anchors, full-image scaling, opacity and original copy');
  main.restore(); main.show(); main.focus();
  await run(main, () => document.getElementById('btn-pin').click());
  await wait(() => pins().length===2 && pins().every(win=>win.isVisible()) && main.isMinimized(),'second pin did not show and minimize editor');
  const second = pins().find(win=>win!==first);
  if (second.getOpacity()!==1 || Math.abs(first.getOpacity()-.4)>.02) throw new Error('Opacity leaked between images');
  main.hide();
  if (!first.isVisible() || !second.isVisible()) throw new Error('Hiding main hid floating images');
  const hold=suspendFloatingImagesForCapture();hold.windows.forEach(win=>win.hide());
  if (first.isVisible() || second.isVisible()) throw new Error('Capture hold did not enumerate windows');
  hold.release();
  if (!first.isVisible() || Math.abs(first.getOpacity()-.4)>.02) throw new Error('Capture hold did not restore visibility/opacity');
  console.log('PASS: icon-only entry, real CSP/IPC/image decode, full-resolution copy, independent native opacity, zoom, minimize, hide/restore');
  // Exercise the actual capture session, including early reentry and cancel.
  await capture.startCapture(main);
  await wait(()=>BrowserWindow.getAllWindows().some(win=>win.isVisible()&&win.webContents.getURL().endsWith('/overlay.html')),'capture overlay unavailable');
  if (first.isVisible() || second.isVisible()) throw new Error('Pins reappeared before capture ended');
  await capture.startCapture(main);
  if (first.isVisible()) throw new Error('Repeated capture request restored too early');
  const overlay=BrowserWindow.getAllWindows().find(win=>win.isVisible()&&win.webContents.getURL().endsWith('/overlay.html'));
  await run(overlay,()=>window.overlayHost.cancel());
  await wait(()=>first.isVisible()&&second.isVisible(),'cancel did not restore pins');
  if (Math.abs(first.getOpacity()-.4)>.02) throw new Error('Cancel reset opacity');
  console.log('PASS: real capture suspension, duplicate request guard, cancel restoration');
  await run(first,()=>{if(document.getElementById('opacity-panel').hidden) document.getElementById('opacity-toggle').click();});
  writeFileSync(join(output,'floating-opacity.png'),(await first.webContents.capturePage()).toPNG());
  main.restore(); main.show();
  writeFileSync(join(output,'main-pin-icon.png'),(await main.webContents.capturePage()).toPNG());
  await run(main,async()=>{
    const cv=document.createElement('canvas');cv.width=600;cv.height=16000;
    const ctx=cv.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,600,16000);ctx.fillStyle='#3a4150';ctx.font='24px sans-serif';
    for(let y=80;y<16000;y+=100) ctx.fillText(`LONG DRAWING ${y}`,40,y);
    await window.mechmark.loadImage(cv.toDataURL('image/png'));
    document.getElementById('btn-pin').click();
  });
  await wait(()=>pins().length===3&&pins().every(win=>win.isVisible()),'long pin unavailable');
  const long=pins().find(win=>win!==first&&win!==second);
  const longState=await run(long,()=>window.floatingHost.getState());
  if(longState.height!==16000||longState.zoom>=1) throw new Error('Long image did not initially fit');
  await run(long,()=>document.getElementById('fit').click());
  await wait(async()=> (await run(long,()=>window.floatingHost.getState())).zoom===1,'long image 100% unavailable');
  const scroll=await run(long,()=>({height:document.getElementById('viewport').scrollHeight,client:document.getElementById('viewport').clientHeight}));
  if(scroll.height<=scroll.client) throw new Error('Long image has no scroll access at 100%');
  await resizeCorner(long,'se',{x:-30,y:-100});
  const resizedLong=await run(long,()=>window.floatingHost.getState());
  if(resizedLong.zoom>=1||resizedLong.height!==16000) throw new Error('Corner resize did not fit the entire long image');
  writeFileSync(join(output,'floating-corners.png'),(await long.webContents.capturePage()).toPNG());
  console.log('PASS: long-image fit, full-resolution dimensions and scrolling at 100%');
  first.close();
  await wait(()=>pins().length===2,'closing pin did not destroy it');
  if(errors.length) throw new Error('Renderer errors: '+errors.join('\n'));
  console.log('PASS Electron floating image integration');
  writeFileSync(join(output,'electron-result.json'),JSON.stringify({passed:true,errors},null,2));
  clearTimeout(timeout);clipboard.writeImage=originalWrite;screen.getCursorScreenPoint=originalCursor;capture.shutdownNativeCapture();app.quit();
})().catch(error=>{console.error(error.stack||String(error));writeFileSync(join(output,'electron-result.json'),JSON.stringify({passed:false,error:error.stack||String(error),errors},null,2));clearTimeout(timeout);clipboard.writeImage=originalWrite;screen.getCursorScreenPoint=originalCursor;capture.shutdownNativeCapture();app.exit(1);});
