import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execSync, exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT_DIR, '.env');
const PROJECTS_LIST_FILE = path.join(ROOT_DIR, '.sync-projects.txt');
const VERSION_FILE = path.join(ROOT_DIR, 'VERSION');
const HOME = os.homedir();

const PORT = Number(process.env.RAGY_GUI_PORT || 47921);

let activeJob = null;
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

function readVersion() {
  try {
    return fs.readFileSync(VERSION_FILE, 'utf8').trim();
  } catch {
    return '0.5.0';
  }
}

function parseEnv() {
  const defaults = {
    VM_SLUG: 'agy-vm',
    VM_SNAPSHOT: 'freestyle/ubuntu',
    FREESTYLE_TEAM: '',
    FREESTYLE_API_KEY: '',
    RCLONE_REMOTE: 'gdrive',
    RCLONE_BACKUP_DIR: 'freestyle-agy-backup',
    BACKUP_INTERVAL_MIN: '30',
    ORIGINAL_HOME: HOME,
    LOCAL_PROJECTS_DIR: path.join(HOME, 'Projects'),
    LOCAL_GEMINI_DIR: path.join(HOME, '.gemini'),
    SYNC_GIT_AUTH: 'yes',
  };
  if (!fs.existsSync(ENV_FILE)) return { exists: false, values: defaults };
  const raw = fs.readFileSync(ENV_FILE, 'utf8');
  const values = { ...defaults };
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    values[key] = val;
  }
  return { exists: true, values };
}

