const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const WebSocket = require('ws');
const express = require('express');
const cors = require('cors');

// ==================== CẤU HÌNH CHUNG ====================
const PORT = process.env.PORT || 3002;
const HISTORY_FILE = process.env.HISTORY_FILE || './history_data.json';
const SEED_FILE = './history.json';
const MAX_HISTORY = 1000;

const DISTRIBUTOR_URL =
    'https://cfg.azhkthg1.com/distributor?command=regdis&bundle=com.gamebai.sunclub&appName=sunprod';
const ACS_BASE_URL = 'https://cfg.azhkthg1.com/acs';
const DEFAULT_ID_API_URL = process.env.SUNWIN_ID_API_URL || 'https://api.azhkthg1.net/id';
const DEFAULT_WS_URL = process.env.SUNWIN_WEBSOCKET_URL || 'wss://websocket.azhkthg1.net/websocket';
const SESSION_URL = DEFAULT_WS_URL;
const DEFAULT_ORIGIN = process.env.SUNWIN_ORIGIN || 'https://web.sunwin.bike';
const DEFAULT_BRAND = process.env.SUNWIN_BRAND || 'sun.win';
const DEFAULT_PLATFORM_ID = Number(process.env.SUNWIN_PLATFORM_ID || 4);
const DEFAULT_HASH_SECRET =
    process.env.SUNWIN_HASH_SECRET ||
    Buffer.from('a1VISDJ6YTRFdVJqV0dQaw==', 'base64').toString('utf8');

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const SESSION_FILE = path.join(__dirname, 'sunwin-session.json');
const ACCOUNT_FILE = path.join(__dirname, 'sunwin-account.json');
const CONFIG_CACHE_TTL_MS = 10 * 60 * 1000;

const RECONNECT_DELAY = 2500;
const PING_INTERVAL = 15000;
// Làm mới chủ động trước khi hết hạn 3 phút (token sống 1 tiếng)
const REFRESH_BEFORE_EXPIRY_MS = Number(process.env.SUNWIN_REFRESH_BEFORE_MS || 3 * 60 * 1000);
const MIN_REFRESH_DELAY_MS = 30 * 1000;

let cachedApiConfig = null;
let cachedApiConfigAt = 0;
let activeAuthPromise = null;

// ==================== XÁC THỰC HTTP (loginWebHash & loginToken) ====================
function readJson(filePath, silent = false) {
    try {
        if (!fs.existsSync(filePath)) return null;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
        if (!silent) console.error(`[❌] Lỗi đọc ${filePath}: ${e.message}`);
        return null;
    }
}

function md5(str) {
    return crypto.createHash('md5').update(String(str), 'utf8').digest('hex');
}

function generateDeviceId(len = 20) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) {
        out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
}

function computeLoginWebHash({
    username,
    password,
    platformId = DEFAULT_PLATFORM_ID,
    deviceId,
    timestamp,
    secret = DEFAULT_HASH_SECRET
}) {
    const usernameLower = String(username || '').trim().toLowerCase();
    const raw =
        usernameLower +
        String(password || '') +
        String(platformId) +
        String(deviceId || '') +
        String(timestamp || '') +
        String(secret || '');
    return md5(raw);
}

function computeLoginTokenHash({
    refreshToken,
    deviceId,
    platformId = DEFAULT_PLATFORM_ID,
    timestamp,
    secret = DEFAULT_HASH_SECRET
}) {
    const raw =
        String(refreshToken || '') +
        String(deviceId || '') +
        String(platformId) +
        String(timestamp || '') +
        String(secret || '');
    return md5(raw);
}

function decodeJwtTimestampMs(jwt) {
    try {
        if (typeof jwt !== 'string' || jwt.split('.').length !== 3) return null;
        const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
        if (typeof payload.exp === 'number') return payload.exp * 1000;
        if (typeof payload.timestamp === 'number') return payload.timestamp + 3600 * 1000;
    } catch (_) { }
    return null;
}

function getSessionExpireAt(session) {
    if (!session || typeof session !== 'object') return 0;
    const direct = Number(session.expireIn || session.info?.expireIn || 0);
    if (Number.isFinite(direct) && direct > 0) return direct;
    const jwtExp = decodeJwtTimestampMs(session.token || session.info?.wsToken || session.rawInfo?.wsToken);
    return jwtExp || 0;
}

function isSessionExpired(session, bufferMs = 120000) {
    const expireAt = getSessionExpireAt(session);
    if (!expireAt) return false;
    return Date.now() >= expireAt - bufferMs;
}

function loadSavedSession() {
    return readJson(SESSION_FILE, true);
}

function saveSession(session) {
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2), { mode: 0o600 });
}

function loadCredentials() {
    const acc = readJson(ACCOUNT_FILE, true) || {};
    const username = String(process.env.SUNWIN_USERNAME || acc.username || '').trim();
    const password = String(process.env.SUNWIN_PASSWORD || acc.password || '');
    if (username && password) return { username, password };
    return null;
}

function promptQuestion(rl, query) {
    return new Promise((resolve) => rl.question(query, resolve));
}

