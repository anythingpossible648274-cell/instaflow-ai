// ENDPOINT 1: Fast AI Caption Generator (Analyzes 3 video frames in ~2 seconds with auto-retry)
app.post('/api/analyze-frames', async (req, res) => {
    try {
        const { frames, fileName, vibe, geminiKey } = req.body;
        const apiKey = geminiKey || process.env.GEMINI_API_KEY;
        if (!apiKey) {
            return res.status(400).json({ error: 'Missing Gemini API key. Please enter it on the login screen.' });
        }

        const ai = new GoogleGenAI({ apiKey });
        const prompt = `Look at these sequential frames from an Instagram Reel video (filename: "${fileName || 'reel.mp4'}"). 
        Write an engaging Instagram Reel caption tailored specifically to what happens in these scenes. 
        Tone/Vibe requested: ${vibe || 'viral'}. 
        Include a strong hook in the first line, a call-to-action, and 5-7 relevant trending hashtags at the bottom. Return ONLY the caption text.`;

        const parts = (frames || []).map((b64) => ({
            inlineData: {
                data: b64,
                mimeType: 'image/jpeg'
            }
        }));
        parts.push(prompt);

        let response = null;
        let lastErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                response = await ai.models.generateContent({
                    model: 'gemini-3.8-flash',
                    contents: parts
                });
                break;
            } catch (err) {
                lastErr = err;
                if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
            }
        }

        if (!response) throw lastErr || new Error('AI busy, please tap Retry.');

        res.json({
            success: true,
            caption: response.text.trim()
        });

    } catch (error) {
        console.error('AI Analysis Error:', error);
        res.status(500).json({ error: error.message || 'Failed to generate caption' });
    }
});

// ENDPOINT 2: Publish Video + Cover + AI Caption to Instagram via Web Upload API
app.post('/api/publish-instagram', upload.single('video'), async (req, res) => {
    const tempFilePath = req.file ? req.file.path : req.body.tempFilePath;
    const { caption, coverBase64 } = req.body;

    try {
        if (!tempFilePath || !fs.existsSync(tempFilePath)) {
            return res.status(400).json({ error: 'Video file missing. Please tap Retry.' });
        }
        }
    }
    return jar;
}

function cookieHeaderFromJar(jar) {
    return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function saveWebSession(sessionData) {
    fs.writeFileSync(SESSION_FILE, JSON.stringify(sessionData, null, 2));
}

function loadWebSession() {
    if (!fs.existsSync(SESSION_FILE)) return null;
    try {
        return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    } catch {
        return null;
    }
}

// ENDPOINT 0: One-Time Instagram Login via Modern Web API (Never triggers "app out of date")
app.post('/api/ig-login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ error: 'Username and password are required.' });
    }

    try {
        const cleanUser = username.replace('@', '').trim();
        let cookies = {};

        // Step 1: Fetch initial CSRF token & web cookies from Instagram
        const initRes = await fetch('https://www.instagram.com/api/v1/web/data/shared_data/', {
            method: 'GET',
            headers: {
                'User-Agent': WEB_USER_AGENT,
                'X-IG-App-ID': IG_WEB_APP_ID,
                'Accept': '*/*',
                'Referer': 'https://www.instagram.com/accounts/login/',
            }
        });

        const initSetCookies = initRes.headers.getSetCookie ? initRes.headers.getSetCookie() : [];
        cookies = mergeCookies(cookies, initSetCookies);

        let csrfToken = cookies.csrftoken || '';
        if (!csrfToken) {
            const homeRes = await fetch('https://www.instagram.com/accounts/login/', {
                headers: { 'User-Agent': WEB_USER_AGENT }
            });
            const homeCookies = homeRes.headers.getSetCookie ? homeRes.headers.getSetCookie() : [];
            cookies = mergeCookies(cookies, homeCookies);
            const html = await homeRes.text();
            const match = html.match(/"csrf_token":"([^"]+)"/);
            csrfToken = cookies.csrftoken || (match ? match[1] : 'missing');
            cookies.csrftoken = csrfToken;
        }

        // Step 2: Login using Instagram Web AJAX endpoint
        const timestamp = Math.floor(Date.now() / 1000);
        const encPassword = `#PWD_INSTAGRAM_BROWSER:0:${timestamp}:${password}`;

        const formBody = new URLSearchParams({
            enc_password: encPassword,
            username: cleanUser,
            queryParams: '{}',
            optIntoOneTap: 'false',
            trustedDeviceRecords: '{}'
        });

        const loginRes = await fetch('https://www.instagram.com/api/v1/web/accounts/login/ajax/', {
            method: 'POST',
            headers: {
                'User-Agent': WEB_USER_AGENT,
                'X-IG-App-ID': IG_WEB_APP_ID,
                'X-CSRFToken': csrfToken,
                'X-Requested-With': 'XMLHttpRequest',
                'X-Instagram-AJAX': '1018562341',
                'Content-Type': 'application/x-www-form-urlencoded',
                'Cookie': cookieHeaderFromJar(cookies),
                'Referer': 'https://www.instagram.com/accounts/login/',
                'Origin': 'https://www.instagram.com'
            },
            body: formBody.toString()
        });

        const loginSetCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [];
        cookies = mergeCookies(cookies, loginSetCookies);

        const loginData = await loginRes.json();

        if (loginData.authenticated) {
            saveWebSession({
                username: cleanUser,
                userId: loginData.userId,
                cookies
            });

            return res.json({
                success: true,
                username: cleanUser,
                message: 'Logged in and session saved!'
            });
        }

        if (loginData.message === 'checkpoint_required' || loginData.checkpoint_url) {
            const cpUrl = loginData.checkpoint_url.startsWith('http')
                ? loginData.checkpoint_url
                : `https://www.instagram.com${loginData.checkpoint_url}`;

            // Trigger Instagram to send the 6-digit code via Email/SMS
            try {
                await fetch(cpUrl, {
                    method: 'POST',
                    headers: {
                        'User-Agent': WEB_USER_AGENT,
                        'X-IG-App-ID': IG_WEB_APP_ID,
                        'X-CSRFToken': csrfToken,
                        'X-Requested-With': 'XMLHttpRequest',
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'Cookie': cookieHeaderFromJar(cookies),
                        'Referer': cpUrl
                    },
                    body: new URLSearchParams({ choice: '1' }).toString()
                });
            } catch (e) {}

            return res.json({
                checkpointRequired: true,
                checkpointUrl: cpUrl,
                cookies,
                csrfToken,
                username: cleanUser,
                message: 'Instagram sent a 6-digit code to your Email/SMS! Enter it below.'
            });
        }

        if (loginData.two_factor_required) {
            return res.status(401).json({
                error: 'Two-Factor Authentication (2FA) is ON. Please turn off 2FA temporarily in Instagram settings and try again.'
            });
        }

        if (loginData.user === false) {
            return res.status(401).json({ error: 'Instagram username not found. Please check your ID.' });
        }

        return res.status(401).json({
            error: loginData.message || 'Incorrect password or Instagram blocked login. Check your password and try again.'
        });

    } catch (error) {
        console.error('IG Web Login Error:', error);
        res.status(500).json({ error: error.message || 'Instagram login failed.' });
    }
});

