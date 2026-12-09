# Home

The home page is the only public route. In the development server it shows the dev switcher and the React Router welcome block titled Labors.

## Sub-features

- `home-open` loads `/` with title `Labors`.
- `home-welcome` shows `What's next?` and a link named `React Router Docs`.
- `home-dev-bar` shows the dev switcher defaulting to `requester-1` when no cookie is sent.

## How to get to it (user POV)

- Open `http://127.0.0.1:<port>/`. The port is the file `state/port` under the verify root.
- There is no other link to this page in the app. The welcome links leave the site (`React Router Docs`, `Join Discord`).

## Driving it with verify-labors

Preconditions:

- `doctor.sh` printed `doctor ok`.
- Chrome was started by `launch.sh`.

- **Load the page.** Run `bash .cursor/skills/verify-labors/scripts/drive-home.sh` once. It runs `curl -sS -D "$OUT/home.hdr" -o "$OUT/home.html" -w '%{http_code}\n' "$BASE/"` and `node .cursor/skills/verify-labors/scripts/browser.mjs --state "$STATE" open --name home --url "$BASE/"`. HTTP status is `200`, the HTML contains `<title>Labors</title>` and `What&#x27;s next?`, and the Chrome snapshot title is `Labors`, `h1` is empty, the text includes `What's next?` and `React Router Docs`, and `#dev-user` is `requester-1`.
- **Screenshot.** The same script runs `node .cursor/skills/verify-labors/scripts/browser.mjs --state "$STATE" screenshot --name home --path "$OUT/home.png"`. The PNG is non-empty and shows the DEV bar and the welcome block.

## Gotchas

- The welcome markup has no `h1`. The document title is the stable heading.
- The HTML entity in the curl body is `What&#x27;s next?`. Chrome's inner text is `What's next?`.
- The dev switcher is only rendered when `import.meta.env.DEV` is true. A production `npm run start` build will not show it, and `/dev` will be 404.
- `open` clears cookies. A snapshot that already says `开发首页` means this was not a fresh target.
