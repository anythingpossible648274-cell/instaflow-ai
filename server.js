const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const ytDlp = require('yt-dlp-exec');
const ffmpegPath = require('ffmpeg-static');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const GRAPH_BASE = 'https://graph.facebook.com/v22.0';

app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Ensure directories exist
const uploadsDir = path.join(__dirname, 'uploads');
const clipsDir = path.join(__dirname, 'clips');
const binDir = path.join(__dirname, 'bin');

[uploadsDir, clipsDir, binDir].forEach((dir) => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Clean up leftover temporary upload files on startup
try {
    for (const file of fs.readdirSync(uploadsDir)) {
        fs.unlinkSync(path.join(uploadsDir, file));
    }
    for (const file of fs.readdirSync(clipsDir)) {
        if (file.startsWith('raw_') || file.startsWith('cookies_')) {
            fs.unlinkSync(path.join(clipsDir, file));
        }
    }
} catch {}

// Download latest yt-dlp binary ONCE and cache on disk
const customYtDlpPath = path.join(binDir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
let ytDlpReadyPromise = null;

function downloadFileFollowRedirects(url, destPath) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'InstaFlow-Server/3.0' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                return resolve(downloadFileFollowRedirects(res.headers.location, destPath));
            }
            if (res.statusCode !== 200) {
                return reject(new Error(`Failed to download yt-dlp (HTTP ${res.statusCode})`));
            }
            const fileStream = fs.createWriteStream(destPath);
            res.pipe(fileStream);
            fileStream.on('finish', () => {
                fileStream.close(() => {
                    try { fs.chmodSync(destPath, 0o755); } catch {}
                    resolve(destPath);
                });
            });
            fileStream.on('error', reject);
        }).on('error', reject);
    });
}

async function ensureLatestYtDlp() {
    if (fs.existsSync(customYtDlpPath) && fs.statSync(customYtDlpPath).size > 1000000) {
        return customYtDlpPath;
    }
    if (!ytDlpReadyPromise) {
        const assetName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp_linux';
        const releaseUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${assetName}`;
        ytDlpReadyPromise = downloadFileFollowRedirects(releaseUrl, customYtDlpPath)
            .catch((err) => {
                ytDlpReadyPromise = null;
                console.warn('[yt-dlp updater] Falling back to bundled binary:', err.message);
                return null;
            });
    }
    return ytDlpReadyPromise;
}

ensureLatestYtDlp();

// Serve static files
app.use('/uploads', express.static(uploadsDir));
app.use('/clips', express.static(clipsDir));

app.get('/', (req, res) => {
    const htmlPath = path.join(__dirname, 'insta_auto_poster.html');
    if (fs.existsSync(htmlPath)) {
        res.sendFile(htmlPath);
    } else {
        res.send('InstaFlow V3.0 Server Running.');
    }
});

// Multer setup for Instagram Reel uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.mp4';
        cb(null, `reel_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);
    }
});
const upload = multer({ storage });

// In-memory state stores
const cloudJobs = [];
const clipperTasks = new Map();
const savedClipsVault = [];
const CLIP_TTL_MS = 24 * 60 * 60 * 1000;

function safeUnlink(filePath) {
    if (!filePath) return;
    try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
}

// Auto-expiry sweeper (runs every 5 minutes)
setInterval(() => {
    const now = Date.now();

    for (let i = cloudJobs.length - 1; i >= 0; i--) {
        const job = cloudJobs[i];
        if (job.status === 'done' && job.localFilePath) {
            safeUnlink(job.localFilePath);
            job.localFilePath = null;
        }
        if (job.status === 'error' && now - job.createdAt > 15 * 60 * 1000) {
            safeUnlink(job.localFilePath);
            cloudJobs.splice(i, 1);
        }
    }

    for (let i = savedClipsVault.length - 1; i >= 0; i--) {
        const clip = savedClipsVault[i];
        if (now - clip.createdAt >= CLIP_TTL_MS) {
            safeUnlink(clip.filePath);
            savedClipsVault.splice(i, 1);
        }
    }
}, 5 * 60 * 1000);

// =========================================================================
// INSTAGRAM GRAPH API HELPERS
// =========================================================================

