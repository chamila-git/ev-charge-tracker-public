#!/usr/bin/env python3
"""Polls /api/charge/reminder-check on a plain sleep loop (no AI credits used).

Only when the endpoint reports shouldNotify=true (which happens at most once
per charging session, since the endpoint marks itself sent) does this script
make a single /zo/ask call to actually deliver the Telegram message, because
sending Telegram requires the AI tool - there's no bare bot token available
to this process.

Uses curl via subprocess instead of urllib: Cloudflare blocks Python's raw
TLS/HTTP fingerprint in front of the deployed application even with a spoofed
User-Agent header, but curl gets through cleanly.
"""
import json
import os
import subprocess
import sys
import time

REMINDER_URL = os.environ.get("CHARGE_REMINDER_URL", "http://localhost:3099/api/charge/reminder-check")
ZO_ASK_URL = "https://api.zo.computer/zo/ask"
ZO_TOKEN_FILE = os.path.join(os.path.dirname(__file__), ".zo_token")
POLL_SECONDS = 60
MODEL_NAME = os.environ.get("ZO_MODEL_NAME", "")
TELEGRAM_RECIPIENT_ID = os.environ.get("TELEGRAM_RECIPIENT_ID", "")


def curl_post(url: str, headers: dict, body: dict | None = None, timeout: int = 20) -> dict:
    cmd = ["curl", "-sS", "--fail-with-body", "--max-time", str(timeout), "-X", "POST"]
    for k, v in headers.items():
        cmd += ["-H", f"{k}: {v}"]
    if body is not None:
        cmd += ["-H", "Content-Type: application/json", "--data", json.dumps(body)]
    cmd.append(url)
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 5)
    if result.returncode != 0:
        raise RuntimeError(f"curl failed (exit {result.returncode}): {result.stderr.strip()}")
    return json.loads(result.stdout)


def check_once(reminder_token: str) -> dict:
    return curl_post(REMINDER_URL, {"x-reminder-token": reminder_token, "Accept": "application/json"})


def notify(zo_token: str, data: dict) -> None:
    prompt = (
        f"Send a Telegram message to recipient ID {TELEGRAM_RECIPIENT_ID} via send_telegram_message. "
        "Plain text only: no markdown, no code styling, no dash bullets. "
        f"Message: \"EV charging has reached your target of {data['targetPct']}% "
        f"(estimated {data['predictedPct']}%).\" Do not do anything else, do not read files, "
        "do not call any other tools."
    )
    response = curl_post(
        ZO_ASK_URL,
        {"authorization": zo_token, "Accept": "application/json"},
        {"input": prompt, "model_name": MODEL_NAME},
        timeout=60,
    )
    if "output" not in response:
        raise RuntimeError("Zo ask returned no output")


def main() -> None:
    if not MODEL_NAME or not TELEGRAM_RECIPIENT_ID:
        raise SystemExit("Set ZO_MODEL_NAME and TELEGRAM_RECIPIENT_ID before enabling reminders")
    reminder_token = os.environ["CHARGE_REMINDER_TOKEN"]
    with open(ZO_TOKEN_FILE, "r") as f:
        zo_token = f.read().strip()

    while True:
        try:
            data = check_once(reminder_token)
            if data.get("shouldNotify"):
                notify(zo_token, data)
                print(f"notified: target={data.get('targetPct')} predicted={data.get('predictedPct')}", flush=True)
        except Exception as e:
            print(f"reminder check error: {e}", file=sys.stderr, flush=True)
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