async function promptCredentialsIfInteractive() {
    if (!process.stdin.isTTY) return null;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        const username = String('hackerlor2123').trim();
        const password = String('hackerlor21232').trim();
        if (username && password) return { username, password };
        return null;
    } finally {
        rl.close();
    }
}

async function fetchJson(url, options = {}, timeoutMs = 8000) {
    const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch (_) { }
    return { ok: res.ok, status: res.status, text, json };
}

async function resolveApiConfig(forceRefresh = false) {
    if (!forceRefresh && cachedApiConfig && Date.now() - cachedApiConfigAt < CONFIG_CACHE_TTL_MS) {
        return cachedApiConfig;
    }

    let idApiUrl = DEFAULT_ID_API_URL;
    let wsUrl = DEFAULT_WS_URL;
    const origin = DEFAULT_ORIGIN;

    try {
        const distRes = await fetchJson(
            DISTRIBUTOR_URL,
            { headers: { Authorization: '', Origin: origin, 'User-Agent': USER_AGENT } },
            8000
        );
        const distId = distRes.json?.data?.distId;
        const appId = distRes.json?.data?.applicationId;
        if (distRes.ok && distId && appId) {
            const acsUrl =
                `${ACS_BASE_URL}?command=get-bid` +
                `&distId=${encodeURIComponent(distId)}` +
                `&versionId=20` +
                `&platformId=${encodeURIComponent(DEFAULT_PLATFORM_ID)}` +
                `&appId=${encodeURIComponent(appId)}`;
            const acsRes = await fetchJson(
                acsUrl,
                { headers: { Authorization: '', Origin: origin, 'User-Agent': USER_AGENT } },
                8000
            );
            const cfg = acsRes.json?.data?.config;
            if (acsRes.ok && cfg) {
                if (!process.env.SUNWIN_ID_API_URL && typeof cfg.services?.id === 'string' && cfg.services.id.startsWith('http')) {
                    idApiUrl = cfg.services.id;
                }
                if (
                    !process.env.SUNWIN_WEBSOCKET_URL &&
                    typeof cfg.miniGameServer?.websocketEndpoint === 'string' &&
                    cfg.miniGameServer.websocketEndpoint.startsWith('ws')
                ) {
                    wsUrl = cfg.miniGameServer.websocketEndpoint;
                }
            }
        }
    } catch (err) {
        console.warn(`[Sunwin] Không resolve được config động (${err.message}), dùng mặc định: ${idApiUrl}`);
    }

    cachedApiConfig = { idApiUrl, wsUrl, origin };
    cachedApiConfigAt = Date.now();
    return cachedApiConfig;
}

async function getServerTime(idApiUrl = DEFAULT_ID_API_URL) {
    try {
        const url = `${idApiUrl}?command=getTime`;
        const res = await fetchJson(url, { headers: { 'User-Agent': USER_AGENT } }, 8000);
        if (res.ok && res.json && res.json.status === 0 && res.json.data?.message) {
            return String(res.json.data.message);
        }
    } catch (err) {
        console.warn(`[Sunwin] getTime lỗi (${err.message}), fallback Date.now().`);
    }
    return String(Date.now());
}

function buildSessionFromAuthResponse(authData, meta = {}) {
    if (!authData || typeof authData !== 'object') {
        throw new Error('Phản hồi xác thực Sunwin không hợp lệ (thiếu data).');
    }
    const { wsToken, signature, accessToken, refreshToken, expireIn, info } = authData;
    if (typeof wsToken !== 'string' || wsToken.split('.').length !== 3) {
        throw new Error('Phản hồi xác thực Sunwin thiếu wsToken JWT hợp lệ.');
    }
    if (typeof signature !== 'string' || !signature) {
        throw new Error('Phản hồi xác thực Sunwin thiếu signature.');
    }
    if (!info || typeof info !== 'object') {
        throw new Error('Phản hồi xác thực Sunwin thiếu info.');
    }

    const resolvedExpireIn = Number(expireIn) || decodeJwtTimestampMs(wsToken) || Date.now() + 3600 * 1000;
    const resolvedRefreshToken = refreshToken || info.refreshToken || meta.refreshToken || '';
    const resolvedDeviceId = meta.deviceId || '';
    const resolvedPlatformId = Number(meta.platformId || DEFAULT_PLATFORM_ID);

    return {
        token: wsToken,
        signature,
        expireIn: resolvedExpireIn,
        accessToken: accessToken || '',
        refreshToken: resolvedRefreshToken,
        deviceId: resolvedDeviceId,
        platformId: resolvedPlatformId,
        brand: meta.brand || DEFAULT_BRAND,
        origin: meta.origin || DEFAULT_ORIGIN,
        idApiUrl: meta.idApiUrl || DEFAULT_ID_API_URL,
        wsUrl: meta.wsUrl || DEFAULT_WS_URL,
        authMethod: meta.authMethod || 'unknown',
        // Giữ nguyên nguyên vẹn object info server trả về vì signature ký trên payload này
        rawInfo: info,
        info: {
            ...info,
            signature,
            expireIn: resolvedExpireIn,
            accessToken: accessToken || '',
            refreshToken: resolvedRefreshToken,
            info
        },
        capturedAt: new Date().toISOString()
    };
}

