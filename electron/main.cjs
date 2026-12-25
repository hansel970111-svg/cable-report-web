const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  session,
  shell,
} = require('electron');
const electronUpdater = app.isPackaged
  ? require('../updater-runtime/index.cjs')
  : require('electron-updater');
const { createServer } = require('node:http');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const {
  classifyNavigation,
  createDesktopSessionToken,
} = require('./security.cjs');
const {
  registerSavePdfHandler,
  savePdfAtomically,
  writeAndSyncTemporary,
} = require('./save-pdf.cjs');
const {
  createAutomaticUpdateChecker,
  createUpdateManager,
} = require('./update-check.cjs');
const { loadPackagedStandalone } = require('./standalone-runtime.cjs');

process.on('unhandledRejection', reason => {
  console.error('[CABLE_FATAL_UNHANDLED_REJECTION]', reason);
});
process.on('uncaughtExceptionMonitor', error => {
  console.error('[CABLE_FATAL_UNCAUGHT_EXCEPTION]', error);
});

if (!process.env.NEXT_TELEMETRY_DISABLED) {
  process.env.NEXT_TELEMETRY_DISABLED = '1';
}

let mainWindow = null;
let nextServer = null;
let unregisterSavePdfHandler = null;
let shutdownComplete = false;
let shutdownPromise = null;

const pdfJobShutdownKey = Symbol.for('cable-report.pdf-job-shutdown');

const desktopSessionToken = createDesktopSessionToken();
process.env.CABLE_DESKTOP_TOKEN = desktopSessionToken;
delete process.env.CABLE_DEV_BROWSER_MODE;

const singleInstanceLockAcquired = app.requestSingleInstanceLock();
if (!singleInstanceLockAcquired) app.quit();

const UPDATE_STATE_CHANNEL = 'cable-report:update-state';
const UPDATE_OPEN_DIALOG_CHANNEL = 'cable-report:open-update-dialog';
const UPDATE_GET_STATE_CHANNEL = 'cable-report:get-update-state';
const UPDATE_CHECK_CHANNEL = 'cable-report:check-for-updates';
const UPDATE_DOWNLOAD_CHANNEL = 'cable-report:download-update';
const UPDATE_INSTALL_CHANNEL = 'cable-report:install-update';
const UPDATE_NOW_CHANNEL = 'cable-report:update-now';

function openApprovedExternal(targetUrl) {
  const decision = classifyNavigation(
    targetUrl,
    process.env.CABLE_DESKTOP_ORIGIN || '',
  );
  if (decision.kind !== 'external') return false;

  void shell.openExternal(decision.url).catch(error => {
    console.error('无法打开外部链接:', error);
  });
  return true;
}

function getFreePort(preferredPort) {
  return new Promise((resolve, reject) => {
    const preferredServer = net.createServer();

    preferredServer.once('error', () => {
      const randomServer = net.createServer();
      randomServer.once('error', reject);
      randomServer.listen(0, '127.0.0.1', () => {
        const address = randomServer.address();
        const port = typeof address === 'object' && address ? address.port : preferredPort;
        randomServer.close(() => resolve(port));
      });
    });

    preferredServer.listen(preferredPort, '127.0.0.1', () => {
      preferredServer.close(() => resolve(preferredPort));
    });
  });
}

function waitForPort(port, timeoutMs = 30000) {
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const tryConnect = () => {
      const socket = net.createConnection({ host: '127.0.0.1', port });

      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });

      socket.once('error', error => {
        socket.destroy();
        if (Date.now() - startedAt >= timeoutMs) {
          reject(new Error(`本地服务启动超时: ${error.message}`));
          return;
        }

        setTimeout(tryConnect, 250);
      });
    };

    tryConnect();
  });
}

function emitUpdateState(state) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(UPDATE_STATE_CHANNEL, state);
}

const desktopUpdaterSupported = app.isPackaged
  && process.platform === 'win32'
  && process.env.CABLE_DESKTOP_E2E !== '1';

const updateManager = createUpdateManager({
  updater: electronUpdater.autoUpdater,
  currentVersion: app.getVersion(),
  supported: desktopUpdaterSupported,
  emitState: emitUpdateState,
});

