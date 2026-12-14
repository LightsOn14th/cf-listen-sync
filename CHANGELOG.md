# Changelog

## [NEXT_VERSION] - [UNRELEASED]
* FEA: Microphone - Relay live microphone packets (binary Opus frames stamped on the relay clock) from the FPP plugin to every listener unchanged; `/api/state` reports `voice.live` and `voice.lastAt`.
* FEA: Player - Play live microphone audio over the show music with WebCodecs, anchored per talk spurt to capture time plus a delay chosen from recent arrival times, and turn the music down by about 8 dB while the voice is heard. Song scheduling is unchanged, and voice errors only drop the voice.
* ENH: Listen page - Show "Microphone live" while voice is heard, and microphone decoder, packets, late frames and delay in the diagnostics.
* ENH: Player - Keep the audio running between songs with an inaudible loop, so iOS does not suspend it when the screen locks and live voice can still play; resume the audio when it is found stopped, skip voice frames while it is stopped, and show the audio state in the diagnostics.
* ENH: Player - Keep the media session marked as playing between songs, during the next show countdown and while the show is paused, instead of paused, so iOS does not treat the page as finished and suspend its audio while the screen is locked; the lock screen play control resumes audio the system paused.
* ENH: Relay - Report a paused show as stopped when FPP keeps sending a position that does not move, so listeners wait and pick the song up where it left off when the show resumes, in place of jumping back to the paused position.
* ENH: Listen page - Show "Audio paused by the browser" with a Resume audio button when the browser pauses the audio (iOS does this after switching tabs and only allows a restart from a tap), and the decoded microphone level in the diagnostics.
* FEA: Listener Analytics - Record anonymous listener sessions (a random id kept in the browser, a device class, start and end times; no IP address or user agent is stored) and song plays in the Durable Object SQLite storage, kept for 400 days. Add `/api/listeners/live`, `/api/listeners/history` and `/api/listeners/history/<date>` with live listeners, a summary per show date (America/New_York), listeners per minute and listeners per song.
* ENH: Player - Add an `app` option; `admin` connections are left out of the listener count and the analytics.
* FEA: Relay - Cloudflare Worker with a Durable Object that relays the FPP playback position to listeners over WebSockets, answers clock pings, and keeps the last show state.
* FEA: Media - Store show audio in R2, accept uploads from the FPP plugin with a bearer token, and serve files publicly with range support.
* FEA: Player - Browser player that syncs its clock to the relay, schedules the current song with Web Audio against the device output clock, corrects drift with short crossfades, and downloads the next song ahead of time.
* FEA: Listen page - Standalone page with a listen button, a per-device audio offset control, and diagnostics.
* TSK: Simulator - Script that stands in for the FPP plugin and plays click tracks, for testing without the show Pi.
