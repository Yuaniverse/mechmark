import { app, nativeImage } from 'electron';
import { readFileSync } from 'node:fs';
const p = 'D:\\OneDrive - WNC Corporation\\桌面\\未命名.png';
await app.whenReady();
const original = readFileSync(p);
const image = nativeImage.createFromBuffer(original);
const png = image.toPNG();
console.log(JSON.stringify({ inputBytes: original.length, outputBytes: png.length, size: image.getSize() }));
app.quit();
