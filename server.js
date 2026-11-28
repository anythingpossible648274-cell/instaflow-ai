// server.js - V2: Zero-Disk-Leak Cloud Queue + GTA 6 YouTube Stream Clipper + Instagram Graph API
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const ytDlp = require('yt-dlp-exec');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Serve the frontend HTML file directly
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'insta_auto_poster.html'));
});

// Ensure uploads & clips directories exist and wipe leftover files on startup
const uploadDir = path.join(__dirname, 'uploads');
const clipsDir = path.join(__dirname, 'clips');

for (const dir of [uploadDir, clipsDir]) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    } else {
        for (const file of fs.readdirSync(dir)) {
            try { fs.unlinkSync(path.join(dir, file)); } catch {}
        }
    }
}

app.use('/uploads', express.static(uploadDir));
app.use('/clips', express.static(clipsDir));

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.mp4';
        cb(null, `reel_${Date.now()}_${Math.floor(Math.random() * 10000)}${ext}`);
    }
});

const upload = multer({ storage, limits: { fileSize: 150 * 1024 * 1024 } });

// In-Memory Cloud Job Queue (Instagram Publishing) & Clipper Tasks
const cloudJobs = new Map();
const clipTasks = new Map();
let activeWorkers = 0;
const MAX_CONCURRENT_WORKERS = 2;

function safeDeleteFile(filePath) {
    if (filePath && fs.existsSync(filePath)) {
        try {
            fs.unlinkSync(filePath);
            console.log(`🧹 Cleaned up file from Render storage: ${path.basename(filePath)}`);
        } catch (err) {
            console.warn('Cleanup warning:', err.message);
        }
    }
}

// Auto-Cleanup Sweeper: Delete old files older than 20 minutes so Render disk never fills up
setInterval(() => {
    const now = Date.now();
    const MAX_AGE_MS = 20 * 60 * 1000;
    for (const [id, job] of cloudJobs.entries()) {
        if (job.status !== 'queued' && job.status !== 'posting' && (now - job.createdAt > MAX_AGE_MS)) {
            safeDeleteFile(job.tempFilePath);
            cloudJobs.delete(id);
        }
    }
    for (const [taskId, task] of clipTasks.entries()) {
        if (task.status !== 'processing' && (now - task.createdAt > MAX_AGE_MS)) {
            for (const c of task.clips) {
                if (!c.inIgQueue) safeDeleteFile(c.filePath);
            }
            clipTasks.delete(taskId);
        }
    }
}, 5 * 60 * 1000);

// Helper: Ultra-Fast Direct Binary Upload + Poll to Meta Graph API
async function publishReelTurbo({ cleanId, cleanToken, tempFilePath, publicVideoUrl, caption }) {
    let lastError = null;
    const fileBuffer = fs.readFileSync(tempFilePath);
    const fileSize = fileBuffer.length;

    for (let tryNum = 1; tryNum <= 3; tryNum++) {
        try {
            const initParams = new URLSearchParams({
                media_type: 'REELS',
                upload_type: 'resumable',
                caption: caption || '',
                share_to_feed: 'true',
                access_token: cleanToken
            });

            const initResp = await fetch(
                `https://graph.facebook.com/v21.0/${encodeURIComponent(cleanId)}/media`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: initParams.toString()
                }
            );
            const initData = await initResp.json();

            let creationId = initData.id;
            const uploadUri = initData.uri;

            if (initResp.ok && creationId && uploadUri) {
                const binResp = await fetch(uploadUri, {
                    method: 'POST',
                    headers: {
                        'Authorization': `OAuth ${cleanToken}`,
                        'offset': '0',
                        'file_size': String(fileSize),
                        'Content-Type': 'application/octet-stream'
                    },
                    body: fileBuffer
                });
                const binData = await binResp.json();
                if (!binResp.ok || binData.success === false) {
                    throw new Error(binData.message || 'Direct binary upload to Meta failed.');
                }
            } else {
                const createParams = new URLSearchParams({
                    media_type: 'REELS',
                    video_url: publicVideoUrl,
                    caption: caption || '',
                    share_to_feed: 'true',
                    access_token: cleanToken
                });
                const createResp = await fetch(
                    `https://graph.facebook.com/v21.0/${encodeURIComponent(cleanId)}/media`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: createParams.toString()
                    }
                );
                const createData = await createResp.json();
                if (!createResp.ok || !createData.id) {
                    throw new Error(createData.error?.message || 'Failed to create Reel container.');
                }
                creationId = createData.id;
            }

            let isReady = false;
            for (let attempt = 0; attempt < 60; attempt++) {
                await new Promise((r) => setTimeout(r, 1500));

                const statusResp = await fetch(
                    `https://graph.facebook.com/v21.0/${creationId}?fields=status_code,status&access_token=${encodeURIComponent(cleanToken)}`
                );
                const statusData = await statusResp.json();

                if (statusData.status_code === 'FINISHED') {
                    isReady = true;
                    break;
                }
                if (statusData.status_code === 'ERROR' || statusData.status_code === 'EXPIRED') {
                    throw new Error(`Instagram video processing error (${statusData.status || statusData.status_code})`);
                }
            }

            if (!isReady) {
                throw new Error('Instagram video processing timed out.');
            }

            const publishParams = new URLSearchParams({
                creation_id: creationId,
                access_token: cleanToken
            });

            const pubResp = await fetch(
                `https://graph.facebook.com/v21.0/${encodeURIComponent(cleanId)}/media_publish`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: publishParams.toString()
                }
            );
            const pubData = await pubResp.json();

            if (!pubResp.ok || !pubData.id) {
                throw new Error(pubData.error?.message || 'Failed to publish Reel to Instagram.');
            }

            return pubData.id;
        } catch (err) {
            lastError = err;
            console.warn(`Cloud worker attempt ${tryNum}/3 failed:`, err.message);
            if (tryNum < 3) {
                await new Promise((r) => setTimeout(r, 2000));
            }
        }
    }

    throw lastError;
}

