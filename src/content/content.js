/**
 * A Dark Room — Content Script
 *
 * Bridges live game state (DOM + localStorage.gameState) with ADROptimizer,
 * executes safe auto-clicking / smart fire stoking / safe event auto-resolve,
 * applies optimal villager allocations, and tracks real-time collection rates.
 */
(function () {
  'use strict';

  const Opt = window.ADROptimizer;
  if (!Opt) return;

  const DEFAULT_SETTINGS = {
    enabled: false,
    autoGather: true,
    autoTraps: true,
    autoStoke: true,
    autoEvents: true,
    autoApplyWorkers: false,
    burnStockpile: false,
    notificationsEnabled: true,
    notifyCombat: true,
    notifyGoals: true,
    eventRules: {
      healVillagers: true,
      freeInvestigate: true,
      thiefAction: 'spare',
      generousTradeMinSurplus: 0,
      nomadBuyBaitMinFur: 0,
      shadyBuilderMinWood: 0
    },
    resourceGoals: {},
    targets: { wood: 1 }
  };

  function mergeSettings(raw) {
    const src = raw || {};
    return {
      ...DEFAULT_SETTINGS,
      ...src,
      eventRules: {
        ...DEFAULT_SETTINGS.eventRules,
        ...(src.eventRules || {})
      },
      resourceGoals: { ...(src.resourceGoals || {}) },
      targets: { ...(src.targets || {}) }
    };
  }

  let settings = mergeSettings();
  let eventFirstSeenAt = 0;
  let lastEventClickAt = 0;
  let lastRebalanceAt = 0;
  let wasCombatActive = false;
  const notifiedGoals = new Set();
  let recentEvents = [];
  let actionCounts = { gather: 0, traps: 0, stoke: 0, events: 0 };

  // Rolling store snapshots for real-time actual rate calculation
  const storeSamples = []; // { ts: number, stores: Record<string, number> }
  const MAX_SAMPLE_WINDOW_MS = 180 * 1000;
  let sessionBaselineStores = null;
  let sessionStartedAt = null;

  // Fallback priority for safe exits / declining costly gambles
  const SAFE_EXIT_PRIORITY = [
    'mourn',
    'goodbye',
    'leave',
    'backinside',
    'end',
    'deny',
    'ignore'
  ];

  function safeParseGameState() {
    try {
      const raw = window.localStorage.getItem('gameState');
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function workerRowId(role) {
    return 'workers_row_' + role.replace(' ', '-');
  }

  function readGameSnapshot() {
    const state = safeParseGameState() || {};
    const game = state.game || {};
    const stores = state.stores || {};
    const buildings = game.buildings || {};
    const workersState = game.workers || {};

    const population = Math.max(0, Math.floor(game.population || 0));
    const unlockedSet = new Set();
    if (population > 0) unlockedSet.add('gatherer');

    // Discover unlocked workers from gameState and live DOM rows
    for (const key of Object.keys(workersState)) {
      if (Opt.WORKER_ORDER.includes(key)) unlockedSet.add(key);
    }
    for (const role of Opt.WORKER_ORDER) {
      if (document.getElementById(workerRowId(role))) {
        unlockedSet.add(role);
      }
    }

    const currentWorkers = {};
    let assignedOther = 0;
    for (const role of Opt.WORKER_ORDER) {
      if (role === 'gatherer') continue;
      const val = Math.max(0, Math.floor(workersState[role] || 0));
      currentWorkers[role] = val;
      assignedOther += val;
    }
    currentWorkers.gatherer = Math.max(0, population - assignedOther);

    const eventEl = document.querySelector('#event.eventPanel');
    const combatActive = Boolean(
      eventEl &&
        eventEl.querySelector('#fight, #attackButtons, #lootButtons, #dropMenu, #healButtons')
    );

    const outerSlider = document.getElementById('outerSlider');
    const outerLeft = outerSlider ? parseFloat(outerSlider.style.left || '0') : 0;
    const journeyActive = Number.isFinite(outerLeft) && outerLeft <= -350;

    const outsideUnlocked =
      Boolean(state.features?.location?.outside) ||
      Boolean(document.getElementById('outsidePanel'));

    const gatherBtn = document.getElementById('gatherButton');
    const trapsBtn = document.getElementById('trapsButton');
    const stokeBtn = document.getElementById('stokeButton');
    const lightBtn = document.getElementById('lightButton');

    const numTraps = Math.max(0, Math.floor(buildings.trap || 0));
    const unlockedWorkers = Opt.WORKER_ORDER.filter(r => unlockedSet.has(r));

    // Determine strictly what is currently farmable via live DOM elements + unlocks
    const availSet = new Set();
    if (Boolean(gatherBtn) || unlockedWorkers.includes('gatherer')) {
      availSet.add('wood');
    }
    if (Boolean(trapsBtn) && numTraps > 0) {
      for (const trapRes of Object.keys(Opt.TRAP_DROP_RATES)) {
        availSet.add(trapRes);
      }
    }
    for (const role of unlockedWorkers) {
      const income = Opt.WORKER_INCOME[role] || {};
      for (const [res, delta] of Object.entries(income)) {
        if (delta > 0) availSet.add(res);
      }
    }
    const availableResources = Opt.RESOURCE_IDS.filter(r => availSet.has(r));

    return {
      hasGameState: Boolean(state && (state.game || state.stores)),
      population,
      huts: Math.max(0, Math.floor(buildings.hut || 0)),
      numTraps,
      hasCart: (buildings.cart || 0) > 0,
      hasBuilder: (game.builder?.level || 0) >= 4,
      hasThieves: game.thieves === 1,
      fireValue: game.fire?.value ?? 0,
      fireText: game.fire?.text || 'unknown',
      outsideUnlocked,
      unlockedWorkers,
      availableResources,
      currentWorkers,
      stores,
      eventActive: Boolean(eventEl),
      combatActive,
      journeyActive,
      buttons: {
        gatherReady: Boolean(gatherBtn && !gatherBtn.classList.contains('disabled')),
        trapsReady: Boolean(trapsBtn && !trapsBtn.classList.contains('disabled')),
        stokeVisible: Boolean(stokeBtn && stokeBtn.style.display !== 'none'),
        stokeReady: Boolean(stokeBtn && !stokeBtn.classList.contains('disabled')),
        lightVisible: Boolean(lightBtn && lightBtn.style.display !== 'none'),
        lightReady: Boolean(lightBtn && !lightBtn.classList.contains('disabled'))
      }
    };
  }

  function buildOptimizerContext(snap) {
    return {
      population: snap.population,
      unlockedWorkers: snap.unlockedWorkers,
      outsideUnlocked: snap.outsideUnlocked,
      autoGather: settings.autoGather,
      autoTraps: settings.autoTraps,
      hasCart: snap.hasCart,
      numTraps: snap.numTraps,
      hasBuilder: snap.hasBuilder,
      hasThieves: snap.hasThieves,
      burnStockpile: settings.burnStockpile,
      currentStores: snap.stores
    };
  }

  function getEffectiveTargets(snap) {
    const avail = new Set(snap.availableResources || []);
    const filtered = {};
    for (const [res, w] of Object.entries(settings.targets || {})) {
      if (avail.has(res) && Number(w) > 0) {
        filtered[res] = Number(w);
      }
    }
    return filtered;
  }

  function computeRecommendation(snap) {
    const ctx = buildOptimizerContext(snap);
    const effectiveTargets = getEffectiveTargets(snap);
    const optimal = Opt.optimizeAllocation({ targets: effectiveTargets }, ctx);
    const currentSim = Opt.simulateSteadyState(snap.currentWorkers, ctx);
    return { optimal, currentSim };
  }

  /**
   * Applies target integer worker allocation via the game's native
   * .dnManyBtn / .dnBtn / .upManyBtn / .upBtn controls so StateManager stays synced.
   */
  function applyWorkerAllocation(targetAlloc, snap) {
    if (snap.eventActive) return { applied: false, reason: 'Event modal open' };
    if (snap.population <= 0) return { applied: false, reason: 'No villagers' };

    let clicks = 0;

    function adjustRole(role, delta) {
      const row = document.getElementById(workerRowId(role));
      if (!row) return;
      let remaining = Math.abs(delta);
      const isUp = delta > 0;
      const manyBtn = row.querySelector(isUp ? '.upManyBtn' : '.dnManyBtn');
      const oneBtn = row.querySelector(isUp ? '.upBtn' : '.dnBtn');

      while (remaining >= 10 && manyBtn && !manyBtn.classList.contains('disabled')) {
        manyBtn.click();
        remaining -= 10;
        clicks++;
      }
      while (remaining > 0 && oneBtn && !oneBtn.classList.contains('disabled')) {
        oneBtn.click();
        remaining -= 1;
        clicks++;
      }
    }

    // Pass 1: Decrease over-allocated non-gatherer roles first to free gatherers
    for (const role of Opt.WORKER_ORDER) {
      if (role === 'gatherer') continue;
      const curr = snap.currentWorkers[role] || 0;
      const goal = targetAlloc[role] || 0;
      if (curr > goal) {
        adjustRole(role, goal - curr);
      }
    }

    // Pass 2: Increase under-allocated non-gatherer roles
    for (const role of Opt.WORKER_ORDER) {
      if (role === 'gatherer') continue;
      const curr = snap.currentWorkers[role] || 0;
      const goal = targetAlloc[role] || 0;
      if (curr < goal) {
        adjustRole(role, goal - curr);
      }
    }

    return { applied: true, clicks };
  }

  function chooseEventButton(buttons, snap) {
    const rules = settings.eventRules || DEFAULT_SETTINGS.eventRules;
    const byId = id => buttons.find(b => b.id === id);
    const wood = Number(snap.stores.wood || 0);
    const fur = Number(snap.stores.fur || 0);
    const bait = Number(snap.stores.bait || 0);

    // 1. Heal sick villagers if medicine is available
    if (rules.healVillagers && byId('heal')) {
      return byId('heal');
    }

    // 2. Zero-cost investigation / tracking
    if (rules.freeInvestigate) {
      if (byId('track')) return byId('track');
      if (byId('investigate')) return byId('investigate');
    }

    // 3. The Thief policy (spare vs hang)
    if (byId('spare') || byId('kill')) {
      const pref = rules.thiefAction === 'kill' ? byId('kill') : byId('spare');
      if (pref) return pref;
    }

    // 4. Generous profitable trades (Mysterious Wanderer / The Beggar) when surplus threshold met
    const minSurplus = Number(rules.generousTradeMinSurplus || 0);
    if (minSurplus > 0) {
      if (byId('wood500') && wood >= 500 + minSurplus) return byId('wood500');
      if (byId('wood100') && wood >= 100 + minSurplus) return byId('wood100');
      if (byId('fur500') && fur >= 500 + minSurplus) return byId('fur500');
      if (byId('fur100') && fur >= 100 + minSurplus) return byId('fur100');
      if (byId('100furs') && fur >= 100 + minSurplus) return byId('100furs');
      if (byId('50furs') && fur >= 50 + minSurplus) return byId('50furs');
    }

    // 5. The Nomad: optionally stock up on cheap bait (5 fur) up to 2x trap count
    const baitMinFur = Number(rules.nomadBuyBaitMinFur || 0);
    if (
      baitMinFur > 0 &&
      snap.numTraps > 0 &&
      byId('buyBait') &&
      fur >= 5 + baitMinFur &&
      bait < Math.max(5, snap.numTraps * 2)
    ) {
      return byId('buyBait');
    }

    // 6. The Shady Builder (optional gamble when wood surplus exceeds threshold)
    const builderMinWood = Number(rules.shadyBuilderMinWood || 0);
    if (builderMinWood > 0 && byId('build') && byId('deny') && wood >= 300 + builderMinWood) {
      return byId('build');
    }

    // 7. Safe exit / decline costly options
    for (const id of SAFE_EXIT_PRIORITY) {
      const match = byId(id);
      if (match) return match;
    }

    return buttons[buttons.length - 1];
  }

  function handleEventModal(snap) {
    const eventEl = document.querySelector('#event.eventPanel');
    if (!eventEl) {
      eventFirstSeenAt = 0;
      return false;
    }

    // Never interfere with World combat or any World journey encounter!
    if (snap.combatActive || snap.journeyActive) return true;
    if (!settings.autoEvents) return true;

    const now = Date.now();
    if (!eventFirstSeenAt) {
      eventFirstSeenAt = now;
      return true;
    }
    // Wait briefly for fade-in and avoid rapid double-clicks
    if (now - eventFirstSeenAt < 650 || now - lastEventClickAt < 750) {
      return true;
    }

    const buttons = Array.from(
      eventEl.querySelectorAll('#exitButtons .button:not(.disabled)')
    );
    if (buttons.length === 0) return true;

    const chosen = chooseEventButton(buttons, snap);

    const titleEl = eventEl.querySelector('.eventTitle');
    const title = titleEl ? titleEl.textContent.trim() : 'Random Event';
    const choiceText = chosen.textContent.trim();

    chosen.click();
    lastEventClickAt = now;
    actionCounts.events++;

    recentEvents.unshift({
      ts: now,
      title,
      choice: choiceText,
      id: chosen.id
    });
    if (recentEvents.length > 15) recentEvents.length = 15;

    return true;
  }

  function recordStoreSample(snap) {
    const now = Date.now();
    const copy = {};
    for (const res of Opt.RESOURCE_IDS) {
      const n = Number(snap.stores[res] || 0);
      copy[res] = Number.isFinite(n) ? n : 0;
    }
    storeSamples.push({ ts: now, stores: copy });
    while (storeSamples.length > 2 && now - storeSamples[0].ts > MAX_SAMPLE_WINDOW_MS) {
      storeSamples.shift();
    }

    if (settings.enabled && !sessionBaselineStores) {
      sessionBaselineStores = { ...copy };
      sessionStartedAt = now;
    } else if (!settings.enabled) {
      sessionBaselineStores = null;
      sessionStartedAt = null;
    }
  }

  function computeMeasuredRates() {
    const measuredPerMin = {};
    const sessionGained = {};

    if (storeSamples.length >= 2) {
      const first = storeSamples[0];
      const last = storeSamples[storeSamples.length - 1];
      const elapsedSec = (last.ts - first.ts) / 1000;
      if (elapsedSec >= 15) {
        for (const res of Opt.RESOURCE_IDS) {
          measuredPerMin[res] = ((last.stores[res] - first.stores[res]) / elapsedSec) * 60;
        }
      }
    }

    if (sessionBaselineStores && storeSamples.length >= 1) {
      const latest = storeSamples[storeSamples.length - 1].stores;
      for (const res of Opt.RESOURCE_IDS) {
        sessionGained[res] = latest[res] - (sessionBaselineStores[res] || 0);
      }
    }

    return {
      sampleWindowSec:
        storeSamples.length >= 2
          ? Math.round((storeSamples[storeSamples.length - 1].ts - storeSamples[0].ts) / 1000)
          : 0,
      measuredPerMin,
      sessionGained,
      sessionElapsedSec: sessionStartedAt ? Math.round((Date.now() - sessionStartedAt) / 1000) : 0
    };
  }

  function sendAlertNotification(category, alertId, title, message) {
    try {
      chrome.runtime.sendMessage({
        type: 'ALERT_NOTIFY',
        category,
        alertId,
        title,
        message
      });
    } catch {
      // Ignore if background unavailable
    }
  }

  function checkAndSendAlerts(snap) {
    if (!settings.enabled || !settings.notificationsEnabled) {
      wasCombatActive = snap.combatActive;
      return;
    }

    if (settings.notifyCombat && snap.combatActive && !wasCombatActive) {
      sendAlertNotification(
        'combat',
        'adr-combat-' + Date.now(),
        'A Dark Room — Combat Active',
        'Auto-clicker paused for combat or loot. Switch to the game tab when ready.'
      );
    }
    wasCombatActive = snap.combatActive;

    if (settings.notifyGoals && snap.hasGameState) {
      const goals = settings.resourceGoals || {};
      for (const [res, rawGoal] of Object.entries(goals)) {
        const goal = Number(rawGoal);
        if (!Number.isFinite(goal) || goal <= 0) continue;
        const key = `${res}:${goal}`;
        const have = Number(snap.stores[res] || 0);
        if (have >= goal) {
          if (!notifiedGoals.has(key)) {
            notifiedGoals.add(key);
            sendAlertNotification(
              'goal',
              `adr-goal-${res}-${goal}`,
              `Goal Reached: ${res}`,
              `You now have ${Math.floor(have)} ${res} (target: ${goal}).`
            );
          }
        } else {
          notifiedGoals.delete(key);
        }
      }
    }
  }

  function runTick() {
    const snap = readGameSnapshot();
    recordStoreSample(snap);
    checkAndSendAlerts(snap);

    try {
      chrome.runtime.sendMessage({
        type: 'STATUS_UPDATE',
        enabled: settings.enabled,
        combatActive: snap.combatActive
      });
    } catch {
      // Extension context may reload
    }

    if (!settings.enabled || !snap.hasGameState) return;

    // 1. Handle event modal first; pause background clicks while modal is open
    const modalOpen = handleEventModal(snap);
    if (modalOpen) return;

    // 2. Smart auto-stoke / light fire (only when below Burning to save wood)
    if (settings.autoStoke) {
      const lightBtn = document.getElementById('lightButton');
      const stokeBtn = document.getElementById('stokeButton');
      const wood = snap.stores.wood || 0;
      if (snap.fireValue === 0 && lightBtn && lightBtn.style.display !== 'none' && !lightBtn.classList.contains('disabled') && wood >= 5) {
        lightBtn.click();
        actionCounts.stoke++;
      } else if (snap.fireValue > 0 && snap.fireValue < 3 && stokeBtn && stokeBtn.style.display !== 'none' && !stokeBtn.classList.contains('disabled') && wood >= 1) {
        stokeBtn.click();
        actionCounts.stoke++;
      }
    }

    // 3. Auto-gather wood
    if (settings.autoGather) {
      const gatherBtn = document.getElementById('gatherButton');
      if (gatherBtn && !gatherBtn.classList.contains('disabled')) {
        gatherBtn.click();
        actionCounts.gather++;
      }
    }

    // 4. Auto-check traps
    if (settings.autoTraps) {
      const trapsBtn = document.getElementById('trapsButton');
      if (trapsBtn && !trapsBtn.classList.contains('disabled')) {
        trapsBtn.click();
        actionCounts.traps++;
      }
    }

    // 5. Auto-rebalance workers when enabled and at least one target is active (checked every 5s)
    const now = Date.now();
    const hasTargets = Object.keys(settings.targets || {}).length > 0;
    if (settings.autoApplyWorkers && hasTargets && snap.population > 0 && now - lastRebalanceAt >= 5000) {
      const { optimal } = computeRecommendation(snap);
      const needsChange = Opt.WORKER_ORDER.some(
        r => (snap.currentWorkers[r] || 0) !== (optimal.allocation[r] || 0)
      );
      if (needsChange) {
        applyWorkerAllocation(optimal.allocation, snap);
      }
      lastRebalanceAt = now;
    }
  }

  function buildFullPayload() {
    const snap = readGameSnapshot();
    const { optimal, currentSim } = computeRecommendation(snap);
    const liveStats = computeMeasuredRates();

    return {
      ok: true,
      settings,
      snapshot: snap,
      optimal,
      currentSimulation: currentSim,
      liveStats,
      actionCounts,
      recentEvents
    };
  }

  // Load settings initially and listen for changes
  chrome.storage.local.get('adrSettings', data => {
    if (data && data.adrSettings) {
      settings = mergeSettings(data.adrSettings);
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.adrSettings?.newValue) {
      settings = mergeSettings(changes.adrSettings.newValue);
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'GET_STATE') {
      sendResponse(buildFullPayload());
      return true;
    }

    if (msg.type === 'UPDATE_SETTINGS') {
      settings = mergeSettings(msg.settings);
      chrome.storage.local.set({ adrSettings: settings }, () => {
        sendResponse(buildFullPayload());
      });
      return true;
    }

    if (msg.type === 'APPLY_OPTIMAL') {
      const snap = readGameSnapshot();
      const { optimal } = computeRecommendation(snap);
      const res = applyWorkerAllocation(optimal.allocation, snap);
      sendResponse({ ...buildFullPayload(), applyResult: res });
      return true;
    }

    if (msg.type === 'RESET_STATS') {
      storeSamples.length = 0;
      sessionBaselineStores = null;
      sessionStartedAt = null;
      actionCounts = { gather: 0, traps: 0, stoke: 0, events: 0 };
      recentEvents = [];
      sendResponse(buildFullPayload());
      return true;
    }
  });

  // 1-second loop
  setInterval(runTick, 1000);
})();
