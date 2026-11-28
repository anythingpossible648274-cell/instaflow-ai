// server.js - Real Chrome Browser (Playwright) Instagram Login & Reel Auto-Poster
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Serve the frontend HTML file directly
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'insta_auto_poster.html'));
});

// Ensure uploads directory exists
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.mp4';
        cb(null, `reel_${Date.now()}_${Math.floor(Math.random() * 10000)}${ext}`);
    }
});

const upload = multer({ storage, limits: { fileSize: 100 * 1024 * 1024 } });

const SESSION_STATE_PATH = path.join(__dirname, 'ig_chrome_state.json');

let activeBrowser = null;
let pendingContext = null;
let pendingPage = null;
let pendingUsername = '';

async function launchRealChrome(useSavedState = false) {
    if (activeBrowser) {
        try { await activeBrowser.close(); } catch {}
        activeBrowser = null;
    }

    const browser = await chromium.launch({
        headless: true,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-blink-features=AutomationControlled'
        ]
    });

    const contextOptions = {
        viewport: { width: 1280, height: 800 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        locale: 'en-IN',
        timezoneId: 'Asia/Kolkata'
    };

    if (useSavedState && fs.existsSync(SESSION_STATE_PATH)) {
        contextOptions.storageState = SESSION_STATE_PATH;
    }

    const context = await browser.newContext(contextOptions);
    await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    activeBrowser = browser;
    return { browser, context };
}

async function isLoggedIn(context) {
    const cookies = await context.cookies('https://www.instagram.com');
    return cookies.some((c) => c.name === 'sessionid' && c.value);
}

// ENDPOINT 1: Real Chrome Instagram Login
app.post('/api/ig-login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ error: 'Instagram username and password are required.' });
    }

    const cleanUser = username.replace('@', '').trim();

    try {
        const { context } = await launchRealChrome(false);
        const page = await context.newPage();

        await page.goto('https://www.instagram.com/', {
            waitUntil: 'domcontentloaded',
            timeout: 45000
        });
        await page.waitForTimeout(3500);

        // Dismiss cookie banner if present
        const allowCookiesBtn = page.locator('button:has-text("Allow all cookies"), button:has-text("Accept")').first();
        if (await allowCookiesBtn.isVisible().catch(() => false)) {
            await allowCookiesBtn.click().catch(() => {});
            await page.waitForTimeout(1000);
        }

        // Find username & password inputs
        let userInput = page.locator('input[name="username"], input[name="email"], input[aria-label*="username" i], input[aria-label*="Phone number" i], form input:not([type="password"]):not([type="hidden"])').first();

        if (!(await userInput.isVisible().catch(() => false))) {
            const splashLoginBtn = page.locator('button:has-text("Log in"), a:has-text("Log in"), div[role="button"]:has-text("Log in")').first();
            if (await splashLoginBtn.isVisible().catch(() => false)) {
                await splashLoginBtn.click().catch(() => {});
                await page.waitForTimeout(2500);
            }
        }

        const passInput = page.locator('input[name="password"], input[name="pass"], input[type="password"]').first();

        const hasUserBox = await userInput.isVisible().catch(() => false);
        if (!hasUserBox) {
            const pageTitle = await page.title().catch(() => 'Unknown');
            const snippet = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 140);
            throw new Error(`Instagram did not show login box (Title: "${pageTitle}", URL: ${page.url()}, Text: "${snippet}")`);
        }

        await userInput.click();
        await userInput.pressSequentially(cleanUser, { delay: 40 });
        await page.waitForTimeout(400);

        await passInput.waitFor({ state: 'visible', timeout: 10000 });
        await passInput.click();
        await passInput.pressSequentially(password, { delay: 40 });
        await page.waitForTimeout(500);

        const submitBtn = page.locator('button[type="submit"], button:has-text("Log in"), div[role="button"]:has-text("Log in")').first();
        if (await submitBtn.isVisible().catch(() => false)) {
            await submitBtn.click();
        } else {
            await passInput.press('Enter');
        }

        // Wait up to 20 seconds for login success, checkpoint, or 2FA
        for (let i = 0; i < 20; i++) {
            await page.waitForTimeout(1000);

            // Handle "Save your login info?" screen if it appears
            const saveInfoBtn = page.locator('button:has-text("Save info"), button:has-text("Not now")').first();
            if (await saveInfoBtn.isVisible().catch(() => false)) {
                await saveInfoBtn.click().catch(() => {});
                await page.waitForTimeout(1500);
            }

            if (await isLoggedIn(context)) {
                await context.storageState({ path: SESSION_STATE_PATH });
                await activeBrowser.close();
                activeBrowser = null;
                return res.json({
                    success: true,
                    username: cleanUser,
                    message: `Logged in as @${cleanUser} via Real Chrome!`
                });
            }

            const currentUrl = page.url();
            if (currentUrl.includes('/challenge/') || currentUrl.includes('/two_factor') || currentUrl.includes('/accounts/onetap')) {
                break;
            }
        }

        const currentUrl = page.url();
        const alertText = (await page.locator('[role="alert"], #slfErrorAlert, p[data-testid="login-error-message"]').first().innerText().catch(() => '')).trim();
        const bodyText = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');

        if (alertText.toLowerCase().includes('password was incorrect') || bodyText.toLowerCase().includes('password was incorrect')) {
            await activeBrowser.close();
            activeBrowser = null;
            return res.status(401).json({ error: 'Incorrect Instagram password. Please check and try again.' });
        }

        if (
            currentUrl.includes('/challenge/') ||
            currentUrl.includes('/two_factor') ||
            bodyText.toLowerCase().includes('security code') ||
            bodyText.toLowerCase().includes('confirm') ||
            bodyText.toLowerCase().includes('this was me') ||
            bodyText.toLowerCase().includes('suspicious') ||
            bodyText.toLowerCase().includes('check your notifications')
        ) {
            const sendCodeBtn = page.locator('button:has-text("Send Security Code"), button:has-text("Send Code"), button:has-text("Continue"), button:has-text("This Was Me")').first();
            if (await sendCodeBtn.isVisible().catch(() => false)) {
                await sendCodeBtn.click().catch(() => {});
                await page.waitForTimeout(2000);
            }

            pendingContext = context;
            pendingPage = page;
            pendingUsername = cleanUser;

            return res.status(403).json({
                checkpoint: true,
                error: 'Instagram triggered verification! Approve "This Was Me" on your Instagram app or enter the 6-digit Email/SMS code below.'
            });
        }

        await activeBrowser.close();
        activeBrowser = null;
        const reason = alertText || bodyText.slice(0, 160);
        return res.status(401).json({
            error: `Instagram message: "${reason}" (URL: ${currentUrl})`
        });

    } catch (error) {
        console.error('Chrome Login Error:', error);
        if (activeBrowser) {
            try { await activeBrowser.close(); } catch {}
            activeBrowser = null;
        }
        res.status(500).json({ error: error.message || 'Real Chrome login failed.' });
    }
});