// Background Cloud Worker Loop for Instagram Publishing
function pumpCloudQueue() {
    while (activeWorkers < MAX_CONCURRENT_WORKERS) {
        const nextJob = Array.from(cloudJobs.values()).find((j) => j.status === 'queued');
        if (!nextJob) break;

        nextJob.status = 'posting';
        activeWorkers++;

        (async () => {
            try {
                const mediaId = await publishReelTurbo({
                    cleanId: nextJob.igUserId,
                    cleanToken: nextJob.accessToken,
                    tempFilePath: nextJob.tempFilePath,
                    publicVideoUrl: nextJob.publicVideoUrl,
                    caption: nextJob.caption
                });
                nextJob.status = 'done';
                nextJob.mediaId = mediaId;
                nextJob.errorMsg = '';
            } catch (err) {
                nextJob.status = 'error';
                nextJob.errorMsg = err.message || 'Publish failed';
            } finally {
                if (nextJob.status === 'done') {
                    safeDeleteFile(nextJob.tempFilePath);
                }
                activeWorkers--;
                setTimeout(pumpCloudQueue, 1500);
            }
        })();
    }
}

function enqueueFileToIg({ igUserId, accessToken, filePath, publicVideoUrl, caption, originalName, fileSize }) {
    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const job = {
        jobId,
        igUserId: igUserId.trim(),
        accessToken: accessToken.trim(),
        tempFilePath: filePath,
        publicVideoUrl,
        caption: caption || '',
        originalName: originalName || path.basename(filePath),
        fileSize: Number(fileSize || (fs.existsSync(filePath) ? fs.statSync(filePath).size : 0)),
        status: 'queued',
        errorMsg: '',
        mediaId: null,
        createdAt: Date.now()
    };
    cloudJobs.set(jobId, job);
    pumpCloudQueue();
    return job;
}

// =========================================================================
// GTA 6 / YOUTUBE STREAM CLIPPER ENGINE (yt-dlp + ffmpeg 9:16 converter)
// =========================================================================

function formatTimestamp(sec) {
    const s = Math.max(0, Math.floor(sec));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    return [hrs, mins, secs].map(v => String(v).padStart(2, '0')).join(':');
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        execFile(ffmpegPath, args, { maxBuffer: 1024 * 1024 * 20 }, (err, stdout, stderr) => {
            if (err) return reject(new Error(stderr || err.message));
            resolve(stdout);
        });
    });
}

