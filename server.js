// server.js - Zero-Disk-Leak Cloud Queue + Official Instagram Graph API Auto-Poster
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Serve the frontend HTML file directly
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'insta_auto_poster.html'));
});

// Ensure uploads directory exists and wipe any leftover files on startup
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir);
} else {
    for (const file of fs.readdirSync(uploadDir)) {
        try { fs.unlinkSync(path.join(uploadDir, file)); } catch {}
    }
}
app.use('/uploads', express.static(uploadDir));

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.mp4';
        cb(null, `reel_${Date.now()}_${Math.floor(Math.random() * 10000)}${ext}`);
    }
});

const upload = multer({ storage, limits: { fileSize: 150 * 1024 * 1024 } });

// In-Memory Cloud Job Queue
const cloudJobs = new Map();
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

// Auto-Cleanup Sweeper: Delete any failed/orphaned files older than 15 minutes so Render disk never fills up
setInterval(() => {
    const now = Date.now();
    const MAX_AGE_MS = 15 * 60 * 1000;
    for (const [id, job] of cloudJobs.entries()) {
        if (job.status !== 'queued' && job.status !== 'posting' && (now - job.createdAt > MAX_AGE_MS)) {
            safeDeleteFile(job.tempFilePath);
            cloudJobs.delete(id);
        }
    }
}, 5 * 60 * 1000);

// Helper: Ultra-Fast Direct Binary Upload + Poll
async function publishReelTurbo({ cleanId, cleanToken, tempFilePath, publicVideoUrl, caption }) {
    let lastError = null;
    const fileBuffer = fs.readFileSync(tempFilePath);
    const fileSize = fileBuffer.length;

    for (let tryNum = 1; tryNum <= 3; tryNum++) {
        try {
            // Step 1: Initialize Resumable Direct Upload Session on Meta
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

            // Step 2: Fast-Poll every 1.5s until Meta finishes encoding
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

            // Step 3: Publish Reel Live immediately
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

// Background Cloud Worker Loop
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
                // Immediately delete video file from Render disk once published!
                if (nextJob.status === 'done') {
                    safeDeleteFile(nextJob.tempFilePath);
                }
                activeWorkers--;
                setTimeout(pumpCloudQueue, 1500);
            }
        })();
    }
}

// ENDPOINT 1: Verify Official Instagram Graph API Account ID & Token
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

// ENDPOINT 2: Fast-Store Video in Cloud Queue (Returns immediately once stored!)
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
    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const job = {
        jobId,
        igUserId: igUserId.trim(),
        accessToken: accessToken.trim(),
        tempFilePath,
        publicVideoUrl,
        caption: caption || '',
        originalName: originalName || req.file.originalname || 'video.mp4',
        fileSize: Number(fileSize || req.file.size || 0),
        status: 'queued',
        errorMsg: '',
        mediaId: null,
        createdAt: Date.now()
    };

    cloudJobs.set(jobId, job);
    pumpCloudQueue();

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

// ENDPOINT 3: Poll Live Status of All Cloud Jobs for an Account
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

// ENDPOINT 4: Retry a Failed Cloud Job Directly on Server (No re-upload from phone!)
app.post('/api/retry-job/:jobId', (req, res) => {
    const job = cloudJobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found on server.' });
    if (!fs.existsSync(job.tempFilePath)) {
        return res.status(410).json({ error: 'Video file auto-cleaned after 15 mins. Please re-select.' });
    }

    job.status = 'queued';
    job.errorMsg = '';
    pumpCloudQueue();
    res.json({ success: true });
});

// ENDPOINT 5: Clear Completed/Failed Jobs from Cloud List & Wipe Files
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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 InstaFlow Zero-Leak Cloud Queue running on http://localhost:${PORT}`);
});
