# Activity Tracker

An Electron desktop app that tracks work sessions with periodic screenshots,
active-app/window detection, and idle detection. People sign in with Firebase;
their work is sent to the portal as events, and screenshots are uploaded to a
private Amazon S3 bucket.

## Requirements (macOS)

The app cannot start a session unless **both** of these macOS permissions are
granted (System Settings → Privacy & Security):

| Permission          | Used for                                   |
| ------------------- | ------------------------------------------ |
| **Screen Recording**| Capturing screenshots **and** reading window titles for the App Breakdown |
| **Accessibility**   | Enumerating the active app / open windows  |

> **Input Monitoring is NOT required.** Idle detection uses
> `powerMonitor.getSystemIdleTime()`, which on macOS relies on
> `CGEventSourceSecondsSinceLastEventType` — an API that works without Input
> Monitoring permission. (Probing that permission via idle samples is also
> unreliable: idle time reads 0 both when the permission is missing *and* when
> the user is actively typing/moving the mouse, so it is intentionally not
> gated.)

> **Relaunch note:** On macOS, a *freshly granted* Screen Recording permission
> does not take effect for a running app. The tracker detects this state and
> shows a **"Relaunch now"** banner — screenshots and activity tracking work
> after the relaunch.

If a screenshot fails, the real error is shown in a toast and in a **Last error**
panel on the dashboard, and is written to a log file you can open with the
**Open log** button (stored at `<userData>/logs/tracker.log`).

## Sessions & Remember me

- Tick **Remember me** on the login screen to stay signed in across app restarts
  (Firebase local persistence) and to prefill your email next time.
  **Your password is never stored.**
- Unticking it signs you out when the app closes and clears the saved email.
- There is **no timed auto-logout.**

## How work is kept and sent

- `workLog.js` holds the rules of the timer and one note saved on the computer:
  **running, paused or stopped**. It is saved on every change and every 15
  seconds. Every way of starting, stopping and leaving goes through it.
- Every change is an **event** for the portal (`POST /api/tracker/events`).
  `eventQueue.js` saves it on disk first and sends it when there's internet;
  `pictureStore.js` does the same for screenshots (up to 300). What the portal
  refuses is kept and shown. The portal is the only one that writes the records.
- A **shutdown, restart, crash, sleep or update** isn't handled specially, so it
  is the same on Mac and Windows. When the app opens or the computer wakes:

  | The note says | Same day | New day |
  |---|---|---|
  | Running | ended at the last save, goes on at the first input | the same, and asks "Still working on this?" |
  | Paused | still paused | ended, waits for Start |
  | Stopped | waits for Start | waits for Start |

- **Closing the window** hides it and tracking goes on. **Quit** in the
  tracker's own menus ends the work, like End.
- Work past midnight is split there. Nobody there at midnight: the new day
  starts when they're back.
- Times are in the portal's time, so a wrong computer clock doesn't matter.

## Idle detection

Idle detection is **purely input-based** — it reacts to keyboard and mouse
activity only. It has no awareness of what is on screen or whether audio/video
is playing.

- **Threshold:** **15 minutes** of no keyboard/mouse input, unless an admin sets
  another limit for the person in the portal.
- **Signal:** `powerMonitor.getSystemIdleTime()` on macOS/Linux (seconds since
  last input); on Windows the equivalent via `GetLastInputInfo`.
- **Polling:** the renderer checks idle time every **10 seconds** while a
  session is active.
- **Idle:** from the last input, the time counts as idle. The timer goes on.
- **Back:** the first keyboard/mouse input makes it active again.
- **Power events:** `lock-screen` and `display-sleep` start idle time
  immediately; `unlock-screen` and `display-on` end it. Time the computer is
  asleep isn't counted at all.
- **Reported time:** active time = elapsed − idle. "Today's Active Time"
  excludes idle periods.

### Watching a video counts as idle

Because detection only watches keyboard/mouse input, **watching a long video
with no input is treated as idle after 15 minutes**, even though you are
actively watching. For example, a 30-minute tutorial watched without touching
the mouse or keyboard will be marked idle at the 15-minute point.

**Workaround:** move the mouse or press a key occasionally during long videos to
stay counted as active.

## Development

```bash
npm install
npm start
npm test
```

The tests use a short stand-in for the portal. To run them against the portal's
own rules: `PORTAL_RULES=<path to items-vuejs>/utils/personDay.ts npm test`.

## Design check

The window follows the "Portal and tracker" design (Tracker.dc.html): its
content is the design's 400 × 720 (as tall as the screen allows). `test/ui/designCompare.mjs`
plays each of the design's 19 states on the real `index.html` + `renderer.js`
in Chromium (Firebase and the Electron bridge faked) and compares every
control and line of text with the design, saving both to `screenshots/design/`.

1. Serve the design's files (`Tracker*.dc.html` and the design runtime as
   `support.js`): `python3 -m http.server 4801` in that folder.
2. `DESIGN_URL=http://127.0.0.1:4801 PLAYWRIGHT=<path to playwright/index.mjs> node test/ui/designCompare.mjs [state …]`
   (`WINDOW=1` screenshots the real window size instead).
