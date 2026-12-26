# Speech analysis: transcripts and dead air

Why it exists: the agent cannot see video, and "tighten the intro" needs to know where people actually stop talking. Analysis gives both the human and the agent exact cut ranges.

## What it does
1. `POST /api/projects/:id/assets/:assetId/analyze` downloads the asset's audio, transcribes it with Whisper on Workers AI (`@cf/openai/whisper-large-v3-turbo`), and stores the transcript and the pauses.
2. A **pause** is a gap between spoken words of at least 0.8 seconds (`minGap`, 0.3 to 5). Leading silence counts, trailing silence counts when the duration is known. Media with no speech at all (music, B-roll) reports no pauses, since the absence of words is not dead air.
3. For each clip on the timeline, pauses are mapped through the clip's source offset to **timeline frames**, with 0.25 s kept at each end so cuts sound natural. Cuts under 0.3 s are skipped.
4. The result is used in three places:
   - **Inspector, "Cut dead air (n)":** one click applies all cuts for the selected clip as `ripple_delete` ops, last to first.
   - **Agent context:** suggested cuts (exact frames) and a transcript excerpt are part of what the master sees, and the prompt tells it to use those ranges.
   - **Assets panel:** shows word and pause counts per asset.

## Input rules
- Only public `https` URLs are fetched. Localhost, private and link-local addresses, credentials and non-default ports are refused, and redirects are not followed.
- Files are limited to 25 MB and a 20 second download.
- **Audio assets** work directly.
- **Video assets** need audio extraction. The Worker uses the Media Transformations binding if you add it. If you enable that feature on your account, add `"media": { "binding": "MEDIA" }` to `wrangler.jsonc` (both environments). Without it you get a clear message; register the audio track as an audio asset instead. The render worker (a later step) will do this extraction with FFmpeg and chunk long files.
- Long recordings: a single request is capped by the file size above. Chunking comes with the render worker.

## Honest notes
- Word-level timestamps give the best result. The turbo model documents segment-level output, so the code uses words when present and segment gaps otherwise (long pauses are still found, short ones may be missed).
- The Whisper call and audio extraction were tested against fakes, not live Cloudflare. Run one real file after deploying.
- Each analysis counts against `ANALYSIS_DAILY` (default 20) per project per day.
- `GET /api/projects/:id/analysis` returns summaries; `GET /api/projects/:id/assets/:assetId/transcript` returns the full word or segment timing.
