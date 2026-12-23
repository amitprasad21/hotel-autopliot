# Hotel Autopilot

Runs a 20-room hotel for a day through its API: assigns rooms, schedules 2 cleaners and 1 repair person,
answers guest messages in any language, and reacts to unexpected notices.

## Run
1. Node 20.6+
2. `npm install`
3. Copy `.env.example` to `.env`, add your hotel key (and optionally an AI key)
4. `npm start`, then start a day on the interview page

## Design
- **Rules for decisions** (rooms, cleaning, repairs): predictable and testable.
- **AI for language** (messages, booking comments, notices), with keyword rules as fallback if it fails.
- **Safety rails**: never promises refunds, escalates money and danger, guest text is treated as data.
- **Old-system care**: rate limited, retries, duplicate and out-of-order events handled, stale paginated booking report merged with live events.
- **AI limits**: several models tried in turn, booking comments batched, answers cached on disk.
- **Human in the loop**: `overrides.json` (see example) changes blocked rooms, cleaners or repair availability mid-run.

## Dashboard
Open `web/index.html` in a browser to replay the final run (99 / 100): rooms, notice, messages, cleaning and repairs.
It plays back the saved log and does not control the hotel. It was added after the final run.
To replay another run: `node web/build-replay.mjs logs/raw-<time>.jsonl logs/<run>.log`

## Business problem
Front-desk staff spend the day juggling rooms, housekeeping and messages; mistakes mean guests waiting,
dirty rooms and missed safety issues. This handles the routine work and flags what needs a manager.
