# CopyQ alt-text plugin

A set of [CopyQ](https://hluk.github.io/CopyQ/) commands that notice images
copied to the clipboard, ask an OpenAI-compatible vision endpoint for alt-text,
and put the image back on the clipboard together with its alt-text.

After an image is copied, the clipboard (and the CopyQ history item) offers:

| Format | Contents |
| --- | --- |
| `image/png` etc. | the original image (unchanged) |
| `text/plain` | the alt-text, so pasting into a text field gives the description |
| `application/x-alt-text` | the alt-text (UTF-8), for apps that want it explicitly |
| `application/x-image-alttext+json` | the image and its alt-text in one document (below) |

```json
{
  "version": 1,
  "alt": "A bar chart of monthly sales, peaking in July.",
  "mime": "image/png",
  "image": "<base64 of the image bytes>",
  "model": "gpt-4o-mini",
  "created": "2026-12-22T21:40:00.000Z"
}
```

Works on Windows, macOS and Linux (tested with CopyQ 7.1 on Linux/X11).

## Install

With CopyQ running (needs Node.js):

```sh
node install.js
```

This builds `dist/copyq-alt-text.ini`, loads it into CopyQ, then sets up the
endpoint. It asks for:

- the endpoint URL, e.g. `http://myhost:11434/v1`;
- the API key, which is optional and hidden as you type;
- a model, picked from the list the server reports at `/v1/models`.

It then sends a small test image (a red circle) through CopyQ, using the same
path the plugin uses, and shows the alt-text it got back. Settings are saved
only if the test works, or if you confirm saving anyway. Press Enter at any
question to keep the current value.

Running it again updates the commands in place and keeps any enable/disable or
shortcut changes you made to them. Options:

- `--endpoint URL`, `--model NAME`, `--token KEY` set the endpoint
  non-interactively, for scripts. The key can also come from
  `$ALTTEXT_API_KEY`, which keeps it out of shell history.
- `--skip-test` saves without the test request.
- `--no-configure` leaves the endpoint settings alone.
- `--uninstall` removes the commands. Your `[altText]` settings are kept.
- `--copyq PATH` uses a specific copyq executable. You can also set `$COPYQ`.
  Otherwise the script looks on `PATH`, then in the default install locations
  on Windows (Program Files, per-user, Scoop), macOS (`/Applications/CopyQ.app`)
  and Linux (`/usr/bin`, snap, flatpak).

When stdin isn't a terminal and no endpoint flags are given, the endpoint
settings are left unchanged.

Restart CopyQ once after the first install. This is only strictly needed if
its Images plugin is disabled: the library then adds image formats to what
CopyQ watches, and that list is read at startup. To change the prompt, timeout
and the other options later, right-click an item in CopyQ and choose
**Alt-text: Settings** (or run `copyq altTextSettings`).

To install by hand instead, run `node build.js`, then in CopyQ open
**File > Commands/Global Shortcuts…** (F6), click **Load Commands…**, pick
`dist/copyq-alt-text.ini` and click **OK**. To update by hand, remove the four
commands first.

This adds four commands:

- **Alt-text: library**: a *Script* command holding the code. Other commands call it.
- **Alt-text: generate for copied images**: an *Automatic* command that runs for every new clipboard item.
- **Alt-text: generate for selected item**: a menu command that (re)generates alt-text for the selected history items, then copies the result.
- **Alt-text: Settings**: the settings dialog (also `copyq altTextSettings` from a terminal).

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Generate automatically | on | Turns the automatic command on or off. The menu command still works. |
| Endpoint URL | `https://api.openai.com/v1` | A base URL (`…/v1`) or the full `…/chat/completions` URL. For Ollama use `http://localhost:11434/v1`; LM Studio, vLLM, llama.cpp and OpenRouter work the same way. |
| Model | `gpt-4o-mini` | Must be a vision-capable model. |
| API token | empty | Sent as `Authorization: Bearer …` only when set. |
| Max tokens | 300 | |
| Timeout | 60 s | |
| Show popups | on | Shows the generated alt-text and any errors. |
| Prompt | a short alt-text prompt | Sent with the image. |

Settings live in the `[altText]` section of CopyQ's `copyq-scripts.ini`. The
**token is stored there in plain text**, and the dialog shows it unmasked,
because CopyQ dialogs have no password field.

## Behaviour notes

- Images are sent as `image/png`, falling back to `image/jpeg`, `image/webp` or `image/gif`.
- If the copied data already includes text (for example spreadsheet cells, which come as both text and an image), it is left alone so the text isn't replaced. Use the menu command to add alt-text to such items.
- While the endpoint is working (usually a few seconds), the original image stays on the clipboard. The history item is saved once the alt-text arrives.
- While a request is running, the CopyQ tray and window icon turns orange with a "…" badge. After a failure it turns red with a "!" badge for about 5 seconds. Your own icon colour and tag, if you set any, are restored afterwards.
- If you copy something else before the alt-text arrives, your new clipboard is not overwritten. The alt-text is still added to the image's history item.
- On an error (bad token, unreachable endpoint, timeout), the image is saved as usual without alt-text, and the error is shown in a popup and in CopyQ's log.
- HTTP requests use CopyQ's `NetworkRequest` when it exists (newer CopyQ). Otherwise they use `curl`, which ships with Windows 10+, macOS and Linux. With curl, the token is passed on stdin, never on the command line.
- CopyQ can run the automatic command more than once for a single copy. A lock in the temp directory lets only one request run at a time. The same clipboard content with the same endpoint, model and prompt reuses the last alt-text instead of sending a new request. After a failure, the same content isn't retried for 30 seconds. To force a new description, use the menu command.

## Development

```
src/lib.js              all logic (becomes the Script command)
build.js                writes dist/copyq-alt-text.ini
install.js              builds and installs/updates/uninstalls in a running CopyQ
configure.js            endpoint setup used by install.js (prompts, model list, test)
tests/unit.js           unit tests with a mocked CopyQ API: node tests/unit.js
tests/e2e.py            end-to-end test against a real CopyQ server (Linux/X11)
tests/fake_openai.py    fake /chat/completions server used by e2e.py
```

`tests/e2e.py` installs the plugin with `install.js` and changes the alt-text
settings, so run it against a **throwaway** CopyQ server. It also needs Node.js,
`xclip`, ImageMagick and curl:

```sh
Xvfb :77 &
export DISPLAY=:77 COPYQ_SETTINGS_PATH=/tmp/copyq-test/config
copyq &                      # throwaway server
COPYQ=copyq python3 tests/e2e.py
```

## License

MIT, see [LICENSE](LICENSE).