// ENDPOINT 0.5: Verify 6-Digit Checkpoint Code
app.post('/api/verify-checkpoint', async (req, res) => {
    const { checkpointUrl, code, cookies, csrfToken, username } = req.body;
    try {
        const verifyRes = await fetch(checkpointUrl, {
            method: 'POST',
            headers: {
                'User-Agent': WEB_USER_AGENT,
                'X-IG-App-ID': IG_WEB_APP_ID,
                'X-CSRFToken': csrfToken,
                'X-Requested-With': 'XMLHttpRequest',
                'Content-Type': 'application/x-www-form-urlencoded',
                'Cookie': cookieHeaderFromJar(cookies || {}),
                'Referer': checkpointUrl
            },
            body: new URLSearchParams({ security_code: code.trim() }).toString()
        });

        const updatedCookies = mergeCookies(cookies || {}, verifyRes.headers.getSetCookie ? verifyRes.headers.getSetCookie() : []);
        const data = await verifyRes.json();

        if (data.status === 'ok' || updatedCookies.sessionid) {
            saveWebSession({
                username,
                userId: updatedCookies.ds_user_id || '',
                cookies: updatedCookies
            });
            return res.json({ success: true, username });
        }

        return res.status(401).json({ error: data.message || 'Invalid security code. Please try again.' });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Checkpoint verification failed.' });
    }
});