async function graphFetch(url, options = {}) {
    const response = await fetch(url, options);
    const data = await response.json();
    if (!response.ok || data.error) {
        const errMsg = data?.error?.error_user_msg || data?.error?.message || `Meta API HTTP ${response.status}`;
        throw new Error(errMsg);
    }
    return data;
}

app.post('/api/ig-verify-token', async (req, res) => {
    const { igUserId, accessToken } = req.body;
    if (!igUserId || !accessToken) {
        return res.status(400).json({ error: 'Instagram Business Account ID and Access Token are required.' });
    }
    try {
        const profile = await graphFetch(
            `${GRAPH_BASE}/${encodeURIComponent(igUserId.trim())}?fields=id,username,name&access_token=${encodeURIComponent(accessToken.trim())}`
        );
        res.json({
            success: true,
            username: profile.username || profile.name || igUserId,
            message: `Connected officially to @${profile.username || igUserId}!`
        });
    } catch (error) {
        res.status(401).json({ error: error.message });
    }
});

const MAX_IG_WORKERS = 2;
let activeIgWorkers = 0;

function triggerQueueWorkers() {
    while (activeIgWorkers < MAX_IG_WORKERS) {
        const nextJob = cloudJobs.find((j) => j.status === 'queued');
        if (!nextJob) break;
        activeIgWorkers++;
        processSingleCloudJob(nextJob).finally(() => {
            activeIgWorkers--;
            triggerQueueWorkers();
        });
    }
}

async function processSingleCloudJob(job) {
    job.status = 'posting';
    job.errorMsg = '';

    try {
        const createParams = new URLSearchParams({
            media_type: 'REELS',
            video_url: job.publicVideoUrl,
            caption: job.caption || '',
            share_to_feed: 'true',
            access_token: job.accessToken
        });

        const container = await graphFetch(`${GRAPH_BASE}/${encodeURIComponent(job.igUserId)}/media`, {
            method: 'POST',
            body: createParams
        });

        const creationId = container.id;
        if (!creationId) throw new Error('Meta did not return a media container ID.');

        let isFinished = false;
        for (let attempt = 0; attempt < 36; attempt++) {
            await new Promise((r) => setTimeout(r, 5000));
            const statusData = await graphFetch(
                `${GRAPH_BASE}/${encodeURIComponent(creationId)}?fields=status_code,status&access_token=${encodeURIComponent(job.accessToken)}`
            );
            const code = statusData.status_code;
            if (code === 'FINISHED') {
                isFinished = true;
                break;
            }
            if (code === 'ERROR' || code === 'EXPIRED') {
                throw new Error(`Instagram video processing failed (${statusData.status || code}).`);
            }
        }

        if (!isFinished) {
            throw new Error('Timed out waiting for Instagram to process the Reel.');
        }

        const publishParams = new URLSearchParams({
            creation_id: creationId,
            access_token: job.accessToken
        });

        const published = await graphFetch(`${GRAPH_BASE}/${encodeURIComponent(job.igUserId)}/media_publish`, {
            method: 'POST',
            body: publishParams
        });

        job.status = 'done';
        job.mediaId = published.id;
        job.completedAt = Date.now();

        if (job.vaultClipId) {
            const clip = savedClipsVault.find((c) => c.clipId === job.vaultClipId);
            if (clip) clip.igStatus = 'done';
        } else {
            safeUnlink(job.localFilePath);
            job.localFilePath = null;
        }
    } catch (err) {
        job.status = 'error';
        job.errorMsg = err.message;
        if (job.vaultClipId) {
            const clip = savedClipsVault.find((c) => c.clipId === job.vaultClipId);
            if (clip) clip.igStatus = 'error';
        }
    }
}

