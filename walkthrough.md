# Security Summary

**Reviewed Files**: 36
**Issues Resolved**: 10

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Proxy Host/Origin Spoofing & Arbitrary CORS Reflection | `server.js` | 124 | The reverse proxy overwrote `Host` with `127.0.0.1` and rewrote any `Origin` matching the attacker-controlled `Host`, then reflected the raw `Origin` in `Access-Control-Allow-Origin`. It also passed unverified `X-Forwarded-For` values that could bypass login rate-limiting. | High | Fixed | Added strict `Host` and `Origin` syntax, scheme, `ALLOWED_HOSTS`, and `ALLOWED_ORIGINS` validation before forwarding, restricted loopback wildcard origins to loopback-bound listeners, stripped CORS headers on disallowed origins, and normalized `X-Forwarded-For` unless trusted-proxy mode is enabled. |
| Default Private-Network Egress Exposure | `server.js`, `.env.example` | 115 | The entry server did not enable private-network egress blocking by default, letting `POST /api/net` reach `127.0.0.1`, LAN ranges, and cloud metadata endpoints (`169.254.169.254`). | High | Fixed | Enabled `blockPrivateNet: process.env.AGENTSYS_NET_DENY_PRIVATE !== '0'` by default in `server.js` and updated `.env.example` to `AGENTSYS_NET_DENY_PRIVATE=1`. |
| SSRF Bypass via Non-Canonical & IPv4-Mapped IPv6 | `.products/server/runtime/backend.js` | 262 | `privateAddress` only matched dotted-quad `::ffff:a.b.c.d` and simple `::1`/`::` strings, missing hex-normalized IPv4-mapped forms (`::ffff:7f00:1`), non-canonical loopback (`0:0:0:0:0:0:0:1`), NAT64 (`64:ff9b:1::`), 6to4 (`2002:7f00:1::`), Teredo (`2001::`), site-local (`fec0::/10`), and zone IDs (`%eth0`). `pinnedRequest` could also wait on unfinished 3xx redirect bodies. | High | Fixed | Implemented full 128-bit IPv6 hextet parsing (`parseIPv6`) in `privateAddress`, failing closed on zone IDs, malformed literals, mapped/translated IPv4, NAT64, Teredo, discard, and 6to4 private ranges, and closed upstream streams immediately on 3xx redirects or oversized `Content-Length` in `headless.js`. |
| Unauthenticated Request Target Normalization | `server.js`, `.products/server/server/api-server.js` | 238, 725 | Request targets were accepted without verifying origin-form paths starting with a single `/`, allowing protocol-relative (`//evil.com/...`) or backslash-containing paths into URL parsing and routing. | Medium | Fixed | Added strict origin-form path checks (`req.url.startsWith('/') && !req.url.startsWith('//') && !req.url.includes('\\')`) before `new URL` resolution in both servers. |
| Keep-Alive Stream Desynchronization on 413 | `.products/server/server/api-server.js` | 482 | Oversized request bodies paused the request stream to return HTTP `413` while keeping persistent connections open, leaving unread body bytes on keep-alive sockets. | Medium | Fixed | Added `Connection: close` to all `413` responses so persistent connections are torn down cleanly right after delivering the error JSON. |
| Session Cookie Attributes in Cross-Site HTTPS Iframes | `server.js`, `.products/server/server/api-server.js` | 91, 606 | Session cookies inside HTTPS cross-site frames could fall back to `SameSite=Strict`, and `auth/logout` hardcoded `SameSite=Strict` without `Secure`, causing broken or stale cookie clearing across HTTPS cross-site contexts. | Medium | Fixed | Updated `auth/logout` in `api-server.js` to match `SameSite` and `Secure` attributes, and added `ensureIframeHttpsCookie` in `server.js` to set `SameSite=None; Secure; Partitioned` on HTTPS cross-site frame responses. |
| Wildcard Glob Regular Expression Backtracking | `.products/server/runtime/core.js`, `.products/server/runtime/backend.js`, `.products/client/js/plugins.js` | 64, 304, 67 | Capability grants and network host allowlists converted wildcards into backtracking `new RegExp('^' + ... + '$')` patterns on user-defined strings. | Medium | Fixed | Replaced dynamic regex construction with a linear/non-backtracking iterative glob matcher (`globMatch`) across server core, backend host matching, and client capability checks. |
| Unvalidated `style` & `layout` on Workflow Import | `.products/server/runtime/routes.js` | 1769 | `importedDocument` copied `doc.style` and `doc.layout` verbatim without validating color strings or coordinate bounds, enabling stored CSS property payloads inside node/group colors. | Medium | Fixed | Enforced strict key allowlists, boolean checks, `#RRGGBB`/`#RRGGBBAA` color regex validation on `doc.style`, and finite coordinate/dimension bounds checks on `doc.layout` in `importedDocument`. |
| Unescaped & Unvalidated Client Rendering Sinks | `.products/client/js/canvas.js`, `.products/client/js/pages.js` | 207, 715, 901, 322, 1222 | `previewHTML` interpolated image `src` unescaped; node, group, and SVG preview colors were placed into `style=` without hex validation; numeric widget attributes (`rows`, `min`, `max`, `step`, `height`) were interpolated raw; `PAGES.ext` assigned string returns directly to `innerHTML`; and `nodeHTML` declared `stateHTML` below `head`. | High | Fixed | Escaped `src` in `previewHTML`, enforced `#RRGGBB`/`#RRGGBBAA` validation before CSS interpolation, sanitized numeric widget fields with `finiteNum`, routed extension page string returns through `PluginContent.decorate`, and moved `stateHTML` declaration before `head`. |
| Uncaught TypeError Removing Last Server Environment | `.products/client/js/pages.js` | 2102 | Deleting an active environment without another saved entry read `next.id` when `next` was `undefined`. | Low | Fixed | Added a null guard (`if (!next) return;`) before activating the replacement environment. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Node Worker Script Sandbox | `.products/server/headless.js` | Executes user Scripts inside an isolated `worker_threads` + `vm` realm with error wrapping so host globals and constructors never cross into untrusted scripts. |
| CSRF & Plugin Token Isolation | `.products/server/server/api-server.js` | Enforces `X-AgentSys: 1` header checks on cookie-authenticated mutations, timing-safe token comparison, per-IP sign-in throttling, and per-call server-side capability enforcement for plugin tokens. |
| Secret Storage & Redaction | `.products/server/server/file-store.js`, `.products/server/runtime/routes.js` | Stores secrets atomically with `0600` POSIX permissions, blocks `{{secret:...}}` placement in URLs, and redacts reflected secret values from upstream responses and error logs. |
| Client Plugin Iframe Isolation & HTML Sanitization | `.products/client/js/plugin-host.js` | Runs third-party client plugins inside opaque-origin sandboxed iframes and strips executable tags, event handlers, and unsafe URLs/CSS via `PluginContent.sanitize`. |