// Pick best viral timestamps using YouTube's "Most Replayed" heatmap or smart intervals
function selectSmartSegments(info, clipDuration, clipCount) {
    const isLive = Boolean(info.is_live);
    const totalDuration = Number(info.duration || 0);
    const heatmap = Array.isArray(info.heatmap) ? info.heatmap : [];

    // 1. If YouTube heatmap ("Most Replayed") exists, pick highest-scoring non-overlapping peaks!
    if (!isLive && heatmap.length > 0 && totalDuration > clipDuration) {
        const sorted = [...heatmap].sort((a, b) => (b.value || 0) - (a.value || 0));
        const chosen = [];
        for (const pt of sorted) {
            if (chosen.length >= clipCount) break;
            const start = Math.max(0, Math.min(totalDuration - clipDuration, Math.floor(pt.start_time - 4)));
            const overlaps = chosen.some(c => Math.abs(c.start - start) < clipDuration);
            if (!overlaps) {
                chosen.push({
                    start,
                    end: start + clipDuration,
                    label: `Viral Peak (${formatTimestamp(start)})`
                });
            }
        }
        if (chosen.length > 0) {
            return chosen.sort((a, b) => a.start - b.start);
        }
    }

    // 2. If ended VOD without heatmap: spread clips evenly across the highlight middle section
    if (!isLive && totalDuration > clipDuration) {
        const usableStart = totalDuration > 300 ? 30 : 0;
        const usableEnd = Math.max(usableStart + clipDuration, totalDuration - 15);
        const span = usableEnd - usableStart;
        const step = Math.max(clipDuration, Math.floor(span / clipCount));
        const segments = [];
        for (let i = 0; i < clipCount; i++) {
            const start = usableStart + i * step;
            if (start + clipDuration > totalDuration) break;
            segments.push({
                start,
                end: start + clipDuration,
                label: `Clip #${i + 1} (${formatTimestamp(start)})`
            });
        }
        if (segments.length > 0) return segments;
    }

    // 3. Running Live Stream: capture live chunks sequentially
    const liveSegments = [];
    for (let i = 0; i < clipCount; i++) {
        liveSegments.push({
            isLiveChunk: true,
            duration: clipDuration,
            label: `Live Moment #${i + 1}`
        });
    }
    return liveSegments;
}

async function processClipTask(task) {
    try {
        task.progressText = 'Fetching stream metadata & viral heatmap...';
        const info = await ytDlp(task.youtubeUrl, {
            dumpSingleJson: true,
            noWarnings: true,
            noPlaylist: true,
            skipDownload: true
        });

        task.videoTitle = info.title || 'YouTube Stream';
        const segments = selectSmartSegments(info, task.clipDuration, task.clipCount);
        task.totalExpected = segments.length;

        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            task.progressText = `Cutting & rendering 9:16 clip ${i + 1}/${segments.length}...`;

            const rawTempPath = path.join(clipsDir, `raw_${task.taskId}_${i}_${Date.now()}.mp4`);
            const finalFileName = `gta6_clip_${task.taskId}_${i + 1}.mp4`;
            const finalClipPath = path.join(clipsDir, finalFileName);

            try {
                if (seg.isLiveChunk) {
                    // Resolve direct HLS/stream URL for running live stream and record exact clipDuration seconds
                    const streamUrlRaw = await ytDlp(task.youtubeUrl, {
                        getUrl: true,
                        format: 'best[height<=720][ext=mp4]/best[height<=720]/best',
                        noPlaylist: true
                    });
                    const directUrl = String(streamUrlRaw).trim().split('\n')[0];
                    await runFfmpeg([
                        '-y',
                        '-i', directUrl,
                        '-t', String(seg.duration),
                        '-c:v', 'libx264',
                        '-preset', 'veryfast',
                        '-crf', '24',
                        '-c:a', 'aac',
                        '-b:a', '128k',
                        rawTempPath
                    ]);
                } else {
                    // Download ONLY the exact 30s-60s section (saves RAM & bandwidth on Render!)
                    const sectionRange = `*${seg.start}-${seg.end}`;
                    await ytDlp(task.youtubeUrl, {
                        output: rawTempPath,
                        format: 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]',
                        mergeOutputFormat: 'mp4',
                        downloadSections: sectionRange,
                        forceKeyframesAtCuts: true,
                        noPlaylist: true
                    });
                }

                if (!fs.existsSync(rawTempPath)) {
                    throw new Error('Segment download produced empty file.');
                }

                // Convert 16:9 Gameplay into 1080x1920 (9:16) Vertical Reel Format
                const vfFilter = task.layoutStyle === 'crop'
                    ? 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1'
                    : 'split=2[bg][fg];[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=25:8[bgb];[fg]scale=1080:-2[fgb];[bgb][fgb]overlay=(W-w)/2:(H-h)/2,setsar=1';

                await runFfmpeg([
                    '-y',
                    '-i', rawTempPath,
                    '-vf', vfFilter,
                    '-r', '30',
                    '-c:v', 'libx264',
                    '-preset', 'veryfast',
                    '-crf', '23',
                    '-pix_fmt', 'yuv420p',
                    '-c:a', 'aac',
                    '-b:a', '128k',
                    '-movflags', '+faststart',
                    finalClipPath
                ]);

                safeDeleteFile(rawTempPath);

                const publicUrl = `${task.baseUrl}/clips/${finalFileName}`;
                const fileSize = fs.statSync(finalClipPath).size;
                const clipObj = {
                    clipId: `clip_${task.taskId}_${i + 1}`,
                    title: `${seg.label} - ${task.videoTitle.slice(0, 35)}`,
                    fileName: finalFileName,
                    filePath: finalClipPath,
                    publicUrl,
                    fileSize,
                    duration: task.clipDuration,
                    inIgQueue: false,
                    igJobId: null
                };

                // If Auto-Post to Instagram is enabled, push straight into Instagram Cloud Queue!
                if (task.autoPostToIg && task.igUserId && task.accessToken) {
                    const job = enqueueFileToIg({
                        igUserId: task.igUserId,
                        accessToken: task.accessToken,
                        filePath: finalClipPath,
                        publicVideoUrl: publicUrl,
                        caption: task.caption,
                        originalName: finalFileName,
                        fileSize
                    });
                    clipObj.inIgQueue = true;
                    clipObj.igJobId = job.jobId;
                }

                task.clips.push(clipObj);
            } catch (segErr) {
                safeDeleteFile(rawTempPath);
                console.warn(`Clip #${i + 1} skipped:`, segErr.message);
            }
        }

        if (task.clips.length === 0) {
            task.status = 'error';
            task.errorMsg = 'Could not extract clips from this YouTube link. Try another public stream/video.';
        } else {
            task.status = 'done';
            task.progressText = `Generated ${task.clips.length} vertical 9:16 clip(s)!`;
        }
    } catch (err) {
        task.status = 'error';
        task.errorMsg = err.message || 'YouTube stream extraction failed.';
    }
}

