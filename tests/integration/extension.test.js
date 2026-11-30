'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '../..');

function createHarness(initialState) {
  let fakeNow = 1_700_000_000_000;
  let intervalCallback = null;

  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div id="locationSlider">
        <div id="roomPanel">
          <div id="lightButton" class="button">light fire</div>
          <div id="stokeButton" class="button">stoke fire</div>
        </div>
        <div id="outsidePanel">
          <div id="gatherButton" class="button">gather wood</div>
          <div id="trapsButton" class="button">check traps</div>
          <div id="workers"></div>
        </div>
      </div>
    </body></html>`,
    { url: 'https://adarkroom.doublespeakgames.com/' }
  );

  const { window } = dom;
  const { document } = window;
  window.localStorage.setItem('gameState', JSON.stringify(initialState));

  const clicks = { light: 0, stoke: 0, gather: 0, traps: 0, eventChoices: [] };

  document.getElementById('lightButton').addEventListener('click', () => {
    clicks.light++;
  });
  document.getElementById('stokeButton').addEventListener('click', () => {
    clicks.stoke++;
  });
  document.getElementById('gatherButton').addEventListener('click', () => {
    clicks.gather++;
    const btn = document.getElementById('gatherButton');
    btn.classList.add('disabled');
  });
  document.getElementById('trapsButton').addEventListener('click', () => {
    clicks.traps++;
    const btn = document.getElementById('trapsButton');
    btn.classList.add('disabled');
  });

  function renderWorkersDOM() {
    const st = JSON.parse(window.localStorage.getItem('gameState'));
    const workersDiv = document.getElementById('workers');
    workersDiv.innerHTML = '';

    const roles = ['gatherer', ...Object.keys(st.game.workers || {})];
    for (const role of roles) {
      const row = document.createElement('div');
      row.id = 'workers_row_' + role.replace(' ', '-');
      row.className = 'workerRow';

      const valDiv = document.createElement('div');
      valDiv.className = 'row_val';
      const span = document.createElement('span');
      const count =
        role === 'gatherer'
          ? st.game.population - Object.values(st.game.workers || {}).reduce((a, b) => a + b, 0)
          : st.game.workers[role] || 0;
      span.textContent = String(count);
      valDiv.appendChild(span);

      if (role !== 'gatherer') {
        const mkBtn = (cls, delta) => {
          const b = document.createElement('div');
          b.className = cls;
          b.addEventListener('click', () => {
            if (b.classList.contains('disabled')) return;
            const cur = JSON.parse(window.localStorage.getItem('gameState'));
            const free = cur.game.population - Object.values(cur.game.workers).reduce((a, x) => a + x, 0);
            if (delta > 0 && free > 0) {
              cur.game.workers[role] = (cur.game.workers[role] || 0) + Math.min(delta, free);
            } else if (delta < 0 && (cur.game.workers[role] || 0) > 0) {
              cur.game.workers[role] = Math.max(0, cur.game.workers[role] + delta);
            }
            window.localStorage.setItem('gameState', JSON.stringify(cur));
            renderWorkersDOM();
          });
          return b;
        };
        valDiv.appendChild(mkBtn('upBtn', 1));
        valDiv.appendChild(mkBtn('dnBtn', -1));
        valDiv.appendChild(mkBtn('upManyBtn', 10));
        valDiv.appendChild(mkBtn('dnManyBtn', -10));
      }
      row.appendChild(valDiv);
      workersDiv.appendChild(row);
    }
  }
  renderWorkersDOM();

  let storedData = {};
  const storageListeners = [];
  const messageListeners = [];
  const sentMessages = [];

  const chromeMock = {
    storage: {
      local: {
        get(key, cb) {
          const out = typeof key === 'string' ? { [key]: storedData[key] } : { ...storedData };
          if (cb) cb(out);
          return Promise.resolve(out);
        },
        set(obj, cb) {
          const changes = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: storedData[k], newValue: v };
            storedData[k] = v;
          }
          for (const fn of storageListeners) fn(changes, 'local');
          if (cb) cb();
          return Promise.resolve();
        }
      },
      onChanged: {
        addListener(fn) {
          storageListeners.push(fn);
        }
      }
    },
    runtime: {
      sendMessage(msg) {
        sentMessages.push(msg);
      },
      onMessage: {
        addListener(fn) {
          messageListeners.push(fn);
        }
      }
    }
  };

  const sandbox = {
    window,
    document,
    chrome: chromeMock,
    console,
    Date: {
      now: () => fakeNow
    },
    setInterval(fn) {
      intervalCallback = fn;
      return 1;
    },
    clearInterval() {}
  };
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/core/optimizer.js'), 'utf8'), sandbox);
  window.ADROptimizer = sandbox.ADROptimizer;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/content/content.js'), 'utf8'), sandbox);

  function sendMessage(msg) {
    return new Promise(resolve => {
      for (const fn of messageListeners) {
        fn(msg, {}, resolve);
      }
    });
  }

  function tick(ms = 1000) {
    fakeNow += ms;
    if (intervalCallback) intervalCallback();
  }

  function spawnStoryEvent(title, buttons) {
    const ev = document.createElement('div');
    ev.id = 'event';
    ev.className = 'eventPanel';
    const t = document.createElement('div');
    t.className = 'eventTitle';
    t.textContent = title;
    ev.appendChild(t);

    const exitBtns = document.createElement('div');
    exitBtns.id = 'exitButtons';
    for (const b of buttons) {
      const btn = document.createElement('div');
      btn.id = b.id;
      btn.className = 'button' + (b.disabled ? ' disabled' : '');
      btn.textContent = b.text;
      btn.addEventListener('click', () => {
        clicks.eventChoices.push(b.id);
        ev.remove();
      });
      exitBtns.appendChild(btn);
    }
    ev.appendChild(exitBtns);
    document.body.appendChild(ev);
    return ev;
  }

  function spawnCombatEvent() {
    const ev = document.createElement('div');
    ev.id = 'event';
    ev.className = 'eventPanel';
    const fight = document.createElement('div');
    fight.id = 'fight';
    const atk = document.createElement('div');
    atk.id = 'attackButtons';
    const punch = document.createElement('div');
    punch.id = 'attack_fists';
    punch.className = 'button';
    atk.appendChild(punch);
    ev.appendChild(fight);
    ev.appendChild(atk);
    document.body.appendChild(ev);
    return ev;
  }

  return {
    dom,
    clicks,
    sentMessages,
    sendMessage,
    tick,
    advanceTime(ms) {
      fakeNow += ms;
    },
    spawnStoryEvent,
    spawnCombatEvent,
    getState() {
      return JSON.parse(window.localStorage.getItem('gameState'));
    },
    setState(next) {
      window.localStorage.setItem('gameState', JSON.stringify(next));
      renderWorkersDOM();
    }
  };
}

test('background.js sets defaults on install and updates badge for ON/OFF/COMBAT', async () => {
  const badgeCalls = [];
  const stored = {};
  let installedCb = null;
  let msgCb = null;

  const bgSandbox = {
    chrome: {
      storage: {
        local: {
          async get(k) {
            return { [k]: stored[k] };
          },
          async set(obj) {
            Object.assign(stored, obj);
          }
        }
      },
      runtime: {
        onInstalled: { addListener: fn => { installedCb = fn; } },
        onMessage: { addListener: fn => { msgCb = fn; } }
      },
      action: {
        setBadgeText: arg => badgeCalls.push(['text', arg]),
        setBadgeBackgroundColor: arg => badgeCalls.push(['color', arg])
      }
    }
  };
  vm.createContext(bgSandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/background/service-worker.js'), 'utf8'), bgSandbox);

  await installedCb();
  assert.equal(stored.adrSettings.enabled, false);
  assert.deepEqual(JSON.parse(JSON.stringify(stored.adrSettings.targets)), { wood: 1 });

  msgCb({ type: 'STATUS_UPDATE', enabled: true, combatActive: false }, { tab: { id: 7 } });
  msgCb({ type: 'STATUS_UPDATE', enabled: true, combatActive: true }, { tab: { id: 7 } });
  assert.ok(badgeCalls.some(([k, v]) => k === 'text' && v.text === 'ON' && v.tabId === 7));
  assert.ok(badgeCalls.some(([k, v]) => k === 'text' && v.text === 'CBT' && v.tabId === 7));
});

test('content.js auto-clicks gather/traps and smartly stokes fire only below Burning', async () => {
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 20, fur: 0, meat: 0 },
    game: {
      population: 11,
      buildings: { hut: 3, trap: 2, cart: 1 },
      workers: { hunter: 0, tanner: 0 },
      fire: { value: 4, text: 'roaring' }
    }
  });

  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { enabled: true, autoGather: true, autoTraps: true, autoStoke: true, autoEvents: true, targets: { leather: 1 } }
  });

  // Fire is roaring (4): should NOT click stokeButton or lightButton, SHOULD click gather & traps
  h.tick(1000);
  assert.equal(h.clicks.gather, 1);
  assert.equal(h.clicks.traps, 1);
  assert.equal(h.clicks.stoke, 0);
  assert.equal(h.clicks.light, 0);

  // Fire drops to flickering (2): should click stokeButton
  const st = h.getState();
  st.game.fire = { value: 2, text: 'flickering' };
  h.setState(st);
  h.tick(1000);
  assert.equal(h.clicks.stoke, 1);

  // Fire dies (0): should click lightButton when wood >= 5
  st.game.fire = { value: 0, text: 'dead' };
  h.setState(st);
  h.tick(1000);
  assert.equal(h.clicks.light, 1);
});

test('content.js safely resolves story events after fade-in and pauses during World combat', async () => {
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 100, medicine: 1 },
    game: { population: 5, buildings: { hut: 2, trap: 1 }, workers: {}, fire: { value: 3, text: 'burning' } }
  });

  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { enabled: true, autoGather: true, autoTraps: true, autoStoke: false, autoEvents: true, targets: { wood: 1 } }
  });

  // 1) Sickness event with medicine available -> picks 'heal' after >= 650ms fade-in
  h.spawnStoryEvent('Sickness', [
    { id: 'heal', text: '1 medicine', disabled: false },
    { id: 'ignore', text: 'ignore it', disabled: false }
  ]);
  h.tick(100); // first seen
  assert.equal(h.clicks.eventChoices.length, 0);
  assert.equal(h.clicks.gather, 0); // paused while event open
  h.tick(700); // > 650ms
  assert.deepEqual(h.clicks.eventChoices, ['heal']);

  // 2) Nomad event -> ignores costly trades, clicks 'goodbye'
  h.spawnStoryEvent('The Nomad', [
    { id: 'buyScales', text: 'buy scales', disabled: false },
    { id: 'goodbye', text: 'say goodbye', disabled: false }
  ]);
  h.tick(100);
  h.tick(800);
  assert.deepEqual(h.clicks.eventChoices, ['heal', 'goodbye']);

  // 3) Combat event -> NEVER clicks, reports combatActive = true
  h.spawnCombatEvent();
  h.tick(1000);
  h.tick(1000);
  assert.equal(h.clicks.eventChoices.length, 2);
  const stateRes = await h.sendMessage({ type: 'GET_STATE' });
  assert.equal(stateRes.snapshot.combatActive, true);
  assert.equal(stateRes.recentEvents.length, 2);
});

test('content.js APPLY_OPTIMAL and autoApplyWorkers allocate workers accurately via DOM', async () => {
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 50 },
    game: {
      population: 11,
      buildings: { hut: 3 },
      workers: { hunter: 0, tanner: 0, trapper: 0 },
      fire: { value: 3, text: 'burning' }
    }
  });

  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { enabled: true, targets: { leather: 1 } }
  });

  const applied = await h.sendMessage({ type: 'APPLY_OPTIMAL' });
  assert.equal(applied.applyResult.applied, true);
  assert.equal(applied.snapshot.currentWorkers.hunter, 10);
  assert.equal(applied.snapshot.currentWorkers.tanner, 1);
  assert.equal(applied.snapshot.currentWorkers.gatherer, 0);

  // Switch to wood with autoApplyWorkers = true -> rebalances back to 11 gatherers on tick
  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { enabled: true, autoApplyWorkers: true, targets: { wood: 1 } }
  });
  h.tick(6000);
  const after = await h.sendMessage({ type: 'GET_STATE' });
  assert.equal(after.snapshot.currentWorkers.gatherer, 11);
  assert.equal(after.snapshot.currentWorkers.hunter, 0);
  assert.equal(after.snapshot.currentWorkers.tanner, 0);
});

test('content.js tracks live measured collection rate over >=15s and resets on RESET_STATS', async () => {
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 100 },
    game: { population: 5, buildings: { hut: 2 }, workers: {}, fire: { value: 3, text: 'burning' } }
  });

  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { enabled: true, autoGather: false, autoTraps: false, autoStoke: false, targets: { wood: 1 } }
  });

  h.tick(1000);
  const st = h.getState();
  st.stores.wood = 130; // +30 wood over 30 seconds => +60/min
  h.setState(st);
  h.tick(30_000);

  const res = await h.sendMessage({ type: 'GET_STATE' });
  assert.ok(Math.abs(res.liveStats.measuredPerMin.wood - 60) < 2);
  assert.equal(res.liveStats.sessionGained.wood, 30);

  const reset = await h.sendMessage({ type: 'RESET_STATS' });
  assert.equal(reset.actionCounts.gather, 0);
  assert.equal(reset.liveStats.sampleWindowSec, 0);
});

test('content.js protects post-combat loot modals and skips auto-rebalance when targets are empty', async () => {
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 100 },
    game: {
      population: 10,
      buildings: { hut: 3 },
      workers: { hunter: 4 },
      fire: { value: 3, text: 'burning' }
    }
  });

  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { enabled: true, autoEvents: true, autoApplyWorkers: true, targets: {} }
  });

  // Auto-rebalance should NOT touch manual hunter setup when no targets are selected
  h.tick(6000);
  const st1 = await h.sendMessage({ type: 'GET_STATE' });
  assert.equal(st1.snapshot.currentWorkers.hunter, 4);

  // Post-combat loot modal (#lootButtons + #exitButtons) must NOT be auto-dismissed
  const ev = h.dom.window.document.createElement('div');
  ev.id = 'event';
  ev.className = 'eventPanel';
  ev.innerHTML = '<div id="lootButtons"><div id="takeAll" class="button">take all</div></div><div id="exitButtons"><div id="leaveBtn" class="button">leave</div></div>';
  h.dom.window.document.body.appendChild(ev);

  h.tick(100);
  h.tick(1000);
  assert.equal(h.clicks.eventChoices.length, 0);
  const st2 = await h.sendMessage({ type: 'GET_STATE' });
  assert.equal(st2.snapshot.combatActive, true);
});

test('content.js detects availableResources strictly from live DOM elements', async () => {
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 10 },
    game: {
      population: 0,
      buildings: { hut: 0, trap: 0 },
      workers: {},
      fire: { value: 3, text: 'burning' }
    }
  });

  // Only #gatherButton exists, 0 traps, 0 villagers -> only wood is available
  const r1 = await h.sendMessage({ type: 'GET_STATE' });
  assert.deepEqual(JSON.parse(JSON.stringify(r1.snapshot.availableResources)), ['wood']);

  // Traps built -> trap drops become available; tanner DOM row added -> leather becomes available
  const st = h.getState();
  st.game.population = 4;
  st.game.buildings.trap = 2;
  st.game.workers = { tanner: 0 };
  h.setState(st);

  const r2 = await h.sendMessage({ type: 'GET_STATE' });
  const avail = JSON.parse(JSON.stringify(r2.snapshot.availableResources));
  assert.ok(avail.includes('wood'));
  assert.ok(avail.includes('leather'));
  assert.ok(avail.includes('scales'));
  assert.ok(!avail.includes('steel'));
  assert.ok(!avail.includes('bullets'));
});

test('content.js applies custom event rules (wanderer trades, nomad bait, thief action)', async () => {
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 900, fur: 300, bait: 0 },
    game: {
      population: 5,
      buildings: { hut: 2, trap: 2 },
      workers: {},
      fire: { value: 3, text: 'burning' }
    }
  });

  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: {
      enabled: true,
      autoGather: false,
      autoTraps: false,
      autoStoke: false,
      autoEvents: true,
      eventRules: {
        healVillagers: true,
        freeInvestigate: true,
        thiefAction: 'kill',
        generousTradeMinSurplus: 300,
        nomadBuyBaitMinFur: 200,
        shadyBuilderMinWood: 0
      },
      targets: { wood: 1 }
    }
  });

  // 1) Mysterious Wanderer: wood=900 >= 500 + 300 reserve -> chooses 'wood500'
  h.spawnStoryEvent('The Mysterious Wanderer', [
    { id: 'wood100', text: 'give 100', disabled: false },
    { id: 'wood500', text: 'give 500', disabled: false },
    { id: 'deny', text: 'turn him away', disabled: false }
  ]);
  h.tick(100);
  h.tick(700);
  assert.deepEqual(h.clicks.eventChoices, ['wood500']);

  // 2) The Thief -> chooses 'kill' per thiefAction
  h.spawnStoryEvent('The Thief', [
    { id: 'kill', text: 'hang him', disabled: false },
    { id: 'spare', text: 'spare him', disabled: false }
  ]);
  h.tick(100);
  h.tick(800);
  assert.deepEqual(h.clicks.eventChoices, ['wood500', 'kill']);

  // 3) The Nomad: fur=300 >= 5 + 200 reserve & bait=0 < 5 -> buys bait
  h.spawnStoryEvent('The Nomad', [
    { id: 'buyBait', text: 'buy bait', disabled: false },
    { id: 'goodbye', text: 'say goodbye', disabled: false }
  ]);
  h.tick(100);
  h.tick(800);
  assert.deepEqual(h.clicks.eventChoices, ['wood500', 'kill', 'buyBait']);
});

test('content.js and service-worker.js send & gate Combat and Goal-Reached alerts', async () => {
  // Part A: content.js emits ALERT_NOTIFY once per combat & once per reached goal, respects notificationsEnabled
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 100 },
    game: { population: 5, buildings: { hut: 2 }, workers: {}, fire: { value: 3, text: 'burning' } }
  });

  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: {
      enabled: true,
      autoGather: false,
      autoTraps: false,
      autoStoke: false,
      notificationsEnabled: true,
      notifyCombat: true,
      notifyGoals: true,
      resourceGoals: { wood: 150 },
      targets: { wood: 1 }
    }
  });

  h.tick(1000);
  const alertsBefore = h.sentMessages.filter(m => m.type === 'ALERT_NOTIFY');
  assert.equal(alertsBefore.length, 0);

  // Reach wood goal 150 -> emits 1 goal alert, not repeated on next tick
  const st = h.getState();
  st.stores.wood = 160;
  h.setState(st);
  h.tick(1000);
  h.tick(1000);
  const goalAlerts = h.sentMessages.filter(m => m.type === 'ALERT_NOTIFY' && m.category === 'goal');
  assert.equal(goalAlerts.length, 1);

  // Combat spawns -> emits 1 combat alert
  h.spawnCombatEvent();
  h.tick(1000);
  h.tick(1000);
  const combatAlerts = h.sentMessages.filter(m => m.type === 'ALERT_NOTIFY' && m.category === 'combat');
  assert.equal(combatAlerts.length, 1);

  // Part B: service-worker.js suppresses chrome.notifications.create when notificationsEnabled is false
  const createdNotifications = [];
  let msgCb = null;
  const stored = {
    adrSettings: { enabled: true, notificationsEnabled: false, notifyCombat: true, notifyGoals: true }
  };
  const bgSandbox = {
    chrome: {
      storage: { local: { async get(k) { return { [k]: stored[k] }; }, async set(o) { Object.assign(stored, o); } } },
      runtime: {
        onInstalled: { addListener() {} },
        onMessage: { addListener: fn => { msgCb = fn; } },
        getURL: p => `chrome-extension://test/${p}`
      },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      notifications: { create: (id, opts) => createdNotifications.push({ id, opts }) }
    }
  };
  vm.createContext(bgSandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/background/service-worker.js'), 'utf8'), bgSandbox);

  await msgCb({ type: 'ALERT_NOTIFY', category: 'combat', title: 'Combat', message: 'Paused' }, {});
  await new Promise(r => setTimeout(r, 10));
  assert.equal(createdNotifications.length, 0);

  stored.adrSettings.notificationsEnabled = true;
  await msgCb({ type: 'ALERT_NOTIFY', category: 'combat', title: 'Combat', message: 'Paused' }, {});
  await new Promise(r => setTimeout(r, 10));
  assert.equal(createdNotifications.length, 1);
});

