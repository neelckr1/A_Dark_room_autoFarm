# High-Level Design (HLD) — A Dark Room Smart Idle Farmer

## 1. Purpose & Scope

**A Dark Room Smart Idle Farmer** is a Chrome Extension (Manifest V3) for the browser incremental game *A Dark Room* (`https://adarkroom.doublespeakgames.com/`). It solves three problems without editing the game's code or bypassing its progression rules:

1. **Multi-Resource Optimization:** Given the player's current villager count, unlocked roles, buildings (`cart`, `trap`, `builder`), and chosen target resources (with optional `1x`–`3x` weights), compute the mathematically optimal integer worker assignment.
2. **Exact Rate Estimation & Live Telemetry:** Project exact `/min` and `/hr` collection rates broken down by source (`workers`, `gather`, `traps`, `builder`, `thieves`) and compare them against real-time measured `localStorage.gameState` store deltas.
3. **Safe Idle Automation:** Auto-click cooldown buttons (`#gatherButton`, `#trapsButton`), smartly maintain the fire (`#lightButton` / `#stokeButton`), apply villager plans via native DOM controls, and safely auto-resolve village/room event modals while pausing whenever World combat occurs.

---

## 2. System Architecture

The extension follows the standard Chrome MV3 three-context model, sharing a pure zero-dependency core module (`src/core/optimizer.js`) across both the content script and the popup UI.

```mermaid
flowchart LR
    subgraph GameTab["Browser Tab (adarkroom.doublespeakgames.com)"]
        DOM["Game DOM (#outsidePanel, #roomPanel, #event)"]
        LS["localStorage.gameState"]
        CS["Content Script (src/content/content.js)"]
        OPT1["ADROptimizer (src/core/optimizer.js)"]
        DOM <-->|"Read state / Click buttons"| CS
        LS -->|"Read live snapshot"| CS
        OPT1 <-->|"Optimize & Simulate"| CS
    end

    subgraph Extension["Chrome Extension Runtime"]
        SW["Service Worker (src/background/service-worker.js)"]
        STOR["chrome.storage.local (adrSettings)"]
        POP["Popup UI (src/popup/popup.html + popup.js)"]
        OPT2["ADROptimizer (src/core/optimizer.js)"]
        OPT2 <-->|"Offline Planner / Render"| POP
        STOR <-->|"Persist & Sync Settings"| POP
        STOR <-->|"onChanged Sync"| CS
    end

    CS -->|"STATUS_UPDATE (ON/OFF/CBT)"| SW
    POP <-->|"GET_STATE / UPDATE_SETTINGS / APPLY_OPTIMAL / RESET_STATS"| CS
```

### Module Responsibilities

| Module | Path | Execution Context | Responsibility |
| :--- | :--- | :--- | :--- |
| **Optimizer Core** | `src/core/optimizer.js` | Content Script, Popup, Node.js | Resource graph, Two-Phase Simplex LP solver, integer refinement, steady-state rate simulator |
| **Content Script** | `src/content/content.js` | Game Tab (Isolated World) | Reads `localStorage.gameState` & DOM, runs 1s tick loop, clicks game buttons, resolves events, tracks rolling store rates |
| **Service Worker** | `src/background/service-worker.js` | Extension Background | Initializes default `adrSettings` on install, manages toolbar badge (`ON`, `OFF`, `CBT`) |
| **Popup UI** | `src/popup/popup.{html,css,js}` | Extension Action Popup | 2-tab dashboard (`Farm & Plan`, `Controls & Log`), target selection, plan application, offline Planner Mode |

---

## 3. Game Integration Contract

The extension interacts strictly with *A Dark Room*'s published DOM and `localStorage.gameState` structure (verified against `doublespeakgames/adarkroom`):

* **State Synchronization:** Every game mutation through `StateManager` (`$SM.set`, `$SM.add`) calls `Engine.saveGame()`, keeping `localStorage.gameState` synchronously updated with:
  * `game.population`, `game.workers`, `game.buildings` (`hut`, `trap`, `cart`), `game.builder.level`, `game.fire`, `game.thieves`
  * `stores` (all resource balances)
  * `features.location.outside`
