# Home

The home page is the only public route. It shows the React Router welcome block titled Labors.

## Sub-features

- `home-open` loads `/` with title `Labors`.
- `home-welcome` shows `What's next?` and a link named `React Router Docs`.

## How to get to it (user POV)

- Open `http://127.0.0.1:<port>/`. The port is the file `state/port` under the verify root.
- There is no other link to this page in the app. The welcome links leave the site (`React Router Docs`, `Join Discord`).

## Driving it with verify-labors

Preconditions:

- `doctor.sh` printed `doctor ok`.
- Chrome was started by `launch.sh`.

- **Load the page.** Run `bash .cursor/skills/verify-labors/scripts/drive-home.sh` once. It runs `curl -sS -D "$OUT/home.hdr" -o "$OUT/home.html" -w '%{http_code}\n' "$BASE/"` and `node .cursor/skills/verify-labors/scripts/browser.mjs --state "$STATE" open --name home --url "$BASE/"`. HTTP status is `200`, the HTML contains `<title>Labors</title>` and `What&#x27;s next?`, and the Chrome snapshot title is `Labors`, `h1` is empty, and the text includes `What's next?` and `React Router Docs`.
- **Screenshot.** The same script runs `node .cursor/skills/verify-labors/scripts/browser.mjs --state "$STATE" screenshot --name home --path "$OUT/home.png"`. The PNG is non-empty and shows the welcome block.

## Gotchas

- The welcome markup has no `h1`. The document title is the stable heading.
- The HTML entity in the curl body is `What&#x27;s next?`. Chrome's inner text is `What's next?`.
- `open` clears cookies, so the home snapshot never inherits a session or language from an earlier drive.