test('content.js leaves World journey story encounters untouched while farming village in background', async () => {
  const h = createHarness({
    features: { location: { outside: true } },
    stores: { wood: 100 },
    game: { population: 5, buildings: { hut: 2, trap: 1 }, workers: {}, fire: { value: 3, text: 'burning' } }
  });

  // Simulate embarking on a World journey (#outerSlider slid to -700px)
  const outer = h.dom.window.document.createElement('div');
  outer.id = 'outerSlider';
  outer.style.left = '-700px';
  h.dom.window.document.body.appendChild(outer);

  await h.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { enabled: true, autoGather: true, autoTraps: true, autoStoke: false, autoEvents: true, targets: { wood: 1 } }
  });

  // Village farming continues safely in background when no World modal is open
  h.tick(1000);
  assert.equal(h.clicks.gather, 1);
  assert.equal(h.clicks.traps, 1);

  // Non-combat World landmark encounter opens (#exitButtons only) -> MUST NOT be auto-clicked
  h.spawnStoryEvent('An Old House', [
    { id: 'enter', text: 'enter', disabled: false },
    { id: 'leave', text: 'leave', disabled: false }
  ]);
  h.tick(100);
  h.tick(1000);
  assert.equal(h.clicks.eventChoices.length, 0);
  const st = await h.sendMessage({ type: 'GET_STATE' });
  assert.equal(st.snapshot.journeyActive, true);
});
