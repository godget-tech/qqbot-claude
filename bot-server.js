/**
 * qqbot-claude — QQ Bot ↔ Claude Code Bridge
 *
 * 通过 QQ 官方 Bot API (WebSocket) 接收消息 → Claude Code CLI 处理 → 返回结果
 * 支持文件生成 + 邮件附件发送 + HTTP 文件下载
 *
 * GitHub: https://github.com/your/qqbot-claude
 * License: MIT
 */

const https = require('https');
const http = require('http');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const nodemailer = require('nodemailer');

// ========== 加载配置 ==========
function loadConfig() {
  // 尝试从 .env 文件加载
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf-8');
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const key = trimmed.substring(0, eqIdx).trim();
        const value = trimmed.substring(eqIdx + 1).trim();
        if (!process.env[key]) process.env[key] = value;
      }
    }
  }

  return {
    // QQ Bot
    qqAppId: process.env.QQ_APP_ID || '',
    qqAppSecret: process.env.QQ_APP_SECRET || '',
    qqWhitelist: new Set(
      (process.env.QQ_WHITELIST || '').split(',').map(s => s.trim()).filter(Boolean)
    ),

    // Claude Code
    claudeWorkDir: process.env.CLAUDE_WORK_DIR || process.cwd(),
    claudeTimeout: parseInt(process.env.CLAUDE_TIMEOUT) || 600000,
    claudeMaxBudget: process.env.CLAUDE_MAX_BUDGET || '2',

    // Email (SMTP)
    smtpUser: process.env.SMTP_USER || '',
    smtpPass: process.env.SMTP_PASS || '',
    smtpTo: process.env.SMTP_TO || '',

    // File server
    fileServerPort: parseInt(process.env.FILE_SERVER_PORT) || 8848,
    healthPort: parseInt(process.env.HEALTH_PORT) || 3457,
  };
}

const CFG = loadConfig();

// 验证必填项
if (!CFG.qqAppId || !CFG.qqAppSecret) {
  console.error('❌ 错误: 请先配置 QQ Bot 凭证!');
  console.error('   复制 .env.example 为 .env 并填入你的 QQ_APP_ID 和 QQ_APP_SECRET');
  console.error('   获取地址: https://q.qq.com');
  process.exit(1);
}

// ========== 常量 ==========
const PID_FILE = path.join(__dirname, 'bot.pid');
const PUBLIC_DIR = path.join(__dirname, 'public');
const LOG_DIR = path.join(__dirname, 'logs');
const MAX_MSG_LEN = 1500;

// 确保目录存在
[PUBLIC_DIR, LOG_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

// ========== 防多实例锁 ==========
function isProcessAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}
function acquireLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim());
      if (isProcessAlive(oldPid)) {
        console.log(`[INFO] Bot already running (PID: ${oldPid}), exiting.`);
        process.exit(0);
      }
      fs.unlinkSync(PID_FILE);
    }
    fs.writeFileSync(PID_FILE, String(process.pid));
  } catch (e) { /* best-effort */ }
}
function releaseLock() {
  try { if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE); } catch (e) {}
}
process.on('exit', releaseLock);
['SIGINT', 'SIGTERM'].forEach(s => process.on(s, () => { releaseLock(); process.exit(0); }));
process.on('uncaughtException', (err) => { releaseLock(); process.exit(1); });
acquireLock();

// ========== 日志 ==========
function log(level, msg) {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(path.join(LOG_DIR, 'qqbot.log'), line + '\n'); } catch (_) {}
}

// ========== 文件服务器（见底部 server 定义）==========

// ========== 邮件发送 ==========
let mailTransporter = null;
let mailConfigured = false;
if (CFG.smtpUser && CFG.smtpPass && CFG.smtpTo) {
  mailTransporter = nodemailer.createTransport({
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    auth: { user: CFG.smtpUser, pass: CFG.smtpPass },
  });
  mailConfigured = true;
  log('INFO', `Email configured: ${CFG.smtpUser} → ${CFG.smtpTo}`);
}

async function sendEmail(files, subject) {
  if (!mailConfigured) return false;
  try {
    const attachments = files.map(f => ({ filename: path.basename(f), path: f }));
    await mailTransporter.sendMail({
      from: `"Claude Code Bot" <${CFG.smtpUser}>`,
      to: CFG.smtpTo,
      subject: subject || `📄 ${files.map(f => path.basename(f)).join(', ')}`,
      text: `附件由 Claude Code Bot 自动生成发送。\n\n文件: ${files.map(f => path.basename(f)).join(', ')}`,
      attachments,
    });
    return true;
  } catch (e) {
    log('ERROR', `Email send failed: ${e.message}`);
    return false;
  }
}