// =========================================================================
// API ENDPOINTS
// =========================================================================

// 1. Verify Official Instagram Graph API Account ID & Token
app.post('/api/ig-verify-token', async (req, res) => {
    const { igUserId, accessToken } = req.body;
    if (!igUserId || !accessToken) {
        return res.status(400).json({ error: 'Instagram Account ID and Access Token are required.' });
    }

    try {
        const cleanId = igUserId.trim();
        const cleanToken = accessToken.trim();

        const resp = await fetch(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(cleanId)}?fields=id,username,name&access_token=${encodeURIComponent(cleanToken)}`
        );
        const data = await resp.json();

        if (!resp.ok || data.error) {
            throw new Error(data.error?.message || 'Invalid Instagram Account ID or Access Token.');
        }

        res.json({
            success: true,
            username: data.username || data.name || cleanId,
            message: `Connected to Official Instagram Graph API (@${data.username || cleanId})!`
        });
    } catch (error) {
        res.status(401).json({ error: error.message || 'Verification failed.' });
    }
});

// 2. Fast-Store Phone Video in Cloud Queue
app.post('/api/enqueue-reel', upload.single('video'), (req, res) => {
    const tempFilePath = req.file ? req.file.path : null;
    const { caption, igUserId, accessToken, serverBaseUrl, originalName, fileSize } = req.body;

    if (!tempFilePath || !fs.existsSync(tempFilePath)) {
        return res.status(400).json({ error: 'Video transfer failed.' });
    }
    if (!igUserId || !accessToken) {
        safeDeleteFile(tempFilePath);
        return res.status(401).json({ error: 'Missing Instagram Account ID or Access Token.' });
    }

    const baseUrl = (serverBaseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const publicVideoUrl = `${baseUrl}/uploads/${path.basename(tempFilePath)}`;

    const job = enqueueFileToIg({
        igUserId,
        accessToken,
        filePath: tempFilePath,
        publicVideoUrl,
        caption,
        originalName: originalName || req.file.originalname || 'video.mp4',
        fileSize: fileSize || req.file.size
    });

    res.json({
        success: true,
        job: {
            jobId: job.jobId,
            originalName: job.originalName,
            fileSize: job.fileSize,
            caption: job.caption,
            status: job.status,
            errorMsg: job.errorMsg
        }
    });
});

// 3. Poll Live Status of All Instagram Cloud Jobs
app.get('/api/cloud-jobs', (req, res) => {
    const igUserId = (req.query.igUserId || '').trim();
    const list = Array.from(cloudJobs.values())
        .filter((j) => !igUserId || j.igUserId === igUserId)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((j) => ({
            jobId: j.jobId,
            originalName: j.originalName,
            fileSize: j.fileSize,
            caption: j.caption,
            status: j.status,
            errorMsg: j.errorMsg
        }));

    res.json({ jobs: list });
});

// 4. Retry Failed Instagram Cloud Job
app.post('/api/retry-job/:jobId', (req, res) => {
    const job = cloudJobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found on server.' });
    if (!fs.existsSync(job.tempFilePath)) {
        return res.status(410).json({ error: 'Video file auto-cleaned. Please re-select.' });
    }

    job.status = 'queued';
    job.errorMsg = '';
    pumpCloudQueue();
    res.json({ success: true });
});

// 5. Clear Completed/Failed Instagram Cloud Jobs
app.post('/api/clear-jobs', (req, res) => {
    const igUserId = (req.body.igUserId || '').trim();
    for (const [id, job] of cloudJobs.entries()) {
        if ((!igUserId || job.igUserId === igUserId) && (job.status === 'done' || job.status === 'error')) {
            safeDeleteFile(job.tempFilePath);
            cloudJobs.delete(id);
        }
    }
    res.json({ success: true });
});

// 6. Start GTA 6 / YouTube Stream Clipping Task
app.post('/api/clip-youtube', (req, res) => {
    const {
        youtubeUrl,
        clipDuration = 30,
        clipCount = 3,
        layoutStyle = 'blur',
        autoPostToIg = false,
        igUserId = '',
        accessToken = '',
        caption = '',
        serverBaseUrl = ''
    } = req.body;

    if (!youtubeUrl || !youtubeUrl.includes('http')) {
        return res.status(400).json({ error: 'Please paste a valid YouTube Live or Video URL.' });
    }

    const baseUrl = (serverBaseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const taskId = `ctask_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const task = {
        taskId,
        youtubeUrl: youtubeUrl.trim(),
        clipDuration: Math.min(60, Math.max(15, Number(clipDuration) || 30)),
        clipCount: Math.min(8, Math.max(1, Number(clipCount) || 3)),
        layoutStyle: layoutStyle === 'crop' ? 'crop' : 'blur',
        autoPostToIg: Boolean(autoPostToIg),
        igUserId: igUserId.trim(),
        accessToken: accessToken.trim(),
        caption: caption || '',
        baseUrl,
        videoTitle: '',
        status: 'processing',
        progressText: 'Starting YouTube stream clipper...',
        errorMsg: '',
        totalExpected: Math.min(8, Math.max(1, Number(clipCount) || 3)),
        clips: [],
        createdAt: Date.now()
    };

    clipTasks.set(taskId, task);
    processClipTask(task);

    res.json({ success: true, taskId });
});

// 7. Get Status & Generated Clips for a Clipping Task
app.get('/api/clip-task/:taskId', (req, res) => {
    const task = clipTasks.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Clip task not found.' });

    const enrichedClips = task.clips.map(c => {
        const igJob = c.igJobId ? cloudJobs.get(c.igJobId) : null;
        return {
            clipId: c.clipId,
            title: c.title,
            fileName: c.fileName,
            publicUrl: c.publicUrl,
            fileSize: c.fileSize,
            duration: c.duration,
            inIgQueue: c.inIgQueue,
            igStatus: igJob ? igJob.status : null,
            igError: igJob ? igJob.errorMsg : null
        };
    });

    res.json({
        taskId: task.taskId,
        videoTitle: task.videoTitle,
        status: task.status,
        progressText: task.progressText,
        errorMsg: task.errorMsg,
        totalExpected: task.totalExpected,
        clips: enrichedClips
    });
});

// 8. Push a Generated Clip to Instagram Cloud Queue (1-Click Upload!)
app.post('/api/clip-to-ig', (req, res) => {
    const { taskId, clipId, igUserId, accessToken, caption } = req.body;
    const task = clipTasks.get(taskId);
    if (!task) return res.status(404).json({ error: 'Clip task expired.' });

    const clip = task.clips.find(c => c.clipId === clipId);
    if (!clip) return res.status(404).json({ error: 'Clip not found.' });
    if (!fs.existsSync(clip.filePath)) {
        return res.status(410).json({ error: 'Clip file was already cleaned up.' });
    }
    if (!igUserId || !accessToken) {
        return res.status(401).json({ error: 'Instagram account not connected.' });
    }

    const job = enqueueFileToIg({
        igUserId,
        accessToken,
        filePath: clip.filePath,
        publicVideoUrl: clip.publicUrl,
        caption: caption || task.caption || '',
        originalName: clip.fileName,
        fileSize: clip.fileSize
    });

    clip.inIgQueue = true;
    clip.igJobId = job.jobId;

    res.json({ success: true, jobId: job.jobId });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 InstaFlow V2 (Cloud Queue + GTA 6 Clipper) running on http://localhost:${PORT}`);
});
