#!/usr/bin/env python3
"""End-to-end test against a running CopyQ server on an X display (Linux).

Requirements: a CopyQ server already running (use a throwaway
COPYQ_SETTINGS_PATH!), xclip, ImageMagick `convert`, curl.

  COPYQ=/path/to/copyq DISPLAY=:77 COPYQ_SETTINGS_PATH=... python3 tests/e2e.py

WARNING: replaces the server's commands and alt-text settings.
"""
import base64
import json
import random
import os
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COPYQ = os.environ.get("COPYQ", "copyq")
PORT = 18766
TOKEN = "test-token-123"
BUNDLE = "application/x-image-alttext+json"
ALT = "application/x-alt-text"

tmp = tempfile.mkdtemp(prefix="alttext-e2e-")
reqlog = os.path.join(tmp, "requests.log")
failures = []


def cq(script):
    r = subprocess.run([COPYQ, "eval", "-"], input=script.encode(), capture_output=True, timeout=60)
    if r.returncode != 0:
        raise RuntimeError("copyq eval failed: %s %s" % (r.stdout, r.stderr))
    return r.stdout.decode()


def clip_targets():
    r = subprocess.run(["xclip", "-selection", "clipboard", "-t", "TARGETS", "-o"], capture_output=True)
    return r.stdout.decode().split()


def clip_get(mime):
    return subprocess.run(["xclip", "-selection", "clipboard", "-t", mime, "-o"], capture_output=True).stdout


