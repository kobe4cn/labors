# Home

The home page is the only public route. It shows a short welcome block titled "Welcome to Labors", one intro sentence, and a "Log in" link to `/login` (#572). All copy comes from the i18n dictionaries and follows the language preference.

## Sub-features

- `home-open` loads `/` with title `Labors`.
- `home-login-link` shows an `h1` "Welcome to Labors" and a link named `Log in` pointing to `/login`.

## How to get to it (user POV)

- Open `http://127.0.0.1:<port>/`. The port is the file `state/port` under the verify root.
- There is no other link to this page in the app. The only link on it goes to `/login`.

## Driving it with verify-labors

Preconditions:

- `doctor.sh` printed `doctor ok`.
- Chrome was started by `launch.sh`.

- **Load the page.** Run `bash .cursor/skills/verify-labors/scripts/drive-home.sh` once. It runs `curl -sS -D "$OUT/home.hdr" -o "$OUT/home.html" -w '%{http_code}\n' "$BASE/"` and `node .cursor/skills/verify-labors/scripts/browser.mjs --state "$STATE" open --name home --url "$BASE/"`. HTTP status is `200`, the HTML contains `<title>Labors</title>` and `Welcome to Labors`, and the Chrome snapshot title is `Labors`, `h1` is `Welcome to Labors`, and the text includes `Log in` and not `React Router`.
- **Screenshot.** The same script runs `node .cursor/skills/verify-labors/scripts/browser.mjs --state "$STATE" screenshot --name home --path "$OUT/home.png"`. The PNG is non-empty and shows the welcome block.

## Gotchas

- `open` clears cookies, so the home snapshot always renders in English and never inherits a session or language from an earlier drive.
- The template welcome block (React Router logos, "What's next?") was removed in #572; do not assert on it.
