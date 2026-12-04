# EV Charge Tracker — Public Edition

A mobile charging-session tracker built with React, TypeScript and Hono. Enter the starting battery percentage, charging power and target to estimate when a charge will finish. Review completed sessions and optionally receive a target reminder.

## Features

- Start and stop sessions, choose a target and track estimated progress.
- Battery-capacity and charging-power inputs for time estimates.
- Session history stored in a JSON file.
- Passcode login with PBKDF2 verification, signed session cookies and login throttling.
- File locking and atomic writes for session updates.
- A Python polling worker for target notifications through a configured Zo account.

Charging percentages and completion times are estimates based on entered values. The app does not read vehicle telemetry or control a charger.

## How it works

The React page calls the Hono API using a signed session cookie. The API stores the active session and completed history. A separately configured watcher polls the reminder endpoint and asks Zo to send a Telegram notification when the target is reached.

## Source map

| Location | Purpose |
| --- | --- |
| space-routes/charge.tsx | Mobile page and session display |
| space-routes/api/charge/ | Login, logout, session lifecycle and reminders |
| reminder_watcher.py | Optional notification worker |
| data/sessions.example.json | Empty example storage |
| tests/ | Source capture and secret-exclusion checks |

## Setup on Zo Space

This edition contains route source for a Zo Space deployment. Its frontend uses React, lucide-react and Tailwind, and its backend uses Hono and Node-compatible file and crypto APIs.

1. Import charge.tsx as the page /charge and each API file at /api/charge/<filename without .ts>.
2. Set CHARGE_DATA_DIR to an absolute writable directory on the server.
3. Set CHARGE_SESSION_SECRET to a securely generated random value.
4. Set CHARGE_PASSCODE_HASH to salt:hash, with both values base64-encoded. Derive the hash using PBKDF2-HMAC-SHA256, 200,000 iterations and a 32-byte random salt. Use the same chosen passcode during login.
5. Use HTTPS because the session cookie requires a secure connection.

For reminders, set CHARGE_REMINDER_TOKEN on both server and worker. Set CHARGE_REMINDER_URL, TELEGRAM_RECIPIENT_ID and ZO_MODEL_NAME on the worker. Place a Zo access token in a local .zo_token file alongside the watcher and restrict file permissions. Run python3 reminder_watcher.py through your process supervisor only after configuring delivery.

Use the empty JSON example for an initial installation. Runtime storage defaults to ./data if CHARGE_DATA_DIR is omitted.

## Verification

Run python3 -m unittest discover -s tests -v and python3 -m py_compile reminder_watcher.py. The tests check route completeness, exports and exclusion of live session data. Deployment and notification delivery require your own configured environment.

## Project background

A public source edition of a personal charging tool, prepared for readers to explore its implementation. Configuration is specific to each installation.

## Hosting outside Zo

To use this project outside Zo, arrange hosting for the React frontend and a Hono-compatible backend. The session store currently reads and writes a local JSON file. A host with persistent writable storage can run it in that form.

If your hosting platform has ephemeral filesystems or you want a separate database service, provision a hosted database and adapt the session read/write, locking and atomic-update code to use it. A database URL alone cannot replace the current file store. Keep passcodes, session secrets and database credentials in server-side configuration.

The optional reminder worker currently uses the Zo API for Telegram delivery. Supply your own Zo access or replace its notify function with your chosen notification provider. The charging page and session APIs can operate without that worker.