// ENDPOINT 2: Verify 6-Digit Code OR "This Was Me" Approval inside Real Chrome
app.post('/api/verify-checkpoint', async (req, res) => {
    const { code } = req.body;
    if (!pendingPage || !pendingContext) {
        return res.status(400).json({ error: 'Verification session expired. Please tap Login again.' });
    }

    try {
        await pendingPage.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await pendingPage.waitForTimeout(2000);

        if (await isLoggedIn(pendingContext)) {
            await pendingContext.storageState({ path: SESSION_STATE_PATH });
            await activeBrowser.close();
            activeBrowser = null;
            pendingPage = null;
            pendingContext = null;
            return res.json({
                success: true,
                username: pendingUsername,
                message: `Verified & Logged in as @${pendingUsername}!`
            });
        }

        if (!code) {
            return res.status(400).json({ error: 'Please enter the 6-digit code sent to your Email/SMS (or tap "This Was Me" on your phone first).' });
        }

        const cleanCode = String(code).trim();
        const codeInput = pendingPage.locator('input[name="security_code"], input[name="verificationCode"], input[type="tel"], input[type="text"]').first();
        await codeInput.waitFor({ state: 'visible', timeout: 10000 });
        await codeInput.fill(cleanCode);
        await pendingPage.waitForTimeout(500);

        const submitBtn = pendingPage.locator('button:has-text("Submit"), button:has-text("Confirm"), button[type="submit"]').first();
        await submitBtn.click();

        for (let i = 0; i < 12; i++) {
            await pendingPage.waitForTimeout(1000);
            if (await isLoggedIn(pendingContext)) {
                await pendingContext.storageState({ path: SESSION_STATE_PATH });
                await activeBrowser.close();
                activeBrowser = null;
                pendingPage = null;
                pendingContext = null;
                return res.json({
                    success: true,
                    username: pendingUsername,
                    message: `Verified & Logged in as @${pendingUsername}!`
                });
            }
        }

        throw new Error('Code was not accepted or expired. Please check the 6-digit code and try again.');
    } catch (error) {
        res.status(401).json({ error: error.message || 'Verification failed.' });
    }
});