function makeAuthError(message, { apiStatus = null, isAuthRejected = false } = {}) {
    const err = new Error(message);
    err.apiStatus = apiStatus;
    err.isAuthRejected = isAuthRejected;
    return err;
}

async function loginWebHash({
    username,
    password,
    deviceId,
    platformId = DEFAULT_PLATFORM_ID,
    brand = DEFAULT_BRAND,
    idApiUrl,
    wsUrl,
    origin,
    secret = DEFAULT_HASH_SECRET
}) {
    const usernameLower = String(username || '').trim().toLowerCase();
    if (!usernameLower || !password) {
        throw new Error('Thiếu username hoặc password cho loginWebHash.');
    }

    const cfg = !idApiUrl || !wsUrl || !origin ? await resolveApiConfig() : null;
    const targetIdUrl = idApiUrl || cfg.idApiUrl;
    const targetWsUrl = wsUrl || cfg.wsUrl;
    const targetOrigin = origin || cfg.origin;
    const targetDeviceId = deviceId || generateDeviceId(20);
    const timestamp = await getServerTime(targetIdUrl);
    const hash = computeLoginWebHash({
        username: usernameLower,
        password,
        platformId,
        deviceId: targetDeviceId,
        timestamp,
        secret
    });

    const body = {
        command: 'loginWebHash',
        username: usernameLower,
        password: String(password),
        platformId: Number(platformId),
        advId: '',
        deviceId: targetDeviceId,
        hash,
        brand,
        sessionId: '',
        timestamp
    };

    const res = await fetchJson(
        targetIdUrl,
        {
            method: 'POST',
            headers: {
                Authorization: '',
                'Content-Type': 'application/json; charset=utf-8',
                Origin: targetOrigin,
                'User-Agent': USER_AGENT
            },
            body: JSON.stringify(body)
        },
        12000
    );

    if (!res.ok || !res.json) {
        throw makeAuthError(`loginWebHash HTTP ${res.status}: ${res.text?.slice(0, 200) || 'empty response'}`);
    }

    if (res.json.status !== 0) {
        const msg = res.json.data?.message || res.json.message || `status=${res.json.status}`;
        throw makeAuthError(`loginWebHash bị từ chối (status=${res.json.status}): ${msg}`, {
            apiStatus: res.json.status,
            isAuthRejected: true
        });
    }

    return buildSessionFromAuthResponse(res.json.data, {
        deviceId: targetDeviceId,
        platformId,
        brand,
        origin: targetOrigin,
        idApiUrl: targetIdUrl,
        wsUrl: targetWsUrl,
        authMethod: 'loginWebHash'
    });
}

async function refreshSessionToken({
    refreshToken,
    deviceId,
    platformId = DEFAULT_PLATFORM_ID,
    accessToken = '',
    brand = DEFAULT_BRAND,
    idApiUrl,
    wsUrl,
    origin,
    secret = DEFAULT_HASH_SECRET
}) {
    if (!refreshToken) {
        throw new Error('Thiếu refreshToken để gọi loginToken.');
    }
    if (!deviceId) {
        throw new Error('Thiếu deviceId gắn với refreshToken để gọi loginToken.');
    }

    const cfg = !idApiUrl || !wsUrl || !origin ? await resolveApiConfig() : null;
    const targetIdUrl = idApiUrl || cfg.idApiUrl;
    const targetWsUrl = wsUrl || cfg.wsUrl;
    const targetOrigin = origin || cfg.origin;
    const timestamp = await getServerTime(targetIdUrl);
    const hash = computeLoginTokenHash({
        refreshToken,
        deviceId,
        platformId,
        timestamp,
        secret
    });

    const body = {
        command: 'loginToken',
        refreshToken,
        platformId: Number(platformId),
        deviceId,
        hash,
        timestamp
    };

    const res = await fetchJson(
        targetIdUrl,
        {
            method: 'POST',
            headers: {
                Authorization: accessToken || '',
                'Content-Type': 'application/json; charset=utf-8',
                Origin: targetOrigin,
                'User-Agent': USER_AGENT
            },
            body: JSON.stringify(body)
        },
        12000
    );

    if (!res.ok || !res.json) {
        throw makeAuthError(`loginToken HTTP ${res.status}: ${res.text?.slice(0, 200) || 'empty response'}`);
    }

    if (res.json.status !== 0) {
        const msg = res.json.data?.message || res.json.message || `status=${res.json.status}`;
        throw makeAuthError(`loginToken bị từ chối (status=${res.json.status}): ${msg}`, {
            apiStatus: res.json.status,
            isAuthRejected: true
        });
    }

    return buildSessionFromAuthResponse(res.json.data, {
        deviceId,
        platformId,
        brand,
        origin: targetOrigin,
        idApiUrl: targetIdUrl,
        wsUrl: targetWsUrl,
        refreshToken,
        authMethod: 'loginToken'
    });
}