// ========== 本地 IP 工具 ==========
function getLocalIPs() {
  const os = require('os');
  const ips = [];
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address);
    }
  }
  return ips;
}

function getTailscaleIP() {
  try {
    const out = require('child_process').execSync('tailscale ip -4 2>nul', { timeout: 5000 }).toString().trim();
    if (out.match(/^\d+\.\d+\.\d+\.\d+$/)) return out;
  } catch (_) {}
  return null;
}

function getBestAccessURL(fileName) {
  const ts = getTailscaleIP();
  if (ts) return `http://${ts}:${CFG.fileServerPort}/${fileName}`;
  const ips = getLocalIPs();
  if (ips.length > 0) return `http://${ips[0]}:${CFG.fileServerPort}/${fileName}`;
  return `http://127.0.0.1:${CFG.fileServerPort}/${fileName}`;
}

// ========== 文件检测 ==========
function detectNewFiles(claudeOutput) {
  const found = [];
  const now = Date.now();
  const scanDirs = [CFG.claudeWorkDir, path.join(__dirname, 'output'), PUBLIC_DIR];
  const exts = new Set(['.docx', '.xlsx', '.pptx', '.pdf']);

  // 从 Claude 输出中提取文件路径
  const pathPattern = /([A-Za-z]:\\[^\s\n"']+\.(docx|xlsx|pptx|pdf))/gi;
  for (const m of claudeOutput.matchAll(pathPattern)) {
    const fp = m[1].replace(/\//g, path.sep);
    if (fs.existsSync(fp) && (now - fs.statSync(fp).mtimeMs) < 60000) {
      const name = path.basename(fp);
      const pubPath = path.join(PUBLIC_DIR, name);
      if (!fs.existsSync(pubPath) || fs.statSync(pubPath).mtimeMs < fs.statSync(fp).mtimeMs) {
        fs.copyFileSync(fp, pubPath);
      }
      found.push({ name, size: fs.statSync(fp).size, path: fp });
    }
  }
  if (found.length > 0) return found;

  // Fallback: 扫描目录
  for (const dir of scanDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile() || !exts.has(path.extname(f.name).toLowerCase())) continue;
        const fp = path.join(dir, f.name);
        const stat = fs.statSync(fp);
        if ((now - stat.mtimeMs) < 30000) {
          const pubPath = path.join(PUBLIC_DIR, f.name);
          if (!fs.existsSync(pubPath) || fs.statSync(pubPath).mtimeMs < stat.mtimeMs) {
            fs.copyFileSync(fp, pubPath);
          }
          found.push({ name: f.name, size: stat.size, path: fp });
        }
      }
    } catch (_) {}
  }
  return found;
}

// ========== Claude Code 调用（异步，不阻塞事件循环）==========
let activeTask = null;

function callClaudeCode(prompt) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const safePrompt = prompt.replace(/"/g, '\\"');
    let cancelled = false;

    const cmd = `claude -p "${safePrompt}" --permission-mode acceptEdits --max-budget-usd ${CFG.claudeMaxBudget} --add-dir "${CFG.claudeWorkDir}" < nul`;
    const child = exec(cmd, {
      cwd: CFG.claudeWorkDir,
      timeout: CFG.claudeTimeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, CI: 'true' },
    });

    activeTask = {
      pid: child.pid,
      cancel: () => { cancelled = true; child.kill('SIGTERM'); },
      prompt: safePrompt.substring(0, 200),
      startTime,
    };

    let stdout = '', stderr = '';
    child.stdout?.on('data', (c) => { stdout += c; });
    child.stderr?.on('data', (c) => { stderr += c; });

    child.on('close', (code) => {
      activeTask = null;
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      if (cancelled) { resolve('⚠️ 任务已被取消。'); return; }
      if (code === 0) { log('INFO', `Claude done in ${elapsed}s`); resolve(stdout?.trim() || '(empty)'); }
      else {
        log('ERROR', `Claude failed (code=${code}) after ${elapsed}s`);
        if (code === null || code === 143) resolve(`⏰ 超时 (${CFG.claudeTimeout / 1000}s)，请简化问题。`);
        else resolve(stdout?.trim() || `⚠️ 错误: ${stderr?.trim()?.substring(0, 300) || 'code=' + code}`);
      }
    });

    child.on('error', (err) => {
      activeTask = null;
      resolve(`⚠️ Claude Code 启动失败: ${err.message}`);
    });
  });
}

