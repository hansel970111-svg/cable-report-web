import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

import { chromium } from 'playwright-core';
import * as XLSX from 'xlsx';

const workspace = process.cwd();
const driverScript = path.join(workspace, 'scripts', 'windows-save-dialog-driver.ps1');
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function parseArgs(argv) {
  const options = {
    installer: '',
    evidenceDir: path.join(workspace, 'artifacts', 'windows-native-save'),
    installDir: 'C:\\CaregeInstalled',
    testRoot: 'C:\\carege-win-test',
    cdpPort: 9229,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--installer') options.installer = argv[++index] || '';
    else if (arg === '--evidence-dir') options.evidenceDir = argv[++index] || options.evidenceDir;
    else if (arg === '--install-dir') options.installDir = argv[++index] || options.installDir;
    else if (arg === '--test-root') options.testRoot = argv[++index] || options.testRoot;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findInstaller(explicitPath) {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Specified installer does not exist: ${resolved}`);
    }
    return resolved;
  }
  const releaseDir = path.join(workspace, 'release');
  const candidates = fs.readdirSync(releaseDir)
    .filter(name => /^Cable-Report-Generator-.+-win-x64\.exe$/i.test(name))
    .sort();
  if (candidates.length !== 1) {
    throw new Error(`Expected 1 Windows installer in ${releaseDir}, found ${candidates.length}: ${candidates.join(', ')}`);
  }
  return path.join(releaseDir, candidates[0]);
}

async function runDriver(config, tempDir, tag) {
  const configPath = path.join(tempDir, `driver-${tag}-config.json`);
  const resultPath = path.join(tempDir, `driver-${tag}-result.json`);
  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');

  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-STA',
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        driverScript,
        '-ConfigPath',
        configPath,
        '-ResultPath',
        resultPath,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: false,
      },
    );
    let stderr = '';
    child.stderr?.on('data', chunk => {
      stderr += String(chunk);
    });
    child.once('error', reject);
    child.once('close', async code => {
      try {
        const raw = await readFile(resultPath, 'utf8');
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (code !== 0 || !parsed.ok) {
          reject(new Error(`Driver [${tag}] failed (exit ${code}): ${parsed.error || stderr}`));
          return;
        }
        resolve(parsed);
      } catch (error) {
        reject(new Error(`Driver [${tag}] exited ${code} without valid JSON: ${stderr || error}`));
      }
    });
  });
}

function startDriverAsync(config, tempDir, tag) {
  return runDriver(config, tempDir, tag);
}

function makeSyntheticCat5eWorkbook() {
  const wb = XLSX.utils.book_new();
  const rows = [
    ['线缆类型', '线号', '线长', 'Date & Time'],
    ['红', 'WIN-CAT5E-01', 15, ''],
    ['红', 'WIN-CAT5E-02', 28, ''],
    ['Cat 5e (Yellow)', 'WIN-CAT5E-03', 42, ''],
    ['红', 'WIN-CAT5E-04', '', ''],
  ];
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'OOB');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

async function listDownloads() {
  try {
    return new Set(await readdir(path.join(homedir(), 'Downloads')));
  } catch {
    return new Set();
  }
}

async function waitForCdpReady(port, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const targets = await response.json();
        if (
          Array.isArray(targets)
          && targets.some(t => t?.type === 'page' && String(t?.url || '').startsWith('http://127.0.0.1:'))
        ) {
          return;
        }
      }
    } catch {
      // Wait for Electron main window and DevTools endpoint.
    }
    await delay(250);
  }
  throw new Error(`CDP page target on port ${port} did not become ready within ${timeoutMs} ms`);
}

function readPdfWithPyMuPDF(pdfPath, cableType) {
  const python = process.env.PYTHON_CMD || 'python';
  const kind = cableType === 'LC' ? 'lc' : cableType === 'MPO' ? 'mpo' : 'cat5e';
  const script = `
import fitz, json, sys

pdf_path, kind = sys.argv[1], sys.argv[2]
len_cols = {"cat5e": (285.0, 330.0), "mpo": (185.0, 230.0), "lc": (175.0, 220.0)}[kind]
date_cols = {"cat5e": (420.0, 540.0), "mpo": (270.0, 385.0), "lc": (315.0, 430.0)}[kind]

doc = fitz.open(pdf_path)
full_text = "\\n".join(page.get_text() for page in doc)
lines = [line.strip() for line in full_text.splitlines() if line.strip()]

embedded_fonts = sorted({font[3] for page in doc for font in page.get_fonts(full=True)})
span_fonts = sorted({
    span.get("font", "")
    for page in doc
    for block in page.get_text("dict").get("blocks", [])
    for line in block.get("lines", [])
    for span in line.get("spans", [])
})

summary_idx = max(i for i, line in enumerate(lines) if line == "Total for Selected Reports")
summary_tail = lines[summary_idx + 1:]
summary_nums = [int(x) for x in summary_tail if x.isdigit()]
total_records = sum(summary_nums[:2]) if len(summary_nums) >= 2 else (summary_nums[0] if summary_nums else 0)
summary_length = None
for idx_s, tok in enumerate(summary_tail):
    if tok in ("Copper", "Fiber", "MPO") and idx_s + 3 < len(summary_tail):
        summary_length = summary_tail[idx_s + 3]
        break

row_entries = []
for page in doc:
    words = page.get_text("words")
    label_words = [w for w in words if w[4].startswith("#") and w[0] < 120.0]
    label_words.sort(key=lambda w: (w[1], w[0]))
    for lw in label_words:
        y_center = (lw[1] + lw[3]) / 2.0
        same_row = [w for w in words if abs(((w[1] + w[3]) / 2.0) - y_center) <= 5.5]
        same_row.sort(key=lambda w: w[0])
        len_tokens = [w[4] for w in same_row if len_cols[0] <= w[0] <= len_cols[1]]
        date_tokens = [w[4] for w in same_row if date_cols[0] <= w[0] <= date_cols[1]]
        row_entries.append({
            "label": lw[4],
            "length": " ".join(len_tokens).strip() if len_tokens else None,
            "dateTime": " ".join(date_tokens).strip() if date_tokens else None,
        })

out = {
    "pageCount": doc.page_count,
    "totalRecords": total_records,
    "summaryLength": summary_length,
    "rows": row_entries,
    "hasCarlitoEmbedded": any("carlito" in f.lower() for f in embedded_fonts),
    "hasCarlitoSpan": any("carlito" in f.lower() for f in span_fonts),
    "hasHelveticaSpan": any("helv" in f.lower() for f in span_fonts),
}
doc.close()
print(json.dumps(out, ensure_ascii=False))
`;
  const result = spawnSync(python, ['-c', script, pdfPath, kind], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`PyMuPDF readback failed for ${pdfPath}: ${result.stderr || result.error}`);
  }
  return JSON.parse(result.stdout);
}

async function readPreviewRows(page) {
  return page.evaluate(() => {
    const table = document.querySelector('[role="table"][aria-label="线缆记录预览"]');
    if (!table) return [];
    const rows = Array.from(table.querySelectorAll('[role="row"]')).slice(1);
    return rows.map(row => {
      const cells = Array.from(row.querySelectorAll('[role="cell"]'));
      const textOf = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
      const label = textOf(row.querySelector('.record-label-text') || cells[1]);
      const result = textOf(cells[3]);
      const lengthText = textOf(cells[4]);
      const dateTime = textOf(row.querySelector('.record-time-value') || cells[6]);
      return { label, result, lengthText, dateTime };
    }).filter(item => item.label.length > 0);
  });
}

function normalizeLengthMeters(value) {
  const match = String(value || '').match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]).toFixed(1) : String(value || '').trim();
}

function assertPdfMatchesPreview(pdfInfo, previewRows, cableType) {
  if (pdfInfo.totalRecords !== previewRows.length) {
    throw new Error(`PDF record count (${pdfInfo.totalRecords}) != preview count (${previewRows.length})`);
  }
  if (!pdfInfo.hasCarlitoEmbedded || !pdfInfo.hasCarlitoSpan || pdfInfo.hasHelveticaSpan) {
    throw new Error(`Unexpected font state in PDF: ${JSON.stringify(pdfInfo)}`);
  }
  if (pdfInfo.rows.length !== previewRows.length) {
    throw new Error(`Extracted PDF row count (${pdfInfo.rows.length}) != preview count (${previewRows.length})`);
  }
  for (let index = 0; index < previewRows.length; index += 1) {
    const expected = previewRows[index];
    const actual = pdfInfo.rows[index];
    if (actual.label !== expected.label) {
      throw new Error(`Row ${index + 1} label mismatch: PDF=${actual.label} preview=${expected.label}`);
    }
    if (actual.dateTime !== expected.dateTime) {
      throw new Error(`Row ${index + 1} dateTime mismatch: PDF=${actual.dateTime} preview=${expected.dateTime}`);
    }
    if (cableType === 'MPO') {
      if (actual.length !== '-') {
        throw new Error(`MPO Row ${index + 1} expected '-' in PDF, got ${actual.length}`);
      }
    } else {
      const expectedMeters = normalizeLengthMeters(expected.lengthText);
      const actualMeters = normalizeLengthMeters(actual.length);
      if (actualMeters !== expectedMeters) {
        throw new Error(`Row ${index + 1} length mismatch: PDF=${actual.length} preview=${expected.lengthText}`);
      }
    }
  }
}

function spawnExclusiveLock(filePath) {
  const script = `
$ErrorActionPreference = 'Stop'
$p = $env:LOCK_TARGET
if ([string]::IsNullOrWhiteSpace($p)) { throw 'Missing LOCK_TARGET' }
$fs = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
[Console]::Out.WriteLine("LOCKED:" + $fs.Length)
[Console]::Out.Flush()
[Console]::In.ReadLine() | Out-Null
$fs.Dispose()
`;
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-Command', script],
    {
      env: { ...process.env, LOCK_TARGET: filePath },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`Timed out acquiring file lock on ${filePath}: ${stderr}`));
    }, 10_000);
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.stdout?.on('data', chunk => {
      stdout += String(chunk);
      if (!settled && stdout.includes('LOCKED:')) {
        // Verify from Node that the file is truly exclusively locked on Windows
        try {
          const fd = fs.openSync(filePath, 'r+');
          fs.closeSync(fd);
          settled = true;
          clearTimeout(timer);
          child.kill();
          reject(new Error(`Expected exclusive lock on ${filePath}, but Node was able to open it`));
          return;
        } catch {
          // Expected EBUSY / EPERM: lock is confirmed active!
        }
        settled = true;
        clearTimeout(timer);
        resolve({
          release: async () => {
            child.stdin?.write('UNLOCK\n');
            child.stdin?.end();
            await new Promise(done => {
              child.once('close', done);
              setTimeout(() => {
                try { child.kill(); } catch {}
                done();
              }, 5000);
            });
          },
        });
      }
    });
    child.once('close', code => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Lock helper exited early (code=${code}): ${stderr || stdout}`));
      }
    });
    child.once('error', error => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

async function setStartingDateTime(page, { hour, minute, second, ampm }) {
  const hourTrigger = page.getByLabel('小时');
  await hourTrigger.click();
  await page.getByRole('option', { name: hour, exact: true }).click();

  const minuteInput = page.getByLabel('分钟');
  await minuteInput.fill(minute);
  await minuteInput.press('Enter');

  const secondInput = page.getByLabel('秒');
  await secondInput.fill(second);
  await secondInput.press('Enter');

  const ampmTrigger = page.getByLabel('上午或下午');
  await ampmTrigger.click();
  await page.getByRole('option', { name: ampm, exact: true }).click();
  await delay(150);
}

async function verifyInstalledLayout(installDir) {
  const required = [
    'Cable Report Generator.exe',
    'Uninstall Cable Report Generator.exe',
    path.join('resources', 'app.asar'),
    path.join('resources', 'app-update.yml'),
    path.join('resources', 'bin', 'pdf_worker.exe'),
    path.join('resources', 'assets', 'M138-DE46-OOB-Cat5e.pdf'),
    path.join('resources', 'assets', 'M138-DE46-D-P-cross-LC.pdf'),
    path.join('resources', 'assets', 'M138-DE46-P-A-MPO.pdf'),
    path.join('resources', 'licenses', 'Carlito-OFL.txt'),
  ];
  const checked = [];
  for (const rel of required) {
    const full = path.join(installDir, rel);
    const info = await stat(full);
    if (!info.isFile()) throw new Error(`Installed file missing: ${full}`);
    checked.push({ relativePath: rel.replaceAll('\\', '/'), bytes: info.size });
  }
  return checked;
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('verify-windows-native-save.mjs must run on native Windows.');
  }

  const options = parseArgs(process.argv.slice(2));
  const installerPath = findInstaller(options.installer);
  const evidenceDir = path.resolve(options.evidenceDir);
  const screenshotsDir = path.join(evidenceDir, 'screenshots');
  const tempDir = path.join(options.testRoot, '_driver_io');
  const userDataDir = path.join(options.testRoot, '_user_data');

  await rm(options.testRoot, { recursive: true, force: true });
  await rm(options.installDir, { recursive: true, force: true });
  await mkdir(evidenceDir, { recursive: true });
  await mkdir(screenshotsDir, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  await mkdir(userDataDir, { recursive: true });

  const envInfo = await runDriver({ action: 'env-info' }, tempDir, 'env');
  const gitCommit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).stdout.trim();
  const pkgJson = JSON.parse(await readFile(path.join(workspace, 'package.json'), 'utf8'));
  const installerStat = await stat(installerPath);
  const installerSha256 = sha256File(installerPath);

  const evidence = {
    schemaVersion: 1,
    timestampUtc: new Date().toISOString(),
    windows: envInfo.windows,
    gitCommit,
    packageVersion: pkgJson.version,
    installer: {
      fileName: path.basename(installerPath),
      bytes: installerStat.size,
      sha256: installerSha256,
    },
    installation: null,
    coldLaunchAndRestart: null,
    updaterBridgeCheck: null,
    scenarios: {},
  };

  console.log(`[win-native-save] Windows: ${envInfo.windows.caption} (${envInfo.windows.version} build ${envInfo.windows.buildNumber}, interactive=${envInfo.windows.userInteractive}, session=${envInfo.windows.sessionId})`);
  console.log(`[win-native-save] Installing ${path.basename(installerPath)} (sha256=${installerSha256}) into ${options.installDir}`);

  // 1. Silent NSIS installation
  const installResult = spawnSync(installerPath, ['/S', `/D=${options.installDir}`], {
    stdio: 'pipe',
    windowsHide: false,
    timeout: 180_000,
  });
  if (installResult.error || installResult.status !== 0) {
    throw new Error(`NSIS silent install failed (status=${installResult.status}): ${installResult.stderr || installResult.error}`);
  }
  const installedFiles = await verifyInstalledLayout(options.installDir);
  const installedExe = path.join(options.installDir, 'Cable Report Generator.exe');
  evidence.installation = {
    installDir: options.installDir,
    exitCode: installResult.status,
    verifiedFiles: installedFiles,
  };
  console.log(`[win-native-save] NSIS installation verified (${installedFiles.length} core files present).`);

  // 2. Pure zero-flag cold launch & clean restart test
  console.log('[win-native-save] Running zero-flag cold launch & restart test...');
  const launchRestart = await runDriver(
    {
      action: 'launch-and-restart',
      executablePath: installedExe,
      timeoutMs: 60_000,
      screenshotFirstLaunch: path.join(screenshotsDir, '01-installed-cold-launch.png'),
      screenshotRestart: path.join(screenshotsDir, '02-installed-restart.png'),
    },
    tempDir,
    'launch-restart',
  );
  evidence.coldLaunchAndRestart = launchRestart.runs;
  console.log('[win-native-save] Zero-flag cold launch & restart passed.');

  // 3. Launch installed app with CDP only (NO CABLE_DESKTOP_E2E, ZERO Electron dialog mocks)
  const downloadsBefore = await listDownloads();
  const appEnv = { ...process.env };
  delete appEnv.CABLE_DESKTOP_E2E;
  appEnv.CABLE_DISABLE_AUTO_UPDATE_CHECK = '1';

  const electronProc = spawn(
    installedExe,
    [
      `--remote-debugging-port=${options.cdpPort}`,
      `--user-data-dir=${userDataDir}`,
    ],
    {
      env: appEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    },
  );
  const appStdout = [];
  const appStderr = [];
  electronProc.stdout?.on('data', chunk => appStdout.push(String(chunk)));
  electronProc.stderr?.on('data', chunk => appStderr.push(String(chunk)));

  const readonlyDir = path.join(options.testRoot, 'readonly_dir');
  let browser;
  try {
    await waitForCdpReady(options.cdpPort, 60_000);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${options.cdpPort}`);
    const allPages = browser.contexts().flatMap(ctx => ctx.pages());
    const page = allPages.find(p => p.url().startsWith('http://127.0.0.1:')) || allPages[0];
    if (!page) throw new Error('Connected over CDP but found no Electron BrowserWindow page');
    await page.locator('[data-cable-editor-ready="true"]').waitFor({ state: 'attached', timeout: 60_000 });
    await page.getByRole('heading', { name: '线缆测试报告编辑器' }).waitFor({ state: 'visible', timeout: 30_000 });

    const updaterState = await page.evaluate(async () => {
      const api = window.cableReport;
      const initialState = await api.getUpdateState();
      const checkedState = await api.checkForUpdates();
      return { hasBridge: Boolean(api), initialState, checkedState };
    });
    if (
      !updaterState.hasBridge
      || !updaterState.initialState
      || updaterState.initialState.phase === 'unsupported'
      || updaterState.initialState.currentVersion !== pkgJson.version
      || !updaterState.checkedState
      || !['up-to-date', 'available'].includes(updaterState.checkedState.phase)
    ) {
      throw new Error(`Expected installed Windows app updater bridge and live check to work for ${pkgJson.version}: ${JSON.stringify(updaterState)}`);
    }
    evidence.updaterBridgeCheck = updaterState;
    console.log(`[win-native-save] Installed app ready (PID=${electronProc.pid}), updater initial=${updaterState.initialState.phase}, liveCheck=${updaterState.checkedState.phase}, version=${updaterState.initialState.currentVersion}`);

    // Prepare directories for real Save As scenarios
    const normalDir = path.join(options.testRoot, 'normal');
    const chineseDir = path.join(options.testRoot, '中文 空格 目录');
    const cancelDir = path.join(options.testRoot, 'cancel');
    const overwriteDir = path.join(options.testRoot, 'overwrite');
    const lockedDir = path.join(options.testRoot, 'locked');
    const recoveredDir = path.join(options.testRoot, 'recovered');
    for (const dir of [normalDir, chineseDir, cancelDir, overwriteDir, lockedDir, readonlyDir, recoveredDir]) {
      await mkdir(dir, { recursive: true });
    }

    // Import synthetic Cat 5e workbook with 4 rows (including yellow console + 1 missing length to test repair workflow)
    await page.getByLabel('项目号 (Site)').fill('DE46');
    await page.getByLabel('线缆类型').selectOption('Cat 5e');
    await page.getByLabel('Excel 布线表').setInputFiles({
      name: 'synthetic-win-cat5e.xlsx',
      mimeType: XLSX_MIME,
      buffer: makeSyntheticCat5eWorkbook(),
    });
    const importRespPromise = page.waitForResponse(res => (
      new URL(res.url()).pathname === '/api/import-excel' && res.request().method() === 'POST'
    ));
    await page.getByRole('button', { name: '加载并导入' }).click();
    const importResp = await importRespPromise;
    if (importResp.status() !== 200) throw new Error(`Import failed with status ${importResp.status()}`);

    // Verify repairable workflow blocks generation until missing length is fixed
    const generateBtn = page.getByRole('button', { name: '生成测试报告' });
    if (await generateBtn.isEnabled()) {
      throw new Error('Expected generate button to be disabled while 1 row has missing length');
    }
    await page.getByLabel('批量目标长度 (m)').fill('19.5');
    await page.getByRole('button', { name: '应用长度 (1 条)' }).click();

    // Edit first label via batch edit
    await page.getByRole('button', { name: '批量编辑' }).click();
    await page.getByLabel('第 1 条 Cable Label').fill('#WIN-EDITED-01');
    await page.getByRole('button', { name: '保存编辑' }).click();

    // Verify the packaged single-sheet template is served identically by the installed Windows app
    const templateCheck = await page.evaluate(async () => {
      const response = await fetch('/templates/carege-v2.xlsx');
      const buffer = await response.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      return { ok: response.ok, status: response.status, bytes: buffer.byteLength, sha256 };
    });
    const expectedTemplateSha = sha256File(path.join(workspace, 'public', 'templates', 'carege-v2.xlsx'));
    if (!templateCheck.ok || templateCheck.sha256 !== expectedTemplateSha) {
      throw new Error(
        `Packaged Windows template /templates/carege-v2.xlsx mismatch: ${JSON.stringify(templateCheck)} expected=${expectedTemplateSha}`,
      );
    }
    evidence.templateAssetCheck = templateCheck;

    // Verify default first-time mode is 随机首条, then verify switching to 指定首条 sets exact 09:15:30 AM
    const randomRadio = page.getByRole('radio', { name: '随机首条' });
    const specifiedRadio = page.getByRole('radio', { name: '指定首条' });
    if (!(await randomRadio.isChecked())) {
      throw new Error('Expected 随机首条 to be checked by default on initial launch');
    }
    const randomPreviewBeforeSwitch = await readPreviewRows(page);
    if (randomPreviewBeforeSwitch.length !== 4) {
      throw new Error(`Expected 4 Cat 5e preview rows, got ${randomPreviewBeforeSwitch.length}`);
    }
    await setStartingDateTime(page, { hour: '09', minute: '15', second: '30', ampm: 'AM' });
    await specifiedRadio.check();
    await delay(150);
    await page.getByRole('button', { name: '生成测试报告' }).waitFor({ state: 'visible', timeout: 10_000 });
    if (!(await generateBtn.isEnabled())) {
      throw new Error('Generate button remained disabled after repairing missing length');
    }

    const cat5ePreview = await readPreviewRows(page);
    if (cat5ePreview.length !== 4) {
      throw new Error(`Expected 4 Cat 5e preview rows, got ${cat5ePreview.length}`);
    }
    if (!cat5ePreview[0].dateTime.endsWith('09:15:30 AM')) {
      throw new Error(`Expected starting time 09:15:30 AM on row 1, got ${cat5ePreview[0].dateTime}`);
    }
    if (cat5ePreview.map(r => r.length).join(',') !== randomPreviewBeforeSwitch.map(r => r.length).join(',')) {
      throw new Error('Switching first-time mode unexpectedly changed preview cable lengths');
    }
    console.log('[win-native-save] Cat 5e preview ready:', JSON.stringify(cat5ePreview));

    // === SCENARIO 1: Normal Save (Cat 5e) ===
    {
      const targetPath = path.join(normalDir, 'DE46_Cat5e_Normal.pdf');
      const driverPromise = startDriverAsync(
        {
          action: 'save',
          pid: electronProc.pid,
          filePath: targetPath,
          screenshotPath: path.join(screenshotsDir, '03-save-dialog-normal.png'),
        },
        tempDir,
        's1-normal',
      );
      await generateBtn.click();
      const driverRes = await driverPromise;
      await page.getByText('已保存 DE46_Cat5e_Normal.pdf。').waitFor({ state: 'visible', timeout: 20_000 });
      const pdfInfo = readPdfWithPyMuPDF(targetPath, 'Cat 5e');
      assertPdfMatchesPreview(pdfInfo, cat5ePreview, 'Cat 5e');
      evidence.scenarios.normalCat5e = {
        passed: true,
        dialog: driverRes,
        fileBytes: (await stat(targetPath)).size,
        fileSha256: sha256File(targetPath),
        preview: cat5ePreview,
        pdfReadback: pdfInfo,
      };
      console.log('[win-native-save] PASS Scenario 1: Normal Cat 5e save + PyMuPDF readback matched preview.');
    }

    // === SCENARIO 2: Chinese & Spaces Path ===
    {
      const targetPath = path.join(chineseDir, '测试 报告 样本.pdf');
      const driverPromise = startDriverAsync(
        {
          action: 'save',
          pid: electronProc.pid,
          filePath: targetPath,
          screenshotPath: path.join(screenshotsDir, '04-save-dialog-chinese-spaces.png'),
        },
        tempDir,
        's2-chinese',
      );
      await generateBtn.click();
      const driverRes = await driverPromise;
      await page.getByText('已保存 测试 报告 样本.pdf。').waitFor({ state: 'visible', timeout: 20_000 });
      const pdfInfo = readPdfWithPyMuPDF(targetPath, 'Cat 5e');
      assertPdfMatchesPreview(pdfInfo, cat5ePreview, 'Cat 5e');
      evidence.scenarios.chineseAndSpacesPath = {
        passed: true,
        dialog: driverRes,
        fileBytes: (await stat(targetPath)).size,
        fileSha256: sha256File(targetPath),
        pdfReadback: pdfInfo,
      };
      console.log('[win-native-save] PASS Scenario 2: Chinese + spaces path save + PyMuPDF readback matched.');
    }

    // === SCENARIO 3: Cancel Save As (no write) ===
    {
      const targetPath = path.join(cancelDir, 'should_not_exist.pdf');
      const driverPromise = startDriverAsync(
        {
          action: 'cancel',
          pid: electronProc.pid,
          filePath: targetPath,
          screenshotPath: path.join(screenshotsDir, '05-save-dialog-cancel.png'),
        },
        tempDir,
        's3-cancel',
      );
      await generateBtn.click();
      const driverRes = await driverPromise;
      await page.getByText('已取消保存。').waitFor({ state: 'visible', timeout: 20_000 });
      const cancelEntries = await readdir(cancelDir);
      if (cancelEntries.length !== 0) {
        throw new Error(`Cancel wrote unexpected files in ${cancelDir}: ${cancelEntries.join(', ')}`);
      }
      evidence.scenarios.cancelNoWrite = {
        passed: true,
        dialog: driverRes,
        directoryEntriesAfterCancel: cancelEntries,
      };
      console.log('[win-native-save] PASS Scenario 3: Cancel did not write any file.');
    }

    // === SCENARIO 4A: Same Filename (Native .pdf) Decline Overwrite -> Preserves Old, then Confirm Overwrite -> Replaces ===
    {
      const targetPath = path.join(overwriteDir, 'existing_native.pdf');
      const sentinel = '%PDF-1.7\n%SENTINEL_NATIVE_OLD_CONTENT\n';
      await writeFile(targetPath, sentinel, 'utf8');
      const oldSha = sha256File(targetPath);

      const declinePromise = startDriverAsync(
        {
          action: 'overwrite-decline-native',
          pid: electronProc.pid,
          filePath: targetPath,
          screenshotPath: path.join(screenshotsDir, '06a-overwrite-native-saveas.png'),
          secondaryScreenshotPath: path.join(screenshotsDir, '06b-overwrite-native-confirm-decline.png'),
        },
        tempDir,
        's4a-decline',
      );
      await generateBtn.click();
      const declineRes = await declinePromise;
      await page.getByText('已取消保存。').waitFor({ state: 'visible', timeout: 20_000 });
      const shaAfterDecline = sha256File(targetPath);
      if (shaAfterDecline !== oldSha) {
        throw new Error(`Declining native overwrite modified existing file! old=${oldSha} after=${shaAfterDecline}`);
      }

      const confirmPromise = startDriverAsync(
        {
          action: 'overwrite-confirm-native',
          pid: electronProc.pid,
          filePath: targetPath,
          secondaryScreenshotPath: path.join(screenshotsDir, '06c-overwrite-native-confirm-yes.png'),
        },
        tempDir,
        's4a-confirm',
      );
      await generateBtn.click();
      const confirmRes = await confirmPromise;
      await page.getByText('已保存 existing_native.pdf。').waitFor({ state: 'visible', timeout: 20_000 });
      const shaAfterConfirm = sha256File(targetPath);
      if (shaAfterConfirm === oldSha) {
        throw new Error('Confirming native overwrite did not replace existing file');
      }
      const pdfInfo = readPdfWithPyMuPDF(targetPath, 'Cat 5e');
      assertPdfMatchesPreview(pdfInfo, cat5ePreview, 'Cat 5e');
      evidence.scenarios.overwriteNative = {
        passed: true,
        oldSha256: oldSha,
        shaAfterDecline,
        shaAfterConfirm,
        declineDialog: declineRes,
        confirmDialog: confirmRes,
        pdfReadback: pdfInfo,
      };
      console.log('[win-native-save] PASS Scenario 4A: Native overwrite decline preserved old file, confirm replaced with valid PDF.');
    }

    // === SCENARIO 4B: Same Filename (Auto-append .pdf via Electron confirmOverwrite) Decline then Confirm ===
    {
      const baseWithoutPdf = path.join(overwriteDir, 'existing_auto.v1');
      const targetPdfPath = `${baseWithoutPdf}.pdf`;
      const sentinel = '%PDF-1.7\n%SENTINEL_AUTOAPPEND_OLD_CONTENT\n';
      await writeFile(targetPdfPath, sentinel, 'utf8');
      const oldSha = sha256File(targetPdfPath);

      const declinePromise = startDriverAsync(
        {
          action: 'overwrite-decline-autoappend',
          pid: electronProc.pid,
          filePath: baseWithoutPdf,
          screenshotPath: path.join(screenshotsDir, '07a-overwrite-autoappend-saveas.png'),
          secondaryScreenshotPath: path.join(screenshotsDir, '07b-overwrite-autoappend-decline.png'),
        },
        tempDir,
        's4b-decline',
      );
      await generateBtn.click();
      const declineRes = await declinePromise;
      await page.getByText('已取消保存。').waitFor({ state: 'visible', timeout: 20_000 });
      const shaAfterDecline = sha256File(targetPdfPath);
      if (shaAfterDecline !== oldSha) {
        throw new Error(`Declining auto-append overwrite modified existing file! old=${oldSha} after=${shaAfterDecline}`);
      }

      const confirmPromise = startDriverAsync(
        {
          action: 'overwrite-confirm-autoappend',
          pid: electronProc.pid,
          filePath: baseWithoutPdf,
          secondaryScreenshotPath: path.join(screenshotsDir, '07c-overwrite-autoappend-confirm.png'),
        },
        tempDir,
        's4b-confirm',
      );
      await generateBtn.click();
      const confirmRes = await confirmPromise;
      await page.getByText('已保存 existing_auto.v1.pdf。').waitFor({ state: 'visible', timeout: 20_000 });
      const shaAfterConfirm = sha256File(targetPdfPath);
      if (shaAfterConfirm === oldSha) {
        throw new Error('Confirming auto-append overwrite did not replace existing file');
      }
      const pdfInfo = readPdfWithPyMuPDF(targetPdfPath, 'Cat 5e');
      assertPdfMatchesPreview(pdfInfo, cat5ePreview, 'Cat 5e');
      evidence.scenarios.overwriteAutoAppendPdf = {
        passed: true,
        isElectronAutoAppendPrompt: Boolean(declineRes.isElectronAutoAppendPrompt),
        oldSha256: oldSha,
        shaAfterDecline,
        shaAfterConfirm,
        declineDialog: declineRes,
        confirmDialog: confirmRes,
        pdfReadback: pdfInfo,
      };
      console.log(`[win-native-save] PASS Scenario 4B: Auto-append .pdf overwrite (Electron prompt=${declineRes.isElectronAutoAppendPrompt}) decline preserved & confirm replaced.`);
    }

    // === SCENARIO 5A: File Locked/In-Use -> Original File Preserved + Error + Recovery Retry ===
    {
      const lockedPath = path.join(lockedDir, 'busy_report.pdf');
      const sentinel = '%PDF-1.7\n%SENTINEL_LOCKED_FILE_PROTECTED\n';
      await writeFile(lockedPath, sentinel, 'utf8');
      const oldSha = sha256File(lockedPath);
      const lock = await spawnExclusiveLock(lockedPath);

      let failedAlertText = '';
      try {
        const lockedAttemptPromise = startDriverAsync(
          {
            action: 'overwrite-confirm-native',
            pid: electronProc.pid,
            filePath: lockedPath,
            screenshotPath: path.join(screenshotsDir, '08a-locked-file-saveas.png'),
          },
          tempDir,
          's5a-locked',
        );
        await generateBtn.click();
        await lockedAttemptPromise;
        const alertLocator = page.getByRole('alert').filter({ hasText: '保存 PDF 失败' });
        await alertLocator.waitFor({ state: 'visible', timeout: 20_000 });
        failedAlertText = (await alertLocator.textContent())?.trim() || '';
        await page.screenshot({ path: path.join(screenshotsDir, '08b-locked-file-error-ui.png') });

        // Verify no leftover .tmp files
        const lockedDirEntries = await readdir(lockedDir);
        const tmpFiles = lockedDirEntries.filter(name => name.endsWith('.tmp'));
        if (tmpFiles.length > 0) {
          throw new Error(`Leftover .tmp files after locked-file save failure: ${tmpFiles.join(', ')}`);
        }
      } finally {
        await lock.release();
      }

      // Verify original file is 100% untouched after lock release
      const shaAfterFailedSave = sha256File(lockedPath);
      if (shaAfterFailedSave !== oldSha) {
        throw new Error(`Locked file was corrupted on failed save! old=${oldSha} after=${shaAfterFailedSave}`);
      }

      // Click UI "重试" button (reuses cached PDF without regenerating!)
      const retryPromise = startDriverAsync(
        {
          action: 'overwrite-confirm-native',
          pid: electronProc.pid,
          filePath: lockedPath,
          screenshotPath: path.join(screenshotsDir, '08c-locked-file-retry-saveas.png'),
        },
        tempDir,
        's5a-retry',
      );
      await page.getByRole('button', { name: '重试' }).click();
      const retryRes = await retryPromise;
      await page.getByText('已保存 busy_report.pdf。').waitFor({ state: 'visible', timeout: 20_000 });
      const shaAfterRetry = sha256File(lockedPath);
      if (shaAfterRetry === oldSha) {
        throw new Error('Retry after unlocking file did not write the new PDF');
      }
      const pdfInfo = readPdfWithPyMuPDF(lockedPath, 'Cat 5e');
      assertPdfMatchesPreview(pdfInfo, cat5ePreview, 'Cat 5e');
      evidence.scenarios.lockedFileAndRetry = {
        passed: true,
        oldSha256: oldSha,
        shaAfterFailedSave,
        shaAfterRetry,
        failedAlertText,
        retryDialog: retryRes,
        pdfReadback: pdfInfo,
      };
      console.log('[win-native-save] PASS Scenario 5A: Locked file preserved byte-for-byte, zero .tmp leaks, UI retry succeeded after unlock.');
    }

    // === SCENARIO 5B: Unwritable Read-Only Directory -> No Write + Recovery Retry ===
    {
      const username = process.env.USERNAME || 'runneradmin';
      const denyRes = spawnSync('icacls', [readonlyDir, '/deny', `${username}:(WD,AD)`], {
        encoding: 'utf8',
        windowsHide: true,
      });
      if (denyRes.status !== 0) {
        throw new Error(`Failed to apply deny ACL on ${readonlyDir}: ${denyRes.stderr || denyRes.stdout}`);
      }

      const blockedPath = path.join(readonlyDir, 'blocked.pdf');
      const recoveredPath = path.join(recoveredDir, 'recovered_after_readonly.pdf');
      let readonlyDriverRes;
      try {
        const roPromise = startDriverAsync(
          {
            action: 'save-readonly-dir',
            pid: electronProc.pid,
            filePath: blockedPath,
            screenshotPath: path.join(screenshotsDir, '09a-readonly-dir-saveas.png'),
            secondaryScreenshotPath: path.join(screenshotsDir, '09b-readonly-dir-error.png'),
          },
          tempDir,
          's5b-readonly',
        );
        await generateBtn.click();
        readonlyDriverRes = await roPromise;

        const roEntries = await readdir(readonlyDir);
        if (roEntries.length !== 0) {
          throw new Error(`Read-only directory unexpectedly received files: ${roEntries.join(', ')}`);
        }

        if (readonlyDriverRes.outcome === 'electron-received-path') {
          await page.getByRole('alert').filter({ hasText: '保存 PDF 失败' }).waitFor({ state: 'visible', timeout: 20_000 });
          const retryPromise = startDriverAsync(
            {
              action: 'save',
              pid: electronProc.pid,
              filePath: recoveredPath,
              screenshotPath: path.join(screenshotsDir, '09c-readonly-dir-retry-saveas.png'),
            },
            tempDir,
            's5b-retry',
          );
          await page.getByRole('button', { name: '重试' }).click();
          await retryPromise;
        } else {
          // Windows Save As itself blocked saving to the read-only directory and was cancelled cleanly.
          await page.getByText('已取消保存。').waitFor({ state: 'visible', timeout: 20_000 });
          const retryPromise = startDriverAsync(
            {
              action: 'save',
              pid: electronProc.pid,
              filePath: recoveredPath,
              screenshotPath: path.join(screenshotsDir, '09c-readonly-dir-retry-saveas.png'),
            },
            tempDir,
            's5b-retry',
          );
          await generateBtn.click();
          await retryPromise;
        }

        await page.getByText('已保存 recovered_after_readonly.pdf。').waitFor({ state: 'visible', timeout: 20_000 });
        const pdfInfo = readPdfWithPyMuPDF(recoveredPath, 'Cat 5e');
        assertPdfMatchesPreview(pdfInfo, cat5ePreview, 'Cat 5e');
        evidence.scenarios.readonlyDirAndRecovery = {
          passed: true,
          readonlyOutcome: readonlyDriverRes.outcome,
          dialog: readonlyDriverRes,
          recoveredFileSha256: sha256File(recoveredPath),
          pdfReadback: pdfInfo,
        };
        console.log(`[win-native-save] PASS Scenario 5B: Read-only dir (${readonlyDriverRes.outcome}) wrote 0 files & recovered cleanly.`);
      } finally {
        spawnSync('icacls', [readonlyDir, '/reset'], { encoding: 'utf8', windowsHide: true });
      }
    }

    // === SCENARIO 6: LC & MPO Normal Native Save + Independent PyMuPDF Readback ===
    for (const extra of [
      {
        key: 'normalLC',
        cableType: 'LC',
        fixture: 'lc.xls',
        time: { hour: '10', minute: '20', second: '35', ampm: 'AM' },
        fileName: 'DE46_LC_Normal.pdf',
        expectedPages: 1,
      },
      {
        key: 'normalMPO',
        cableType: 'MPO',
        fixture: 'mpo.xlsx',
        time: { hour: '11', minute: '30', second: '45', ampm: 'AM' },
        fileName: 'DE46_MPO_Normal.pdf',
        expectedPages: 2,
      },
    ]) {
      await page.getByLabel('项目号 (Site)').fill('DE46');
      await page.getByLabel('线缆类型').selectOption(extra.cableType);
      await page.getByLabel('Excel 布线表').setInputFiles(
        path.join(workspace, 'tests', 'fixtures', 'excel', extra.fixture),
      );
      const impPromise = page.waitForResponse(res => (
        new URL(res.url()).pathname === '/api/import-excel' && res.request().method() === 'POST'
      ));
      await page.getByRole('button', { name: '加载并导入' }).click();
      if ((await impPromise).status() !== 200) throw new Error(`${extra.cableType} import failed`);
      await setStartingDateTime(page, extra.time);
      const preview = await readPreviewRows(page);
      const targetPath = path.join(normalDir, extra.fileName);
      const drvPromise = startDriverAsync(
        {
          action: 'save',
          pid: electronProc.pid,
          filePath: targetPath,
        },
        tempDir,
        `s6-${extra.key}`,
      );
      await generateBtn.click();
      const drvRes = await drvPromise;
      await page.getByText(`已保存 ${extra.fileName}。`).waitFor({ state: 'visible', timeout: 20_000 });
      const pdfInfo = readPdfWithPyMuPDF(targetPath, extra.cableType);
      if (pdfInfo.pageCount !== extra.expectedPages) {
        throw new Error(`${extra.cableType} expected ${extra.expectedPages} pages, got ${pdfInfo.pageCount}`);
      }
      assertPdfMatchesPreview(pdfInfo, preview, extra.cableType);
      evidence.scenarios[extra.key] = {
        passed: true,
        dialog: drvRes,
        fileSha256: sha256File(targetPath),
        preview,
        pdfReadback: pdfInfo,
      };
      console.log(`[win-native-save] PASS Scenario 6 (${extra.cableType}): native Save As + PyMuPDF readback matched.`);
    }

    // Verify zero accidental Downloads files created
    const downloadsAfter = await listDownloads();
    const addedDownloads = [...downloadsAfter].filter(name => !downloadsBefore.has(name));
    if (addedDownloads.length > 0) {
      throw new Error(`Unexpected files appeared in Downloads: ${addedDownloads.join(', ')}`);
    }
    evidence.downloadsCheck = { passed: true, addedDownloads };

    await page.screenshot({ path: path.join(screenshotsDir, '10-final-app-state.png') });
    await page.close();
  } catch (error) {
    try {
      const pages = browser?.contexts().flatMap(ctx => ctx.pages()) || [];
      if (pages[0]) {
        await pages[0].screenshot({ path: path.join(screenshotsDir, '99-failure-state.png') });
      }
    } catch {}
    console.error('[win-native-save] App stdout:', appStdout.join('').slice(-4000));
    console.error('[win-native-save] App stderr:', appStderr.join('').slice(-4000));
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    // Wait for Electron process to exit cleanly after closing window
    const exitDeadline = Date.now() + 15_000;
    while (electronProc.exitCode === null && Date.now() < exitDeadline) {
      await delay(200);
    }
    if (electronProc.exitCode === null) {
      electronProc.kill();
    }
    spawnSync('icacls', [readonlyDir, '/reset'], { encoding: 'utf8', windowsHide: true });
  }

  // Verify no leftover app/worker processes
  await delay(1000);
  const psCheck = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      "Get-Process | Where-Object { $_.ProcessName -in @('Cable Report Generator', 'pdf_worker') } | Select-Object ProcessName,Id | ConvertTo-Json -Compress",
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const leftoverText = (psCheck.stdout || '').trim();
  if (leftoverText && leftoverText !== '[]') {
    throw new Error(`Leftover desktop/worker processes after test shutdown: ${leftoverText}`);
  }
  evidence.processCleanup = { passed: true, leftoverProcesses: 0 };

  const fatalStderr = appStderr.join('').match(/\[CABLE_FATAL_|uncaught exception|启动失败/i);
  if (fatalStderr) {
    throw new Error(`Installed app emitted fatal stderr: ${appStderr.join('')}`);
  }
  evidence.stderrClean = true;

  const evidencePath = path.join(evidenceDir, 'evidence.json');
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`[win-native-save] ALL NATIVE WINDOWS INSTALL & SAVE AS SCENARIOS PASSED! Evidence: ${evidencePath}`);
}

main().catch(error => {
  console.error('[win-native-save] FAILED:', error);
  process.exit(1);
});