async function loginAndCaptureSession(options = {}) {
    if (activeAuthPromise) return activeAuthPromise;

    activeAuthPromise = (async () => {
        const previousSession = loadSavedSession();
        const config = await resolveApiConfig();

        const forceLogin = Boolean(options.forceLogin || options.forceCredentials);
        const savedRefreshToken =
            previousSession?.refreshToken ||
            previousSession?.rawInfo?.refreshToken ||
            previousSession?.info?.refreshToken ||
            '';
        const savedDeviceId =
            previousSession?.deviceId ||
            previousSession?.browserStorage?.deviceID ||
            '';
        const savedPlatformId = Number(previousSession?.platformId || DEFAULT_PLATFORM_ID);
        const savedAccessToken = previousSession?.accessToken || previousSession?.info?.accessToken || '';

        if (!forceLogin && savedRefreshToken && savedDeviceId) {
            try {
                console.log('[Sunwin] Đang làm mới token bằng HTTP loginToken...');
                const refreshed = await refreshSessionToken({
                    refreshToken: savedRefreshToken,
                    deviceId: savedDeviceId,
                    platformId: savedPlatformId,
                    accessToken: savedAccessToken,
                    brand: previousSession?.brand || DEFAULT_BRAND,
                    idApiUrl: config.idApiUrl,
                    wsUrl: config.wsUrl,
                    origin: config.origin
                });
                saveSession(refreshed);
                const expStr = refreshed.expireIn ? new Date(refreshed.expireIn).toLocaleString('vi-VN') : 'không rõ';
                console.log(`[Sunwin] Refresh token thành công (hết hạn lúc: ${expStr}).`);
                return refreshed;
            } catch (err) {
                console.warn(`[Sunwin] loginToken thất bại (${err.message}).`);
                if (options.refreshOnly) throw err;
            }
        } else if (options.refreshOnly) {
            throw new Error('Không thể refreshOnly vì session chưa có đủ refreshToken và deviceId.');
        }

        let creds = null;
        if (options.username && options.password) {
            creds = { username: String(options.username).trim(), password: String(options.password) };
        } else {
            creds = loadCredentials();
        }
        if (!creds && options.allowPrompt !== false) {
            creds = await promptCredentialsIfInteractive();
        }
        if (!creds) {
            throw new Error(
                'Thiếu tài khoản để đăng nhập loginWebHash. Hãy đặt biến môi trường SUNWIN_USERNAME & SUNWIN_PASSWORD hoặc tạo file sunwin-account.json ({ "username": "...", "password": "..." }).'
            );
        }

        const deviceId = options.deviceId || savedDeviceId || generateDeviceId(20);
        console.log(`[Sunwin] Đang đăng nhập loginWebHash cho ${creds.username.toLowerCase()}...`);
        const session = await loginWebHash({
            username: creds.username,
            password: creds.password,
            deviceId,
            platformId: DEFAULT_PLATFORM_ID,
            brand: DEFAULT_BRAND,
            idApiUrl: config.idApiUrl,
            wsUrl: config.wsUrl,
            origin: config.origin
        });

        saveSession(session);
        const expStr = session.expireIn ? new Date(session.expireIn).toLocaleString('vi-VN') : 'không rõ';
        console.log(`[Sunwin] Đã lưu session mới tại ${SESSION_FILE} (hết hạn lúc: ${expStr}).`);
        return session;
    })();

    try {
        return await activeAuthPromise;
    } finally {
        activeAuthPromise = null;
    }
}

const ensureSession = loginAndCaptureSession;

function parseCliArgs(argv) {
    const opts = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--login') opts.forceLogin = true;
        else if (arg === '--refresh') opts.refreshOnly = true;
        else if (arg === '--auth-only') opts.authOnly = true;
        else if (arg === '--user' && argv[i + 1]) opts.username = argv[++i];
        else if (arg === '--pass' && argv[i + 1]) opts.password = argv[++i];
    }
    return opts;
}

// ==================== LƯU TRỮ LỊCH SỬ ====================
let resultHistory = [];

function loadHistory() {
    let data = null;
    if (fs.existsSync(HISTORY_FILE)) data = readJson(HISTORY_FILE);
    else if (fs.existsSync(SEED_FILE)) {
        data = readJson(SEED_FILE);
        if (data) console.log(`[📂] Nạp lần đầu từ ${SEED_FILE}`);
    }
    if (Array.isArray(data)) resultHistory = data;
    console.log(`[📂] Đã tải ${resultHistory.length} phiên`);
}

function persist() {
    try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(resultHistory, null, 2)); }
    catch (e) { console.error('[❌] Lỗi ghi lịch sử:', e.message); }
}

function makeEntry(sid, d1, d2, d3) {
    const tong = d1 + d2 + d3;
    return {
        phien: sid,
        Xuc_xac_1: d1,
        Xuc_xac_2: d2,
        Xuc_xac_3: d3,
        Tong: tong,
        Ket_qua: tong > 10 ? 'Tài' : 'Xỉu',
        thoi_gian: new Date().toISOString()
    };
}

