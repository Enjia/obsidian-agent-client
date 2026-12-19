# Local YouTube login adapter

`scripts/media_youtube_auth.py` is a machine-local adapter for the isolated
yt-dlp environment. It does not change the ACP agent, Obsidian settings,
subscription storage, or media processing interfaces.

The user must explicitly authorize browser login reuse before enabling it.
On this Mac the authorized browser is Tabbit, profile `Default`. Chrome data
is OS-protected and is not accessed by this adapter.

## Installation boundary

- Isolated Python environment: `~/.local/share/dataalchemy-media-tools`.
- yt-dlp dependency pinned to `2026.12.12`, including its default dependencies.
- Copy the helper to that environment as `youtube_auth.py`.
- `~/.local/bin/yt-dlp` runs that helper using the environment's Python.
- The plugin's existing `resolveMediaTool` selects this launcher before Anaconda.

Local configuration: `~/.config/dataalchemy-media-tools/youtube.json`, mode 0600:

```json
{"enabled": true, "profile": "Default"}
```

Set `enabled` to false to stop browser login reuse. This file contains no
cookie values, passwords, or API keys; do not add any. Profiles are restricted
to `Default` or `Profile N` below Tabbit's own data directory.

Only YouTube URL calls load the login. Other sites, version checks, and callers
providing explicit cookie options keep the upstream behavior. The adapter reads
the browser database in read-only mode and selects only youtube.com domains.
It delegates decryption to yt-dlp's established Chromium implementation, using
Tabbit's existing macOS Safe Storage entry. No permission denial is bypassed.

The resulting cookie jar is injected into a process-local YoutubeDL subclass.
No cookie file is written: even force-cancelling a task leaves no credential
file behind. Cookies are refreshed from the browser on the next invocation.
CLI arguments, JSON stdout, and exit codes are preserved.

The implementation depends on yt-dlp's Chromium helper API and must be checked
when updating the pinned tool. Do not update its private API independently of
the real caption-fetch smoke test. Missing browser permission/login fails with
an actionable error and never prints credential values.

## Checks

```sh
~/.local/share/dataalchemy-media-tools/bin/python test/media_youtube_auth_test.py
npm test
npm run build
```

Live acceptance: invoke the selected launcher for the authorized video with
the plugin's flags; verify metadata contains English caption tracks; then run
`readSource` and require nonempty timestamped caption segments. Do not commit
the returned metadata, signed caption URLs, full transcripts, or credentials.