def copy_image(path):
    # xclip forks and keeps serving; don't let it hold our stdout.
    subprocess.run(["xclip", "-selection", "clipboard", "-t", "image/png", "-i", path], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def pixels(png_bytes):
    """Decoded RGBA pixels (Qt re-encodes PNGs read from the clipboard)."""
    return subprocess.run(["convert", "png:-", "rgba:-"], input=png_bytes, capture_output=True, check=True).stdout


# Vary sizes per run: CopyQ ignores a copy identical to the current clipboard.
SIZE_OFFSET = random.randint(0, 60) * 2


def make_png(name, color, size):
    size += SIZE_OFFSET
    path = os.path.join(tmp, name)
    subprocess.run(["convert", "-size", "%dx%d" % (size, size), "xc:" + color, path], check=True)
    return path


def requests():
    if not os.path.exists(reqlog):
        return []
    with open(reqlog) as f:
        return [json.loads(line) for line in f]


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  -- " + str(detail)))
    if not cond:
        failures.append(name)


def wait_for(pred, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        v = pred()
        if v:
            return v
        time.sleep(0.3)
    return pred()


def set_settings(**kw):
    cq("".join("settings('altText/%s', %s);" % (k, json.dumps(v)) for k, v in kw.items()))


def top_item():
    return json.loads(cq("""
        var i = getItem(0), o = {};
        Object.keys(i).forEach(function(m){ o[m] = toBase64(i[m]); });
        print(JSON.stringify({count: count(), item: o}));"""))


def icon():
    return json.loads(cq("print(JSON.stringify([str(iconColor()), str(iconTag())]))"))


def b64s(item, mime):
    return base64.b64decode(item[mime]).decode() if mime in item else None


server = subprocess.Popen([sys.executable, os.path.join(ROOT, "tests", "fake_openai.py"),
                           str(PORT), reqlog, TOKEN], env=dict(os.environ, FAKE_DELAY="1.5"))
try:
    time.sleep(0.5)
    subprocess.run(["node", os.path.join(ROOT, "install.js"), "--copyq", COPYQ, "--no-configure"], check=True)
    set_settings(enabled=True, endpoint="http://127.0.0.1:%d/v1" % PORT, token=TOKEN,
                 model="vision-test", prompt="Describe it, please.", notify=False, timeout=20)
    time.sleep(2)  # commands reload

    # 1. automatic alt-text for a copied image
    cq("iconColor('#00aa00'); iconTag('u');")  # the user's own icon look
    png = make_png("a.png", "red", 41)
    src = open(png, "rb").read()
    n_before = len(requests())
    copy_image(png)
    busy = wait_for(lambda: icon() == ["#ff8c00", "\u2026"], 5)
    check("icon shows busy look while waiting", busy, icon())
    ok = wait_for(lambda: BUNDLE in clip_targets())
    check("clipboard advertises custom JSON type", ok, clip_targets())
    check("icon restored to user look after success", wait_for(lambda: icon() == ["#00aa00", "u"], 3), icon())
    targets = clip_targets()
    check("clipboard still advertises image/png", "image/png" in targets, targets)
    check("clipboard advertises text/plain", "text/plain" in targets, targets)
    check("clipboard advertises application/x-alt-text", ALT in targets, targets)
    text = clip_get("text/plain").decode()
    check("text/plain is the alt-text", text.startswith("A red square (image/png"), text)
    check("wrapping quotes stripped", not text.startswith('"'), text)
    check("x-alt-text equals text/plain", clip_get(ALT).decode() == text)
    check("clipboard image pixels unchanged", pixels(clip_get("image/png")) == pixels(src))
    bundle = json.loads(clip_get(BUNDLE))
    check("bundle alt", bundle.get("alt") == text, bundle.get("alt"))
    check("bundle mime", bundle.get("mime") == "image/png", bundle.get("mime"))
    check("bundle image is the copied image", pixels(base64.b64decode(bundle.get("image", ""))) == pixels(src))
    check("bundle model/version", bundle.get("model") == "vision-test" and bundle.get("version") == 1, bundle)

    reqs = requests()[n_before:]
    check("exactly one request", len(reqs) == 1, len(reqs))
    r = reqs[-1]
    body = json.loads(r["body"])
    check("request path", r["path"] == "/v1/chat/completions", r["path"])
    check("bearer token sent", r["auth"] == "Bearer " + TOKEN, r["auth"])
    check("content-type json", r["content_type"] == "application/json", r["content_type"])
    check("model sent", body["model"] == "vision-test")
    parts = body["messages"][0]["content"]
    check("custom prompt sent", parts[0] == {"type": "text", "text": "Describe it, please."}, parts[0])
    check("image sent as data URL", pixels(base64.b64decode(parts[1]["image_url"]["url"].split(",", 1)[1])) == pixels(src))

    t = wait_for(lambda: (lambda x: x if b64s(x["item"], "text/plain") == text else None)(top_item()))
    check("history item has alt-text", t and b64s(t["item"], "text/plain") == text, t and t["item"].keys())
    check("history item has bundle", t and BUNDLE in t["item"])
    check("history item has image", t and "image/png" in t["item"])

    # 2. no token sent when none configured (server rejects -> no alt-text)
    set_settings(token="")
    n_before = len(requests())
    count_before = top_item()["count"]
    png2 = make_png("b.png", "blue", 43)
    copy_image(png2)
    wait_for(lambda: len(requests()) > n_before)
    time.sleep(1.5)
    err_look = wait_for(lambda: icon() == ["#d00000", "!"], 3)
    check("icon shows error look after failure", err_look, icon())
    check("icon restored ~5 s after failure", wait_for(lambda: icon() == ["#00aa00", "u"], 8), icon())
    reqs = requests()[n_before:]
    check("request made without token", len(reqs) == 1 and reqs[0]["auth"] is None, reqs and reqs[0]["auth"])
    blue = pixels(open(png2, "rb").read())
    t = wait_for(lambda: (lambda x: x if "image/png" in x["item"] and
                          pixels(base64.b64decode(x["item"]["image/png"])) == blue else None)(top_item()), 10) or top_item()
    check("failed request: image still saved to history",
          "image/png" in t["item"] and pixels(base64.b64decode(t["item"]["image/png"])) == blue,
          (count_before, t["count"], list(t["item"])))
    count_after_fail = t["count"]
    check("failed request: no alt-text formats", BUNDLE not in t["item"] and "text/plain" not in t["item"], list(t["item"]))
    check("failed request: clipboard untouched", BUNDLE not in clip_targets(), clip_targets())

    # 3. menu command regenerates alt-text for the selected (failed) item
    set_settings(token=TOKEN)
    cq("""selectedItems = function(){ return [0]; };
          selectedTab = function(){ return config('clipboard_tab'); };
          altText.generateForSelection();""")
    t = top_item()
    alt2 = b64s(t["item"], "text/plain") or ""
    check("menu command added alt-text to item", alt2.startswith("A red square") and BUNDLE in t["item"], list(t["item"]))
    check("menu command did not duplicate item", t["count"] == count_after_fail, (count_after_fail, t["count"]))
    check("menu command put item on clipboard", clip_get("text/plain").decode() == alt2)

    # 4. disabled -> no request
    set_settings(enabled=False)
    n_before = len(requests())
    copy_image(make_png("c.png", "green", 45))
    time.sleep(3)
    check("disabled: no request", len(requests()) == n_before, len(requests()) - n_before)
    check("disabled: clipboard untouched", BUNDLE not in clip_targets())
    set_settings(enabled=True)

    # 5. settings validation / URL handling
    out = cq("""print(JSON.stringify([
        altText.chatUrl('https://api.openai.com/v1'),
        altText.chatUrl('https://api.openai.com/v1/'),
        altText.chatUrl('http://localhost:11434/v1/chat/completions')]));""")
    check("chatUrl normalisation", json.loads(out) == [
        "https://api.openai.com/v1/chat/completions",
        "https://api.openai.com/v1/chat/completions",
        "http://localhost:11434/v1/chat/completions"], out)
finally:
    server.terminate()
    try:
        cq("iconColor(''); iconTag('');")
    except Exception:
        pass

print("\n%d failure(s)" % len(failures))
sys.exit(1 if failures else 0)
