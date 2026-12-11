# Upload type policy (CASA ASVS 5.2.1)

ASVS 5.2.1: "Protect against malicious file uploads by limiting uploads to
expected file types and preventing direct execution of uploaded content."

One module decides every upload: `apps/api/src/shared/upload-type-policy.ts`.
Every API route that takes file bytes calls it before it stores or forwards
them. Its decision logic has one test file:
`apps/api/src/shared/upload-type-policy.test.ts`
(`pnpm --filter kortix-api test src/shared/upload-type-policy.test.ts`).

## The decision

`checkUploadType({ filename, mime, head })` reads the name, the declared
Content-Type and the first 64 KiB of the bytes. In order:

1. **Blocked name or type.** An extension in `BLOCKED_EXTENSIONS` (Windows,
   macOS, Linux, mobile, Java, WebAssembly programs and installers, and the
   Windows formats that run on a double-click: `.exe .dll .msi .dmg .pkg .app
   .so .deb .rpm .apk .ipa .jar .wasm .vbs .hta .lnk .reg .scr …`) or a
   declared MIME type in `BLOCKED_MIME_TYPES`. Code `upload_type_blocked`.
2. **Program content.** `detectProgram` reads the magic bytes: Windows PE and
   DOS executables, ELF, Mach-O (thin and universal), Java classes,
   WebAssembly, Windows Installer (OLE root CLSID), Debian/ar, RPM, Apple xar,
   Windows cabinets, shortcuts, Chrome extensions, compiled help. Refused
   whatever the name says (an ELF named `photo.png`). Code
   `upload_type_blocked`.
3. **Allowlist.** The extension (or, without one, the declared MIME type)
   names an entry of `UPLOAD_TYPES`: images, audio, video, documents (PDF,
   Office, OpenDocument, iWork, EPUB, RTF, email), text and source code,
   JSON/YAML/TOML/XML/CSV, archives, fonts, data files, 3D and design files.
   A binary entry accepts only bytes with its magic signature; a text entry
   accepts only text (no NUL byte, or a UTF-16/32 byte-order mark). A raster
   image, audio or video file whose bytes are another allowed format of the
   same kind (a JPEG named `.png`) is stored as the format its bytes are. Any
   other contradiction: code `upload_content_mismatch`.
4. **Unknown extension.** Accepted only when the bytes are plain text
   (`Dockerfile`, `LICENSE`, a source file in any language) or carry a strong
   allowlisted signature. Unknown binary content: code
   `upload_type_not_allowed`.

The stored MIME type is the allowlist entry's, never the client's
Content-Type. A refusal answers HTTP 415 with
`{ "error": <message>, "message": <message>, "code": <code> }`. The message
names the file: "Could not upload x.exe. Kortix does not accept programs or
installers."

## Scripts, HTML and SVG

They are text, and they are accepted. In an agent workspace a `.sh`, `.ps1`,
`.bat`, `.py`, `.html` or `.svg` file is a document to read or edit. The API
never executes an uploaded file, and every route that serves stored bytes
back keeps them from running as a page on a Kortix origin:

| Read route | Headers |
|---|---|
| `GET …/sessions/{sid}/attachments/{id}` | `Content-Disposition: attachment`, `nosniff`, CSP `default-src 'none'; sandbox` |
| `GET /v1/drives/{driveId}/files/content` | `application/octet-stream`, `nosniff` |
| `GET …/files/raw` (repository) | `application/octet-stream`, `nosniff` |
| `GET /v1/p/{sandbox}/8000/file/raw` | `nosniff`; HTML, SVG and XML also get CSP `sandbox` (`hardenDaemonFileRead`) |
| `GET …/channels/{slack,teams}/file` | `Content-Disposition: attachment`, `nosniff`, CSP `sandbox` |
| `/v1/artifacts/…` (HTML artifacts) | `nosniff`, CSP `sandbox allow-scripts …`: an opaque origin, no Kortix cookies or storage |

## Surfaces

