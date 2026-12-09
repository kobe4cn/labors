# Dev session

The dev bar posts the selected user and language to `/dev/session`, stores them in the `labors_dev` cookie, and `/dev` renders that user. This is not phone login and it does not check a password.

## Sub-features

- `session-default` shows Requester 1 in English when no cookie is sent.
- `session-switch` chooses Worker 1 and 简体中文 and lands on `开发首页`.
- `session-invalid-user` keeps the previous user when `userId` is unknown, and still applies a valid language.
- `session-worker-route` shows that the Worker page link target is not registered.

## How to get to it (user POV)

- The bar is at the top of every development page, including `/` and `/dev`.
- The controls are the `User` select `#dev-user`, the `Language` select `#dev-lang`, and the submit button `Switch`.
- Choosing Worker 1 and 简体中文 and pressing `切换` (the same button after a Chinese session, or `Switch` before it) posts the form.
- `/dev` shows the current user and a link to that role's page.

## Driving it with verify-labors

Preconditions:

- `doctor.sh` printed `doctor ok`.
- No `labors_dev` cookie on the Chrome target. `open` clears cookies.

- **Open the default dev home.** Run `bash .cursor/skills/verify-labors/scripts/drive-dev-session.sh` once. Its curl of `$BASE/dev` with no cookie returns 200 and the body contains `Dev home` and `Requester 1`. The script then runs `node .cursor/skills/verify-labors/scripts/browser.mjs --state "$STATE" open --name dev --url "$BASE/dev"` and `screenshot --name dev --path "$OUT/before.png"`. `before.json` has `h1` `Dev home`, `lang` `en`, `user` `requester-1`, and a link `Requester page`.
- **Switch user and language.** The script runs `node .cursor/skills/verify-labors/scripts/browser.mjs --state "$STATE" submit-dev-session --name dev --user worker-1 --lang zh-CN --expect-h1 "开发首页" --out "$OUT/after.json"`, then screenshots `$OUT/after.png`. `after.json` has title `开发首页 · Labors`, `lang` `zh-CN`, `user` `worker-1`, text `工人 1（工人）`, and a link `工人页面`.
- **Confirm the cookie without the browser.** The script posts `userId=worker-1&lang=zh-CN` to `$BASE/dev/session` with `Content-Type: application/x-www-form-urlencoded` and `Referer: $BASE/dev`. The response is 302 and `Set-Cookie` `labors_dev` decodes to `{"userId":"worker-1","lang":"zh-CN"}`. A following `GET $BASE/dev` with that cookie contains `开发首页`. The visible user line is `工人 1（工人）`. The raw HTML inserts `<!-- -->` between the name, `（`, and the role; the script removes those markers before checking.
- **Invalid user id.** The script posts `userId=nobody&lang=en` with the cookie from the previous step. The next `GET /dev` contains `Dev home`. After removing the same `<!-- -->` markers, the current user is `Worker 1 (Worker)`.
- **Worker route.** The script curls `$BASE/dev/worker` with that cookie. The status file is `404`.

## Gotchas

- `/dev/session` GET is a redirect to `/dev`, not a form. The write is a POST.
- An unknown `userId` does not 400. The action keeps the previous user id.
- An unknown `lang` falls back to `en` (`resolveLang`). This drive does not submit an unknown lang.
- The role link (`Requester page`, `工人页面`) points at `/dev/requester`, `/dev/worker`, or `/dev/operator`. Those routes are not in `app/routes.ts`. Following the link is a 404, not a role home.
- The cookie is not a phone session. Do not report this feature as OTP login.
- React SSR inserts `<!-- -->` between adjacent text nodes in the current-user line. Assert the Chinese line after removing those markers, or use the browser inner text, which does not include them.
- Pressing the button before React hydrates still works: the form is a real POST and the browser does a full navigation. The helper waits for either the new `h1` or that navigation.