const automaticUpdateChecker = createAutomaticUpdateChecker({
  check: () => updateManager.check(),
  enabled: desktopUpdaterSupported
    && process.env.CABLE_DISABLE_AUTO_UPDATE_CHECK !== '1',
});

function setupApplicationMenu() {
  const template = [
    ...(process.platform === 'darwin'
      ? [{
          label: app.getName(),
          submenu: [
            { role: 'about', label: `关于 ${app.getName()}` },
            { type: 'separator' },
            { role: 'quit', label: `退出 ${app.getName()}` },
          ],
        }]
      : []),
    {
      label: '文件',
      submenu: [
        process.platform === 'darwin'
          ? { role: 'close', label: '关闭窗口' }
          : { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '检测更新',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.webContents.send(UPDATE_OPEN_DIALOG_CHANNEL);
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function authorizedDesktopEvent(event) {
  const expectedOrigin = process.env.CABLE_DESKTOP_ORIGIN || '';
  const senderFrame = event.senderFrame;
  const senderDecision = classifyNavigation(senderFrame?.url || '', expectedOrigin);
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    senderFrame === mainWindow.webContents.mainFrame &&
    senderDecision.kind === 'internal'
  );
}

function configureAboutPanel() {
  app.setAboutPanelOptions({
    applicationName: app.getName(),
    applicationVersion: app.getVersion(),
    version: app.getVersion(),
    copyright: 'Includes Carlito font family (SIL Open Font License 1.1; see resources/licenses/Carlito-OFL.txt).',
  });
}

async function startNextServer() {
  const appRoot = app.getAppPath();
  const resourcesRoot = app.isPackaged ? process.resourcesPath : appRoot;
  const port = await getFreePort(Number(process.env.PORT || 5000));
  const hostname = '127.0.0.1';
  const origin = `http://${hostname}:${port}`;
  const dev = !app.isPackaged && process.env.ELECTRON_NEXT_DEV !== 'false';

  // Keep process.cwd() on the same drive/directory as app.asar in packaged builds.
  // Next.js standalone resolves relativeProjectDir via path.relative(process.cwd(), dir)
  // and later joins it back with path.join(process.cwd(), relativeProjectDir), which breaks
  // on Windows when launched from a different drive than the installation directory.
  process.chdir(app.isPackaged ? resourcesRoot : appRoot);
  process.env.COZE_WORKSPACE_PATH = appRoot;
  process.env.CABLE_RESOURCES_PATH = resourcesRoot;
  process.env.COZE_PROJECT_ENV = dev ? 'DEV' : 'PROD';
  process.env.NODE_ENV = dev ? 'development' : 'production';
  process.env.PORT = String(port);
  process.env.HOSTNAME = hostname;
  process.env.HOST = hostname;
  process.env.CABLE_DESKTOP_ORIGIN = origin;
  process.env.CABLE_DESKTOP_TOKEN = desktopSessionToken;
  delete process.env.CABLE_DEV_BROWSER_MODE;

  if (!dev) {
    const standaloneServerPath = path.join(appRoot, 'next-build', 'standalone', 'server.js');
    if (fs.existsSync(standaloneServerPath)) {
      if (app.isPackaged) {
        loadPackagedStandalone(standaloneServerPath);
      } else {
        require(standaloneServerPath);
      }
      await waitForPort(port);
      return origin;
    }

    const buildIdPath = path.join(appRoot, 'next-build', 'BUILD_ID');
    if (!fs.existsSync(buildIdPath)) {
      throw new Error(`未找到生产构建目录: ${buildIdPath}`);
    }
  }

  const next = require('next');
  const nextApp = next({
    dev,
    dir: appRoot,
    hostname,
    port,
  });
  const handle = nextApp.getRequestHandler();

  await nextApp.prepare();

  nextServer = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    handle(req, res, {
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
    });
  });

  await new Promise((resolve, reject) => {
    nextServer.once('error', reject);
    nextServer.listen(port, hostname, resolve);
  });

  return origin;
}

function configureSessionSecurity() {
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
}

function registerDesktopSessionBridge() {
  ipcMain.removeHandler('cable-report:get-session-token');
  ipcMain.handle('cable-report:get-session-token', event => {
    if (!authorizedDesktopEvent(event)) {
      throw new Error('Unauthorized desktop session token request');
    }

    return desktopSessionToken;
  });
}

function registerUpdateBridge() {
  const handlers = [
    [UPDATE_GET_STATE_CHANNEL, () => updateManager.getState()],
    [UPDATE_CHECK_CHANNEL, () => {
      automaticUpdateChecker.cancel();
      return updateManager.check();
    }],
    [UPDATE_DOWNLOAD_CHANNEL, () => updateManager.download()],
    [UPDATE_INSTALL_CHANNEL, () => updateManager.install()],
    [UPDATE_NOW_CHANNEL, () => updateManager.updateNow()],
  ];
  for (const [channel, action] of handlers) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, event => {
      if (!authorizedDesktopEvent(event)) {
        throw new Error('Unauthorized desktop update request');
      }
      return action();
    });
  }
}