app.post('/api/enqueue-reel', upload.single('video'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No video file received by server.' });

    const { igUserId, accessToken, caption, serverBaseUrl, originalName, fileSize } = req.body;
    if (!igUserId || !accessToken) {
        safeUnlink(req.file.path);
        return res.status(400).json({ error: 'Missing Instagram Account ID or Access Token.' });
    }

    const baseUrl = (serverBaseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const publicVideoUrl = `${baseUrl}/uploads/${req.file.filename}`;

    const job = {
        jobId: `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        igUserId: igUserId.trim(),
        accessToken: accessToken.trim(),
        caption: caption || '',
        originalName: originalName || req.file.originalname,
        fileSize: Number(fileSize) || req.file.size,
        localFilePath: req.file.path,
        publicVideoUrl,
        status: 'queued',
        errorMsg: '',
        createdAt: Date.now()
    };

    cloudJobs.push(job);
    triggerQueueWorkers();

    const { accessToken: _hidden, localFilePath: _path, ...safeJob } = job;
    res.json({ success: true, job: safeJob });
});

app.get('/api/cloud-jobs', (req, res) => {
    const igUserId = (req.query.igUserId || '').trim();
    const filtered = cloudJobs
        .filter((j) => !igUserId || j.igUserId === igUserId)
        .map(({ accessToken, localFilePath, ...safe }) => safe);
    res.json({ jobs: filtered });
});

app.post('/api/retry-job/:jobId', (req, res) => {
    const job = cloudJobs.find((j) => j.jobId === req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found on server.' });
    if (!job.localFilePath || !fs.existsSync(job.localFilePath)) {
        return res.status(400).json({ error: 'Video file expired from disk. Please upload again.' });
    }
    job.status = 'queued';
    job.errorMsg = '';
    triggerQueueWorkers();
    res.json({ success: true });
});

app.post('/api/clear-jobs', (req, res) => {
    const igUserId = (req.body.igUserId || '').trim();
    for (let i = cloudJobs.length - 1; i >= 0; i--) {
        const job = cloudJobs[i];
        if (job.igUserId === igUserId && (job.status === 'done' || job.status === 'error')) {
            if (!job.vaultClipId) safeUnlink(job.localFilePath);
            cloudJobs.splice(i, 1);
        }
    }
    res.json({ success: true });
});

// =========================================================================
// V3.0 ACTIVE LIVE STREAM + 9-HOUR ENDED STREAM DUAL-ENGINE CLIPPER
// =========================================================================

function runFfmpeg(args, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(ffmpegPath, args);
        let stderr = '';
        const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch {}
            reject(new Error('Clip render timed out.'));
        }, timeoutMs);

        proc.stderr.on('data', (d) => {
            stderr += d.toString();
            if (stderr.length > 4000) stderr = stderr.slice(-4000);
        });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) return resolve();
            const cleanLines = stderr
                .split('\n')
                .map((l) => l.trim())
                .filter((l) => l && !l.startsWith('lib') && !l.startsWith('configuration:') && !l.startsWith('built with') && !l.startsWith('ffmpeg version'));
            const reason = code === null
                ? 'Memory limit hit on stream segment (retrying lighter format)'
                : (cleanLines.slice(-2).join(' | ') || `Exit code ${code}`);
            reject(new Error(`FFmpeg: ${reason}`));
        });
        proc.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

async function runYtDlp(url, argsArray) {
    const latestBin = await ensureLatestYtDlp();
    const runner = latestBin ? ytDlp.create(latestBin) : ytDlp;
    const rawArgs = {};
    for (let i = 0; i < argsArray.length; i++) {
        const token = argsArray[i];
        if (token.startsWith('--')) {
            const key = token.slice(2);
            const next = argsArray[i + 1];
            if (next !== undefined && !next.startsWith('-')) {
                if (rawArgs[key]) {
                    rawArgs[key] = Array.isArray(rawArgs[key]) ? [...rawArgs[key], next] : [rawArgs[key], next];
                } else {
                    rawArgs[key] = next;
                }
                i++;
            } else {
                rawArgs[key] = true;
            }
        } else if (token === '-o' && argsArray[i + 1]) {
            rawArgs.output = argsArray[++i];
        } else if (token === '-f' && argsArray[i + 1]) {
            rawArgs.format = argsArray[++i];
        }
    }
    return runner(url, rawArgs);
}

function selectViralHighlightSegments(info, clipDuration, clipCount) {
    const duration = Number(info.duration) || 0;
    const isLive = Boolean(info.is_live);

    if (!isLive && Array.isArray(info.heatmap) && info.heatmap.length > 0) {
        const sorted = [...info.heatmap].sort((a, b) => (b.value || 0) - (a.value || 0));
        const picked = [];
        for (const point of sorted) {
            if (picked.length >= clipCount) break;
            const start = Math.max(0, Math.floor((point.start_time || 0) - clipDuration * 0.25));
            const end = duration > 0 ? Math.min(duration, start + clipDuration) : start + clipDuration;
            if (end - start < 10) continue;
            const overlaps = picked.some((p) => Math.abs(p.start - start) < clipDuration * 1.5);
            if (!overlaps) picked.push({ start, end });
        }
        if (picked.length > 0) return picked;
    }

    if (!isLive && duration > clipDuration) {
        const segments = [];
        const anchors = [0.18, 0.45, 0.72, 0.30, 0.60, 0.85];
        for (let i = 0; i < clipCount; i++) {
            const ratio = anchors[i % anchors.length];
            const start = Math.max(10, Math.min(duration - clipDuration - 10, Math.floor(duration * ratio)));
            segments.push({ start, end: start + clipDuration });
        }
        return segments;
    }

    const liveSegments = [];
    for (let i = 0; i < clipCount; i++) {
        liveSegments.push({ start: 0, end: clipDuration, isLiveCapture: true });
    }
    return liveSegments;
}

// Extract ONLY non-HLS direct byte-range HTTP URLs (so FFmpeg never loads huge m3u8 playlists into RAM!)
function extractDirectByteRangeUrls(info) {
    const formats = Array.isArray(info.formats) ? info.formats : [];
    const httpHeaders = info.http_headers || {};

    const isDirectByteRange = (f) => {
        if (!f || !f.url) return false;
        const proto = String(f.protocol || '').toLowerCase();
        const url = String(f.url).toLowerCase();
        if (proto.includes('m3u8') || proto.includes('dash') || url.includes('.m3u8') || url.includes('manifest')) {
            return false;
        }
        return proto.startsWith('http') || url.startsWith('http');
    };

    const combined = formats
        .filter((f) => isDirectByteRange(f) && f.vcodec !== 'none' && f.acodec !== 'none')
        .sort((a, b) => {
            const hA = Number(a.height) || 0;
            const hB = Number(b.height) || 0;
            const scoreA = hA <= 720 ? hA : 720 - (hA - 720) * 0.5;
            const scoreB = hB <= 720 ? hB : 720 - (hB - 720) * 0.5;
            return scoreB - scoreA;
        });

    if (combined.length > 0) {
        return { videoUrl: combined[0].url, audioUrl: null, headers: combined[0].http_headers || httpHeaders };
    }

    const videoOnly = formats
        .filter((f) => isDirectByteRange(f) && f.vcodec !== 'none' && f.acodec === 'none')
        .sort((a, b) => {
            const hA = Number(a.height) || 0;
            const hB = Number(b.height) || 0;
            const scoreA = hA <= 720 ? hA : 720 - (hA - 720) * 0.5;
            const scoreB = hB <= 720 ? hB : 720 - (hB - 720) * 0.5;
            return scoreB - scoreA;
        });

    const audioOnly = formats
        .filter((f) => isDirectByteRange(f) && f.vcodec === 'none' && f.acodec !== 'none')
        .sort((a, b) => (Number(b.abr) || 0) - (Number(a.abr) || 0));

    if (videoOnly.length > 0 && audioOnly.length > 0) {
        return {
            videoUrl: videoOnly[0].url,
            audioUrl: audioOnly[0].url,
            headers: videoOnly[0].http_headers || httpHeaders
        };
    }

    return null;
}

// Extract HLS/Live stream URL for currently active YouTube Live Streams
function extractLiveStreamUrl(info) {
    const formats = Array.isArray(info.formats) ? info.formats : [];
    const httpHeaders = info.http_headers || {};

    const liveFormats = formats
        .filter((f) => f && f.url && f.vcodec !== 'none')
        .sort((a, b) => {
            const hA = Number(a.height) || 0;
            const hB = Number(b.height) || 0;
            const scoreA = hA <= 480 ? hA + 200 : (hA <= 720 ? hA : 720 - (hA - 720));
            const scoreB = hB <= 480 ? hB + 200 : (hB <= 720 ? hB : 720 - (hB - 720));
            return scoreB - scoreA;
        });

    if (liveFormats.length > 0) {
        return { videoUrl: liveFormats[0].url, headers: liveFormats[0].http_headers || httpHeaders };
    }
    if (info.url) {
        return { videoUrl: info.url, headers: httpHeaders };
    }
    return null;
}

async function fetchStreamViaFallbackApi(youtubeUrl) {
    const endpoints = [
        'https://api.cobalt.tools/',
        'https://cobalt-api.kwiatekmiki.com/'
    ];
    for (const ep of endpoints) {
        try {
            const resp = await fetch(ep, {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: youtubeUrl, videoQuality: '480', filenameStyle: 'basic' })
            });
            if (!resp.ok) continue;
            const data = await resp.json();
            if (data && data.url) return { videoUrl: data.url, audioUrl: null, headers: {} };
        } catch {}
    }
    return null;
}

async function processBackgroundClipperTask(task) {
    let cookieFilePath = null;
    try {
        task.progressText = 'Connecting to YouTube stream...';

        const baseYtArgs = [
            '--no-playlist',
            '--no-warnings',
            '--no-check-formats',
            '--js-runtimes', 'node',
            '--remote-components', 'ejs:github'
        ];

        if (task.ytCookies && task.ytCookies.trim().length > 10) {
            cookieFilePath = path.join(clipsDir, `cookies_${task.taskId}.txt`);
            fs.writeFileSync(cookieFilePath, task.ytCookies.trim(), 'utf8');
            baseYtArgs.push('--cookies', cookieFilePath);
            baseYtArgs.push('--extractor-args', 'youtube:player_client=web');
        } else {
            baseYtArgs.push('--extractor-args', 'youtube:player_client=android,ios,mweb');
        }

        let info = {};
        try {
            info = await runYtDlp(task.youtubeUrl, [
                ...baseYtArgs,
                '--dump-single-json',
                '--ignore-no-formats-error'
            ]);
        } catch (metaErr) {
            const msg = String(metaErr?.message || metaErr || '');
            if (msg.includes('Sign in to confirm') || msg.includes('bot')) {
                throw new Error('YouTube blocked cloud IP ("Sign in to confirm you\'re not a bot"). Paste valid YouTube Cookies and retry!');
            }
            info = { title: 'YouTube Stream Clip', duration: 0, is_live: false };
        }

        task.videoTitle = info.title || 'YouTube Stream';
        const isLive = Boolean(info.is_live);
        const segments = selectViralHighlightSegments(info, task.clipDuration, task.clipCount);
        task.totalExpected = segments.length;

        let directSource = !isLive ? extractDirectByteRangeUrls(info) : null;
        if (!directSource && !isLive) {
            directSource = await fetchStreamViaFallbackApi(task.youtubeUrl);
        }
        const liveSource = isLive ? extractLiveStreamUrl(info) : null;

        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            const durSec = Math.max(10, seg.end - seg.start);
            const mins = Math.floor(seg.start / 60);
            const secs = String(seg.start % 60).padStart(2, '0');

            task.progressText = isLive
                ? `Recording Live Clip ${i + 1}/${segments.length} (${durSec}s)...`
                : `Fast-Cutting Clip ${i + 1}/${segments.length} (from ${mins}:${secs})...`;

            const clipId = `clip_${Date.now()}_${i + 1}_${Math.random().toString(36).slice(2, 6)}`;
            const finalClipFilename = `${clipId}.mp4`;
            const finalClipPath = path.join(clipsDir, finalClipFilename);
            const tempRawPath = path.join(clipsDir, `raw_${clipId}.mp4`);

            try {
                if (isLive && liveSource) {
                    const ua = liveSource.headers?.['User-Agent'] || 'Mozilla/5.0';
                    const referer = liveSource.headers?.['Referer'] || 'https://www.youtube.com/';
                    await runFfmpeg([
                        '-y',
                        '-user_agent', ua,
                        '-referer', referer,
                        '-live_start_index', '-2',
                        '-i', liveSource.videoUrl,
                        '-t', String(durSec),
                        '-c', 'copy',
                        tempRawPath
                    ], (durSec + 45) * 1000);
                } else if (directSource && directSource.videoUrl) {
                    const ua = directSource.headers?.['User-Agent'] || 'Mozilla/5.0';
                    const referer = directSource.headers?.['Referer'] || 'https://www.youtube.com/';
                    const grabArgs = [
                        '-y',
                        '-reconnect', '1',
                        '-reconnect_streamed', '1',
                        '-reconnect_delay_max', '3',
                        '-user_agent', ua,
                        '-referer', referer,
                        '-ss', String(seg.start),
                        '-t', String(durSec),
                        '-i', directSource.videoUrl
                    ];

                    if (directSource.audioUrl) {
                        grabArgs.push(
                            '-reconnect', '1',
                            '-reconnect_streamed', '1',
                            '-reconnect_delay_max', '3',
                            '-user_agent', ua,
                            '-referer', referer,
                            '-ss', String(seg.start),
                            '-t', String(durSec),
                            '-i', directSource.audioUrl,
                            '-map', '0:v:0',
                            '-map', '1:a:0',
                            '-c:v', 'copy',
                            '-c:a', 'aac',
                            '-b:a', '96k',
                            '-shortest',
                            tempRawPath
                        );
                    } else {
                        grabArgs.push('-c', 'copy', tempRawPath);
                    }
                    await runFfmpeg(grabArgs, 90000);
                } else {
                    await runYtDlp(task.youtubeUrl, [
                        ...baseYtArgs,
                        '-f', 'best[height<=480]/best[height<=720]/best',
                        '--download-sections', `*${seg.start}-${seg.end}`,
                        '-o', tempRawPath
                    ]);
                }

                // Render local 30s chunk into 9:16 using single-thread low-RAM mode (<80MB RAM!)
                const vfFilter = task.layoutStyle === 'crop'
                    ? 'scale=720:1280:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=720:1280,fps=30,setsar=1'
                    : 'split[bg][fg];[bg]scale=90:160:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=90:160,boxblur=4:1,scale=720:1280:flags=fast_bilinear[bgb];[fg]scale=720:-2:flags=fast_bilinear[fgb];[bgb][fgb]overlay=(W-w)/2:(H-h)/2,fps=30,setsar=1';

                await runFfmpeg([
                    '-y',
                    '-i', tempRawPath,
                    '-vf', vfFilter,
                    '-c:v', 'libx264',
                    '-preset', 'ultrafast',
                    '-tune', 'fastdecode',
                    '-crf', '26',
                    '-threads', '1',
                    '-rc-lookahead', '5',
                    '-c:a', 'aac',
                    '-b:a', '96k',
                    '-movflags', '+faststart',
                    finalClipPath
                ], 90000);
            } finally {
                safeUnlink(tempRawPath);
            }

            const stat = fs.statSync(finalClipPath);
            const publicUrl = `${task.serverBaseUrl}/clips/${finalClipFilename}`;
            const labelTime = isLive ? `LIVE #${i + 1}` : `${mins}:${secs}`;
            const clipTitle = `${task.videoTitle.slice(0, 28)} • ${labelTime}`;

            const clipRecord = {
                clipId,
                igUserId: task.igUserId,
                title: clipTitle,
                duration: durSec,
                fileSize: stat.size,
                filePath: finalClipPath,
                publicUrl,
                createdAt: Date.now(),
                inIgQueue: false,
                igStatus: ''
            };

            savedClipsVault.unshift(clipRecord);
            task.generatedCount++;

            if (task.autoPostToIg && task.igUserId && task.accessToken) {
                enqueueVaultClipToInstagram(clipRecord, task.accessToken, task.caption);
            }
        }

        task.status = 'done';
        task.progressText = `Done! ${task.generatedCount} viral clip(s) saved to Clips tab.`;
    } catch (err) {
        const rawErr = String(err?.message || err || 'Unknown error');
        task.status = 'error';
        task.errorMsg = rawErr.includes('Sign in to confirm') || rawErr.includes('bot')
            ? 'YouTube blocked cloud IP ("Sign in to confirm you\'re not a bot"). Update YouTube Cookies and retry!'
            : rawErr.slice(0, 260);
    } finally {
        safeUnlink(cookieFilePath);
    }
}

function enqueueVaultClipToInstagram(clipRecord, accessToken, caption) {
    clipRecord.inIgQueue = true;
    clipRecord.igStatus = 'queued';

    const job = {
        jobId: `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        vaultClipId: clipRecord.clipId,
        igUserId: clipRecord.igUserId,
        accessToken: accessToken.trim(),
        caption: caption || '',
        originalName: `${clipRecord.title}.mp4`,
        fileSize: clipRecord.fileSize,
        localFilePath: clipRecord.filePath,
        publicVideoUrl: clipRecord.publicUrl,
        status: 'queued',
        errorMsg: '',
        createdAt: Date.now()
    };

    cloudJobs.push(job);
    triggerQueueWorkers();
    return job;
}

app.post('/api/clip-youtube', (req, res) => {
    const {
        youtubeUrl,
        clipDuration = 30,
        clipCount = 3,
        layoutStyle = 'blur',
        autoPostToIg = false,
        ytCookies = '',
        igUserId = '',
        accessToken = '',
        caption = '',
        serverBaseUrl = ''
    } = req.body;

    if (!youtubeUrl || (!youtubeUrl.includes('youtube.com') && !youtubeUrl.includes('youtu.be'))) {
        return res.status(400).json({ error: 'Please enter a valid YouTube Live or Video URL.' });
    }

    const baseUrl = (serverBaseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const task = {
        taskId,
        igUserId: igUserId.trim(),
        accessToken: accessToken.trim(),
        youtubeUrl: youtubeUrl.trim(),
        clipDuration: Math.min(60, Math.max(15, Number(clipDuration) || 30)),
        clipCount: Math.min(6, Math.max(1, Number(clipCount) || 3)),
        layoutStyle,
        autoPostToIg: Boolean(autoPostToIg),
        ytCookies,
        caption,
        serverBaseUrl: baseUrl,
        status: 'processing',
        progressText: 'Connecting to YouTube stream in cloud...',
        videoTitle: '',
        generatedCount: 0,
        totalExpected: Math.min(6, Math.max(1, Number(clipCount) || 3)),
        errorMsg: '',
        createdAt: Date.now()
    };

    clipperTasks.set(task.igUserId || 'default', task);
    processBackgroundClipperTask(task);

    const { accessToken: _t, ytCookies: _c, ...safeTask } = task;
    res.json({ success: true, task: safeTask });
});

app.get('/api/clipper-status', (req, res) => {
    const key = (req.query.igUserId || '').trim() || 'default';
    const task = clipperTasks.get(key);
    if (!task) return res.json({ task: null });
    const { accessToken: _t, ytCookies: _c, ...safeTask } = task;
    res.json({ task: safeTask });
});

app.get('/api/saved-clips', (req, res) => {
    const igUserId = (req.query.igUserId || '').trim();
    const now = Date.now();
    const clips = savedClipsVault
        .filter((c) => (!igUserId || c.igUserId === igUserId) && fs.existsSync(c.filePath))
        .map(({ filePath, ...safe }) => ({
            ...safe,
            hoursLeft: Math.max(1, Math.ceil((CLIP_TTL_MS - (now - safe.createdAt)) / (60 * 60 * 1000)))
        }));
    res.json({ clips });
});

app.post('/api/saved-clips/:clipId/upload-ig', (req, res) => {
    const clip = savedClipsVault.find((c) => c.clipId === req.params.clipId);
    if (!clip || !fs.existsSync(clip.filePath)) {
        return res.status(404).json({ error: 'Clip not found or expired.' });
    }
    const { igUserId, accessToken, caption } = req.body;
    if (!igUserId || !accessToken) {
        return res.status(400).json({ error: 'Instagram credentials missing.' });
    }
    clip.igUserId = igUserId.trim();
    const job = enqueueVaultClipToInstagram(clip, accessToken, caption);
    const { accessToken: _t, localFilePath: _p, ...safeJob } = job;
    res.json({ success: true, job: safeJob });
});

app.delete('/api/saved-clips/:clipId', (req, res) => {
    const idx = savedClipsVault.findIndex((c) => c.clipId === req.params.clipId);
    if (idx === -1) return res.status(404).json({ error: 'Clip already removed.' });
    safeUnlink(savedClipsVault[idx].filePath);
    savedClipsVault.splice(idx, 1);
    res.json({ success: true });
});

app.listen(PORT, () => {
    console.log(`InstaFlow V3.0 Server running on http://localhost:${PORT}`);
});
