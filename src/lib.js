// Alt-text library: loaded by CopyQ as a "Script" command (IsScript=true),
// so everything here is defined before any other command runs.
// The other commands call global.altText.*.

global.altText = (function () {
    'use strict';

    var MIME_BUNDLE = 'application/x-image-alttext+json';
    var MIME_ALT = 'application/x-alt-text';
    var MIME_TEXT = 'text/plain';
    var MIME_OWNER = 'application/x-copyq-owner';

    // Formats sent to the model, in order of preference. These are the
    // formats OpenAI-compatible vision endpoints accept.
    var IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

    var SETTINGS_PREFIX = 'altText/';

    var DEFAULT_PROMPT =
        'Write alt-text for this image, for a screen reader user. ' +
        'Describe what matters in one or two concise sentences; ' +
        'include any important text shown in the image verbatim. ' +
        'Reply with the alt-text only, without quotes or a prefix like "Alt-text:".';

    var DEFAULTS = {
        enabled: true,
        endpoint: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        token: '',
        prompt: DEFAULT_PROMPT,
        maxTokens: 300,
        timeout: 60,
        notify: true
    };

    // ---------- settings ----------

    function toBool(v, dflt) {
        if (v === undefined || v === null || v === '') return dflt;
        if (v === true || v === false) return v;
        return str(v) === 'true';
    }

    function toInt(v, dflt) {
        var n = parseInt(v === undefined || v === null ? '' : str(v), 10);
        return isNaN(n) || n <= 0 ? dflt : n;
    }

    function toStr(v, dflt) {
        return v === undefined || v === null ? dflt : str(v);
    }

    function loadConfig() {
        function get(key) { return settings(SETTINGS_PREFIX + key); }
        return {
            enabled: toBool(get('enabled'), DEFAULTS.enabled),
            endpoint: toStr(get('endpoint'), DEFAULTS.endpoint).trim(),
            model: toStr(get('model'), DEFAULTS.model).trim(),
            token: toStr(get('token'), DEFAULTS.token).trim(),
            prompt: toStr(get('prompt'), DEFAULTS.prompt),
            maxTokens: toInt(get('maxTokens'), DEFAULTS.maxTokens),
            timeout: toInt(get('timeout'), DEFAULTS.timeout),
            notify: toBool(get('notify'), DEFAULTS.notify)
        };
    }

    function saveConfig(cfg) {
        Object.keys(DEFAULTS).forEach(function (key) {
            if (cfg[key] !== undefined) settings(SETTINGS_PREFIX + key, cfg[key]);
        });
    }

    // ---------- request / response ----------

    // Accepts a base URL (".../v1") or the full ".../chat/completions" URL.
    function chatUrl(endpoint) {
        var url = str(endpoint).trim().replace(/\/+$/, '');
        if (!url) throw new Error('No endpoint configured. Open "Alt-text: Settings".');
        if (!/^https?:\/\//i.test(url)) throw new Error('Endpoint must start with http:// or https://: ' + url);
        if (/\/chat\/completions$/.test(url)) return url;
        return url + '/chat/completions';
    }

    function buildRequestBody(cfg, mime, base64) {
        var body = {
            model: cfg.model,
            messages: [{
                role: 'user',
                content: [
                    { type: 'text', text: cfg.prompt },
                    { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + base64 } }
                ]
            }],
            max_tokens: cfg.maxTokens
        };
        return JSON.stringify(body);
    }

    function cleanAltText(text) {
        var t = str(text).trim();
        t = t.replace(/^(alt[- ]?text|description)\s*:\s*/i, '');
        // Strip one pair of wrapping quotes.
        var m = /^["\u201c'](.*)["\u201d']$/.exec(t);
        if (m && m[1].indexOf('"') === -1) t = m[1].trim();
        return t;
    }

    function parseResponse(status, bodyText) {
        var json = null;
        try { json = JSON.parse(bodyText); } catch (e) { json = null; }

        if (status && (status < 200 || status >= 300)) {
            var msg = json && json.error ? (json.error.message || JSON.stringify(json.error)) : str(bodyText).slice(0, 300);
            throw new Error('Endpoint returned HTTP ' + status + ': ' + msg);
        }
        if (!json) throw new Error('Endpoint returned invalid JSON: ' + str(bodyText).slice(0, 300));
        if (json.error) throw new Error('Endpoint error: ' + (json.error.message || JSON.stringify(json.error)));

        var choice = json.choices && json.choices[0];
        var content = choice && choice.message && choice.message.content;
        // Some servers return content as an array of parts.
        if (Array.isArray(content)) {
            content = content.map(function (p) { return typeof p === 'string' ? p : (p && p.text) || ''; }).join('');
        }
        if (!content || !str(content).trim()) throw new Error('Endpoint returned no alt-text: ' + str(bodyText).slice(0, 300));
        return cleanAltText(content);
    }

    // ---------- HTTP ----------

    // CopyQ newer versions have NetworkRequest (custom headers); older ones
    // (e.g. 7.x) only have networkPost without headers, so fall back to curl,
    // which ships with Windows 10+, macOS and Linux.
    function httpPost(url, headers, body, timeoutSec) {
        if (typeof NetworkRequest !== 'undefined') {
            var req = new NetworkRequest();
            req.maxRedirects = 5;
            var h = {};
            Object.keys(headers).forEach(function (k) { h[k] = headers[k]; });
            req.headers = h;
            var reply = req.request('POST', url, body);
            var status = reply.status;
            var data = reply.data;
            if (!status && reply.error) throw new Error('Request failed: ' + reply.error);
            return { status: Number(status) || 0, body: data === undefined ? '' : str(data) };
        }
        return curlPost(url, headers, body, timeoutSec);
    }

    function curlQuote(s) {
        return '"' + str(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
            .replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"';
    }

    var STATUS_MARKER = '\n__ALTTEXT_HTTP_STATUS__:';

    // The body goes in a temporary file and the rest of the options (including
    // the Authorization header) on curl's stdin as a config file, so the token
    // never appears on a command line.
    function curlPost(url, headers, body, timeoutSec) {
        var bodyFile = new TemporaryFile();
        if (!bodyFile.openWriteOnly()) throw new Error('Cannot create temporary file for request body');
        bodyFile.write(body);
        bodyFile.close();

        var lines = [
            'url = ' + curlQuote(url),
            'request = "POST"',
            'silent',
            'show-error',
            'location',
            'max-time = ' + timeoutSec,
            'data-binary = ' + curlQuote('@' + bodyFile.fileName()),
            'write-out = ' + curlQuote(STATUS_MARKER + '%{http_code}')
        ];
        Object.keys(headers).forEach(function (k) {
            lines.push('header = ' + curlQuote(k + ': ' + headers[k]));
        });

        var result;
        try {
            result = execute('curl', '--config', '-', null, lines.join('\n') + '\n');
        } catch (e) {
            throw new Error('Could not run curl (needed by CopyQ versions without NetworkRequest): ' + e);
        } finally {
            try { bodyFile.remove(); } catch (e2) { /* auto-removed anyway */ }
        }
        if (!result) throw new Error('Could not run curl (needed by CopyQ versions without NetworkRequest)');

        var out = str(result.stdout);
        if (result.exit_code !== 0) {
            throw new Error('Request failed (curl exit ' + result.exit_code + '): ' + str(result.stderr).trim());
        }
        var idx = out.lastIndexOf(STATUS_MARKER);
        if (idx === -1) return { status: 0, body: out };
        return {
            status: parseInt(out.slice(idx + STATUS_MARKER.length), 10) || 0,
            body: out.slice(0, idx)
        };
    }

    // ---------- core ----------

    // Picks the best image format from an item/clipboard.
    // getFormat(mime) returns a ByteArray or undefined.
    function pickImage(formats, getFormat) {
        for (var i = 0; i < IMAGE_MIMES.length; ++i) {
            if (formats.indexOf(IMAGE_MIMES[i]) !== -1) {
                var bytes = getFormat(IMAGE_MIMES[i]);
                if (bytes && bytes.length > 0) return { mime: IMAGE_MIMES[i], bytes: bytes };
            }
        }
        return null;
    }

    // Calls the endpoint and returns the alt-text for the image.
    function describe(mime, bytes, cfg) {
        cfg = cfg || loadConfig();
        var headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
        if (cfg.token) headers['Authorization'] = 'Bearer ' + cfg.token;
        var body = buildRequestBody(cfg, mime, toBase64(bytes));
        var reply = httpPost(chatUrl(cfg.endpoint), headers, body, cfg.timeout);
        return parseResponse(reply.status, reply.body);
    }

    // The custom format: one JSON document with the image and its alt-text.
    function bundleJson(mime, bytes, alt, cfg) {
        return JSON.stringify({
            version: 1,
            alt: alt,
            mime: mime,
            image: toBase64(bytes),
            model: cfg.model,
            created: new Date().toISOString()
        });
    }

    // Formats added alongside the image.
    function extraFormats(mime, bytes, alt, cfg) {
        var f = {};
        f[MIME_TEXT] = alt;
        f[MIME_ALT] = alt;
        f[MIME_BUNDLE] = bundleJson(mime, bytes, alt, cfg);
        return f;
    }

    function hasText(formats, getFormat) {
        if (formats.indexOf(MIME_TEXT) === -1) return false;
        var t = getFormat(MIME_TEXT);
        return !!(t && str(t).trim());
    }

    function clipboardFingerprint(mime) {
        var bytes = clipboard(mime);
        if (!bytes || !bytes.length) return null;
        var formats = str(clipboard('?'));
        return formats + '\n' + (typeof md5sum === 'function' ? str(md5sum(bytes)) : toBase64(bytes));
    }

    function notifyError(cfg, err) {
        var msg = String(err && err.message ? err.message : err);
        serverLog('alt-text: ' + msg);
        if (cfg.notify) popup('Alt-text failed', msg, 8000);
    }

    // ---------- tray/window icon status ----------
    // While a request runs the icon is tinted orange with a "…" tag; after a
    // failure it turns red with "!" for a few seconds. The user's own icon
    // look is remembered in settings and restored afterwards.

    var LOOK_BUSY = { color: '#ff8c00', tag: '\u2026', tagColor: '#000000' };
    var LOOK_ERROR = { color: '#d00000', tag: '!', tagColor: '#ffffff' };
    var ERROR_LOOK_MS = 5000;

    function iconApi() {
        return typeof iconColor === 'function' && typeof iconTag === 'function' &&
            typeof iconTagColor === 'function';
    }

    function currentLook() {
        return { color: str(iconColor()), tag: str(iconTag()), tagColor: str(iconTagColor()) };
    }

    function sameLook(a, b) {
        return a.color.toLowerCase() === b.color.toLowerCase() && a.tag === b.tag;
    }

    function isOurLook(l) { return sameLook(l, LOOK_BUSY) || sameLook(l, LOOK_ERROR); }

    function setLook(l) {
        iconColor(l.color);
        iconTag(l.tag);
        iconTagColor(l.tagColor);
    }

    // The user's look: the current one unless it's ours (then the saved one).
    function normalLook() {
        var l = currentLook();
        if (!isOurLook(l)) {
            settings(SETTINGS_PREFIX + 'state/iconNormal', JSON.stringify(l));
            return l;
        }
        try {
            return JSON.parse(str(settings(SETTINGS_PREFIX + 'state/iconNormal')));
        } catch (e) {
            return { color: '', tag: '', tagColor: '' };
        }
    }

    function iconSafe(fn) {
        if (!iconApi()) return;
        try { fn(); } catch (e) { serverLog('alt-text: icon: ' + e); }
    }

    function iconBusy() {
        iconSafe(function () { normalLook(); setLook(LOOK_BUSY); });
    }

    function iconDone(ok) {
        iconSafe(function () {
            var normal = normalLook();
            if (ok) {
                setLook(normal);
                return;
            }
            setLook(LOOK_ERROR);
            // Restore later in a separate process so this command can finish.
            action('copyq: sleep(' + ERROR_LOOK_MS + '); altText.restoreIconAfterError()', '');
        });
    }

    // Called by the delayed action: only undo the error look, not a newer
    // busy look from a request that started meanwhile.
    function restoreIconAfterError() {
        iconSafe(function () {
            if (sameLook(currentLook(), LOOK_ERROR)) setLook(normalLook());
        });
    }

    // ---------- cross-process lock ----------
    // CopyQ may run the automatic command more than once for one clipboard
    // change (seen on X11), each in its own process. A lock directory
    // (mkdir is atomic on every OS) serialises them so the endpoint is only
    // called once.

    var LOCK_NAME = 'copyq-alttext.lock';
    var RETRY_AFTER_FAILURE_MS = 30000;

    function lockDir() { return new Dir(new Dir().tempPath()); }

    function tryLock() {
        if (!lockDir().mkdir(LOCK_NAME)) return false;
        settings(SETTINGS_PREFIX + 'state/lockTime', Date.now());
        return true;
    }

    function unlock() {
        lockDir().rmdir(LOCK_NAME);
    }

    // Returns {waited: bool} once the lock is held, or null on timeout.
    function acquireLock(maxWaitMs) {
        var start = Date.now();
        var waited = false;
        while (!tryLock()) {
            waited = true;
            var t = Number(str(settings(SETTINGS_PREFIX + 'state/lockTime') || 0));
            if (t && Date.now() - t > maxWaitMs) {
                // Stale lock (crashed process): break it.
                unlock();
                continue;
            }
            if (Date.now() - start > maxWaitMs) return null;
            sleep(200);
        }
        return { waited: waited };
    }

    // ---------- commands ----------

    function applyExtra(extra) {
        Object.keys(extra).forEach(function (m) { setData(m, extra[m]); });
    }

    // Puts the image plus alt-text formats on the clipboard, unless the
    // clipboard no longer matches the fingerprint taken before the request.
    function replaceClipboardIfUnchanged(formats, extra, mime, before) {
        if (before === null || clipboardFingerprint(mime) !== before) return false;
        var item = {};
        formats.forEach(function (m) {
            if (m.indexOf('application/x-copyq-') === 0) return;
            var v = data(m);
            if (v !== undefined) item[m] = v;
        });
        Object.keys(extra).forEach(function (m) { item[m] = extra[m]; });
        copy(item);
        return true;
    }

    // Automatic command: runs for every new clipboard item that has an image.
    function onClipboard() {
        var cfg = loadConfig();
        if (!cfg.enabled) return;

        var formats = dataFormats();
        if (formats.indexOf(MIME_BUNDLE) !== -1) return;   // already done
        if (formats.indexOf(MIME_OWNER) !== -1) return;    // set by CopyQ itself
        // Don't replace text that came with the image (e.g. spreadsheet cells).
        if (hasText(formats, data)) return;

        var img = pickImage(formats, data);
        if (!img) return;

        // Snapshot the live clipboard to detect if the user copies something
        // else while we wait. (Qt may re-encode images read from the clipboard,
        // so compare two clipboard reads, not clipboard vs. item data.)
        var before = clipboardFingerprint(img.mime);

        var lock = acquireLock((cfg.timeout + 15) * 1000);
        if (!lock) {
            notifyError(cfg, 'Timed out waiting for another alt-text request');
            return;
        }
        try {
            // Same clipboard content as the last request (CopyQ may run this
            // command several times for one copy): reuse that result instead
            // of calling the endpoint again. After a failure, don't retry the
            // same content for a while.
            // Changing endpoint, model or prompt makes it a different request.
            var key = before === null ? null :
                before + '\n' + JSON.stringify([cfg.endpoint, cfg.model, cfg.prompt]);
            var prevAlt = str(settings(SETTINGS_PREFIX + 'state/lastAlt') || '');
            var prevTime = Number(str(settings(SETTINGS_PREFIX + 'state/lastTime') || 0));
            if (key !== null &&
                str(settings(SETTINGS_PREFIX + 'state/lastKey') || '') === key &&
                (prevAlt || Date.now() - prevTime < RETRY_AFTER_FAILURE_MS)) {
                if (!prevAlt) return;
                var prevExtra = extraFormats(img.mime, img.bytes, prevAlt, cfg);
                applyExtra(prevExtra);
                // The earlier run leaves the clipboard alone if it changed
                // meanwhile (even to an identical image); then do it here.
                replaceClipboardIfUnchanged(formats, prevExtra, img.mime, before);
                return;
            }

            var alt = null, extra = null;
            iconBusy();
            try {
                alt = describe(img.mime, img.bytes, cfg);
                extra = extraFormats(img.mime, img.bytes, alt, cfg);
            } catch (e) {
                notifyError(cfg, e);
            }
            iconDone(!!extra);
            settings(SETTINGS_PREFIX + 'state/lastKey', key === null ? '' : key);
            settings(SETTINGS_PREFIX + 'state/lastAlt', alt || '');
            settings(SETTINGS_PREFIX + 'state/lastTime', Date.now());
            if (!extra) return;

            // 1. The history item (saved after this command finishes).
            applyExtra(extra);

            // 2. The live clipboard, only if the user hasn't copied something
            //    else while we were waiting for the endpoint.
            replaceClipboardIfUnchanged(formats, extra, img.mime, before);

            if (cfg.notify) popup('Alt-text', alt, 4000);
        } finally {
            unlock();
        }
    }

    // Menu command: (re)generate alt-text for the selected history items.
    function generateForSelection() {
        var cfg = loadConfig();
        var rows = selectedItems();
        var t = selectedTab();
        if (t) tab(t);
        if (!rows.length) { popup('Alt-text', 'No item selected'); return; }

        var done = 0;
        var failed = 0;
        var lastItem = null;
        var lock = acquireLock((cfg.timeout + 15) * 1000);
        if (!lock) {
            notifyError(cfg, 'Timed out waiting for another alt-text request');
            return;
        }
        iconBusy();
        try {
            rows.forEach(function (row) {
                var item = getItem(row);
                var formats = Object.keys(item);
                var img = pickImage(formats, function (m) { return item[m]; });
                if (!img) return;
                try {
                    var alt = describe(img.mime, img.bytes, cfg);
                    var extra = extraFormats(img.mime, img.bytes, alt, cfg);
                    Object.keys(extra).forEach(function (m) {
                        item[m] = extra[m];
                        change(row, m, extra[m]);
                    });
                    lastItem = item;
                    ++done;
                    if (cfg.notify) popup('Alt-text', alt, 4000);
                } catch (e) {
                    ++failed;
                    notifyError(cfg, e);
                }
            });
        } finally {
            iconDone(failed === 0);
            unlock();
        }

        if (!done) {
            if (failed) return;
            popup('Alt-text', 'No image found in the selected item(s)');
            return;
        }
        // Put the (last) updated item on the clipboard.
        var clip = {};
        Object.keys(lastItem).forEach(function (m) {
            if (m.indexOf('application/x-copyq-') !== 0) clip[m] = lastItem[m];
        });
        copy(clip);
    }

    // Settings dialog.
    function showSettings() {
        var cfg = loadConfig();
        var L = {
            enabled: 'Generate alt-text automatically for copied images',
            endpoint: 'Endpoint URL',
            model: 'Model',
            token: 'API token (optional)',
            maxTokens: 'Max tokens',
            timeout: 'Timeout (seconds)',
            notify: 'Show popups',
            prompt: 'Prompt'
        };
        // A multi-line default makes CopyQ show a text area, so the prompt
        // always gets one (a trailing newline is trimmed on save).
        var promptDefault = cfg.prompt.indexOf('\n') === -1 ? cfg.prompt + '\n' : cfg.prompt;

        var r = dialog(
            '.title', 'Alt-text settings',
            '.width', 600,
            '.label', 'OpenAI-compatible endpoint, e.g. <b>https://api.openai.com/v1</b> or ' +
                '<b>http://localhost:11434/v1</b> (Ollama). The token is stored in CopyQ\'s settings file.',
            L.enabled, cfg.enabled,
            L.endpoint, cfg.endpoint,
            L.model, cfg.model,
            L.token, cfg.token,
            L.maxTokens, String(cfg.maxTokens),
            L.timeout, String(cfg.timeout),
            L.notify, cfg.notify,
            L.prompt, promptDefault
        );
        if (r === undefined) return false;

        var next = {
            enabled: toBool(r[L.enabled], cfg.enabled),
            endpoint: toStr(r[L.endpoint], cfg.endpoint).trim(),
            model: toStr(r[L.model], cfg.model).trim(),
            token: toStr(r[L.token], '').trim(),
            maxTokens: toInt(r[L.maxTokens], cfg.maxTokens),
            timeout: toInt(r[L.timeout], cfg.timeout),
            notify: toBool(r[L.notify], cfg.notify),
            prompt: toStr(r[L.prompt], cfg.prompt).trim() || DEFAULT_PROMPT
        };
        try {
            chatUrl(next.endpoint);
        } catch (e) {
            popup('Alt-text settings', String(e.message || e), 8000);
            return false;
        }
        saveConfig(next);
        popup('Alt-text', 'Settings saved', 2000);
        return true;
    }

    return {
        MIME_BUNDLE: MIME_BUNDLE,
        MIME_ALT: MIME_ALT,
        IMAGE_MIMES: IMAGE_MIMES,
        DEFAULTS: DEFAULTS,
        loadConfig: loadConfig,
        saveConfig: saveConfig,
        chatUrl: chatUrl,
        buildRequestBody: buildRequestBody,
        parseResponse: parseResponse,
        cleanAltText: cleanAltText,
        httpPost: httpPost,
        pickImage: pickImage,
        describe: describe,
        extraFormats: extraFormats,
        onClipboard: onClipboard,
        generateForSelection: generateForSelection,
        showSettings: showSettings,
        restoreIconAfterError: restoreIconAfterError
    };
})();

// CopyQ only reads the clipboard formats listed here (normally supplied by
// its Images plugin). Make sure image formats are included so the automatic
// command sees images even if that plugin is disabled.
(function () {
    var original = global.clipboardFormatsToSave;
    global.clipboardFormatsToSave = function () {
        var formats = original();
        global.altText.IMAGE_MIMES.forEach(function (m) {
            if (formats.indexOf(m) === -1) formats.push(m);
        });
        return formats;
    };
})();

// Command-line access: `copyq altTextSettings`.
global.altTextSettings = function () { global.altText.showSettings(); };
