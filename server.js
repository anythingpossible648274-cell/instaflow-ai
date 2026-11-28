// server.js - 100% Bulletproof Official Instagram Graph API Reel Auto-Poster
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

// Ensure uploads directory exists and serve public video URLs so Meta Graph API can fetch them
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);
app.use('/uploads', express.static(uploadDir));

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.mp4';
        cb(null, `reel_${Date.now()}_${Math.floor(Math.random() * 10000)}${ext}`);
    }
});

const upload = multer({ storage, limits: { fileSize: 150 * 1024 * 1024 } });

// Helper: Ultra-Fast Direct Binary Upload + Poll (10-15s per Reel)
async function publishReelTurbo({ cleanId, cleanToken, tempFilePath, publicVideoUrl, caption }) {
    let lastError = null;
    const fileBuffer = fs.readFileSync(tempFilePath);
    const fileSize = fileBuffer.length;

    for (let tryNum = 1; tryNum <= 3; tryNum++) {
        try {
            // Step 1: Initialize Resumable Direct Upload Session on Meta (Zero URL fetch delay!)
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
                // Direct binary push straight to Meta's high-speed ingestion server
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
                if (!binResp.ok || (binData.success === false)) {
                    throw new Error(binData.message || 'Direct binary upload to Meta failed.');
                }
            } else {
                // Fallback to standard video_url if resumable isn't enabled on token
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
            console.warn(`Turbo attempt ${tryNum}/3 failed:`, err.message);
            if (tryNum < 3) {
                await new Promise((r) => setTimeout(r, 2000));
            }
        }
    }

    throw lastError;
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

// ENDPOINT 2: Publish Reel via Official Instagram Graph API
app.post('/api/publish-instagram', upload.single('video'), async (req, res) => {
    const tempFilePath = req.file ? req.file.path : null;
    const { caption, igUserId, accessToken, serverBaseUrl } = req.body;

    try {
        if (!tempFilePath || !fs.existsSync(tempFilePath)) {
            return res.status(400).json({ error: 'Video file missing on server.' });
        }
        if (!igUserId || !accessToken) {
            return res.status(401).json({ error: 'Missing Instagram Account ID or Access Token.' });
        }

        const cleanId = igUserId.trim();
        const cleanToken = accessToken.trim();
        const baseUrl = (serverBaseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
        const publicVideoUrl = `${baseUrl}/uploads/${path.basename(tempFilePath)}`;

        const mediaId = await publishReelTurbo({
            cleanId,
            cleanToken,
            tempFilePath,
            publicVideoUrl,
            caption
        });

        if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);

        res.json({
            success: true,
            mediaId,
            message: 'Reel published live via Official Instagram Graph API!'
        });

    } catch (error) {
        console.error('Official Graph API Publish Error:', error);
        if (tempFilePath && fs.existsSync(tempFilePath)) {
            try { fs.unlinkSync(tempFilePath); } catch {}
        }
        res.status(500).json({
            error: error.message || 'Failed to publish Reel.'
        });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 InstaFlow Official Graph API Backend running on http://localhost:${PORT}`);
});
