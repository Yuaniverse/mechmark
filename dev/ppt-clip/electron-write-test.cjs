// Checks that Electron's clipboard.writeBuffer puts the raw package under the
// real "Art::GVML ClipFormat" name (what PowerPoint looks for).
// npx electron dev/ppt-clip/electron-write-test.cjs <gvml.zip>
const { app, clipboard } = require('electron');
const fs = require('fs');
app.whenReady().then(() => {
  const bytes = fs.readFileSync(process.argv[process.argv.length - 1]);
  clipboard.writeBuffer('Art::GVML ClipFormat', bytes);
  console.log('formats after write:', clipboard.availableFormats());
  const back = clipboard.readBuffer('Art::GVML ClipFormat');
  console.log('read back bytes:', back.length, 'same:', Buffer.compare(back, bytes) === 0);
  app.quit();
});
