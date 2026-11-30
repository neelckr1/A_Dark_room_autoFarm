# A Dark Room — Smart Idle Farmer (Chrome Extension MV3)

An unpacked Chrome Extension for [A Dark Room](https://adarkroom.doublespeakgames.com/) that lets you choose any target resources, computes the mathematically optimal villager allocation for your current population and unlocks, estimates exact collection rates (`/min` and `/hr`), and safely automates clicking and random events.

## Features

- **Any-Resource Optimization:** Select one or multiple target resources (`wood`, `fur`, `meat`, `bait`, `leather`, `cured meat`, `iron`, `coal`, `sulphur`, `steel`, `bullets`, `scales`, `teeth`, `cloth`, `charm`) with optional `1x` / `2x` / `3x` priority weights when farming multiple targets.
- **Exact Rate Estimation + Live Tracking:**
  - Projects exact `/min` and `/hr` rates broken down by **Villagers**, **Gather Wood button**, **Check Traps expected drops**, **Builder**, and **Thieves**.
  - Compares your current villager setup against the optimal plan and tracks real-time measured `/min` and session totals.
- **One-Click or Auto-Rebalance Workers:** Click **Apply Best Setup** (or enable **Auto-Apply Villager Plan**) to adjust villager assignments in-game automatically.
- **Safe Auto-Clicker & Event Resolver:**
  - Auto-clicks `gather wood` and `check traps` as soon as cooldowns finish.
  - Smartly lights/stokes the fire only when it cools below *Burning* (preventing wasted wood).
  - Safely resolves village/room random event popups (saves villagers when medicine is available, takes zero-cost safe options, or exits cleanly) and **automatically pauses if World combat begins**.
- **Offline Planner Mode:** Open the extension away from the game tab to simulate populations, traps, and unlocks anytime.

## Project Structure

```text
auto_clicker/
├── manifest.json                   # Chrome Extension Manifest V3 configuration
├── package.json                    # Scripts for syntax checks and unit/integration/E2E tests
├── docs/
│   └── HLD.md                      # Detailed High-Level Design & architecture diagrams
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
├── src/
│   ├── background/
│   │   └── service-worker.js       # MV3 service worker (defaults & toolbar badge)
│   ├── content/
│   │   └── content.js              # DOM/localStorage bridge, auto-clicker, event resolver
│   ├── core/
│   │   └── optimizer.js            # LP + integer optimizer and steady-state rate simulator
│   └── popup/
│       ├── popup.html              # 2-tab extension popup UI
│       ├── popup.css
│       └── popup.js
└── tests/
    ├── unit/
    │   └── optimizer.test.js       # Algorithm & rate math unit tests
    ├── integration/
    │   └── extension.test.js       # jsdom + mocked chrome.* integration tests
    └── e2e/
        └── chrome.e2e.test.js      # Real Chromium unpacked-extension E2E test
```

See [docs/HLD.md](docs/HLD.md) for the full High-Level Design, resource production DAG, LP formulation, and state machines.

## Install as Unpacked Extension in Chrome

1. Open `chrome://extensions/` in Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select `/Users/neelchandrakar/Desktop/projects/auto_clicker`.
4. Open [https://adarkroom.doublespeakgames.com/](https://adarkroom.doublespeakgames.com/) and click the extension icon in your toolbar.

> **Tip:** Chrome throttles JavaScript timers in hidden or minimized tabs. Keep the game in an open, unminimized Chrome window for full 1x speed.

## Running Tests

```bash
npm run lint:syntax   # JS syntax check across all extension scripts
npm test              # Full suite: unit + integration + Chrome E2E
npm run test:unit     # Pure optimizer unit tests
npm run test:integration
npm run test:e2e
```