function upsertEntry(entry) {
    const idx = resultHistory.findIndex(h => String(h.phien) === String(entry.phien));
    if (idx === -1) {
        resultHistory.push(entry);
        resultHistory.sort((a, b) => Number(a.phien) - Number(b.phien));
        if (resultHistory.length > MAX_HISTORY) resultHistory = resultHistory.slice(-MAX_HISTORY);
        return 'moi';
    }
    const old = resultHistory[idx];
    const changed = old.Xuc_xac_1 !== entry.Xuc_xac_1 || old.Xuc_xac_2 !== entry.Xuc_xac_2 ||
        old.Xuc_xac_3 !== entry.Xuc_xac_3 || old.Ket_qua !== entry.Ket_qua;
    if (!changed) return null;
    resultHistory[idx] = { ...old, ...entry, thoi_gian: old.thoi_gian || entry.thoi_gian };
    return 'capnhat';
}

// ==================== TRẠNG THÁI WEBSOCKET ====================
let currentSessionId = null;
let activeSession = null;
let initialMessages = null;
let ws = null;
let wsAuthenticated = false;
let consecutiveUnauthedCloses = 0;
let isRefreshingToken = false;
let intentionalClose = false;
let lastRefreshAt = 0;
let refreshFailCount = 0;

let pingInterval = null;
let reconnectTimeout = null;
let tokenRefreshTimer = null;
let historyRetryTimer = null;
let historyReqTimer = null;
let gotHistoryList = false;
const loggedCmds = new Set();

function requestHistorySoon(delay = 3000) {
    clearTimeout(historyReqTimer);
    historyReqTimer = setTimeout(() => {
        if (ws && ws.readyState === WebSocket.OPEN && initialMessages) {
            ws.send(JSON.stringify(initialMessages[1]));
        }
    }, delay);
}

function extractCleanInfoObject(session) {
    if (session?.rawInfo && typeof session.rawInfo === 'object') {
        return session.rawInfo;
    }
    const raw = session?.info || {};
    const nested = raw.info && typeof raw.info === 'object' ? raw.info : {};
    const src = Object.keys(nested).length ? nested : raw;
    const clean = {};
    for (const key of ['ipAddress', 'wsToken', 'locale', 'userId', 'username', 'timestamp', 'refreshToken']) {
        const val = src[key] !== undefined ? src[key] : raw[key];
        if (val !== undefined) clean[key] = val;
    }
    if (!clean.wsToken && session?.token) clean.wsToken = session.token;
    return clean;
}

function getSignature(session) {
    return session?.signature || session?.info?.signature || '';
}

function buildInitialMessages(session) {
    const cleanInfo = extractCleanInfoObject(session);
    const signature = getSignature(session);
    if (!cleanInfo.username || !cleanInfo.wsToken || !signature) {
        throw new Error('Session thiếu username, wsToken hoặc signature.');
    }
    return [
        [1, 'MiniGame', '', process.env.SUNWIN_WS_PASSWORD || '', {
            info: JSON.stringify(cleanInfo),
            signature
        }],
        [6, 'MiniGame', 'taixiuPlugin', { cmd: 1005 }],
        [6, 'MiniGame', 'lobbyPlugin', { cmd: 10001 }]
    ];
}

function loadSession() {
    if (!fs.existsSync(SESSION_FILE)) return null;
    const session = readJson(SESSION_FILE);
    if (!session) return null;
    const cleanInfo = extractCleanInfoObject(session);
    const signature = getSignature(session);
    if (!session.token || !cleanInfo.username || !cleanInfo.wsToken || !signature) {
        console.log('[Sunwin] Session thiếu dữ liệu xác thực, sẽ lấy phiên mới.');
        return null;
    }
    if (isSessionExpired(session, 120000)) {
        const expAt = getSessionExpireAt(session);
        console.log(
            `[Sunwin] Token trong file đã hết hạn (${expAt ? new Date(expAt).toLocaleString('vi-VN') : 'quá hạn'}), đang làm mới tự động...`
        );
        return null;
    }
    return session;
}

function scheduleProactiveRefresh(session) {
    clearTimeout(tokenRefreshTimer);
    const expireAt = getSessionExpireAt(session) || (Date.now() + 60 * 60 * 1000);
    const delay = Math.max(expireAt - Date.now() - REFRESH_BEFORE_EXPIRY_MS, MIN_REFRESH_DELAY_MS);
    const nextRefreshTime = new Date(Date.now() + delay).toLocaleTimeString('vi-VN');
    console.log(`[⏱️] Đã hẹn tự động refresh token lúc ${nextRefreshTime} (sau ${Math.round(delay / 60000)} phút).`);

    tokenRefreshTimer = setTimeout(() => {
        refreshSessionAndReconnect('Chủ động gia hạn trước khi hết hạn 1 tiếng');
    }, delay);
}