function cancelActiveTask() {
  if (!activeTask) return false;
  try { activeTask.cancel(); return true; } catch (e) { return false; }
}

// ========== QQ Bot API 客户端 ==========
class QQBotClient {
  constructor() {
    this.accessToken = null;
    this.tokenExpireAt = 0;
    this.ws = null;
    this.seq = 0;
    this.running = false;
    this.reconnectDelay = 1000;
    this.reconnectAttempts = 0;
  }

  async request(method, hostname, epath, data = null, auth = false) {
    return new Promise((resolve, reject) => {
      const headers = { 'Content-Type': 'application/json' };
      if (auth && this.accessToken) headers['Authorization'] = `QQBot ${this.accessToken}`;
      const opts = { hostname, port: 443, path: epath, method, headers, timeout: 15000 };
      const req = https.request(opts, (res) => {
        let body = '';
        res.on('data', (c) => body += c);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
          catch (e) { resolve({ status: res.statusCode, data: body }); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      if (data) req.write(JSON.stringify(data));
      req.end();
    });
  }

  async getAccessToken() {
    try {
      const result = await this.request('POST', 'bots.qq.com', '/app/getAppAccessToken',
        { appId: CFG.qqAppId, clientSecret: CFG.qqAppSecret });
      if (result.data.access_token) {
        this.accessToken = result.data.access_token;
        this.tokenExpireAt = Date.now() + (result.data.expires_in || 7200) * 1000 - 300000;
        return this.accessToken;
      }
      return null;
    } catch (e) { return null; }
  }

  async ensureToken() {
    if (!this.accessToken || Date.now() >= this.tokenExpireAt) await this.getAccessToken();
    return this.accessToken;
  }

  async getGateway() {
    await this.ensureToken();
    try {
      const result = await this.request('GET', 'api.sgroup.qq.com', '/gateway', null, true);
      return result.data.url || null;
    } catch (e) { return null; }
  }

  async sendMessage(targetType, targetId, content, msgId = null) {
    await this.ensureToken();
    const body = { content, msg_type: 0 };
    if (msgId) body.msg_id = msgId;
    const epath = targetType === 'group'
      ? `/v2/groups/${targetId}/messages`
      : `/v2/users/${targetId}/messages`;
    try {
      const result = await this.request('POST', 'api.sgroup.qq.com', epath, body, true);
      if (result.data.code) { log('ERROR', `Send failed: ${JSON.stringify(result.data)}`); return false; }
      return true;
    } catch (e) { log('ERROR', `Send error: ${e.message}`); return false; }
  }

  async connect() {
    if (this.running) return;
    this.running = true;

    const url = await this.getGateway();
    if (!url) {
      this.running = false;
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60000);
      this.reconnectAttempts++;
      log('WARN', `Gateway failed, retrying in ${this.reconnectDelay / 1000}s (#${this.reconnectAttempts})...`);
      setTimeout(() => this.connect(), this.reconnectDelay);
      return;
    }

    this.ws = new WebSocket(url);

    this.ws.on('open', () => {
      log('INFO', 'WebSocket connected');
      this.reconnectDelay = 1000;
      this.reconnectAttempts = 0;
    });

    this.ws.on('message', (raw) => {
      try { this.handleMessage(JSON.parse(raw.toString())); } catch (_) {}
    });

    this.ws.on('close', (code, reason) => {
      log('WARN', `WebSocket closed: ${code}`);
      this.running = false;
      if (!this.isReconnecting) {
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60000);
        this.reconnectAttempts++;
        log('INFO', `Reconnecting in ${this.reconnectDelay / 1000}s (#${this.reconnectAttempts})...`);
        setTimeout(() => this.connect(), this.reconnectDelay);
      }
    });

    this.ws.on('error', (err) => log('ERROR', `WS error: ${err.message}`));
  }

  handleMessage(payload) {
    const { op, d, t } = payload;
    if (payload.s) this.seq = payload.s;

    switch (op) {
      case 10: // Hello
        this.startHeartbeat(d.heartbeat_interval || 41250);
        this.ws.send(JSON.stringify({
          op: 2, d: {
            token: `QQBot ${this.accessToken}`,
            intents: (1 << 25) | (1 << 12) | (1 << 0),
            shard: [0, 1],
          }
        }));
        break;
      case 0: // Dispatched event
        if (t === 'C2C_MESSAGE_CREATE') this.handleMessageEvent('user', d.author?.id, d.content, d.id);
        else if (t === 'GROUP_AT_MESSAGE_CREATE' || t === 'AT_MESSAGE_CREATE')
          this.handleMessageEvent('group', d.group_id, d.content, d.id);
        break;
      case 7:
        this.ws.close();
        break;
    }
  }

  startHeartbeat(interval) {
    if (this._hb) clearInterval(this._hb);
    this._hb = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ op: 1, d: this.seq }));
    }, interval);
  }

  async handleMessageEvent(targetType, targetId, rawContent, msgId) {
    if (!rawContent) return;
    const content = rawContent.replace(/<@!\d+>\s*/g, '').trim();

    // === 命令路由 ===
    // /stop — 终止当前任务
    if (content === '/stop' || content === '停' || content === '取消') {
      if (activeTask) {
        const killed = cancelActiveTask();
        await this.sendMessage(targetType, targetId,
          killed ? `🛑 已终止` : '⚠️ 无法终止');
      } else {
        await this.sendMessage(targetType, targetId, 'ℹ️ 没有正在执行的任务');
      }
      return;
    }

    // 并发保护
    if (activeTask) {
      await this.sendMessage(targetType, targetId,
        `🔄 Claude 正在处理中...\n\n已运行: ${Math.floor((Date.now() - activeTask.startTime) / 1000)}秒\n发送「停」可终止`);
      return;
    }

    // 简单命令
    if (content === '/help' || content === '帮助') {
      await this.sendMessage(targetType, targetId,
        `🤖 **QQ Bot → Claude Code**

直接发送任务，Bot 调用 Claude Code 处理。

**命令:**
/help — 帮助
/ping — 测试
/status — 状态
/stop — 终止当前任务
/files — 文件列表

**示例:**
"帮我写一个 Python 脚本"
"生成一份保密协议 Word 发邮箱"`);
      return;
    }

    if (content === '/ping') {
      await this.sendMessage(targetType, targetId, `🏓 Pong! (${Math.round(process.uptime())}s)`);
      return;
    }

    if (content === '/status') {
      let info = `⏱ 运行: ${Math.floor(process.uptime() / 60)}分 | 📡 在线`;
      if (activeTask) info += `\n🔄 任务中: ${Math.floor((Date.now() - activeTask.startTime) / 1000)}秒`;
      else info += '\n💤 空闲';
      await this.sendMessage(targetType, targetId, info);
      return;
    }

    if (content === '/files') {
      const files = fs.readdirSync(PUBLIC_DIR).filter(f => !f.startsWith('.'));
      if (files.length === 0) {
        await this.sendMessage(targetType, targetId, '📁 暂无文件');
      } else {
        const list = files.slice(0, 8).map(f => `📄 ${f}\n   🔗 ${getBestAccessURL(f)}`).join('\n\n');
        await this.sendMessage(targetType, targetId, `📁 文件列表:\n\n${list}`);
      }
      return;
    }

    // === 执行 Claude Code ===
    await this.sendMessage(targetType, targetId,
      `🚀 开始执行: "${content.substring(0, 60)}${content.length > 60 ? '...' : ''}"`);

    const statusLog = [];
    const TOOL_ICONS = {
      Read: '📖', Write: '✏️', Edit: '✂️', Bash: '⚡', Grep: '🔍',
      Glob: '📂', WebSearch: '🌐', WebFetch: '🌍', Todowrite: '📋',
      Skill: '🎯', Agent: '🤖',
    };
    let toolCount = 0;

    const result = await callClaudeCode(content);
    const elapsed = activeTask ? 0 : Math.floor((Date.now() - (activeTask?.startTime || Date.now())) / 1000);

    // 检测文件
    const newFiles = detectNewFiles(result);
    let fileInfo = '';
    if (newFiles.length > 0) {
      if (mailConfigured) {
        const sent = await sendEmail(newFiles.map(f => f.path));
        fileInfo = sent ? '\n\n📧 文件已发送到邮箱' : '\n\n📥 文件已生成（邮件发送失败）';
      } else {
        fileInfo = '\n\n📥 文件:\n' + newFiles.map(f => `📄 ${f.name}`).join('\n');
      }
    }

    // 构建最终消息
    let fullResult = result + (elapsed ? `\n\n⏱ ${elapsed}秒` : '') + fileInfo;

    // 分段发送
    if (fullResult.length <= MAX_MSG_LEN) {
      await this.sendMessage(targetType, targetId, fullResult);
    } else {
      const parts = [];
      let r = fullResult;
      while (r.length > 0) {
        if (r.length <= MAX_MSG_LEN) { parts.push(r); break; }
        let cutoff = r.lastIndexOf('\n', MAX_MSG_LEN);
        if (cutoff < MAX_MSG_LEN / 2) cutoff = MAX_MSG_LEN;
        parts.push(r.substring(0, cutoff));
        r = r.substring(cutoff).trim();
      }
      for (let i = 0; i < parts.length; i++) {
        const label = parts.length > 1 ? `[${i + 1}/${parts.length}] ` : '';
        await this.sendMessage(targetType, targetId, label + parts[i]);
        if (i < parts.length - 1) await new Promise(r => setTimeout(r, 1500));
      }
    }
  }
}

