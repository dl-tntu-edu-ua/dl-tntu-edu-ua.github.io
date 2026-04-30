const express = require('express');
const cors = require('cors');
const https = require('https');
const http = require('http');
const zlib = require('zlib');

const app = express();
app.use(cors({ origin: '*', credentials: true }));
app.use(express.static('public'));
app.get('/favicon.ico', (req, res) => res.status(204).end());

function resolveUrl(base, relative) {
    try {
        return new URL(relative, base).href;
    } catch {
        return null;
    }
}

function rewriteUrls(content, baseUrl, proxyBase) {
    // src="..." href="..." action="..."
    content = content.replace(/(src|href|action)=(["'])(.*?)\2/gi, (match, attr, quote, val) => {
        if (
            val.startsWith('data:') ||
            val.startsWith('javascript:') ||
            val.startsWith('#') ||
            val.startsWith('mailto:') ||
            val.trim() === ''
        )
            return match;

        const resolved = resolveUrl(baseUrl, val);
        if (!resolved) return match;
        return `${attr}=${quote}${proxyBase}${encodeURIComponent(resolved)}${quote}`;
    });

    // url(...) в CSS
    content = content.replace(/url\((["']?)(.*?)\1\)/gi, (match, quote, val) => {
        if (val.startsWith('data:') || val.trim() === '') return match;
        const resolved = resolveUrl(baseUrl, val);
        if (!resolved) return match;
        return `url(${quote}${proxyBase}${encodeURIComponent(resolved)}${quote})`;
    });

    // @import "..." в CSS
    content = content.replace(/@import\s+(["'])(.*?)\1/gi, (match, quote, val) => {
        const resolved = resolveUrl(baseUrl, val);
        if (!resolved) return match;
        return `@import ${quote}${proxyBase}${encodeURIComponent(resolved)}${quote}`;
    });

    return content;
}

function fetchUrl(targetUrl, req, res, proxyBase) {
    let parsedUrl;
    try {
        parsedUrl = new URL(targetUrl);
    } catch (e) {
        return res.status(400).send('Невірний URL: ' + targetUrl);
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const lib = isHttps ? https : http;

    // Передаємо cookies з браузера
    const reqHeaders = {
        'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        accept: req.headers['accept'] || 'text/html,application/xhtml+xml,*/*',
        'accept-language': 'uk,en;q=0.9',
        referer: `${parsedUrl.protocol}//${parsedUrl.host}/`,
        host: parsedUrl.host,
    };

    if (req.headers['cookie']) reqHeaders['cookie'] = req.headers['cookie'];
    if (req.headers['content-type']) reqHeaders['content-type'] = req.headers['content-type'];
    if (req.headers['accept-encoding']) reqHeaders['accept-encoding'] = 'gzip, deflate, br';

    const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: req.method,
        headers: reqHeaders,
        rejectUnauthorized: false, // дозволяємо самопідписані сертифікати
    };

    const proxyReq = lib.request(options, proxyRes => {
        const contentType = proxyRes.headers['content-type'] || '';
        const encoding = proxyRes.headers['content-encoding'];

        const headers = { ...proxyRes.headers };
        delete headers['x-frame-options'];
        delete headers['content-security-policy'];
        delete headers['x-content-type-options'];
        delete headers['content-encoding'];
        delete headers['transfer-encoding'];
        headers['access-control-allow-origin'] = '*';
        headers['access-control-allow-credentials'] = 'true';

        // Передаємо Set-Cookie назад браузеру
        if (proxyRes.headers['set-cookie']) {
            headers['set-cookie'] = proxyRes.headers['set-cookie'].map(c =>
                c.replace(/;\s*secure/gi, '').replace(/;\s*samesite=[^;]*/gi, '')
            );
        }

        // Редиректи
        if (
            [301, 302, 303, 307, 308].includes(proxyRes.statusCode) &&
            proxyRes.headers['location']
        ) {
            let location = proxyRes.headers['location'];
            const resolved = resolveUrl(targetUrl, location);
            if (resolved) headers['location'] = `${proxyBase}${encodeURIComponent(resolved)}`;
            res.writeHead(proxyRes.statusCode, headers);
            res.end();
            return;
        }

        const isText =
            contentType.includes('text/html') ||
            contentType.includes('text/css') ||
            contentType.includes('javascript') ||
            contentType.includes('application/json');

        if (isText) {
            const chunks = [];
            let stream = proxyRes;

            if (encoding === 'gzip') stream = proxyRes.pipe(zlib.createGunzip());
            else if (encoding === 'br') stream = proxyRes.pipe(zlib.createBrotliDecompress());
            else if (encoding === 'deflate') stream = proxyRes.pipe(zlib.createInflate());

            stream.on('data', chunk => chunks.push(chunk));
            stream.on('end', () => {
                let body = Buffer.concat(chunks).toString('utf-8');

                // Переписуємо URL тільки для HTML і CSS
                if (contentType.includes('text/html') || contentType.includes('text/css')) {
                    body = rewriteUrls(body, targetUrl, proxyBase);
                }

                headers['content-length'] = Buffer.byteLength(body, 'utf-8');
                res.writeHead(proxyRes.statusCode, headers);
                res.end(body, 'utf-8');
            });
            stream.on('error', err => {
                console.error('Stream error:', err.message);
                if (!res.headersSent) res.status(500).end('Stream error');
            });
        } else {
            // Бінарні файли — пряма передача
            res.writeHead(proxyRes.statusCode, headers);
            proxyRes.pipe(res);
        }
    });

    proxyReq.on('error', err => {
        console.error('Request error:', err.message);
        if (!res.headersSent) res.status(500).send('Помилка: ' + err.message);
    });

    if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        req.pipe(proxyReq);
    } else {
        proxyReq.end();
    }
}

app.use('/proxy', (req, res) => {
    const target = req.query.url;
    if (!target) return res.status(400).send('URL не вказано');

    let targetUrl;
    try {
        targetUrl = decodeURIComponent(target);
        new URL(targetUrl);
    } catch (e) {
        return res.status(400).send('Невірний URL');
    }

    const proxyBase = `http://${req.headers.host}/proxy?url=`;
    fetchUrl(targetUrl, req, res, proxyBase);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`✅ Сервер запущено на http://localhost:${PORT}`);
});