// ENDPOINT 1: Upload Video & Generate Real AI Caption via Gemini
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
        const mimeType = (req.file.mimetype && req.file.mimetype.startsWith('video/')) ? req.file.mimetype : 'video/mp4';

        const uploadResult = await ai.files.upload({
            file: filePath,
            mimeType: mimeType,
            config: { mimeType: mimeType }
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
            model: 'gemini-3.8-flash',
            contents: [
                {
                    fileData: {
                        fileUri: uploadResult.uri,
                        mimeType: uploadResult.mimeType || mimeType
                    }
                },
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

// ENDPOINT 2: Publish Video + Cover + AI Caption to Instagram via Web Upload API
app.post('/api/publish-instagram', async (req, res) => {
    const { tempFilePath, caption, coverBase64 } = req.body;

    try {
        if (!tempFilePath || !fs.existsSync(tempFilePath)) {
            return res.status(400).json({ error: 'Video file expired or missing. Please re-upload.' });
        }

        const session = loadWebSession();
        if (!session || !session.cookies || !session.cookies.sessionid) {
            return res.status(401).json({ error: 'Session expired. Please log in again with your IG ID & Password.' });
        }

        const { cookies } = session;
        const csrfToken = cookies.csrftoken || '';
        const cookieStr = cookieHeaderFromJar(cookies);
        const uploadId = Date.now().toString();

        const videoBuffer = fs.readFileSync(tempFilePath);
        const base64Data = (coverBase64 || '').replace(/^data:image\/\w+;base64,/, '');
        const coverBuffer = Buffer.from(base64Data, 'base64');

        // Step 1: Upload Video Binary to rupload_igvideo
        const videoUploadName = `${uploadId}_0_${Math.floor(Math.random() * 1e9)}`;
        const videoParams = JSON.stringify({
            media_type: 2,
            upload_id: uploadId,
            upload_media_height: 1280,
            upload_media_width: 720,
            upload_media_duration_ms: 15000,
            is_clips_video: '1'
        });

        const vidRes = await fetch(`https://i.instagram.com/rupload_igvideo/${videoUploadName}`, {
            method: 'POST',
            headers: {
                'User-Agent': WEB_USER_AGENT,
                'X-IG-App-ID': IG_WEB_APP_ID,
                'X-CSRFToken': csrfToken,
                'Cookie': cookieStr,
                'X-Instagram-Rupload-Params': videoParams,
                'X-Entity-Name': videoUploadName,
                'X-Entity-Length': videoBuffer.length.toString(),
                'Offset': '0',
                'Content-Type': 'application/octet-stream',
                'Origin': 'https://www.instagram.com',
                'Referer': 'https://www.instagram.com/'
            },
            body: videoBuffer
        });

        if (!vidRes.ok) {
            const errTxt = await vidRes.text();
            throw new Error(`Video upload failed (${vidRes.status}): ${errTxt.slice(0, 120)}`);
        }

        // Step 2: Upload Cover Thumbnail Binary to rupload_igphoto
        const photoUploadName = `${uploadId}_0_${Math.floor(Math.random() * 1e9)}`;
        const photoParams = JSON.stringify({
            media_type: 2,
            upload_id: uploadId,
            image_compression: JSON.stringify({ lib_name: 'moz', lib_version: '3.1.m', quality: '80' })
        });

        await fetch(`https://i.instagram.com/rupload_igphoto/${photoUploadName}`, {
            method: 'POST',
            headers: {
                'User-Agent': WEB_USER_AGENT,
                'X-IG-App-ID': IG_WEB_APP_ID,
                'X-CSRFToken': csrfToken,
                'Cookie': cookieStr,
                'X-Instagram-Rupload-Params': photoParams,
                'X-Entity-Name': photoUploadName,
                'X-Entity-Length': coverBuffer.length.toString(),
                'Offset': '0',
                'Content-Type': 'application/octet-stream',
                'Origin': 'https://www.instagram.com',
                'Referer': 'https://www.instagram.com/'
            },
            body: coverBuffer
        });

        // Wait briefly for Instagram servers to process the uploaded video stream
        await new Promise((resolve) => setTimeout(resolve, 4000));

        // Step 3: Publish Reel with AI Caption
        const configBody = new URLSearchParams({
            upload_id: uploadId,
            caption: caption || '',
            usertags: '',
            custom_accessibility_caption: '',
            retry_timeout: '12',
            clips_uses_original_audio: '1',
            share_to_feed: '1'
        });

        let pubRes = await fetch('https://www.instagram.com/api/v1/media/configure_to_clips/', {
            method: 'POST',
            headers: {
                'User-Agent': WEB_USER_AGENT,
                'X-IG-App-ID': IG_WEB_APP_ID,
                'X-CSRFToken': csrfToken,
                'X-Requested-With': 'XMLHttpRequest',
                'Cookie': cookieStr,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Origin': 'https://www.instagram.com',
                'Referer': 'https://www.instagram.com/'
            },
            body: configBody.toString()
        });

        let pubData = await pubRes.json();

        // Fallback to standard feed video configure if clips endpoint asks for transcode retry
        if (!pubRes.ok || pubData.status !== 'ok') {
            await new Promise((resolve) => setTimeout(resolve, 3000));
            pubRes = await fetch('https://www.instagram.com/api/v1/media/configure/?video=1', {
                method: 'POST',
                headers: {
                    'User-Agent': WEB_USER_AGENT,
                    'X-IG-App-ID': IG_WEB_APP_ID,
                    'X-CSRFToken': csrfToken,
                    'X-Requested-With': 'XMLHttpRequest',
                    'Cookie': cookieStr,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Origin': 'https://www.instagram.com',
                    'Referer': 'https://www.instagram.com/'
                },
                body: configBody.toString()
            });
            pubData = await pubRes.json();
        }

        if (!pubRes.ok || pubData.status !== 'ok') {
            throw new Error(pubData.message || 'Instagram rejected video publish. Ensure account is Creator/Business.');
        }

        fs.unlinkSync(tempFilePath);
        await new Promise((resolve) => setTimeout(resolve, 2000));

        res.json({
            success: true,
            mediaId: pubData.media?.id || uploadId,
            message: 'Video posted directly to your Instagram!'
        });

    } catch (error) {
        console.error('Instagram Web Publish Error:', error);
        res.status(500).json({
            error: error.message || 'Failed to post video to Instagram.'
        });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 InstaFlow AI Backend running on http://localhost:${PORT}`);
});