// ========== 文件服务器 ==========
const fileServerObj = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const reqPath = url.pathname;

  if (reqPath === '/' || reqPath === '') {
    const files = fs.readdirSync(PUBLIC_DIR).filter(f => !f.startsWith('.'))
      .sort((a, b) => fs.statSync(path.join(PUBLIC_DIR, b)).mtimeMs - fs.statSync(path.join(PUBLIC_DIR, a)).mtimeMs);
    const list = files.map(f => {
      const stat = fs.statSync(path.join(PUBLIC_DIR, f));
      const size = stat.size > 1024 * 1024 ? (stat.size / 1024 / 1024).toFixed(1) + 'MB' : (stat.size / 1024).toFixed(0) + 'KB';
      return `<tr><td><a href="/${f}">📄 ${f}</a></td><td>${size}</td><td>${stat.mtime.toLocaleString()}</td></tr>`;
    }).join('');

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>QQ Bot Files</title>
<style>body{font-family:-apple-system,sans-serif;max-width:800px;margin:40px auto;padding:20px}
h1{color:#2E75B6}table{width:100%;border-collapse:collapse}
th,td{padding:10px;text-align:left;border-bottom:1px solid #eee}
th{background:#2E75B6;color:#fff}a{color:#2E75B6;text-decoration:none}</style>
</head><body><h1>📁 QQ Bot 文件下载</h1>
<table><tr><th>文件</th><th>大小</th><th>时间</th></tr>${list}</table></body></html>`);
    return;
  }

  const filePath = path.join(PUBLIC_DIR, reqPath.substring(1));
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    const mimes = { '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.pdf': 'application/pdf', '.zip': 'application/zip', '.txt': 'text/plain' };
    res.writeHead(200, {
      'Content-Type': mimes[ext] || 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(path.basename(filePath))}"`,
      'Content-Length': fs.statSync(filePath).size,
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }
  res.writeHead(404); res.end('Not Found');
});

fileServerObj.on('error', (err) => {
  if (err.code === 'EADDRINUSE') { console.error(`Port ${CFG.fileServerPort} in use`); process.exit(1); }
});
fileServerObj.listen(CFG.fileServerPort, '0.0.0.0', () => {
  log('INFO', `File server: http://0.0.0.0:${CFG.fileServerPort}`);
});

// ========== 健康检查服务器 ==========
const healthServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok', uptime: process.uptime(),
      botOnline: botClient.running,
      tokenValid: botClient.accessToken && Date.now() < botClient.tokenExpireAt,
      memory: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
    }));
    return;
  }
  res.writeHead(404); res.end();
});
healthServer.on('error', (err) => { if (err.code === 'EADDRINUSE') { console.error('Another instance running?'); process.exit(1); } });
healthServer.listen(CFG.healthPort, '127.0.0.1', () => {
  log('INFO', `Health: http://127.0.0.1:${CFG.healthPort}/health`);
});

// ========== 启动 ==========
console.log(`
╔══════════════════════════════════════╗
║   QQ Bot → Claude Code Bridge       ║
╚══════════════════════════════════════╝
`);

const botClient = new QQBotClient();
botClient.connect();

// 定时刷新 Token（提前 5 分钟）
setInterval(async () => {
  if (botClient.accessToken && Date.now() >= botClient.tokenExpireAt - 300000) {
    await botClient.getAccessToken();
  }
}, 60000);