---

## PoC Verification

### Proxy Host/Origin Spoofing & CORS Reflection
#### Summary
| Field | Value |
|---|---|
| Issue Type | Host/Origin Validation Bypass & Cross-Origin Credential Exposure |
| Impact | High |
| Affected File | `server.js:124-205` |
| Test Scenario | `POST /api/projects` sent with spoofed `Host: evil.com`, `Origin: https://evil.com`, `X-AgentSys: 1`, and bearer token against `server.js` started with `HOST=127.0.0.1` and `ALLOWED_HOSTS=trusted.example,localhost`. |

#### How It Was Fixed
`proxyApi` now parses and validates `Host` and `Origin` headers against `ALLOWED_HOSTS`, `ALLOWED_ORIGINS`, request scheme (`https` vs `http`), and bind scope prior to rewriting headers for the local API hop, and strips disallowed CORS headers from upstream responses.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Malicious `POST /api/projects` reaches `server.js` HTTP listener | Routed to `proxyApi` after origin-form URL check |
| 2 | `parseHostHeader('evil.com')` succeeds syntactically; `ALLOWED_HOSTS.has('evil.com')` fails at `server.js:130` | Rejected with `403 Unexpected Host header` before forwarding |
| 3 | Response inspected for CORS headers | Returned `403` JSON with no `Access-Control-Allow-Origin` header |

#### Conclusion
**Fix Verified** - Spoofed `Host`/`Origin` pairs and untrusted cross-origin requests are blocked before reaching the internal API and never receive credentialed CORS headers.

---

### IPv6 SSRF Bypass & Default Private-Network Blocking
#### Summary
| Field | Value |
|---|---|
| Issue Type | Server-Side Request Forgery Filter Bypass & Missing Default Block |
| Impact | High |
| Affected File | `server.js:115`, `.products/server/runtime/backend.js:225-296` |
| Test Scenario | `POST /api/net` targeting `http://[::ffff:7f00:1]/`, `http://[::ffff:127.0.0.1]/`, `http://[0:0:0:0:0:0:0:1]/`, `http://[::ffff:a9fe:a9fe]/latest/meta-data/`, `http://[2002:7f00:1::]/`, `http://[64:ff9b:1::1]/`, `http://[2001::1]/`, `http://[fec0::1]/`, and default `http://169.254.169.254/latest/meta-data/` against `server.js`. |