function registerNativeSaveBridge() {
  unregisterSavePdfHandler?.();
  unregisterSavePdfHandler = registerSavePdfHandler({
    ipcMain,
    getMainWindow: () => mainWindow,
    savePdf: (window, request) => savePdfAtomically(
      {
        showSaveDialog: options => dialog.showSaveDialog(window, options),
        pathExists: async candidatePath => {
          try {
            await fs.promises.lstat(candidatePath);
            return true;
          } catch (error) {
            if (error && error.code === 'ENOENT') return false;
            throw error;
          }
        },
        confirmOverwrite: async targetPath => {
          const fileName = path.basename(targetPath);
          const result = await dialog.showMessageBox(window, {
            type: 'warning',
            title: '确认覆盖文件',
            message: `目标文件“${fileName}”已存在，是否覆盖？`,
            detail: '保存将自动补全 .pdf 扩展名并替换已有文件，此操作无法撤销。',
            buttons: ['取消', '覆盖'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          return result.response === 1;
        },
        writeAndSyncTemporary,
        rename: fs.promises.rename,
        remove: temporaryPath => fs.promises.rm(temporaryPath, { force: true }),
        randomUUID: require('node:crypto').randomUUID,
      },
      request,
    ),
  });
}

async function shutdownPdfJobs() {
  const shutdown = Reflect.get(globalThis, pdfJobShutdownKey);
  if (typeof shutdown === 'function') await shutdown();
}

async function closeNextServer() {
  const server = nextServer;
  nextServer = null;
  if (!server) return;
  await new Promise((resolve, reject) => {
    server.close(error => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function shutdownApplication() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    automaticUpdateChecker.cancel();
    updateManager.dispose();
    unregisterSavePdfHandler?.();
    unregisterSavePdfHandler = null;
    await shutdownPdfJobs();
    await closeNextServer();
  })();
  return shutdownPromise;
}

function createMainWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: 1024,
    minHeight: 720,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    const decision = classifyNavigation(targetUrl, url);
    if (decision.kind === 'external') {
      openApprovedExternal(decision.url);
    }
    return { action: 'deny' };
  });

  const handleNavigation = (event, targetUrl) => {
    const decision = classifyNavigation(targetUrl, url);
    if (decision.kind === 'internal') return;

    event.preventDefault();
    if (decision.kind === 'external') {
      openApprovedExternal(decision.url);
    }
  };

  mainWindow.webContents.on('will-navigate', handleNavigation);
  mainWindow.webContents.on('will-redirect', handleNavigation);
  mainWindow.webContents.once('did-finish-load', () => {
    emitUpdateState(updateManager.getState());
    automaticUpdateChecker.schedule();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(url);
}

if (singleInstanceLockAcquired) {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    try {
      configureSessionSecurity();
      configureAboutPanel();
      registerDesktopSessionBridge();
      registerUpdateBridge();
      registerNativeSaveBridge();
      setupApplicationMenu();
      const url = await startNextServer();
      createMainWindow(url);
    } catch (error) {
      console.error(error);
      dialog.showErrorBox('启动失败', error instanceof Error ? error.message : String(error));
      app.quit();
    }
  });
}

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && process.env.PORT) {
    createMainWindow(`http://127.0.0.1:${process.env.PORT}`);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', event => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownPromise) return;
  void shutdownApplication()
    .catch(error => {
      console.error('[CABLE_SHUTDOWN_FAILED]', error);
    })
    .finally(() => {
      shutdownComplete = true;
      app.quit();
    });
});