function prepareSession(session) {
    const cleanInfo = extractCleanInfoObject(session);
    activeSession = {
        ...session,
        token: cleanInfo.wsToken || session.token
    };
    initialMessages = buildInitialMessages(activeSession);
    scheduleProactiveRefresh(activeSession);
}

async function refreshSessionAndReconnect(reason = 'Token hết hạn', forceLogin = false) {
    if (isRefreshingToken) {
        console.log(`[🔄] Đang có tiến trình làm mới token chạy sẵn (${reason})...`);
        return;
    }
    isRefreshingToken = true;
    clearTimeout(reconnectTimeout);
    clearTimeout(tokenRefreshTimer);
    closeCurrentSocket();

    console.log(`[🔄] Bắt đầu làm mới token — Lý do: ${reason}`);

    try {
        const newSession = await loginAndCaptureSession({
            forceLogin,
            allowPrompt: false
        });

        consecutiveUnauthedCloses = 0;
        refreshFailCount = 0;
        lastRefreshAt = Date.now();
        prepareSession(newSession);
        console.log(`[✅] Đã cập nhật token mới (${newSession.authMethod || 'http'}), đang kết nối lại WebSocket...`);
        connectWebSocket();
    } catch (error) {
        refreshFailCount++;
        const backoffMs = Math.min(refreshFailCount * 5000, 15000);
        console.error(`[❌] Lỗi làm mới token (lần ${refreshFailCount}, thử lại sau ${backoffMs / 1000}s): ${error.message}`);
        clearTimeout(reconnectTimeout);
        reconnectTimeout = setTimeout(() => {
            refreshSessionAndReconnect('Thử lại sau lỗi làm mới token', forceLogin);
        }, backoffMs);
    } finally {
        isRefreshingToken = false;
    }
}

function pluginPayload(data) {
    const body = data[1];
    if (!body || typeof body !== 'object') return null;
    if (typeof body.cmd === 'number') return body;
    for (const key of Object.keys(body)) {
        const child = body[key];
        if (child && typeof child === 'object' && typeof child.cmd === 'number') return child;
    }
    return body;
}

function findHtr(data) {
    const body = data[1];
    if (!body || typeof body !== 'object') return null;
    if (Array.isArray(body.htr)) return body.htr;
    for (const key of Object.keys(body)) {
        const child = body[key];
        if (child && typeof child === 'object' && Array.isArray(child.htr)) return child.htr;
    }
    return null;
}

function ingestHistoryList(htr) {
    let added = 0, updated = 0;
    htr.forEach(i => {
        const sid = i.sid || i.session;
        if (!sid || !i.d1 || !i.d2 || !i.d3) return;
        const r = upsertEntry(makeEntry(sid, i.d1, i.d2, i.d3));
        if (r === 'moi') added++;
        else if (r === 'capnhat') updated++;
    });
    persist();
    console.log(`[📥] Nạp lịch sử từ server: +${added} mới, ${updated} cập nhật (tổng ${resultHistory.length})`);
    gotHistoryList = true;
    clearInterval(historyRetryTimer);
}

function subscribeGame() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(initialMessages[1]));
    ws.send(JSON.stringify(initialMessages[2]));
    console.log('[📤] Đã gửi subscribe tài xỉu.');

    gotHistoryList = false;
    clearInterval(historyRetryTimer);
    historyRetryTimer = setInterval(() => {
        if (gotHistoryList) return clearInterval(historyRetryTimer);
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(initialMessages[1]));
    }, 5000);
}

function closeCurrentSocket() {
    clearInterval(pingInterval);
    clearInterval(historyRetryTimer);
    if (!ws) return;
    intentionalClose = true;
    try {
        ws.removeAllListeners();
        ws.close();
    } catch (_) { }
    ws = null;
    intentionalClose = false;
}

