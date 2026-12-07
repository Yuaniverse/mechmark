// Entry: 複製給 PPT Electron test against the packaged app (dist/win-unpacked
// after a build), run in the repo's Electron so no installed app is touched.
import '../../dist/win-unpacked/resources/app.asar/electron/main.js';
import './electron-test.mjs';