* **Worker Discovery & Assignment:**
  * Unassigned villagers default to `gatherer` (`population - sum(other workers)`).
  * Unlocked worker roles are discovered from both `Object.keys(game.workers)` and `#workers_row_<role-with-dash>` elements in `#outsidePanel`.
  * Rebalancing clicks `.dnManyBtn` (`-10`) / `.dnBtn` (`-1`) first to free `gatherer`s, then `.upManyBtn` (`+10`) / `.upBtn` (`+1`) to avoid failing on temporary `0` unassigned villagers.
* **Action Buttons & Cooldowns:**
  * `#gatherButton`: 60s cooldown, `+10 wood` (or `+50 wood` if `buildings.cart > 0`).
  * `#trapsButton`: 90s cooldown, yields `numTraps + min(bait, numTraps)` random drops.
  * `#lightButton` / `#stokeButton`: 10s cooldown; smart care only lights when `fire.value === 0` (`wood >= 5`) and stokes when `fire.value < 3` (`wood >= 1`), avoiding wasteful stoking on *Burning* / *Roaring* fires.

---

## 4. Resource Optimization & Rate Estimation Engine

### 4.1 Production Dependency DAG

Worker ticks execute every `10s` (`Outside._INCOME`). Because *A Dark Room* skips an entire worker role's tick if any required input store would drop below `0` (`StateManager.collectIncome()`), steady-state optimization models the production DAG in topological order:

```mermaid
flowchart TD
    GATHER["gatherer (+1 wood/10s) + #gatherButton + builder"] --> CHAR["charcutier (-5 meat, -5 wood -> +1 cured meat)"]
    HUNT["hunter (+0.5 fur, +0.5 meat/10s)"] --> TAN["tanner (-5 fur -> +1 leather)"]
    HUNT --> TRAPPER["trapper (-1 meat -> +1 bait)"]
    HUNT --> CHAR
    TRAPPER --> TRAPS["#trapsButton (+fur, meat, scales, teeth, cloth, charm)"]
    TRAPS --> TAN
    TRAPS --> CHAR
    CHAR --> MINERS["iron / coal / sulphur miners (-1 cured meat -> +1 ore)"]
    MINERS --> STEEL["steelworker (-1 iron, -1 coal -> +1 steel)"]
    STEEL --> ARMOUR["armourer (-1 steel, -1 sulphur -> +1 bullets)"]
    MINERS --> ARMOUR
```

Trap drop probabilities (`Outside.TrapDrops`) per single roll:
* `fur`: `0.50`, `meat`: `0.25`, `scales`: `0.10`, `teeth`: `0.08`, `cloth`: `0.065`, `charm`: `0.005`.

### 4.2 Optimization Algorithm (`optimizeAllocation`)

1. **Per-Target Upper Bound ($R_{\max}$):** For each selected target resource $t \in T$, solve a Two-Phase Simplex LP over continuous worker counts $w_i \ge 0$ and baited trap rolls $b \in [0, \text{numTraps}/9]$, subject to $\sum_i w_i = P$ and non-negative steady-state intermediate net flows ($\text{net}(r) \ge 0$ unless `burnStockpile` is enabled).
2. **Multi-Target Fair Balancing:** Maximize $\lambda$ subject to:
   $$\text{net}(t) \ge \lambda \cdot \text{weight}_t \cdot R_{\max}(t) \quad \forall t \in T$$
   with a normalized linear tie-breaker so choosing both high-volume (`wood`) and deep-chain (`steel`, `leather`) targets allocates villagers proportionally rather than collapsing 100% into the cheapest resource.
3. **Integer Refinement & Duty Cycling:**
   * Seeds candidates from `floor(w_LP)`, downstream `ceil` rounding (allowing duty-cycled operation such as `9 hunters + 1 tanner = 5.4 leather/min` at `10` population), and an all-`gatherer` baseline.
   * Performs 1-for-1 villager swap hill climbing evaluated against `simulateSteadyState()`, which models exact topological duty factors and shared `cured meat` pooling across miners.