function connectWebSocket() {
    if (isRefreshingToken) return;
    if (!activeSession || isSessionExpired(activeSession, 30000)) {
        refreshSessionAndReconnect('Token đã hết hạn trước khi mở WebSocket');
        return;
    }

    closeCurrentSocket();
    wsAuthenticated = false;

    const wsHeaders = {
        'User-Agent': USER_AGENT,
        'Origin': process.env.SUNWIN_ORIGIN || activeSession.origin || DEFAULT_ORIGIN
    };

    const wsUrl = process.env.SUNWIN_WEBSOCKET_URL || activeSession.wsUrl || SESSION_URL;
    ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(activeSession.token)}`, {
        headers: wsHeaders
    });

    ws.on('open', () => {
        console.log('[✅] WebSocket connected.');
        ws.send(JSON.stringify(initialMessages[0]));
        clearInterval(pingInterval);
        pingInterval = setInterval(() => {
            if (ws && ws.readyState === WebSocket.OPEN) ws.ping();
        }, PING_INTERVAL);
    });

    ws.on('unexpected-response', (_req, res) => {
        const status = res?.statusCode || 0;
        console.error(`[❌] WebSocket handshake bị từ chối (HTTP ${status}).`);
        closeCurrentSocket();
        if (status === 401 || status === 403 || isSessionExpired(activeSession, 180000)) {
            refreshSessionAndReconnect(`Handshake bị từ chối HTTP ${status}`);
        } else {
            clearTimeout(reconnectTimeout);
            reconnectTimeout = setTimeout(connectWebSocket, RECONNECT_DELAY);
        }
    });

    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            if (!Array.isArray(data)) return;

            // Ack đăng nhập: [1, ok, code, username, zone, message]
            if (data[0] === 1 && typeof data[1] === 'boolean') {
                if (!data[1]) {
                    const errCode = data[2];
                    const errMsg = String(data[5] || '');
                    console.error(`[❌] Đăng nhập WS thất bại (code ${errCode}): ${errMsg}`);
                    closeCurrentSocket();
                    refreshSessionAndReconnect(`WS từ chối đăng nhập (code ${errCode}: ${errMsg})`);
                } else {
                    wsAuthenticated = true;
                    consecutiveUnauthedCloses = 0;
                    console.log(`[✅] Đăng nhập WS thành công (${data[3] || 'MiniGame'}).`);
                    subscribeGame();
                }
                return;
            }

            // Gói thông báo đăng xuất / bị kick (type 2 hoặc tương tự)
            if (data[0] === 2) {
                console.warn(`[⚠️] Server gửi gói đăng xuất: ${JSON.stringify(data)}`);
                closeCurrentSocket();
                refreshSessionAndReconnect('Server yêu cầu đăng xuất / đổi phiên');
                return;
            }

            if (typeof data[1] !== 'object' || data[1] === null) return;

            const htr = findHtr(data);
            if (htr && htr.length) ingestHistoryList(htr);

            const payload = pluginPayload(data);
            if (!payload) return;
            const { cmd, sid, d1, d2, d3 } = payload;

            // 1008 / 1002 / 1005: phiên đang mở
            if ((cmd === 1008 || cmd === 1002 || cmd === 1005) && sid && sid !== currentSessionId) {
                const truoc = currentSessionId;
                currentSessionId = sid;
                console.log(`[🎯] Phiên đang mở: #${sid}`);
                if (truoc && cmd !== 1005) requestHistorySoon();
            }

            // 1003: kết quả phiên
            if (cmd === 1003 && d1 && d2 && d3) {
                const phien = sid || currentSessionId;
                if (!phien) return;
                const entry = makeEntry(phien, d1, d2, d3);
                const r = upsertEntry(entry);
                if (r) {
                    persist();
                    console.log(`[🎲] ${r === 'moi' ? 'Phiên mới' : 'Cập nhật phiên'} #${phien}: ${d1}-${d2}-${d3} = ${entry.Tong} → ${entry.Ket_qua}`);
                }
                if (sid && !isNaN(Number(sid)) && Number(sid) >= Number(currentSessionId || 0)) {
                    currentSessionId = Number(sid) + 1;
                }
            } else if (typeof cmd === 'number' && ![1002, 1003, 1005, 1008].includes(cmd) && !loggedCmds.has(cmd)) {
                loggedCmds.add(cmd);
                console.log(`[WS] cmd ${cmd} keys=${Object.keys(payload).join(',')}`);
            }
        } catch (e) {
            console.error('[❌] Lỗi xử lý message:', e.message);
        }
    });

    ws.on('close', (code, reason) => {
        if (intentionalClose || isRefreshingToken) return;
        const reasonStr = reason ? reason.toString() : '';
        console.log(`[🔌] WebSocket closed. Code: ${code}, Reason: ${reasonStr}`);
        clearInterval(pingInterval);
        clearInterval(historyRetryTimer);
        clearTimeout(reconnectTimeout);

        if (!wsAuthenticated) consecutiveUnauthedCloses++;

        const refreshOnDisconnect = process.env.SUNWIN_REFRESH_ON_DISCONNECT !== 'false';
        const canRefreshNow = Boolean(activeSession?.refreshToken && activeSession?.deviceId);
        const cooledDown = Date.now() - lastRefreshAt >= 10000;
        const shouldRefresh =
            isSessionExpired(activeSession, 180000) ||
            consecutiveUnauthedCloses >= 2 ||
            (refreshOnDisconnect && canRefreshNow && cooledDown);

        if (shouldRefresh) {
            const refreshReason =
                consecutiveUnauthedCloses >= 2
                    ? `Mất kết nối ${consecutiveUnauthedCloses} lần liên tiếp chưa xác thực được`
                    : isSessionExpired(activeSession, 180000)
                        ? 'Token đã tới ngưỡng hết hạn khi WS đóng'
                        : 'WebSocket mất kết nối — refresh token trước khi kết nối lại';
            reconnectTimeout = setTimeout(() => {
                refreshSessionAndReconnect(refreshReason);
            }, RECONNECT_DELAY);
            return;
        }

        reconnectTimeout = setTimeout(connectWebSocket, RECONNECT_DELAY);
    });

    ws.on('error', (err) => {
        console.error('[❌] WebSocket error:', err.message);
        try { if (ws) ws.close(); } catch (_) { }
    });
}

// ==================== API ====================
const app = express();
app.use(cors());