#### How It Was Fixed
`server.js` now sets `blockPrivateNet: process.env.AGENTSYS_NET_DENY_PRIVATE !== '0'` by default, and `backend.js` parses every IPv6 literal into eight 16-bit words (`parseIPv6`), rejecting IPv4-mapped/translated private addresses, non-canonical loopback/unspecified forms, NAT64, Teredo, 6to4 private tunnels, site-local, and zone-scoped literals.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `POST /api/net` with `{"url":"http://[::ffff:7f00:1]/"}` enters `routes.js` | Calls `publicAddress('[::ffff:7f00:1]')` |
| 2 | `literalAddress` recognizes the literal and `privateAddress` invokes `parseIPv6('::ffff:7f00:1')` | Extracts embedded IPv4 `127.0.0.1` via `wordsToIpv4` |
| 3 | `ipv4Private('127.0.0.1')` returns `true` -> `publicAddress` returns `null` | Route returns `403 permission_denied` without making an outbound socket connection |

#### Conclusion
**Fix Verified** - All 9 IPv6 SSRF bypass vectors and default cloud-metadata targets returned HTTP `403`.

---

### Oversized Payload Keep-Alive Desynchronization (`413`)
#### Summary
| Field | Value |
|---|---|
| Issue Type | Persistent Connection Request Desynchronization |
| Impact | Medium |
| Affected File | `.products/server/server/api-server.js:482` |
| Test Scenario | `POST /api/auth/session` with `Content-Length: 100000` (exceeding 64 KB `AUTH_BODY_LIMIT`) over raw HTTP socket. |

#### How It Was Fixed
`failure()` in `api-server.js` sets `Connection: close` whenever returning status `413`, terminating the TCP connection after delivering the error response.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `readBody` checks declared `Content-Length > 65536` | Pauses `req` stream and rejects with `status: 413` |
| 2 | `failure(res, error)` handles rejection at `api-server.js:482` | Sets `Connection: close` and sends `413` JSON |
| 3 | Live test asserts response status & header | Status `413` with `connection: close` confirmed |

#### Conclusion
**Fix Verified** - Persistent connections are closed cleanly on `413` responses so trailing unread bytes cannot be parsed as a subsequent request.

---

### Wildcard Capability & Host Pattern ReDoS
#### Summary
| Field | Value |
|---|---|
| Issue Type | Algorithmic Complexity Denial of Service |
| Impact | Medium |
| Affected File | `.products/server/runtime/core.js:40-70`, `.products/server/runtime/backend.js:304`, `.products/client/js/plugins.js:50` |
| Test Scenario | Evaluating `capabilityAllows(['net.fetch:' + 'a*'.repeat(25) + 'b'], 'net.fetch:' + 'a'.repeat(40) + 'c')`. |

#### How It Was Fixed
Replaced `new RegExp` wildcard expansion with an iterative two-pointer glob matcher (`globMatch`) that performs zero backtracking.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Pattern with 25 repeated `*` wildcards passed to `capabilityAllows` | Routed to `globMatch` |
| 2 | Two-pointer scan tracks only the latest wildcard position | Rejects mismatch deterministically |
| 3 | Measured runtime on input | Completed in `0.151 ms` returning `false` |

#### Conclusion
**Fix Verified** - Multi-wildcard capability and host patterns evaluate in sub-millisecond time without regex backtracking.

---

### Workflow Import CSS & Client Rendering Hardening
#### Summary
| Field | Value |
|---|---|
| Issue Type | Stored CSS/Attribute Injection & Unsanitized Extension HTML |
| Impact | High |
| Affected File | `.products/server/runtime/routes.js:1769`, `.products/client/js/canvas.js:20-21,207,715,901,1065`, `.products/client/js/pages.js:322,1222,2102` |
| Test Scenario | `POST /api/projects/{id}/workflows/import` submitting a workflow with `doc.style.n1.color = "#ffffff;background-image:url(https://evil.example)"`, plus client bundle rendering checks. |

#### How It Was Fixed
`importedDocument` strictly validates `doc.style` keys/booleans/hex colors and `doc.layout` numeric bounds on the server; client templates additionally verify hex colors, escape image `src`, coerce numeric widget attributes with `finiteNum`, sanitize raw string extension page outputs through `PluginContent.decorate`, and guard empty environment lists on removal.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Crafted workflow import JSON hits `POST /api/projects/{id}/workflows/import` | Dispatched to `importedDocument` |
| 2 | `doc.style` loop checks `COLOR.test(entry.color)` (`routes.js:1778`) | Rejects CSS payload with `400 invalid_request` |
| 3 | Client bundle rebuilt via `node .products/client/tools/build.js` and tested | All 102 client unit tests pass across 22 suites |

#### Conclusion
**Fix Verified** - Malicious workflow `style`/`layout` imports are rejected server-side (`400`) and client rendering paths enforce strict escaping, numeric coercion, and HTML sanitization.