4. **Thief / Stockpile Handling:** If active thieves (`game.thieves === 1`) make strict non-negativity infeasible at low population, the LP relaxes thief drain constraints cleanly and surfaces a warning banner. When `burnStockpile` is enabled, bottlenecks report `secondsUntilEmpty` based on `currentStores`.

---

## 5. Automation Loop & Safe Event Resolution

```mermaid
sequenceDiagram
    participant Tick as 1s Content Loop
    participant DOM as Game DOM
    participant BG as Service Worker

    Tick->>DOM: Read localStorage.gameState & #event
    Tick->>BG: STATUS_UPDATE (enabled, combatActive)
    alt #event has #fight/#attackButtons/#lootButtons or Player is on World Journey (#outerSlider <= -350px)
        Note over Tick,DOM: World / Combat active -> DO NOT TOUCH modal, pause background clicks
    else #event has #exitButtons & autoEvents ON
        Tick->>DOM: Wait >= 650ms fade-in, pick safest button ID
        Note over Tick: Priority: heal -> track/investigate/spare/mourn -> goodbye/leave/backinside/end/deny/ignore
    else No modal open & enabled ON
        Tick->>DOM: Smart fire check (#lightButton / #stokeButton if fire < 3)
        Tick->>DOM: Click #gatherButton & #trapsButton if not .disabled
        opt autoApplyWorkers ON (every 5s)
            Tick->>DOM: Rebalance #workers rows to match ADROptimizer
        end
    end
```

---

## 6. Popup UI & Data Flow

* **`Farm & Plan` Tab:** Designed around three sequential steps:
  1. *What to Farm* (separates unlocked vs locked resources behind `Show locked`; shows `1x`–`3x` priority pills only when 2+ targets are active).
  2. *Expected Harvest* (`/min` vs `/hr` toggle, source breakdown, rolling 180s measured rate, session delta, inline live inventory, and optional per-resource `Goal` amount with ETA).
  3. *Stores* (compact live inventory box displaying non-zero game `stores`).
  4. *Best Villager Setup* (actionable summary, current vs optimal counts, speed note if duty-cycled `< 100%`, and `Apply Best Setup`).
* **`Controls & Log` Tab:** Individual automation toggles, toggleable **Alerts & Notifications** (Master Desktop Notifications, Combat/Loot Pause Alert, Goal Reached Alert), **Custom Event Rules** (medicine healing, free investigation, Thief action, Beggar/Wanderer surplus reserve, Nomad bait threshold, Shady Builder threshold), click counters, and the last 8 auto-resolved random events.
* **Tab Discovery & Fallback:** Popup queries the active tab first, falls back to any open *A Dark Room* tab across windows, and enters **Planner Mode** (interactive offline simulator) if no game tab is open.

---

## 7. Security, Permissions & Browser Constraints

* **Least-Privilege Permissions:** Uses only `"storage"`, `"activeTab"`, `"notifications"`, and explicit `host_permissions` for `adarkroom.doublespeakgames.com/*` and `doublespeakgames.github.io/adarkroom/*` (no broad `<all_urls>` or `tabs` permission).
* **No Page-World Script Injection:** Content script operates strictly within the MV3 isolated world.
* **Chrome Background Throttling:** Chrome throttles `setInterval` timers in hidden or minimized tabs; users are advised in-UI to keep the game in an open, unminimized window for 1x speed.

---

## 8. Test Strategy

| Layer | File | Runner / Environment | Coverage |
| :--- | :--- | :--- | :--- |
| **Unit** | `tests/unit/optimizer.test.js` | `node --test` | All 15 resources, multi-target balancing, weights, trap bait cap, duty cycling, `burnStockpile`, thief warnings, breakdown invariants |
| **Integration** | `tests/integration/extension.test.js` | `node --test` + `jsdom` + mocked `chrome.*` | Install defaults, badge states, smart fire logic, fade-in & safe event priority, combat pause, `APPLY_OPTIMAL` DOM clicks, live rate measurement |
| **E2E** | `tests/e2e/chrome.e2e.test.js` | `node --test` + Playwright (*Chrome for Testing*) | Unpacked MV3 extension load, Planner Mode, live popup sync, resource selection, `/min` vs `/hr`, worker application, auto-clicking, event log, combat safety |
