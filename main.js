const { app, BrowserWindow, shell } = require("electron");
const path = require("path");

if (!app.requestSingleInstanceLock()) app.quit();

process.env.WA_DATA_DIR = path.join(app.getPath("userData"), "wa-session");
const server = require("./server");
let win;

app.whenReady().then(async () => {
  const port = await server(0); // pick a free port
  win = new BrowserWindow({
    width: 1000, height: 820, title: "مجلس المؤسسات الأهلية | إرسال واتساب", backgroundColor: "#0F3835", icon: path.join(__dirname, "build/icon.png"), autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(`http://127.0.0.1:${port}`);
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: "deny" }; });
});
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on("window-all-closed", async () => { await server.shutdown(); app.quit(); });