function getRcloneInfo() {
  try {
    const ver = execSync('rclone --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0].trim();
    const remotesRaw = execSync('rclone listremotes', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const remotes = remotesRaw.split('\n').map(s => s.trim().replace(/:$/, '')).filter(Boolean);
    let hasCustomClientId = false;
    const rcloneConf = path.join(HOME, '.config', 'rclone', 'rclone.conf');
    if (fs.existsSync(rcloneConf)) {
      const confText = fs.readFileSync(rcloneConf, 'utf8');
      hasCustomClientId = /^client_id[ \t]*=[ \t]*\S+/m.test(confText);
    }
    return { installed: true, version: ver, remotes, hasCustomClientId };
  } catch {
    return { installed: false, version: null, remotes: [], hasCustomClientId: false };
  }
}

function getFreestyleInfo() {
  const cfgPath = path.join(HOME, '.freestyle', 'config.json');
  if (!fs.existsSync(cfgPath)) return { loggedIn: false, info: null };
  try {
    const data = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return { loggedIn: Boolean(data && Object.keys(data).length), info: data.email || data.user || 'Authenticated' };
  } catch {
    return { loggedIn: true, info: 'Authenticated' };
  }
}

function detectGitInfo(dirPath) {
  const gitConfig = path.join(dirPath, '.git', 'config');
  const hasGit = fs.existsSync(path.join(dirPath, '.git'));
  if (!hasGit || !fs.existsSync(gitConfig)) return { hasGit, hasOrigin: false };
  try {
    const raw = fs.readFileSync(gitConfig, 'utf8');
    return { hasGit: true, hasOrigin: raw.includes('[remote "origin"]') };
  } catch {
    return { hasGit: true, hasOrigin: false };
  }
}

function getProjectsInfo(projectsDir) {
  let all = [];
  if (fs.existsSync(projectsDir)) {
    all = fs.readdirSync(projectsDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.'))
      .map(d => ({
        name: d.name,
        ...detectGitInfo(path.join(projectsDir, d.name)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  let selected = [];
  if (fs.existsSync(PROJECTS_LIST_FILE)) {
    selected = fs.readFileSync(PROJECTS_LIST_FILE, 'utf8')
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean);
  }
  const custom = selected
    .filter(s => s.startsWith('/'))
    .map(p => ({ path: p, ...detectGitInfo(p) }));
  return { all, custom, selected };
}

function getState() {
  const env = parseEnv();
  return {
    version: readVersion(),
    rclone: getRcloneInfo(),
    freestyle: getFreestyleInfo(),
    env: env.values,
    envExists: env.exists,
    projects: getProjectsInfo(env.values.LOCAL_PROJECTS_DIR),
    activeJob: activeJob ? { id: activeJob.id, name: activeJob.name, status: activeJob.status } : null,
  };
}

function runBackgroundJob(name, cmd, args, extraEnv = {}) {
  if (activeJob && activeJob.status === 'running') {
    return { error: `Another job is already running: ${activeJob.name}` };
  }
  const id = Date.now().toString();
  const child = spawn(cmd, args, {
    cwd: ROOT_DIR,
    detached: true,
    env: { ...process.env, RAGY_AUTO_YES: '1', ...extraEnv },
  });
  activeJob = { id, name, status: 'running', child };
  broadcast('job_start', { id, name });

  const handleChunk = (chunk, stream) => {
    const text = stripAnsi(chunk.toString('utf8'));
    broadcast('log', { id, stream, text });
    if (name === 'Freestyle Login' || name.includes('OAuth')) {
      const urlMatch = text.match(/https:\/\/[^\s]+/);
      if (urlMatch) {
        broadcast('auth_url', { id, url: urlMatch[0] });
      }
    }
  };

  child.stdout.on('data', c => handleChunk(c, 'stdout'));
  child.stderr.on('data', c => handleChunk(c, 'stderr'));

  child.on('close', code => {
    if (activeJob && activeJob.id === id) {
      activeJob.status = code === 0 ? 'done' : 'failed';
      activeJob = null;
    }
    broadcast('job_end', { id, name, code, state: getState() });
  });

  return { ok: true, id };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e6) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === 'GET' && parsed.pathname === '/') {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && parsed.pathname === '/api/state') {
    return sendJson(res, 200, getState());
  }

  if (req.method === 'GET' && parsed.pathname === '/api/ls') {
    const target = path.resolve(parsed.searchParams.get('path') || HOME);
    try {
      const entries = fs.readdirSync(target, { withFileTypes: true });
      const dirs = entries
        .filter(d => d.isDirectory() && !d.name.startsWith('.'))
        .map(d => ({
          name: d.name,
          path: path.join(target, d.name),
          hasGit: fs.existsSync(path.join(target, d.name, '.git')),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const parent = path.dirname(target);
      const shortcuts = [
        { label: 'Home', path: HOME },
        { label: 'Projects', path: path.join(HOME, 'Projects') },
        ...(fs.existsSync('/mnt') ? [{ label: '/mnt', path: '/mnt' }] : []),
        { label: '/', path: '/' },
      ];
      return sendJson(res, 200, { path: target, parent: parent !== target ? parent : null, dirs, shortcuts });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && parsed.pathname === '/api/browse-folder') {
    const pyScript = [
      'import gi',
      'gi.require_version("Gtk", "3.0")',
      'from gi.repository import Gtk',
      'dlg = Gtk.FileChooserNative.new("Select Folder to Sync", None, Gtk.FileChooserAction.SELECT_FOLDER, "Select", "Cancel")',
      'resp = dlg.run()',
      'print(dlg.get_filename() or "" if resp == Gtk.ResponseType.ACCEPT else "")',
      'dlg.destroy()'
    ].join('; ');
    const cmd = `if command -v kdialog >/dev/null 2>&1; then kdialog --getexistingdirectory "$HOME" 2>/dev/null || true; else GTK_USE_PORTAL=1 python3 -c '${pyScript}' 2>/dev/null || true; fi`;
    exec(cmd, { encoding: 'utf8', shell: '/bin/bash' }, (_err, stdout) => {
      const picked = (stdout || '').trim();
      sendJson(res, 200, { path: picked || null });
    });
    return;
  }

  if (req.method === 'GET' && parsed.pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: state\ndata: ${JSON.stringify(getState())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'POST' && parsed.pathname === '/api/cancel') {
    if (activeJob && activeJob.child) {
      const name = activeJob.name;
      try {
        process.kill(-activeJob.child.pid, 'SIGTERM');
      } catch {
        activeJob.child.kill('SIGTERM');
      }
      activeJob = null;
      broadcast('job_end', { id: 'cancelled', name, code: 130, state: getState() });
      return sendJson(res, 200, { ok: true, cancelled: name });
    }
    activeJob = null;
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && parsed.pathname === '/api/install-rclone') {
    const job = runBackgroundJob(
      'Install rclone',
      'bash',
      ['-lc', 'if command -v pkexec >/dev/null 2>&1; then pkexec bash -c "curl -fsSL https://rclone.org/install.sh | bash"; else curl -fsSL https://rclone.org/install.sh | sudo bash; fi']
    );
    return sendJson(res, job.error ? 409 : 200, job);
  }

  if (req.method === 'POST' && parsed.pathname === '/api/rclone/connect') {
    const body = await readJsonBody(req);
    const name = (body.name || 'gdrive').replace(/[^a-zA-Z0-9_-]/g, '');
    const args = ['config', 'create', name, 'drive'];
    if (body.clientId && body.clientSecret) {
      args.push('client_id', String(body.clientId).trim(), 'client_secret', String(body.clientSecret).trim());
    }
    const job = runBackgroundJob('Connect Google Drive (OAuth)', 'rclone', args);
    return sendJson(res, job.error ? 409 : 200, job);
  }

  if (req.method === 'POST' && parsed.pathname === '/api/freestyle/login') {
    const job = runBackgroundJob('Freestyle Login', 'npx', ['-y', 'freestyle@latest', 'login']);
    return sendJson(res, job.error ? 409 : 200, job);
  }

  if (req.method === 'POST' && parsed.pathname === '/api/config') {
    const body = await readJsonBody(req);
    const v = body.env || {};
    const content = [
      '# Generated by remote-agy GUI',
      `VM_SLUG="${v.VM_SLUG || 'agy-vm'}"`,
      `VM_SNAPSHOT="${v.VM_SNAPSHOT || 'freestyle/ubuntu'}"`,
      `FREESTYLE_TEAM="${v.FREESTYLE_TEAM || ''}"`,
      `FREESTYLE_API_KEY="${v.FREESTYLE_API_KEY || ''}"`,
      `RCLONE_REMOTE="${v.RCLONE_REMOTE || 'gdrive'}"`,
      `RCLONE_BACKUP_DIR="${v.RCLONE_BACKUP_DIR || 'freestyle-agy-backup'}"`,
      `BACKUP_INTERVAL_MIN="${v.BACKUP_INTERVAL_MIN || '30'}"`,
      `ORIGINAL_HOME="${HOME}"`,
      `LOCAL_PROJECTS_DIR="${v.LOCAL_PROJECTS_DIR || path.join(HOME, 'Projects')}"`,
      `LOCAL_GEMINI_DIR="${v.LOCAL_GEMINI_DIR || path.join(HOME, '.gemini')}"`,
      `SYNC_GIT_AUTH="${v.SYNC_GIT_AUTH === 'no' ? 'no' : 'yes'}"`,
      '',
    ].join('\n');
    fs.writeFileSync(ENV_FILE, content, { mode: 0o600 });
    const projs = Array.isArray(body.projects) ? body.projects : [];
    fs.writeFileSync(PROJECTS_LIST_FILE, projs.join('\n') + (projs.length ? '\n' : ''));
    return sendJson(res, 200, { ok: true, state: getState() });
  }

  if (req.method === 'POST' && parsed.pathname === '/api/vm/agy-login') {
    const { values } = parseEnv();
    const slug = values.VM_SLUG || 'agy-vm';
    const cmd = `if command -v konsole >/dev/null 2>&1; then nohup konsole -e bash -lc "npx -y freestyle@latest vm ssh '${slug}' --exec 'tmux attach -t agy || \\$HOME/.local/bin/agy'; echo ''; read -p 'Press Enter to close...'" >/dev/null 2>&1 & elif command -v xterm >/dev/null 2>&1; then nohup xterm -e bash -lc "npx -y freestyle@latest vm ssh '${slug}' --exec 'tmux attach -t agy || \\$HOME/.local/bin/agy'; read -p 'Press Enter...'" >/dev/null 2>&1 & else exit 2; fi`;
    exec(cmd, { shell: '/bin/bash' }, (err) => {
      if (err) return sendJson(res, 400, { error: 'No terminal emulator found. Run: ragy ssh' });
      sendJson(res, 200, { ok: true });
    });
    return;
  }

  if (req.method === 'POST' && parsed.pathname === '/api/account/add') {
    const body = await readJsonBody(req);
    const name = String(body.name || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!name) return sendJson(res, 400, { error: 'Account name is required (letters/numbers/-/_)' });
    const ragyBin = path.join(ROOT_DIR, 'ragy');
    const cmd = `if command -v konsole >/dev/null 2>&1; then nohup konsole -e bash -lc "'${ragyBin}' account add '${name}'; echo ''; read -p 'Press Enter to close...'" >/dev/null 2>&1 & elif command -v xterm >/dev/null 2>&1; then nohup xterm -e bash -lc "'${ragyBin}' account add '${name}'; read -p 'Press Enter...'" >/dev/null 2>&1 & else exit 2; fi`;
    exec(cmd, { shell: '/bin/bash' }, (err) => {
      if (err) return sendJson(res, 400, { error: `Open a terminal and run: ragy account add ${name}` });
      sendJson(res, 200, { ok: true, launched: name });
    });
    return;
  }

  if (req.method === 'POST' && parsed.pathname === '/api/run') {
    const body = await readJsonBody(req);
    const cmd = body.cmd;
    const args = Array.isArray(body.args) ? body.args.map(String) : [];
    const allowed = new Set(['push', 'provision', 'pull', 'backup-vm', 'status', 'account']);
    if (!allowed.has(cmd)) {
      return sendJson(res, 400, { error: 'Invalid command' });
    }
    const job = runBackgroundJob(`ragy ${[cmd, ...args].join(' ')}`, path.join(ROOT_DIR, 'ragy'), [cmd, ...args]);
    return sendJson(res, job.error ? 409 : 200, job);
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`remote-agy GUI running at http://127.0.0.1:${PORT}`);
});
