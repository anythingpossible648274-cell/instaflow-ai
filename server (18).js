const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const DATA_DIR = path.join(__dirname, 'data');

[UPLOAD_DIR, DATA_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const QUEUE_DB_FILE = path.join(DATA_DIR, 'ig_queue.json');
const CONFIG_DB_FILE = path.join(DATA_DIR, 'ig_config.json');

function readJsonSafe(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {}
  return fallback;
}

function writeJsonSafe(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch (e) {}
}

let igQueue = readJsonSafe(QUEUE_DB_FILE, []);
const savedCfg = readJsonSafe(CONFIG_DB_FILE, {});

let igConfig = {
  igUserId: savedCfg.igUserId || '17841461695274129',
  accessToken: savedCfg.accessToken || 'EAAgghpyWNEUBTG9AbWI41OT5lpw1ply2sz8Sn7ZAysmzEP7UNkmKMTofdtsd2mEt2vcZBDYZAo8TB5c4uiLpM3pemC5kNRTJ7eExIzZCICFp8M5ko32xegg62OK6ZBnHlxfgrqlBFLp2efHu4DTsCQZAi1ZCcfVJsEjm1FkoZBEVnHdY8XODYhguCc9pw3gZA',
  defaultCaption: savedCfg.defaultCaption || 'Follow for more GTA 6 updates, insane moments and gaming content! 🚀\n\n#GTA6 #GTAVI #GrandTheftAuto6 #GamerLife #GamingCommunity #OpenWorldGames #ViralReels #ExplorePage',
  gapMinutes: savedCfg.gapMinutes !== undefined ? savedCfg.gapMinutes : 30,
  isRunning: Boolean(savedCfg.isRunning),
  lastPostedAt: savedCfg.lastPostedAt || 0,
  logs: ['InstaFlow Uploader Server Ready ✓']
};

app.use('/uploads', express.static(UPLOAD_DIR));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'insta_auto_poster.html'));
});

function getPublicBaseUrl(req) {
  if (process.env.RENDER_EXTERNAL_URL) {
    return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

function addIgLog(msg) {
  const time = new Date().toLocaleTimeString('en-IN', { hour12: true });
  igConfig.logs.unshift(`[${time}] ${msg}`);
  if (igConfig.logs.length > 60) igConfig.logs.pop();
}

function persistIgConfig() {
  writeJsonSafe(CONFIG_DB_FILE, {
    igUserId: igConfig.igUserId,
    accessToken: igConfig.accessToken,
    defaultCaption: igConfig.defaultCaption,
    gapMinutes: igConfig.gapMinutes,
    isRunning: igConfig.isRunning,
    lastPostedAt: igConfig.lastPostedAt
  });
}

persistIgConfig();

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp4';
    cb(null, `reel_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`);
  }
});
const upload = multer({ storage });

app.post('/iflow/config', (req, res) => {
  const { igUserId, accessToken, defaultCaption, gapMinutes, isRunning } = req.body;
  if (igUserId !== undefined) igConfig.igUserId = igUserId.trim();
  if (accessToken !== undefined && accessToken.trim()) igConfig.accessToken = accessToken.trim();
  if (defaultCaption !== undefined) igConfig.defaultCaption = defaultCaption;
  if (gapMinutes !== undefined) igConfig.gapMinutes = Math.max(0, Number(gapMinutes) || 0);
  if (isRunning !== undefined) {
    igConfig.isRunning = Boolean(isRunning);
    addIgLog(igConfig.isRunning ? 'Auto-Poster STARTED.' : 'Auto-Poster PAUSED.');
  }
  persistIgConfig();
  res.json({ ok: true, config: { ...igConfig, accessToken: igConfig.accessToken ? '***' : '' } });
});

app.post('/iflow/upload', upload.array('videos', 20), (req, res) => {
  const baseUrl = getPublicBaseUrl(req);
  const customCaption = req.body.caption || igConfig.defaultCaption;
  const added = [];

  for (const file of req.files || []) {
    const item = {
      id: crypto.randomBytes(6).toString('hex'),
      filename: file.filename,
      originalName: file.originalname,
      videoUrl: `${baseUrl}/uploads/${file.filename}`,
      caption: customCaption,
      status: 'queued',
      error: '',
      createdAt: Date.now()
    };
    igQueue.push(item);
    added.push(item);
  }

  writeJsonSafe(QUEUE_DB_FILE, igQueue);
  addIgLog(`Queued ${added.length} video(s) for Instagram Reels.`);
  res.json({ ok: true, added, queue: igQueue });
});

app.get('/iflow/status', (req, res) => {
  res.json({
    ok: true,
    igConfig: {
      igUserId: igConfig.igUserId,
      hasToken: Boolean(igConfig.accessToken),
      defaultCaption: igConfig.defaultCaption,
      gapMinutes: igConfig.gapMinutes,
      isRunning: igConfig.isRunning,
      logs: igConfig.logs
    },
    queue: igQueue
  });
});

