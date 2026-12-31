# Rendering: how it works and how to set it up

## Why it is built this way
A Cloudflare Worker cannot run FFmpeg, and rendering is heavy, so Coda splits the job in three:

1. **Coda decides what to render.** `compilePlan` flattens the timeline into a plain *render plan*: for each clip, the source URL, where to start in the source, how long, where it sits on the timeline, its volume and stacking order. All times are in seconds. The plan knows nothing about tracks, ops or revisions, so any renderer can use it.
2. **Coda keeps the job list.** Each project's Durable Object has a table of render jobs: waiting for approval, queued, running, done, failed or canceled.
3. **A runner does the work.** `coda-runner` is a small program that runs on any machine with FFmpeg. It **pulls** jobs from Coda (Coda never calls it), renders, and reports back.

Pull beats push here because the runner can live anywhere (your laptop now, a server or Cloudflare Containers later) without opening a port or giving Coda credentials to reach it. Moving hosts changes one setting, not the product.

## What the pieces do
- **Preview** renders at 854x480 with a fast preset so you can check an edit quickly. **Master** renders at 1920x1080 with a slower, higher quality preset.
- A video clip plays its own sound at the clip volume. Set the clip volume to 0 to mute it. Audio clips are mixed in at their own volume and start time.
- Later video tracks are drawn on top of earlier ones. Unused areas are black.
- **Review gate.** With "Ask me before a master renders" on (the default), a master waits for your Approve click. Previews never wait.
- **No duplicate work.** The same timeline content asks for the same render only once. A master with an unfinished generated clip is refused with a reason; a preview shows that clip as black with a warning.
- **Leases.** When a runner claims a job it gets a lease (90 s by default) that every progress report extends. If the runner dies, the lease expires and the job goes back in the queue, up to 3 attempts. A runner that lost its job gets a 409 and stops.
- **Cancel.** Canceling a running job makes the runner's next progress report fail with `CANCELED`, which tells it to stop.
- **Separate keys.** The runner uses `RUNNER_TOKEN`, which only works on `/runner/` routes. Your user API key does not work there, and the runner token cannot read projects.
- **Where the video goes** is the runner's choice (see `coda-runner/README.md`): Coda only records the address the runner reports. That keeps storage a separate decision.

## Set it up, step by step
**1. Give the Worker a runner token.** Make a long random string (`openssl rand -base64 32`) and set it per environment:
```
cd coda-api
npx wrangler secret put RUNNER_TOKEN --env staging
```
**2. Start a runner on your machine.** Install Node 22 and FFmpeg, then:
```
cd coda-runner
CODA_URL=https://coda-staging.<your-subdomain>.workers.dev \
RUNNER_TOKEN=<the same token> RUNNER_PROJECTS=demo node bin/coda-runner.mjs
```
**3. Try it.** In the app, add a video asset whose URL is a public `https` link, put it on the timeline, open the Render panel and press **Preview**. The job should go from "Waiting for a runner" to "Rendering" to "Done" within seconds of the runner's next poll. The finished file appears in `coda-runner/out/` (or at the URL your `OUTPUT_COMMAND` printed).
**4. Master.** Press Master, then Approve. The runner picks it up the same way.

## When something looks wrong
| You see | Meaning |
|---|---|
| Job stays "Waiting for a runner" | No runner is running, the token is wrong, or the project id is not in `RUNNER_PROJECTS`. The runner prints `unauthorized` when the token is wrong. |
| "Timeline cannot be rendered yet" | The reason is listed: empty timeline, an asset without an http(s) URL, or (masters only) a generated clip that is not ready. |
| Job failed: "address not allowed" | The asset URL is not a public https address. The runner refuses private, local and credentialed URLs. |
| Job failed: "no video stream" | A video-track clip points at an audio-only file. |
| Job failed: ffmpeg error | The last lines of FFmpeg's error are in the job message. |
| Output is a `file://` address | The runner kept the file on its own machine. Set `OUTPUT_COMMAND` to upload it. |

## Limits and next steps
- One job at a time per runner; run more runners for more throughput (projects are polled in turn).
- The runner polls the projects you list. A shared queue for many projects is the natural next step.
- Inputs are downloaded in full before rendering (up to 8 GB each).
- Deployed hosting for the runner (a small VM, or Cloudflare Containers on a paid plan) and a storage choice for finished videos are still open decisions. Both fit behind the same runner.