`P` = `/v1/{projects|workspaces}/{workspaceId}`.

| Surface | Route | Where the check runs |
|---|---|---|
| Chat attachment (direct) | `POST P/attachments`, signed PUT, `POST P/attachments/{id}/complete` | name at create, bytes at complete (`projects/prompt-attachment-upload.ts`); a refused object is deleted |
| Chat attachment (chunked) | `PUT P/attachments/{id}/chunks/{n}`, complete | bytes at complete (`projects/prompt-attachment-chunks.ts`) |
| Session attachment | `POST P/sessions/{sid}/attachments` | `projects/routes/session-attachments.ts` |
| Inline `data:` file parts | `POST P/sessions`, `POST P/sessions/{sid}/prompts` | `projects/session-lifecycle/prompt-parts.ts` |
| Files/Drive (one request) | `PUT /v1/drives/{driveId}/files/content` | name before the body, bytes after (`drives/routes.ts`) |
| Files/Drive (block upload) | `POST …/files/upload`, `PUT …/blocks/{sha}`, `POST …/commit` | name at plan; the first block is always requested and checked; a deduplicated first block is checked after commit and the file removed when refused |
| Workspace files of a session | `POST /v1/p/{sandbox}/8000/file/upload`, `/file/append`, `/file/rename` (web, mobile, `kortix sessions cp`) | `sandbox-proxy/upload-type-gate.ts` at both proxy edges |
| Artifacts | `POST P/artifacts`, `PUT P/artifacts/{id}`, restore | every file, `artifacts/service.ts` `encodeFiles` |
| App archives | `POST P/apps/artifacts`, signed PUT, `POST …/finalize` | bytes must be gzip at finalize (`apps/artifacts.ts`); a refused object is deleted |
| Workspace logo and icon | `POST /v1/accounts/{id}/branding/assets/{kind}` | the policy, then the narrower PNG/JPEG/WebP/ICO/safe-SVG check (`accounts/branding.ts`) |
| Connector attachments | `POST /v1/connectors/attachments` (+ project form) | `connectors/routes/gateway.ts` |
| Slack and Teams file posts | `POST P/channels/{slack,teams}/file/upload` | every file before any provider call |
| Telegram, Discord, phone inbound | channel webhooks | a refused file is left out and the agent gets a note (`channels/core/conversation.ts`) |
| iMessage inbound | Bot line webhook | `projects/lib/bots/imessage.ts` |
| Dictation | `POST P/dictation` | audio allowlist plus the policy (`projects/dictation/transcribe.ts`) |
| Repository file edit | `PUT P/files/content` | `projects/routes/project-files.ts` |

## Not checked, and why

| Path | Why |
|---|---|
| Session drive sync and session log blobs (`P/sessions/{sid}/drive-sync/*`, `…/log/blobs/*`) | The session's own box replicates its workspace with a sandbox credential. No person uploads there, and an older daemon treats an unexpected 415 as a fatal sync error. The person's upload into the workspace is checked at the proxy. |
| Profile avatars | The browser writes to the Supabase bucket `avatars` directly. The bucket allows `image/png`, `image/jpeg`, `image/gif`, `image/webp` up to 5 MiB, with RLS per user. |
| `git push` / `kortix ship` | Source control of the workspace's own repository. |
| Kortix Capture devices | The device writes to S3 with scoped STS credentials. |
| LLM gateway, connector call arguments, inbound email | Forwarded to a provider or parsed; not stored as an upload. |

## Change the policy

1. Edit `UPLOAD_TYPES`, `BLOCKED_EXTENSIONS`, `BLOCKED_MIME_TYPES` or
   `SIGNATURES` in the module. The module throws at load when an extension is
   listed twice or is both allowed and blocked.
2. Add a case to the test file and run it.
3. A new upload route calls `assertUploadType` (or `checkUploadType`) before
   it stores the bytes, lists 415 in its `errors(...)`, and gets a row in the
   Surfaces table above.
