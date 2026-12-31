# coda-runner

The program that actually makes the video. It asks Coda "is there a render job for my project?", downloads the sources, runs FFmpeg, delivers the file, and reports back. It has no dependencies except Node 22 and FFmpeg.

```
RUNNER_PROJECTS=demo CODA_URL=https://coda-staging.<you>.workers.dev RUNNER_TOKEN=<token> node bin/coda-runner.mjs
```

| Variable | Required | Meaning |
|---|---|---|
| `CODA_URL` | yes | Your Coda Worker URL. |
| `RUNNER_TOKEN` | yes | The `RUNNER_TOKEN` secret you set on the Worker. It only works on runner routes. |
| `RUNNER_PROJECTS` | yes | Comma-separated project ids to watch. |
| `OUTPUT_COMMAND` | no | Command that uploads the finished file and prints its public URL as the last line. It receives `CODA_OUTPUT_FILE`, `CODA_PROJECT`, `CODA_JOB`, `CODA_KIND`. Example: `rclone copyto "$CODA_OUTPUT_FILE" remote:renders/$CODA_JOB.mp4 && rclone link remote:renders/$CODA_JOB.mp4`. Without it the file stays in `OUT_DIR` (default `./out`) and is reported as a `file://` address. |
| `FFMPEG` | no | Path to ffmpeg (default `ffmpeg`). |
| `RUNNER_ID` | no | Name shown on jobs (default hostname and pid). |
| `POLL_SECONDS` / `LEASE_SECONDS` | no | Poll interval (5) and job lease (90). |
| `ALLOW_LOCAL` | no | `1` lets plans point at local files or `http://127.0.0.1`. For testing only. |

Run one pass and exit: `node bin/coda-runner.mjs --once`. Container: `docker build -t coda-runner . && docker run --rm -e CODA_URL=... -e RUNNER_TOKEN=... -e RUNNER_PROJECTS=demo coda-runner`.

Security: the runner only downloads public `https` URLs (no private or link-local addresses, no credentials, redirects are re-checked hop by hop), never puts names from a project into FFmpeg's command line, and passes file paths as arguments, never through a shell. `OUTPUT_COMMAND` is the one place a shell is used, and only you control it.

Tests: `npm test` (the real-render tests need ffmpeg and are skipped without it).
