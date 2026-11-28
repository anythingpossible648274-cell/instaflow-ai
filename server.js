```javascript
// server.js - Complete Backend for InstaFlow AI (One-Time IG Username/Password Login + Gemini AI)
// Prerequisites: Run `npm install express multer cors dotenv @google/genai instagram-private-api ffmpeg-static fluent-ffmpeg`

const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');
const { IgApiClient } = require('instagram-private-api');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
require('dotenv').config();

ffmpeg.setFfmpegPath(ffmpegPath);

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// Serve the mobile website directly when opened in Chrome on Android
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'insta_auto_poster.html'));
});

// Ensure uploads directory exists
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');
const upload = multer({ dest: 'uploads/' });

// Initialize Instagram Private Client & Session Storage
const ig = new IgApiClient();
const SESSION_FILE = path.join(__dirname, 'ig_session.json');

async function saveSession(data) {
    fs.writeFileSync(SESSION_FILE, JSON.stringify(data));
}

async function restoreSession(username) {
    ig.state.generateDevice(username);
    if (fs.existsSync(SESSION_FILE)) {
        const saved = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
        await ig.state.deserialize(saved);
        return true;
    }
    return false;
}

function extractCoverImage(videoPath, outputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg(videoPath)
            .screenshots({
                timestamps: ['00:00:01'],
                filename: path.basename(outputPath),
                folder: path.dirname(outputPath),
                size: '720x1280'
            })
            .on('end', () => resolve(outputPath))
            .on('error', (err) => reject(err));
    });
}

/**
 * ENDPOINT 0: One-Time Instagram Login with Username & Password
 */
app.post('/api/ig-login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ error: 'Username and password are required.' });
    }

    try {
        const cleanUser = username.replace('@', '').trim();
        ig.state.generateDevice(cleanUser);

        ig.request.end$.subscribe(async () => {
            const serialized = await ig.state.serialize();
            delete serialized.constants;
            await saveSession(serialized);
        });

        await ig.simulate.preLoginFlow();
        const loggedInUser = await ig.account.login(cleanUser, password);

        res.json({
            success: true,
            username: loggedInUser.username,
            fullName: loggedInUser.full_name,
            message: 'Logged in and session saved!'
        });
    } catch (error) {
        console.error('IG Login Error:', error);
        res.status(401).json({
            error: error.message || 'Instagram login failed. Check password or approve login on your phone.'
        });
    }
});

/**
 * ENDPOINT 1: Upload Video & Generate Real AI Caption via Gemini
 */
app.post('/api/analyze-video', upload.single('video'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No video file uploaded.' });
        }

        const apiKey = req.body.geminiKey || process.env.GEMINI_API_KEY;
        if (!apiKey) {
            return res.status(400).json({ error: 'Missing Gemini API key. Please enter it on the login screen.' });
        }

        const ai = new GoogleGenAI({ apiKey });
        const vibe = req.body.vibe || 'viral';
        const filePath = req.file.path;
        const mimeType = req.file.mimetype;

        console.log(`Uploading ${req.file.originalname} to Gemini for analysis...`);

        const uploadResult = await ai.files.upload({
            file: filePath,
            mimeType: mimeType,
        });

        let fileState = await ai.files.get({ name: uploadResult.name });
        while (fileState.state === 'PROCESSING') {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            fileState = await ai.files.get({ name: uploadResult.name });
        }

        if (fileState.state === 'FAILED') {
            throw new Error('Gemini failed to process the video.');
        }

        const prompt = `Watch and listen to this video carefully. Write an engaging Instagram Reel caption tailored specifically to what happens in this video. 
        Tone/Vibe requested: ${vibe}. 
        Include a strong hook in the first line, a call-to-action, and 5-7 relevant trending hashtags at the bottom. Return ONLY the caption text.`;

        const response = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: [
                uploadResult,
                prompt
            ]
        });

        await ai.files.delete({ name: uploadResult.name });

        res.json({
            success: true,
            caption: response.text.trim(),
            tempFilePath: filePath
        });

    } catch (error) {
        console.error('AI Analysis Error:', error);
        res.status(500).json({ error: error.message || 'Failed to analyze video' });
    }
});

/**
 * ENDPOINT 2: Publish Video + AI Caption directly using your saved IG Login Session
 */
app.post('/api/publish-instagram', async (req, res) => {
    const { tempFilePath, caption, username } = req.body;

    try {
        if (!tempFilePath || !fs.existsSync(tempFilePath)) {
            return res.status(400).json({ error: 'Video file expired or missing. Please re-upload.' });
        }

        const cleanUser = (username || '').replace('@', '').trim();
        const hasSession = await restoreSession(cleanUser);
        if (!hasSession) {
            return res.status(401).json({ error: 'Session expired. Please log in again with your IG ID & Password.' });
        }

        const coverPath = `${tempFilePath}_cover.jpg`;
        await extractCoverImage(tempFilePath, coverPath);

        const videoBuffer = fs.readFileSync(tempFilePath);
        const coverBuffer = fs.readFileSync(coverPath);

        console.log(`Publishing video directly to @${cleanUser}...`);
        const publishResult = await ig.publish.video({
            video: videoBuffer,
            coverImage: coverBuffer,
            caption: caption,
        });

        fs.unlinkSync(tempFilePath);
        if (fs.existsSync(coverPath)) fs.unlinkSync(coverPath);

        await new Promise((resolve) => setTimeout(resolve, 2000));

        res.json({
            success: true,
            mediaId: publishResult.media.id,
            message: 'Video posted directly to your Instagram!'
        });

    } catch (error) {
        console.error('Instagram Publish Error:', error);
        res.status(500).json({
            error: error.message || 'Failed to post video to Instagram.'
        });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 InstaFlow AI Backend running on http://localhost:${PORT}`);
});
```
