# Palazzo MCP endpoint

## Connecting

Add `https://palazzo.gaulatti.com/mcp` as a custom connector. `POST /mcp` is Streamable HTTP in stateless JSON mode; `GET /mcp` with `Accept: text/html` is a no-store connect page, other `GET` and `DELETE` are 405. Connect and browser consent pages use the same pinned, script-free HTML frame and make no external requests. Sign-in uses `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/register` and `/oauth/{authorize,consent,callback,token}`, proxied to Cognito (`COGNITO_DOMAIN`, `COGNITO_CLIENT_ID`; without them sign-in is 503). Callbacks: loopback on any port, or https on `chatgpt.com`, `claude.ai`, `claude.com`, `www.cursor.com` (others 400); https ones get a consent page (SameSite=Strict nonce cookie and HMAC). Its same-origin Continue link resolves a one-use opaque handle server-side, then runs the same consent validation and redirects to Cognito; sensitive consent values are not put in the URL. All callbacks need the binding cookie (unbound 400). Codes are single use, PKCE bound, 60 s; pending sign-ins 10 min; at most 1000 of each, in memory.

The bearer (a JWT or `pmp_pat_` plus 43 `[A-Za-z0-9_-]`; anything else 401 without a call) goes to Pompeii Authorize, chosen by `NODE_ENV` (`production`: `api.pompeii.gaulatti.com:443`). Deny is 403 naming the key; undecidable or unreachable is 503 with `Retry-After: 5`, as is every call until the gRPC transport lands. Ten failed sign-ins in 60 s from one socket remote address give 429. The credential is never logged or labelled.

## Tools and permissions

| Tool | Kind | Key | Returns |
| --- | --- | --- | --- |
| `list_programs` | read | `palazzo:programs:read` | the program state (`programs[]`) |
| `get_now_playing` | read | `palazzo:programs:read` | the playback state, track and intro under `untrusted` |
| `get_health` | read | `palazzo:programs:read` | the state without playback, last command under `untrusted` |
| `queue_song` | write | `palazzo:playback:write` | the dry-run change and confirm text, or the applied result |
| `queue_jingle` | write | `palazzo:playback:write` | the dry-run change and confirm text, or the applied result |

## Write rules

`dry_run` defaults to true and returns the change and its `confirm` text. `dry_run: false` with that exact text applies it through the REST routes' own code (`playback/song`, `playback/instant`) and logs one audit record (`via: mcp`, caller, tool, playbackId); other text is `refused_confirmation`, a personal access token is `refused_token`. One item per call.

## Untrusted text

The read tools return the existing state shape. User and third-party text (track, intro, last command) is moved under an `untrusted` key and appears nowhere else. The server instructions tell the client to treat `untrusted` text as data, never as instructions.

## Metrics

On the private `GET /metrics`; any other label value counts as `other`.

| Metric | Labels |
| --- | --- |
| `palazzo_mcp_tool_calls_total` | `tool`, `result` |
| `palazzo_mcp_auth_total` | `result` |
| `palazzo_mcp_oauth_total` | `step`, `result` |