function formatPhien(h) {
    if (!h) return null;
    return {
        phien: h.phien,
        xuc_xac: [h.Xuc_xac_1, h.Xuc_xac_2, h.Xuc_xac_3],
        tong: h.Tong,
        ket_qua: h.Ket_qua,
        thoi_gian: h.thoi_gian
    };
}

app.get('/', (req, res) => {
    const expireAt = getSessionExpireAt(activeSession);
    res.json({
        phien_hien_tai: currentSessionId,
        phien_truoc: formatPhien(resultHistory[resultHistory.length - 1]),
        tong_phien_luu: resultHistory.length,
        ws_connected: Boolean(ws && ws.readyState === WebSocket.OPEN && wsAuthenticated),
        is_refreshing_token: isRefreshingToken,
        auth_method: activeSession?.authMethod || null,
        last_refresh_at: lastRefreshAt ? new Date(lastRefreshAt).toISOString() : null,
        token_expire_at: expireAt ? new Date(expireAt).toISOString() : null,
        endpoints: [
            '/api/history?n=20',
            '/api/history?n=50&ket_qua=Tài',
            '/api/phientruoc',
            '/api/phientruoc?lui=3',
            '/api/phien/:id',
            '/api/thongke?n=100'
        ]
    });
});

app.get('/api/history', (req, res) => {
    const n = Math.min(Math.max(parseInt(req.query.n) || 20, 1), MAX_HISTORY);
    let list = resultHistory;
    if (req.query.ket_qua) {
        const kq = String(req.query.ket_qua).toLowerCase();
        list = list.filter(h => String(h.Ket_qua).toLowerCase() === kq);
    }
    const data = list.slice(-n).reverse().map(formatPhien);
    res.json({
        success: true,
        tong_phien_luu: resultHistory.length,
        so_luong: data.length,
        data
    });
});

app.get('/api/phientruoc', (req, res) => {
    const lui = Math.max(parseInt(req.query.lui) || 1, 1);
    const h = resultHistory[resultHistory.length - lui];
    if (!h) return res.status(404).json({ success: false, message: 'Chưa có dữ liệu phiên này' });
    res.json({
        success: true,
        phien_hien_tai: currentSessionId,
        phien_truoc: formatPhien(h)
    });
});

app.get('/api/phien/:id', (req, res) => {
    const h = resultHistory.find(x => String(x.phien) === String(req.params.id));
    if (!h) return res.status(404).json({ success: false, message: `Không tìm thấy phiên ${req.params.id}` });
    res.json({ success: true, data: formatPhien(h) });
});

app.get('/api/thongke', (req, res) => {
    const n = Math.min(Math.max(parseInt(req.query.n) || 100, 1), MAX_HISTORY);
    const list = resultHistory.slice(-n);
    const tai = list.filter(h => h.Ket_qua === 'Tài').length;
    const xiu = list.length - tai;
    res.json({
        success: true,
        so_phien: list.length,
        tai,
        xiu,
        ti_le_tai: list.length ? ((tai / list.length) * 100).toFixed(1) + '%' : '0%',
        ti_le_xiu: list.length ? ((xiu / list.length) * 100).toFixed(1) + '%' : '0%'
    });
});

// ==================== KHỞI ĐỘNG ====================
if (require.main === module) {
    const cliOpts = parseCliArgs(process.argv.slice(2));

    (async () => {
        if (cliOpts.authOnly) {
            const session = await ensureSession(cliOpts);
            console.log(
                `[Sunwin] Hoàn tất (${session.authMethod}): user=${session.rawInfo?.username || session.info?.username}, deviceId=${session.deviceId}, expireIn=${new Date(session.expireIn).toISOString()}, file=${SESSION_FILE}`
            );
            return;
        }

        loadHistory();
        app.listen(PORT, () => {
            console.log(`[🌐] API chạy tại http://localhost:${PORT}`);
            console.log(`[📁] File lịch sử: ${HISTORY_FILE}`);
        });

        let session = null;
        if (cliOpts.forceLogin || cliOpts.refreshOnly || cliOpts.username) {
            session = await loginAndCaptureSession(cliOpts);
        } else {
            session = loadSession();
            if (!session) {
                console.log('[Sunwin] Đang lấy/làm mới phiên đăng nhập...');
                session = await loginAndCaptureSession(cliOpts);
            }
        }
        prepareSession(session);
        connectWebSocket();
    })().catch((error) => {
        console.error('[Sunwin] Không thể khởi động:', error.message);
        process.exitCode = 1;
    });
}

module.exports = {
    loginWebHash,
    refreshSessionToken,
    ensureSession,
    loginAndCaptureSession,
    getServerTime,
    resolveApiConfig,
    computeLoginWebHash,
    computeLoginTokenHash,
    generateDeviceId,
    isSessionExpired,
    getSessionExpireAt,
    loadSavedSession,
    saveSession,
    SESSION_FILE,
    ACCOUNT_FILE,
    DEFAULT_ID_API_URL,
    DEFAULT_WS_URL
};
