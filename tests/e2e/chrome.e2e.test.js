'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '../..');

function findChromiumExecutable() {
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) return defaultPath;

  const cacheDir = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (fs.existsSync(cacheDir)) {
    const dirs = fs
      .readdirSync(cacheDir)
      .filter(d => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidates = [
        path.join(cacheDir, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cacheDir, d, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium')
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  return null;
}

// Minimal interactive A Dark Room DOM & localStorage fixture served over the real target origin
const MOCK_GAME_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>A Dark Room</title></head>
<body>
  <div id="locationSlider">
    <div id="roomPanel" class="location">
      <div id="lightButton" class="button" style="display:none">light fire</div>
      <div id="stokeButton" class="button">stoke fire</div>
    </div>
    <div id="outsidePanel" class="location">
      <div id="gatherButton" class="button">gather wood</div>
      <div id="trapsButton" class="button">check traps</div>
      <div id="workers"></div>
    </div>
  </div>
  <script>
    (function() {
      const initial = {
        features: { location: { outside: true } },
        stores: { wood: 200, fur: 50, meat: 50, medicine: 2 },
        game: {
          population: 11,
          buildings: { hut: 3, trap: 5, cart: 1 },
          workers: { hunter: 0, trapper: 0, tanner: 0 },
          fire: { value: 3, text: 'burning' }
        }
      };
      if (!localStorage.getItem('gameState')) {
        localStorage.setItem('gameState', JSON.stringify(initial));
      }
      window.__clicks = { gather: 0, traps: 0, stoke: 0, events: [] };

      document.getElementById('gatherButton').addEventListener('click', function() {
        if (this.classList.contains('disabled')) return;
        this.classList.add('disabled');
        window.__clicks.gather++;
        const st = JSON.parse(localStorage.getItem('gameState'));
        st.stores.wood = (st.stores.wood || 0) + 50;
        localStorage.setItem('gameState', JSON.stringify(st));
        setTimeout(() => this.classList.remove('disabled'), 300);
      });

      document.getElementById('trapsButton').addEventListener('click', function() {
        if (this.classList.contains('disabled')) return;
        this.classList.add('disabled');
        window.__clicks.traps++;
        setTimeout(() => this.classList.remove('disabled'), 300);
      });

      window.renderWorkers = function() {
        const st = JSON.parse(localStorage.getItem('gameState'));
        const wrap = document.getElementById('workers');
        wrap.innerHTML = '';
        const roles = ['gatherer', ...Object.keys(st.game.workers)];
        for (const role of roles) {
          const row = document.createElement('div');
          row.id = 'workers_row_' + role.replace(' ', '-');
          row.className = 'workerRow';
          const val = document.createElement('div');
          val.className = 'row_val';
          const span = document.createElement('span');
          const count = role === 'gatherer'
            ? st.game.population - Object.values(st.game.workers).reduce((a, b) => a + b, 0)
            : (st.game.workers[role] || 0);
          span.textContent = String(count);
          val.appendChild(span);

          if (role !== 'gatherer') {
            const addBtn = (cls, delta) => {
              const btn = document.createElement('div');
              btn.className = cls;
              btn.addEventListener('click', () => {
                const cur = JSON.parse(localStorage.getItem('gameState'));
                const free = cur.game.population - Object.values(cur.game.workers).reduce((a, b) => a + b, 0);
                if (delta > 0 && free > 0) {
                  cur.game.workers[role] = (cur.game.workers[role] || 0) + Math.min(delta, free);
                } else if (delta < 0 && (cur.game.workers[role] || 0) > 0) {
                  cur.game.workers[role] = Math.max(0, cur.game.workers[role] + delta);
                }
                localStorage.setItem('gameState', JSON.stringify(cur));
                window.renderWorkers();
              });
              return btn;
            };
            val.appendChild(addBtn('upBtn', 1));
            val.appendChild(addBtn('dnBtn', -1));
            val.appendChild(addBtn('upManyBtn', 10));
            val.appendChild(addBtn('dnManyBtn', -10));
          }
          row.appendChild(val);
          wrap.appendChild(row);
        }
      };
      window.renderWorkers();

      window.spawnStoryEvent = function() {
        const ev = document.createElement('div');
        ev.id = 'event';
        ev.className = 'eventPanel';
        ev.innerHTML = '<div class="eventTitle">The Nomad</div><div id="exitButtons"><div id="buyScales" class="button">buy scales</div><div id="goodbye" class="button">say goodbye</div></div>';
        ev.querySelector('#goodbye').addEventListener('click', () => {
          window.__clicks.events.push('goodbye');
          ev.remove();
        });
        document.body.appendChild(ev);
      };

      window.spawnCombatEvent = function() {
        const ev = document.createElement('div');
        ev.id = 'event';
        ev.className = 'eventPanel';
        ev.innerHTML = '<div id="fight"></div><div id="attackButtons"><div id="attack_fists" class="button">punch</div></div>';
        document.body.appendChild(ev);
      };
    })();
  </script>
</body>
</html>`;

test('E2E in real Chrome: extension loads, optimizes workers, estimates rates, auto-clicks, and handles events safely', { timeout: 60_000 }, async t => {
  const chromePath = findChromiumExecutable();
  if (!chromePath) {
    t.skip('Playwright Chromium / Chrome for Testing binary not found');
    return;
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-ext-e2e-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: chromePath,
    headless: false,
    args: [
      `--disable-extensions-except=${ROOT}`,
      `--load-extension=${ROOT}`,
      '--window-size=900,720',
      '--no-first-run',
      '--no-default-browser-check'
    ]
  });

  try {
    // Intercept target URL so E2E is deterministic and offline-safe
    await context.route('https://adarkroom.doublespeakgames.com/**', route => {
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: MOCK_GAME_HTML
      });
    });

    // Wait for MV3 service worker to register and extract extension ID
    let [sw] = context.serviceWorkers();
    if (!sw) {
      sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
    }
    const extId = new URL(sw.url()).host;
    assert.ok(extId, 'Extension ID should resolve from service worker URL');

    // 1. Open popup before visiting game -> verifies Offline Planner Mode
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extId}/src/popup/popup.html`);
    await popupPage.waitForSelector('#disconnectedBanner:not(.hidden)');
    assert.match(await popupPage.textContent('#statusLabel'), /Planner Mode/);

    // 2. Open A Dark Room fixture tab -> content script injects and connects
    const gamePage = await context.newPage();
    await gamePage.goto('https://adarkroom.doublespeakgames.com/');
    await gamePage.waitForSelector('#workers_row_gatherer');

    // Click Refresh in popup -> connects to game tab and hides locked resources (e.g. cured meat, steel)
    await popupPage.bringToFront();
    await popupPage.click('#btnRefreshState');
    await popupPage.waitForFunction(() => {
      const el = document.getElementById('statusLabel');
      return el && el.textContent.includes('Connected');
    });

    assert.equal(await popupPage.$('.res-chip[data-resource="cured meat"]'), null);
    assert.equal(await popupPage.$('.res-chip[data-resource="steel"]'), null);

    // Dynamically unlock charcutier in game DOM, click Refresh -> Cured Meat appears immediately
    await gamePage.evaluate(() => {
      const st = JSON.parse(localStorage.getItem('gameState'));
      st.game.workers.charcutier = 0;
      localStorage.setItem('gameState', JSON.stringify(st));
      window.renderWorkers();
    });
    await popupPage.click('#btnRefreshState');
    await popupPage.waitForSelector('.res-chip[data-resource="cured meat"]');

    assert.equal(await popupPage.textContent('#statPop'), '11');
    assert.equal(await popupPage.textContent('#statTraps'), '5');
    assert.equal(await popupPage.textContent('#statCart'), 'Yes');

    // 3. Verify Live Stores inventory renders, then switch target to Leather -> exact 6/min + goal input
    await popupPage.waitForFunction(() => {
      const storesTxt = document.getElementById('storesGrid')?.textContent || '';
      return storesTxt.includes('wood200') && storesTxt.includes('medicine2');
    });

    await popupPage.click('.res-chip[data-resource="wood"]');
    await popupPage.click('.res-chip[data-resource="leather"]');

    await popupPage.waitForFunction(() => {
      const txt = document.getElementById('estimateList')?.textContent || '';
      return txt.includes('leather') && txt.includes('have 0') && txt.includes('+6/min');
    });

    // Set a leather goal of 50 -> displays ~9m ETA, then after reaching 50 leather displays "✓ reached"
    await popupPage.fill('.goal-input[data-goal-resource="leather"]', '50');
    await popupPage.press('.goal-input[data-goal-resource="leather"]', 'Enter');
    await popupPage.waitForFunction(() => {
      return (document.getElementById('estimateList')?.textContent || '').includes('~9m');
    });

    await gamePage.evaluate(() => {
      const st = JSON.parse(localStorage.getItem('gameState'));
      st.stores.leather = 50;
      localStorage.setItem('gameState', JSON.stringify(st));
    });
    await popupPage.click('#btnRefreshState');
    await popupPage.waitForFunction(() => {
      return (document.getElementById('estimateList')?.textContent || '').includes('✓ reached');
    });

    // Toggle Details breakdown and Light/Dark Room theme
    assert.equal(await popupPage.$('.est-breakdown'), null);
    await popupPage.click('#btnToggleDetails');
    await popupPage.waitForSelector('.est-breakdown');

    await popupPage.click('#btnToggleTheme');
    assert.equal(await popupPage.getAttribute('body', 'data-theme'), 'light');

    // Switch unit toggle to /hr -> verifies +360/hr
    await popupPage.click('.unit-btn[data-unit="hr"]');
    await popupPage.waitForFunction(() => {
      return (document.getElementById('estimateList')?.textContent || '').includes('+360/hr');
    });
    await popupPage.click('.unit-btn[data-unit="min"]');

    // 4. Click "Apply Best Setup" -> verifies real game localStorage & DOM workers update to 10 hunters + 1 tanner
    await popupPage.click('#btnApplyWorkers');
    await popupPage.waitForFunction(() => {
      return document.getElementById('btnApplyWorkers')?.textContent === 'Optimal ✓';
    });

    const workersAfterApply = await gamePage.evaluate(() => {
      return JSON.parse(localStorage.getItem('gameState')).game.workers;
    });
    assert.equal(workersAfterApply.hunter, 10);
    assert.equal(workersAfterApply.tanner, 1);

    // 5. Turn Master switch ON -> verifies auto-clicking on game tab & Controls tab stats
    await popupPage.click('.master-toggle');
    await gamePage.waitForFunction(() => window.__clicks.gather >= 1 && window.__clicks.traps >= 1, null, { timeout: 6000 });

    // 6. Trigger story event in game -> extension resolves 'goodbye' safely
    await gamePage.evaluate(() => window.spawnStoryEvent());
    await gamePage.waitForFunction(() => window.__clicks.events.includes('goodbye'), null, { timeout: 6000 });

    // Switch to Controls & Log tab -> verify badge, logged event, alert toggle & event rules
    await popupPage.click('.tab-btn[data-tab="controls"]');
    await popupPage.waitForFunction(() => {
      return (document.getElementById('eventsLog')?.textContent || '').includes('The Nomad');
    });

    // Disable desktop notifications toggle and customize thief rule -> verify persistence
    await popupPage.uncheck('#toggleNotifications');
    await popupPage.selectOption('#ruleThief', 'kill');
    const savedSettings = await popupPage.evaluate(async () => {
      const d = await chrome.storage.local.get('adrSettings');
      return d.adrSettings;
    });
    assert.equal(savedSettings.notificationsEnabled, false);
    assert.equal(savedSettings.eventRules.thiefAction, 'kill');

    // 7. Trigger combat event -> extension MUST NOT touch it and displays Combat banner
    await gamePage.evaluate(() => window.spawnCombatEvent());
    await popupPage.waitForSelector('#combatBanner:not(.hidden)', { timeout: 6000 });
    const combatStillPresent = await gamePage.evaluate(() => Boolean(document.querySelector('#event #fight')));
    assert.equal(combatStillPresent, true);
  } finally {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