app.delete('/iflow/queue/:id', (req, res) => {
  const idx = igQueue.findIndex((x) => x.id === req.params.id);
  if (idx !== -1) {
    const [removed] = igQueue.splice(idx, 1);
    const p = path.join(UPLOAD_DIR, removed.filename);
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch (e) {}
    }
    writeJsonSafe(QUEUE_DB_FILE, igQueue);
  }
  res.json({ ok: true, queue: igQueue });
});

function runCommand(cmd, args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (e) {}
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const cleanLines = stderr
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('lib') && !l.startsWith('built with') && !l.startsWith('configuration:'));
        const errMsg = cleanLines.slice(-4).join(' | ') || `${cmd} exited with code ${code}`;
        reject(new Error(errMsg));
      }
    });
  });
}

async function ensureIgCompatibleVideo(inputPath) {
  const safePath = `${inputPath}.ig.mp4`;
  try {
    await runCommand('ffmpeg', [
      '-y',
      '-i', inputPath,
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '26',
      '-pix_fmt', 'yuv420p',
      '-r', '24',
      '-threads', '1',
      '-vf', "scale='min(720,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      '-c:a', 'aac',
      '-b:a', '96k',
      '-ac', '2',
      '-ar', '44100',
      '-movflags', '+faststart',
      safePath
    ], 180000);
    if (fs.existsSync(safePath) && fs.statSync(safePath).size > 1000) {
      fs.renameSync(safePath, inputPath);
    }
  } catch (e) {
    if (fs.existsSync(safePath)) {
      try { fs.unlinkSync(safePath); } catch (_) {}
    }
  }
}

async function publishReelToInstagram(item) {
  if (!igConfig.igUserId || !igConfig.accessToken) {
    throw new Error('Missing IG User ID or Access Token (Tap @ig... top right)');
  }

  const createUrl = `https://graph.facebook.com/v20.0/${igConfig.igUserId}/media`;
  const createRes = await fetch(createUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      media_type: 'REELS',
      video_url: item.videoUrl,
      caption: item.caption || igConfig.defaultCaption,
      share_to_feed: true,
      access_token: igConfig.accessToken
    })
  });
  const createData = await createRes.json();
  if (!createData.id) {
    throw new Error(createData.error?.message || 'IG container creation failed');
  }

  const creationId = createData.id;
  for (let i = 0; i < 36; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const statusRes = await fetch(
      `https://graph.facebook.com/v20.0/${creationId}?fields=status_code,status&access_token=${igConfig.accessToken}`
    );
    const statusData = await statusRes.json();
    if (statusData.status_code === 'FINISHED') break;
    if (statusData.status_code === 'ERROR') {
      throw new Error(`IG video processing error: ${statusData.status || 'ERROR'}`);
    }
  }

  const pubRes = await fetch(`https://graph.facebook.com/v20.0/${igConfig.igUserId}/media_publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      creation_id: creationId,
      access_token: igConfig.accessToken
    })
  });
  const pubData = await pubRes.json();
  if (!pubData.id) {
    throw new Error(pubData.error?.message || 'IG media_publish failed');
  }
  return pubData.id;
}

let isPostingLock = false;

setInterval(async () => {
  if (!igConfig.isRunning || isPostingLock) return;
  const now = Date.now();
  const gapMs = (igConfig.gapMinutes || 0) * 60 * 1000;
  if (igConfig.lastPostedAt && gapMs > 0 && now - igConfig.lastPostedAt < gapMs) return;

  const nextItem = igQueue.find((x) => x.status === 'queued');
  if (!nextItem) return;

  isPostingLock = true;
  nextItem.status = 'posting';
  writeJsonSafe(QUEUE_DB_FILE, igQueue);
  addIgLog(`Preparing & Uploading Reel: ${nextItem.originalName}...`);

  try {
    const localFile = path.join(UPLOAD_DIR, nextItem.filename);
    if (fs.existsSync(localFile)) {
      await ensureIgCompatibleVideo(localFile);
    }
    const mediaId = await publishReelToInstagram(nextItem);
    nextItem.status = 'posted';
    nextItem.mediaId = mediaId;
    igConfig.lastPostedAt = Date.now();
    persistIgConfig();
    addIgLog(`Published to IG! Media ID: ${mediaId}`);
  } catch (err) {
    nextItem.status = 'failed';
    nextItem.error = err.message;
    addIgLog(`IG Error (${nextItem.originalName}): ${err.message}`);
  } finally {
    isPostingLock = false;
  }
  writeJsonSafe(QUEUE_DB_FILE, igQueue);
}, 10000);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`InstaFlow Render Server listening on 0.0.0.0:${PORT}`);
});