// ENDPOINT 3: Publish Video Reel via Real Desktop Chrome Session
app.post('/api/publish-instagram', upload.single('video'), async (req, res) => {
    const tempFilePath = req.file ? req.file.path : null;
    const { caption } = req.body;

    try {
        if (!tempFilePath || !fs.existsSync(tempFilePath)) {
            return res.status(400).json({ error: 'Video file missing. Please tap Retry.' });
        }
        if (!fs.existsSync(SESSION_STATE_PATH)) {
            return res.status(401).json({ error: 'Not logged in. Please log in to Instagram first.' });
        }

        const { context } = await launchRealChrome(true);
        const page = await context.newPage();

        await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForTimeout(3000);

        if (!(await isLoggedIn(context))) {
            await activeBrowser.close();
            activeBrowser = null;
            return res.status(401).json({ error: 'Instagram session expired. Please log in again.' });
        }

        // Dismiss "Turn on Notifications" popup if shown
        const notNowBtn = page.locator('button:has-text("Not Now")').first();
        if (await notNowBtn.isVisible().catch(() => false)) {
            await notNowBtn.click().catch(() => {});
            await page.waitForTimeout(1000);
        }

        // Click "+ Create" on the left sidebar
        const createBtn = page.locator('svg[aria-label="New post"], span:has-text("Create"), a:has-text("Create")').first();
        await createBtn.waitFor({ state: 'visible', timeout: 15000 });
        await createBtn.click();
        await page.waitForTimeout(1500);

        // Select "Reel" from the Create submenu (fallback to "Post" if Reel isn't listed separately)
        const reelSubBtn = page.locator('span:has-text("Reel"), div[role="menuitem"]:has-text("Reel"), a:has-text("Reel")').first();
        if (await reelSubBtn.isVisible().catch(() => false)) {
            await reelSubBtn.click();
            await page.waitForTimeout(1500);
        } else {
            const postSubBtn = page.locator('span:has-text("Post")').first();
            if (await postSubBtn.isVisible().catch(() => false)) {
                await postSubBtn.click().catch(() => {});
                await page.waitForTimeout(1500);
            }
        }

        // Upload video via file input
        const fileInput = page.locator('input[type="file"]').first();
        await fileInput.setInputFiles(tempFilePath, { timeout: 15000 });
        await page.waitForTimeout(3500);

        // Dismiss "Video posts are now shared as reels" popup if present
        const okBtn = page.locator('button:has-text("OK")').first();
        if (await okBtn.isVisible().catch(() => false)) {
            await okBtn.click().catch(() => {});
            await page.waitForTimeout(1000);
        }

        // Step 1: Click Next (Crop)
        const nextBtn1 = page.locator('div[role="button"]:has-text("Next"), button:has-text("Next")').first();
        await nextBtn1.waitFor({ state: 'visible', timeout: 20000 });
        await nextBtn1.click();
        await page.waitForTimeout(2500);

        // Step 2: Click Next (Trim/Cover)
        const nextBtn2 = page.locator('div[role="button"]:has-text("Next"), button:has-text("Next")').first();
        if (await nextBtn2.isVisible().catch(() => false)) {
            await nextBtn2.click();
            await page.waitForTimeout(2500);
        }

        // Step 3: Enter Caption
        const captionBox = page.locator('div[aria-label*="Write a caption"][role="textbox"], textarea[aria-label*="Write a caption"]').first();
        await captionBox.waitFor({ state: 'visible', timeout: 15000 });
        await captionBox.click();
        await captionBox.fill(caption || '');
        await page.waitForTimeout(1000);

        // Step 4: Click Share
        const shareBtn = page.locator('div[role="button"]:has-text("Share"), button:has-text("Share")').first();
        await shareBtn.waitFor({ state: 'visible', timeout: 15000 });
        await shareBtn.click();

        // Wait for "Your reel has been shared"
        await page.waitForSelector('text=/shared/i', { timeout: 60000 });
        await page.waitForTimeout(2000);

        await context.storageState({ path: SESSION_STATE_PATH });
        await activeBrowser.close();
        activeBrowser = null;

        if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);

        res.json({
            success: true,
            message: 'Reel published live via Real Chrome!'
        });

    } catch (error) {
        console.error('Chrome Publish Error:', error);
        if (activeBrowser) {
            try { await activeBrowser.close(); } catch {}
            activeBrowser = null;
        }
        if (tempFilePath && fs.existsSync(tempFilePath)) {
            try { fs.unlinkSync(tempFilePath); } catch {}
        }
        res.status(500).json({
            error: error.message || 'Failed to publish Reel via Chrome.'
        });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 InstaFlow Real Chrome Backend running on http://localhost:${PORT}`);
});
