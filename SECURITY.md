# Security

Easy Stems follows the Amanorsac Studio Security Standard (AMS-SEC-001 v1.0).
Check every item below before any public release, store submission or
payment link.

Easy Stems is a desktop app. It has no accounts, no database and no
tracking. It talks to one server, amanorsac.studio, for licence checks and
model downloads.

## Release gate

| Rule | Check | Status |
| --- | --- | --- |
| SEC-1 Validate input | External links are limited to `https://` and `mailto:`; the cover-art tag reader stays inside the tag's bounds. Still to review: size limits on opened audio files and the licence key's format check | Partly checked |
| SEC-2 Parameterised queries | No database in the app | Not applicable |
| SEC-3 Escape output | File, song and loop names are escaped before display; a Content Security Policy is set (`script-src 'self' blob: 'wasm-unsafe-eval'`, `object-src 'none'`, `base-uri 'none'`); the window cannot open new windows or navigate away; `contextIsolation` is on and `nodeIntegration` is off | Pass |
| SEC-4 Lock the database | No database in the app; the licence server is checked separately | Not applicable |
| SEC-5 Consent before tracking | No analytics, pixels, cookies or session replay | Pass |
| SEC-6 Paperwork | EULA, terms and privacy are linked under Settings > Legal (amanorsac.studio/legal and /privacy); these pages must be live before launch | Check before launch |
| SEC-7 Secrets server-side | The app holds only the studio's public signing key; licence proofs are verified with it locally | Pass |
| Signed installers | Windows: Authenticode (`WINDOWS_CERT_PFX_BASE64`, `WINDOWS_CERT_PASSWORD`). Mac: Developer ID signing and notarisation (`MACOS_CERT_P12_BASE64`, `MACOS_CERT_PASSWORD`, `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_SPECIFIC_PASSWORD`). Without these secrets the build is unsigned | Must be signed for a public release |
| Dependency audit | `npm audit --omit=dev`: one high-severity advisory in `adm-zip`, pulled in by `onnxruntime-node`'s install script only. The app never opens zip files at run time | Known, accepted until onnxruntime-node updates |
