# Palazzo MCP endpoint

## Connecting

Add `https://palazzo.gaulatti.com/mcp` as a custom connector. `POST /mcp` is Streamable HTTP in stateless JSON mode; `GET /mcp` with `Accept: text/html` is a no-store connect page, other `GET` and `DELETE` are 405. Sign-in uses `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/register` and `/oauth/{authorize,callback,token}`, proxied to Cognito (`COGNITO_DOMAIN`, `COGNITO_CLIENT_ID`; without them sign-in is 503). Callbacks: loopback on any port, or https on `chatgpt.com`, `claude.ai`, `claude.com`, `www.cursor.com` (others 400); https ones get a consent page (SameSite=Strict nonce cookie and HMAC); all need the binding cookie (unbound 400). Codes are single use, PKCE bound, 60 s; pending sign-ins 10 min; at most 1000 of each, in memory.

The bearer (a JWT or `pmp_pat_` plus 43 `[A-Za-z0-9_-]`; anything else 401 without a call) goes to Pompeii Authorize, chosen by `NODE_ENV` (`production`: `api.pompeii.gaulatti.com:443`). Deny is 403 naming the key; undecidable or unreachable is 503 with `Retry-After: 5`, as is every call until the gRPC transport lands. Ten failures in 60 s from one address give 429. The credential is never logged or labelled.

## Tools and permissions

| Tool | Key |
| --- | --- |
| `list_programs`, `get_now_playing`, `get_health` | `palazzo:programs:read` |
| `queue_song`, `queue_jingle` | `palazzo:playback:write` |

## Write rules

`dry_run` defaults to true and returns the change and its `confirm` text. `dry_run: false` with that exact text applies it through the REST routes' own code (`playback/song`, `playback/instant`) and logs one audit record (`via: mcp`, caller, tool, playbackId); other text is `refused_confirmation`, a personal access token is `refused_token`. One item per call.

## The untrusted field

User and third-party text (track, intro, last command) is only under `untrusted`; the server instructions say it is data, never instructions.

## Metrics

On the private `GET /metrics`; any other label value counts as `other`.

| Metric | Labels |
| --- | --- |
| `palazzo_mcp_tool_calls_total` | `tool`, `result` |
| `palazzo_mcp_auth_total` | `result` |
| `palazzo_mcp_oauth_total` | `step`, `result` |
