const { app, BrowserWindow } = require('electron');

app.setPath('userData', process.argv[2]);
app.disableHardwareAcceleration();
app.whenReady().then(() => {
  const window = new BrowserWindow({ show: false });
  return window.loadURL('about:blank');
});
