# ASVS reference for the security review

Source: OWASP Application Security Verification Standard (ASVS) 5.0.0,
https://github.com/OWASP/ASVS (license CC BY-SA 4.0).
This file holds no ASVS text. It holds only the section IDs, the requirement
IDs of level 1 and level 2, and our own check hints.
Read the requirement text at the source.

## Use
- Check the diff against level 1 and level 2. Level 3 is out of scope.
- A section applies only when the diff matches its **Applies when** cell.
- A section that does not apply is `n/a`. It gives no finding.
- A section marked **audit** checks documentation or process. The repo audit
  checks it. The security review of one diff does not.
- Each finding names one section ID, for example `V1.2`.

## Sections

| ID | L1 | L2 | Applies when | Check hints |
|---|---|---|---|---|
| V1.1 | - | 1.1.1-1.1.2 | the diff decodes input or encodes output | Decode once, before validation. Encode at the last step. |
| V1.2 | 1.2.1-1.2.5 | 1.2.6-1.2.9 | the diff builds HTML, URLs, SQL, shell commands, queries, or paths from data | Use parameters or argument arrays. No string concatenation into an interpreter. |
| V1.3 | 1.3.1-1.3.2 | 1.3.3-1.3.11 | the diff renders user HTML or SVG, evaluates code, builds templates, fetches URLs from input, or sends mail | No `eval`. No template from input. Allowlist for outgoing URLs (SSRF). |
| V1.4 | - | 1.4.1-1.4.3 | the diff uses unmanaged memory or native code | Check bounds and integer overflow. Free memory once. |
| V1.5 | 1.5.1 | 1.5.2 | the diff parses XML, YAML, or serialized objects from outside | Disable external entities. No type-driven deserialization of input. |
| V2.1 | 2.1.1 | 2.1.2-2.1.3 | audit | |
| V2.2 | 2.2.1-2.2.2 | 2.2.3 | the diff reads input from a user, a file, an issue, or a network | Validate type, range, and length on the trusted side. |
| V2.3 | 2.3.1 | 2.3.2-2.3.4 | the diff adds a multi-step flow, a limit, or a shared resource | Keep the step order. Use a transaction or a lock for shared state. |
| V2.4 | - | 2.4.1 | the diff adds an endpoint or a command that others can call often | Rate limit or cap the calls. |
| V3.2 | 3.2.1-3.2.2 | - | the diff serves content to a browser | Show text as text, not as HTML. |
| V3.3 | 3.3.1 | 3.3.2-3.3.4 | the diff sets cookies | Set `Secure`, `HttpOnly`, and `SameSite`. |
| V3.4 | 3.4.1-3.4.2 | 3.4.3-3.4.6 | the diff serves web pages | Set HSTS, CSP, and the other browser headers. |
| V3.5 | 3.5.1-3.5.3 | 3.5.4-3.5.5 | the diff adds CORS rules, state-changing requests, or `postMessage` | No state change on GET. Check the origin. |
| V3.7 | - | 3.7.1-3.7.2 | the diff adds client-side technology or redirects | No open redirect to another host. |
| V4.1 | 4.1.1 | 4.1.2-4.1.3 | the diff adds an HTTP API | Correct `Content-Type`. Trust proxy headers only from the proxy. |
| V4.2 | - | 4.2.1 | the diff parses HTTP messages itself | One rule for the message length in all parts. |
| V4.3 | - | 4.3.1-4.3.2 | the diff adds GraphQL | Limit the query depth and cost. |
| V4.4 | 4.4.1 | 4.4.2-4.4.4 | the diff adds a WebSocket | Use TLS. Check the origin and the session. |
| V5.1 | - | 5.1.1 | audit | |
| V5.2 | 5.2.1-5.2.2 | 5.2.3 | the diff accepts files or archives | Limit the size. Check the type. Limit archive extraction. |
| V5.3 | 5.3.1-5.3.2 | - | the diff stores files or builds file paths from data | No path traversal. Never run uploaded files. |
| V5.4 | - | 5.4.1-5.4.3 | the diff serves files or uses names from input | Ignore or clean names from input. |
| V6.1 | 6.1.1 | 6.1.2-6.1.3 | audit | |
| V6.2 | 6.2.1-6.2.8 | 6.2.9-6.2.12 | the diff handles passwords | No silent truncation. Check against breached passwords. |
| V6.3 | 6.3.1-6.3.2 | 6.3.3-6.3.4 | the diff adds or changes login | Limit attempts. No default accounts. |
| V6.4 | 6.4.1-6.4.2 | 6.4.3-6.4.4 | the diff adds account recovery or a reset | Recovery is not weaker than login. |
| V6.5 | - | 6.5.1-6.5.5 | the diff adds a second factor | Codes are single use and expire. |
| V6.6 | - | 6.6.1-6.6.3 | the diff sends codes by mail, SMS, or push | Limit the code life and the attempts. |
| V6.8 | - | 6.8.1-6.8.4 | the diff logs users in through an identity provider | Bind the user to the provider and its user ID. |
| V7.1 | - | 7.1.1-7.1.3 | audit | |
| V7.2 | 7.2.1-7.2.4 | - | the diff creates or checks sessions | Check tokens on the server. Use random tokens. New token at login. |
| V7.3 | - | 7.3.1-7.3.2 | the diff sets session lifetimes | Set an idle and an absolute timeout. |
| V7.4 | 7.4.1-7.4.2 | 7.4.3-7.4.5 | the diff adds logout or account changes | End the session on the server. |
| V7.5 | - | 7.5.1-7.5.2 | the diff changes sensitive account data | Ask for the login again. |
| V7.6 | - | 7.6.1-7.6.2 | the diff uses federated sessions | Align the session life with the provider. |
| V8.1 | 8.1.1 | 8.1.2 | audit | |
| V8.2 | 8.2.1-8.2.2 | 8.2.3 | the diff reads or changes data that has an owner | Check access on the server for each object and each field. |
| V8.3 | 8.3.1 | - | the diff adds an operation | Check the permission at the trusted layer. |
| V8.4 | - | 8.4.1 | the diff touches data of more than one tenant | No access across tenants. |
| V9.1 | 9.1.1-9.1.3 | - | the diff reads JWTs or other signed tokens | Check the signature. Allow only expected algorithms. No `none`. |
| V9.2 | 9.2.1 | 9.2.2-9.2.4 | the diff reads token claims | Check expiry, audience, and type. |
| V10.1 | - | 10.1.1-10.1.2 | the diff uses OAuth or OIDC | Send tokens only to the parts that need them. |
| V10.2 | - | 10.2.1-10.2.2 | the diff is an OAuth client | Use PKCE and `state`. |
| V10.3 | - | 10.3.1-10.3.4 | the diff accepts OAuth access tokens | Check the audience and the scope. |
| V10.4 | 10.4.1-10.4.5 | 10.4.6-10.4.11 | the diff is an OAuth authorization server | Exact redirect URIs. Codes are single use. |
| V10.5 | - | 10.5.1-10.5.5 | the diff is an OIDC client | Check the ID token and the nonce. |
| V10.6 | - | 10.6.1-10.6.2 | the diff is an OpenID provider | Exact allowlist of post-logout redirects. |
| V10.7 | - | 10.7.1-10.7.3 | the diff asks the user for consent | Show what the client gets. |
| V11.1 | - | 11.1.1-11.1.2 | audit | |
| V11.2 | - | 11.2.1-11.2.3 | the diff adds cryptography | Use a known library. No own crypto. |
| V11.3 | 11.3.1-11.3.2 | 11.3.3 | the diff encrypts data | No ECB. Use authenticated encryption. |
| V11.4 | 11.4.1 | 11.4.2-11.4.4 | the diff hashes data or passwords | No MD5 or SHA-1 for security. Slow hash for passwords. |
| V11.5 | - | 11.5.1 | the diff makes tokens, IDs, or secrets | Use a cryptographic random source, not `Math.random`. |
| V11.6 | - | 11.6.1 | the diff uses public keys | Use current algorithms and key sizes. |
| V12.1 | 12.1.1 | 12.1.2-12.1.3 | the diff configures TLS | Current TLS only. Check certificates. |
| V12.2 | 12.2.1-12.2.2 | - | the diff adds an external endpoint | HTTPS only, with a trusted certificate. |
| V12.3 | - | 12.3.1-12.3.4 | the diff calls other services | Use TLS and check the certificate. Never turn off the check. |
| V13.1 | - | 13.1.1 | audit | |
| V13.2 | - | 13.2.1-13.2.5 | the diff connects to backend services | Least privilege. No default credentials. Allowlist the targets. |
| V13.3 | - | 13.3.1-13.3.2 | the diff uses secrets | No secrets in code, logs, or commits. Read them from a secret store or the environment. |
| V13.4 | 13.4.1 | 13.4.2-13.4.5 | the diff changes deploy, debug, or server settings | No debug mode, directory listing, or `.git` in production. |
| V14.1 | - | 14.1.1-14.1.2 | audit | |
| V14.2 | 14.2.1 | 14.2.2-14.2.4 | the diff handles personal or sensitive data | No sensitive data in URLs. No send to third parties. |
| V14.3 | 14.3.1 | 14.3.2-14.3.3 | the diff stores data in the browser | Clear it at logout. No secrets in browser storage. |
| V15.1 | 15.1.1 | 15.1.2-15.1.3 | audit | |
| V15.2 | 15.2.1 | 15.2.2-15.2.3 | the diff adds a dependency or a slow operation | No dependency with known holes. Limit work per request. |
| V15.3 | 15.3.1 | 15.3.2-15.3.7 | the diff returns objects, binds input to objects, or follows URLs | Return only needed fields. No mass assignment. No prototype pollution. Strict comparison. |
| V16.1 | - | 16.1.1 | audit | |
| V16.2 | - | 16.2.1-16.2.5 | the diff writes logs | Log when, where, who, and what. No secrets in logs. |
| V16.3 | - | 16.3.1-16.3.4 | the diff adds login, access checks, or security controls | Log failures of login and access checks. |
| V16.4 | - | 16.4.1-16.4.3 | the diff writes data from outside to logs | Encode it. No log injection through new lines. |
| V16.5 | - | 16.5.1-16.5.3 | the diff handles errors | Generic error text to users. Fail closed. Do not swallow errors. |
| V17.1 | - | 17.1.1 | the diff runs a TURN server | Block relay to internal addresses. |
| V17.2 | - | 17.2.1-17.2.4 | the diff handles WebRTC media | Use current DTLS and SRTP. |
| V17.3 | - | 17.3.1-17.3.2 | the diff adds WebRTC signaling | Limit and validate signaling messages. |

Sections with only level 3 requirements are not in this file: V3.1, V3.6, V6.7, V11.7, and V15.4.
