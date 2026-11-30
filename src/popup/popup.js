'use strict';

const Opt = window.ADROptimizer;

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

const DEFAULT_UI_PREFS = {
  theme: 'dark',
  showDetails: false,
  collapsed: {}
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

let activeTabId = null;
let isConnected = false;
let currentUnit = 'min'; // 'min' | 'hr'
let activePane = 'farm';
let statePayload = null;
let localSettings = mergeSettings();
let uiPrefs = { ...DEFAULT_UI_PREFS };

const el = {
  statusDot: document.getElementById('statusDot'),
  statusLabel: document.getElementById('statusLabel'),
  btnToggleTheme: document.getElementById('btnToggleTheme'),
  masterStateText: document.getElementById('masterStateText'),
  toggleEnabled: document.getElementById('toggleEnabled'),
  disconnectedBanner: document.getElementById('disconnectedBanner'),
  combatBanner: document.getElementById('combatBanner'),
  thiefBanner: document.getElementById('thiefBanner'),
  statPop: document.getElementById('statPop'),
  statTraps: document.getElementById('statTraps'),
  statCart: document.getElementById('statCart'),
  statFire: document.getElementById('statFire'),
  tabBtns: document.querySelectorAll('.tab-btn'),
  tabFarm: document.getElementById('tabFarm'),
  tabControls: document.getElementById('tabControls'),
  eventsBadge: document.getElementById('eventsBadge'),
  plannerCard: document.getElementById('plannerCard'),
  planPop: document.getElementById('planPop'),
  planTraps: document.getElementById('planTraps'),
  planCart: document.getElementById('planCart'),
  planAllWorkers: document.getElementById('planAllWorkers'),
  resourceGrid: document.getElementById('resourceGrid'),
  btnRefreshState: document.getElementById('btnRefreshState'),
  btnClearTargets: document.getElementById('btnClearTargets'),
  priorityHint: document.getElementById('priorityHint'),
  btnToggleDetails: document.getElementById('btnToggleDetails'),
  unitSwitch: document.getElementById('unitSwitch'),
  estimateList: document.getElementById('estimateList'),
  hintsBox: document.getElementById('hintsBox'),
  storesCard: document.getElementById('storesCard'),
  storesGrid: document.getElementById('storesGrid'),
  planSummary: document.getElementById('planSummary'),
  btnApplyWorkers: document.getElementById('btnApplyWorkers'),
  workerTableBody: document.getElementById('workerTableBody'),
  toggleGather: document.getElementById('toggleGather'),
  toggleTraps: document.getElementById('toggleTraps'),
  toggleStoke: document.getElementById('toggleStoke'),
  toggleEvents: document.getElementById('toggleEvents'),
  toggleAutoRebalance: document.getElementById('toggleAutoRebalance'),
  toggleBurnStockpile: document.getElementById('toggleBurnStockpile'),
  toggleNotifications: document.getElementById('toggleNotifications'),
  toggleNotifyCombat: document.getElementById('toggleNotifyCombat'),
  toggleNotifyGoals: document.getElementById('toggleNotifyGoals'),
  rowNotifyCombat: document.getElementById('rowNotifyCombat'),
  rowNotifyGoals: document.getElementById('rowNotifyGoals'),
  ruleHeal: document.getElementById('ruleHeal'),
  ruleInvestigate: document.getElementById('ruleInvestigate'),
  ruleThief: document.getElementById('ruleThief'),
  ruleGenerous: document.getElementById('ruleGenerous'),
  ruleNomadBait: document.getElementById('ruleNomadBait'),
  ruleShady: document.getElementById('ruleShady'),
  btnResetStats: document.getElementById('btnResetStats'),
  clicksSummary: document.getElementById('clicksSummary'),
  eventsLog: document.getElementById('eventsLog')
};

function fmtRate(perMin) {
  const val = currentUnit === 'hr' ? perMin * 60 : perMin;
  const abs = Math.abs(val);
  if (abs < 0.005) return '0';
  if (abs >= 100) return Math.round(val).toString();
  if (abs >= 10) return val.toFixed(1).replace(/\.0$/, '');
  return val.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function unitSuffix() {
  return currentUnit === 'hr' ? '/hr' : '/min';
}

function formatDurationMinutes(mins) {
  if (!Number.isFinite(mins) || mins <= 0) return '0m';
  if (mins < 1) return '<1m';
  if (mins < 60) return `~${Math.ceil(mins)}m`;
  const hrs = Math.floor(mins / 60);
  const rem = Math.round(mins % 60);
  return rem > 0 ? `~${hrs}h ${rem}m` : `~${hrs}h`;
}

function applyUiPrefs() {
  const theme = uiPrefs.theme === 'light' ? 'light' : 'dark';
  document.body.setAttribute('data-theme', theme);
  el.btnToggleTheme.textContent = theme === 'light' ? '◐ Dark' : '◐ Light';
  el.btnToggleDetails.classList.toggle('active', Boolean(uiPrefs.showDetails));

  for (const id of ['storesCard', 'alertsCard', 'rulesCard', 'logCard']) {
    const node = document.getElementById(id);
    if (node && typeof uiPrefs.collapsed?.[id] === 'boolean') {
      node.open = !uiPrefs.collapsed[id];
    }
  }
}

async function saveUiPrefs(patch) {
  uiPrefs = {
    ...uiPrefs,
    ...patch,
    collapsed: { ...(uiPrefs.collapsed || {}), ...(patch.collapsed || {}) }
  };
  applyUiPrefs();
  await chrome.storage.local.set({ adrUiPrefs: uiPrefs });
}

function sendToTab(message) {
  return new Promise(resolve => {
    if (!activeTabId) return resolve(null);
    chrome.tabs.sendMessage(activeTabId, message, response => {
      if (chrome.runtime.lastError || !response) {
        resolve(null);
      } else {
        resolve(response);
      }
    });
  });
}

async function persistAndSyncSettings(nextPartial) {
  localSettings = mergeSettings({
    ...localSettings,
    ...nextPartial,
    eventRules: {
      ...localSettings.eventRules,
      ...(nextPartial.eventRules || {})
    }
  });
  await chrome.storage.local.set({ adrSettings: localSettings });
  if (isConnected) {
    const res = await sendToTab({ type: 'UPDATE_SETTINGS', settings: localSettings });
    if (res && res.ok) {
      statePayload = res;
      render();
      return;
    }
  }
  renderOfflinePlanner();
}

function getOfflineSnapshot() {
  const pop = Math.max(0, Math.floor(Number(el.planPop.value) || 0));
  const traps = Math.max(0, Math.floor(Number(el.planTraps.value) || 0));
  const cart = el.planCart.checked;
  const allUnlocked = el.planAllWorkers.checked;

  const unlockedWorkers = allUnlocked
    ? [...Opt.WORKER_ORDER]
    : ['gatherer', 'hunter', 'trapper', 'tanner', 'charcutier'];

  const currentWorkers = {};
  for (const r of Opt.WORKER_ORDER) currentWorkers[r] = 0;
  currentWorkers.gatherer = pop;

  const availSet = new Set(['wood']);
  if (traps > 0) {
    for (const r of Object.keys(Opt.TRAP_DROP_RATES)) availSet.add(r);
  }
  for (const role of unlockedWorkers) {
    for (const [res, delta] of Object.entries(Opt.WORKER_INCOME[role] || {})) {
      if (delta > 0) availSet.add(res);
    }
  }

  return {
    hasGameState: true,
    population: pop,
    numTraps: traps,
    hasCart: cart,
    hasBuilder: false,
    hasThieves: false,
    fireValue: 3,
    fireText: 'planner',
    outsideUnlocked: true,
    unlockedWorkers,
    availableResources: Opt.RESOURCE_IDS.filter(r => availSet.has(r)),
    currentWorkers,
    stores: {},
    eventActive: false,
    combatActive: false
  };
}

function renderOfflinePlanner() {
  isConnected = false;
  const snap = getOfflineSnapshot();
  const ctx = {
    population: snap.population,
    unlockedWorkers: snap.unlockedWorkers,
    outsideUnlocked: true,
    autoGather: localSettings.autoGather,
    autoTraps: localSettings.autoTraps,
    hasCart: snap.hasCart,
    numTraps: snap.numTraps,
    hasBuilder: false,
    hasThieves: false,
    burnStockpile: localSettings.burnStockpile,
    currentStores: {}
  };
  const optimal = Opt.optimizeAllocation({ targets: localSettings.targets }, ctx);
  const currentSim = Opt.simulateSteadyState(snap.currentWorkers, ctx);

  statePayload = {
    ok: true,
    settings: localSettings,
    snapshot: snap,
    optimal,
    currentSimulation: currentSim,
    liveStats: { sampleWindowSec: 0, measuredPerMin: {}, sessionGained: {}, sessionElapsedSec: 0 },
    actionCounts: { gather: 0, traps: 0, stoke: 0, events: 0 },
    recentEvents: []
  };
  render();
}

function switchTab(tabName) {
  activePane = tabName;
  el.tabBtns.forEach(btn => {
    const match = btn.dataset.tab === tabName;
    btn.classList.toggle('active', match);
    btn.setAttribute('aria-selected', match ? 'true' : 'false');
  });
  el.tabFarm.classList.toggle('hidden', tabName !== 'farm');
  el.tabControls.classList.toggle('hidden', tabName !== 'controls');
}

function createResourceChip(res, weight, targetKeysCount, targets) {
  const isActive = weight > 0;
  const chip = document.createElement('div');
  chip.className = `res-chip${isActive ? ' active' : ''}`;
  chip.dataset.resource = res.id;
  chip.title = `Click to ${isActive ? 'stop farming' : 'farm'} ${res.label}`;

  const nameSpan = document.createElement('span');
  nameSpan.textContent = res.label;
  chip.appendChild(nameSpan);

  if (isActive && targetKeysCount >= 2) {
    const wBtn = document.createElement('button');
    wBtn.type = 'button';
    wBtn.className = 'weight-btn';
    wBtn.textContent = `${weight}x`;
    wBtn.title = 'Click to change priority (1x -> 2x -> 3x)';
    wBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      const nextW = weight >= 3 ? 1 : weight + 1;
      persistAndSyncSettings({ targets: { ...targets, [res.id]: nextW } });
    });
    chip.appendChild(wBtn);
  }

  chip.addEventListener('click', () => {
    const nextTargets = { ...targets };
    if (isActive) {
      delete nextTargets[res.id];
    } else {
      nextTargets[res.id] = 1;
    }
    persistAndSyncSettings({ targets: nextTargets });
  });

  return chip;
}

function renderStoresBox(snapshot) {
  const stores = snapshot.stores || {};
  const entries = Object.entries(stores)
    .filter(([, val]) => typeof val === 'number' && Number.isFinite(val) && val > 0)
    .sort((a, b) => {
      const idxA = Opt.RESOURCE_IDS.indexOf(a[0]);
      const idxB = Opt.RESOURCE_IDS.indexOf(b[0]);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a[0].localeCompare(b[0]);
    });

  if (!isConnected || entries.length === 0) {
    el.storesCard.classList.add('hidden');
    return;
  }

  el.storesCard.classList.remove('hidden');
  el.storesGrid.innerHTML = '';
  for (const [k, v] of entries) {
    const item = document.createElement('div');
    item.className = 'store-item';
    item.innerHTML = `<span class="k">${escapeHtml(k)}</span><span class="v">${Math.floor(v)}</span>`;
    el.storesGrid.appendChild(item);
  }
}

function render() {
  if (!statePayload) return;
  const { settings, snapshot, optimal, currentSimulation, liveStats, actionCounts, recentEvents } = statePayload;
  localSettings = mergeSettings(settings);

  // Header & Banners
  el.disconnectedBanner.classList.toggle('hidden', isConnected);
  el.plannerCard.classList.toggle('hidden', isConnected);
  el.combatBanner.classList.toggle('hidden', !snapshot.combatActive);

  el.masterStateText.textContent = localSettings.enabled ? 'ON' : 'OFF';
  el.masterStateText.classList.toggle('on', localSettings.enabled);

  if (!isConnected) {
    el.statusDot.className = 'ember-dot';
    el.statusLabel.textContent = 'Planner Mode (open game tab to sync)';
  } else if (snapshot.combatActive) {
    el.statusDot.className = 'ember-dot combat';
    el.statusLabel.textContent = 'Paused for Combat';
  } else if (snapshot.journeyActive && localSettings.enabled) {
    el.statusDot.className = 'ember-dot on';
    el.statusLabel.textContent = 'On Journey · Background farming';
  } else if (localSettings.enabled) {
    el.statusDot.className = 'ember-dot on';
    el.statusLabel.textContent = 'Farming Active';
  } else {
    el.statusDot.className = 'ember-dot';
    el.statusLabel.textContent = 'Connected · Paused';
  }

  if (snapshot.hasThieves) {
    el.thiefBanner.classList.remove('hidden');
    el.thiefBanner.textContent = 'Thieves active (-60 wood, -30 fur, -30 meat/min). Resolve "The Thief" event to stop losses.';
  } else {
    el.thiefBanner.classList.add('hidden');
  }

  // Stats pills
  el.statPop.textContent = snapshot.population;
  el.statTraps.textContent = snapshot.numTraps;
  el.statCart.textContent = snapshot.hasCart ? 'Yes' : 'No';
  el.statFire.textContent = snapshot.fireText || '—';

  // Automation & Notification Toggles
  el.toggleEnabled.checked = localSettings.enabled;
  el.toggleGather.checked = localSettings.autoGather;
  el.toggleTraps.checked = localSettings.autoTraps;
  el.toggleStoke.checked = localSettings.autoStoke;
  el.toggleEvents.checked = localSettings.autoEvents;
  el.toggleAutoRebalance.checked = localSettings.autoApplyWorkers;
  el.toggleBurnStockpile.checked = localSettings.burnStockpile;

  el.toggleNotifications.checked = localSettings.notificationsEnabled;
  el.toggleNotifyCombat.checked = localSettings.notifyCombat;
  el.toggleNotifyGoals.checked = localSettings.notifyGoals;
  el.rowNotifyCombat.classList.toggle('disabled', !localSettings.notificationsEnabled);
  el.rowNotifyGoals.classList.toggle('disabled', !localSettings.notificationsEnabled);

  // Event Rules
  const rules = localSettings.eventRules;
  el.ruleHeal.checked = Boolean(rules.healVillagers);
  el.ruleInvestigate.checked = Boolean(rules.freeInvestigate);
  el.ruleThief.value = rules.thiefAction === 'kill' ? 'kill' : 'spare';
  el.ruleGenerous.value = String(rules.generousTradeMinSurplus || 0);
  el.ruleNomadBait.value = String(rules.nomadBuyBaitMinFur || 0);
  el.ruleShady.value = String(rules.shadyBuilderMinWood || 0);

  // Resource Chips (strictly live-available)
  const availableSet = new Set(snapshot.availableResources || []);
  const rawTargets = localSettings.targets || {};
  const targets = {};
  for (const [k, v] of Object.entries(rawTargets)) {
    if (availableSet.has(k) && Number(v) > 0) targets[k] = Number(v);
  }
  const targetKeys = Object.keys(targets);
  el.resourceGrid.innerHTML = '';

  const availableDefs = Opt.ALL_RESOURCES.filter(res => availableSet.has(res.id));
  for (const res of availableDefs) {
    const weight = targets[res.id] || 0;
    el.resourceGrid.appendChild(createResourceChip(res, weight, targetKeys.length, targets));
  }

  if (availableDefs.length === 0) {
    el.resourceGrid.innerHTML = `<div class="helper-text">No farmable resources detected in the DOM yet. Venture outside or build traps, then click ↻ Refresh.</div>`;
  }

  el.priorityHint.classList.toggle('hidden', targetKeys.length < 2);

  // Worker Allocation Table
  el.workerTableBody.innerHTML = '';
  const optAlloc = optimal.allocation;
  const dutyFactors = optimal.simulation.dutyFactors;
  let movedCount = 0;

  for (const role of snapshot.unlockedWorkers) {
    const nowCount = snapshot.currentWorkers[role] || 0;
    const bestCount = optAlloc[role] || 0;
    const diff = bestCount - nowCount;
    if (diff > 0) movedCount += diff;

    const tr = document.createElement('tr');
    const duty = dutyFactors[role] || 0;
    const dutyNote = bestCount > 0 && duty < 0.99 ? `<span class="role-note">(${Math.round(duty * 100)}% speed)</span>` : '';

    let deltaHtml = '';
    if (diff > 0) deltaHtml = `<span class="delta-up">+${diff}</span>`;
    else if (diff < 0) deltaHtml = `<span class="delta-dn">${diff}</span>`;

    tr.innerHTML = `
      <td>${role}${dutyNote}</td>
      <td class="num">${nowCount}</td>
      <td class="num"><strong>${bestCount}</strong>${deltaHtml}</td>
    `;
    el.workerTableBody.appendChild(tr);
  }

  const anyDiff = Opt.WORKER_ORDER.some(r => (snapshot.currentWorkers[r] || 0) !== (optAlloc[r] || 0));
  if (snapshot.unlockedWorkers.length === 0) {
    el.workerTableBody.innerHTML = `<tr><td colspan="3" style="color: var(--ink-dim)">No villagers yet — gather wood and build huts.</td></tr>`;
    el.planSummary.textContent = 'Gather wood to get started';
  } else if (targetKeys.length === 0) {
    el.planSummary.textContent = 'Pick a resource above';
  } else if (!anyDiff) {
    el.planSummary.textContent = 'Optimal';
  } else {
    el.planSummary.textContent = `Move ${movedCount} villager${movedCount === 1 ? '' : 's'}`;
  }

  el.btnApplyWorkers.disabled = !isConnected || !anyDiff || snapshot.population === 0 || snapshot.eventActive;
  el.btnApplyWorkers.textContent = anyDiff ? 'Apply Best Setup' : 'Optimal ✓';

  // Estimated Harvest (Clean 2-line default, expandable Breakdown via Details)
  const editingGoal =
    document.activeElement &&
    document.activeElement.classList &&
    document.activeElement.classList.contains('goal-input');

  if (!editingGoal) {
    el.estimateList.innerHTML = '';
    const shown = new Set(targetKeys);
    for (const r of Opt.RESOURCE_IDS) {
      if (Math.abs(optimal.simulation.perMin[r]) > 0.01) {
        shown.add(r);
      }
    }

    const orderedShown = Opt.RESOURCE_IDS.filter(r => shown.has(r));
    for (const resId of orderedShown) {
      const isTarget = Boolean(targets[resId]);
      const projMin = optimal.simulation.perMin[resId] || 0;
      const currMin = currentSimulation.perMin[resId] || 0;
      const measured = liveStats.measuredPerMin ? liveStats.measuredPerMin[resId] : undefined;
      const gained = liveStats.sessionGained ? liveStats.sessionGained[resId] : undefined;
      const haveAmt = Math.floor(Number(snapshot.stores?.[resId] || 0));

      const bd = optimal.simulation.breakdown;
      const parts = [];
      if (Math.abs(bd.workers[resId]) > 1e-4) parts.push(`villagers ${fmtRate(bd.workers[resId] * 6)}`);
      if (Math.abs(bd.gather[resId]) > 1e-4) parts.push(`gather ${fmtRate(bd.gather[resId] * 6)}`);
      if (Math.abs(bd.traps[resId]) > 1e-4) parts.push(`traps ${fmtRate(bd.traps[resId] * 6)}`);
      if (Math.abs(bd.builder[resId]) > 1e-4) parts.push(`builder ${fmtRate(bd.builder[resId] * 6)}`);
      if (Math.abs(bd.thieves[resId]) > 1e-4) parts.push(`thieves ${fmtRate(bd.thieves[resId] * 6)}`);

      const row = document.createElement('div');
      row.className = `est-row${isTarget ? ' target' : ''}`;

      const cls = projMin > 0.005 ? '' : projMin < -0.005 ? 'neg' : 'zero';
      const sign = projMin > 0.005 ? '+' : '';
      const currText = anyDiff && Math.abs(currMin - projMin) > 0.01
        ? `now ${currMin > 0.005 ? '+' : ''}${fmtRate(currMin)} · `
        : '';
      const liveText =
        isConnected && typeof measured === 'number'
          ? `actual ${measured > 0 ? '+' : ''}${fmtRate(measured)}${unitSuffix()}` +
            (typeof gained === 'number' && localSettings.enabled ? ` (${gained >= 0 ? '+' : ''}${Math.round(gained)})` : '')
          : isConnected
            ? 'measuring…'
            : 'planner';

      const leftDiv = document.createElement('div');
      const haveHtml = isConnected ? ` <span class="est-have">· have ${haveAmt}</span>` : '';
      leftDiv.innerHTML = `<div class="est-name">${escapeHtml(resId)}${isTarget ? ' ★' : ''}${haveHtml}</div>`;

      if (uiPrefs.showDetails && parts.length > 0) {
        const bdDiv = document.createElement('div');
        bdDiv.className = 'est-breakdown';
        bdDiv.textContent = parts.join(' · ');
        leftDiv.appendChild(bdDiv);
      }

      if (isTarget && isConnected) {
        const goalWrap = document.createElement('div');
        goalWrap.className = 'est-goal';
        const goalVal = localSettings.resourceGoals?.[resId] || '';

        const lbl = document.createElement('span');
        lbl.textContent = 'Goal:';

        const inp = document.createElement('input');
        inp.type = 'number';
        inp.min = '0';
        inp.placeholder = '—';
        inp.className = 'goal-input';
        inp.dataset.goalResource = resId;
        inp.value = goalVal ? String(goalVal) : '';

        const statusSpan = document.createElement('span');
        const updateGoalStatus = val => {
          if (val > 0) {
            if (haveAmt >= val) {
              statusSpan.className = 'goal-met';
              statusSpan.textContent = '✓ reached';
            } else if (projMin > 0.005) {
              statusSpan.className = '';
              statusSpan.textContent = formatDurationMinutes((val - haveAmt) / projMin);
            } else {
              statusSpan.className = '';
              statusSpan.textContent = '';
            }
          } else {
            statusSpan.className = '';
            statusSpan.textContent = '';
          }
        };
        updateGoalStatus(goalVal);

        inp.addEventListener('input', () => {
          const parsed = Math.max(0, Math.floor(Number(inp.value) || 0));
          updateGoalStatus(parsed);
        });
        inp.addEventListener('keydown', ev => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            inp.blur();
          }
        });
        inp.addEventListener('change', () => {
          const parsed = Math.max(0, Math.floor(Number(inp.value) || 0));
          const nextGoals = { ...(localSettings.resourceGoals || {}) };
          if (parsed > 0) nextGoals[resId] = parsed;
          else delete nextGoals[resId];
          persistAndSyncSettings({ resourceGoals: nextGoals });
        });

        goalWrap.appendChild(lbl);
        goalWrap.appendChild(inp);
        goalWrap.appendChild(statusSpan);
        leftDiv.appendChild(goalWrap);
      }

      const rightDiv = document.createElement('div');
      rightDiv.className = 'est-val';
      const subLine = uiPrefs.showDetails ? `${currText}${liveText}` : liveText;
      rightDiv.innerHTML = `
        <div class="proj ${cls}">${sign}${fmtRate(projMin)}${unitSuffix()}</div>
        <div class="live">${subLine}</div>
      `;

      row.appendChild(leftDiv);
      row.appendChild(rightDiv);
      el.estimateList.appendChild(row);
    }

    if (orderedShown.length === 0) {
      el.estimateList.innerHTML = `<div class="helper-text">Select one or more resources above to see expected collection rates.</div>`;
    }
  }

  renderStoresBox(snapshot);

  const hints = [];
  for (const item of optimal.targetAnalysis || []) {
    if (item.hint) hints.push(`<strong>${escapeHtml(item.resource)}:</strong> ${escapeHtml(item.hint)}`);
  }
  for (const b of optimal.simulation.bottlenecks || []) {
    if (localSettings.burnStockpile && b.secondsUntilEmpty > 0) {
      const mins = Math.round(b.secondsUntilEmpty / 60);
      hints.push(`<strong>${escapeHtml(b.resource)}</strong> stockpile draining (-${fmtRate(b.deficitPerMin)}${unitSuffix()}, ~${mins}m left).`);
    }
  }
  if (hints.length > 0) {
    el.hintsBox.classList.remove('hidden');
    el.hintsBox.innerHTML = hints.join('<br>');
  } else {
    el.hintsBox.classList.add('hidden');
  }

  const evCount = actionCounts.events || 0;
  el.eventsBadge.textContent = evCount;
  el.eventsBadge.classList.toggle('hidden', evCount === 0);

  el.clicksSummary.textContent =
    `Clicks — Gather: ${actionCounts.gather} · Traps: ${actionCounts.traps} · Fire: ${actionCounts.stoke} · Events: ${evCount}`;

  if (recentEvents && recentEvents.length > 0) {
    el.eventsLog.innerHTML = recentEvents
      .slice(0, 8)
      .map(ev => {
        const t = new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return `<div>[${t}] <strong>${escapeHtml(ev.title)}</strong> → ${escapeHtml(ev.choice)}</div>`;
      })
      .join('');
  } else {
    el.eventsLog.innerHTML = `<div class="helper-text">No random events auto-resolved yet.</div>`;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function findGameTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  let tab = tabs && tabs[0];
  const isGameUrl = u =>
    Boolean(u && (u.includes('adarkroom.doublespeakgames.com') || u.includes('doublespeakgames.github.io/adarkroom')));

  if (!isGameUrl(tab?.url)) {
    const gameTabs = await chrome.tabs.query({
      url: ['https://adarkroom.doublespeakgames.com/*', 'https://doublespeakgames.github.io/adarkroom/*']
    });
    if (gameTabs && gameTabs.length > 0) {
      tab = gameTabs[0];
    }
  }
  return tab && isGameUrl(tab.url) ? tab.id : null;
}

let pollTimerId = null;

async function refreshLiveState() {
  if (!activeTabId) {
    activeTabId = await findGameTab();
  }
  if (!activeTabId) {
    renderOfflinePlanner();
    return;
  }
  const res = await sendToTab({ type: 'GET_STATE' });
  if (res && res.ok) {
    isConnected = true;
    statePayload = res;
    render();
    if (!pollTimerId) {
      pollTimerId = setInterval(refreshLiveState, 1500);
    }
  } else {
    activeTabId = null;
    renderOfflinePlanner();
  }
}

async function init() {
  const stored = await chrome.storage.local.get(['adrSettings', 'adrUiPrefs']);
  if (stored?.adrSettings) {
    localSettings = mergeSettings(stored.adrSettings);
  }
  if (stored?.adrUiPrefs) {
    uiPrefs = { ...DEFAULT_UI_PREFS, ...stored.adrUiPrefs, collapsed: { ...(stored.adrUiPrefs.collapsed || {}) } };
  }
  applyUiPrefs();

  await refreshLiveState();

  el.tabBtns.forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  el.btnToggleTheme.addEventListener('click', () => {
    saveUiPrefs({ theme: uiPrefs.theme === 'light' ? 'dark' : 'light' });
  });

  el.btnToggleDetails.addEventListener('click', () => {
    saveUiPrefs({ showDetails: !uiPrefs.showDetails });
    render();
  });

  for (const id of ['storesCard', 'alertsCard', 'rulesCard', 'logCard']) {
    const node = document.getElementById(id);
    if (node) {
      node.addEventListener('toggle', () => {
        saveUiPrefs({ collapsed: { [id]: !node.open } });
      });
    }
  }

  el.btnRefreshState.addEventListener('click', async () => {
    el.btnRefreshState.textContent = 'Checking…';
    activeTabId = null;
    await refreshLiveState();
    el.btnRefreshState.textContent = '↻ Refresh';
  });

  // Core toggles
  el.toggleEnabled.addEventListener('change', () => persistAndSyncSettings({ enabled: el.toggleEnabled.checked }));
  el.toggleGather.addEventListener('change', () => persistAndSyncSettings({ autoGather: el.toggleGather.checked }));
  el.toggleTraps.addEventListener('change', () => persistAndSyncSettings({ autoTraps: el.toggleTraps.checked }));
  el.toggleStoke.addEventListener('change', () => persistAndSyncSettings({ autoStoke: el.toggleStoke.checked }));
  el.toggleEvents.addEventListener('change', () => persistAndSyncSettings({ autoEvents: el.toggleEvents.checked }));
  el.toggleAutoRebalance.addEventListener('change', () => persistAndSyncSettings({ autoApplyWorkers: el.toggleAutoRebalance.checked }));
  el.toggleBurnStockpile.addEventListener('change', () => persistAndSyncSettings({ burnStockpile: el.toggleBurnStockpile.checked }));

  // Notification toggles
  el.toggleNotifications.addEventListener('change', () => persistAndSyncSettings({ notificationsEnabled: el.toggleNotifications.checked }));
  el.toggleNotifyCombat.addEventListener('change', () => persistAndSyncSettings({ notifyCombat: el.toggleNotifyCombat.checked }));
  el.toggleNotifyGoals.addEventListener('change', () => persistAndSyncSettings({ notifyGoals: el.toggleNotifyGoals.checked }));

  // Custom Event Rules
  el.ruleHeal.addEventListener('change', () => persistAndSyncSettings({ eventRules: { healVillagers: el.ruleHeal.checked } }));
  el.ruleInvestigate.addEventListener('change', () => persistAndSyncSettings({ eventRules: { freeInvestigate: el.ruleInvestigate.checked } }));
  el.ruleThief.addEventListener('change', () => persistAndSyncSettings({ eventRules: { thiefAction: el.ruleThief.value } }));
  el.ruleGenerous.addEventListener('change', () => persistAndSyncSettings({ eventRules: { generousTradeMinSurplus: Number(el.ruleGenerous.value) || 0 } }));
  el.ruleNomadBait.addEventListener('change', () => persistAndSyncSettings({ eventRules: { nomadBuyBaitMinFur: Number(el.ruleNomadBait.value) || 0 } }));
  el.ruleShady.addEventListener('change', () => persistAndSyncSettings({ eventRules: { shadyBuilderMinWood: Number(el.ruleShady.value) || 0 } }));

  el.btnClearTargets.addEventListener('click', () => persistAndSyncSettings({ targets: {} }));

  el.btnApplyWorkers.addEventListener('click', async () => {
    const res = await sendToTab({ type: 'APPLY_OPTIMAL' });
    if (res && res.ok) {
      statePayload = res;
      render();
    }
  });

  el.btnResetStats.addEventListener('click', async () => {
    const res = await sendToTab({ type: 'RESET_STATS' });
    if (res && res.ok) {
      statePayload = res;
      render();
    }
  });

  el.unitSwitch.addEventListener('click', ev => {
    const btn = ev.target.closest('.unit-btn');
    if (!btn) return;
    currentUnit = btn.dataset.unit;
    el.unitSwitch.querySelectorAll('.unit-btn').forEach(b => b.classList.toggle('active', b === btn));
    render();
  });

  for (const input of [el.planPop, el.planTraps, el.planCart, el.planAllWorkers]) {
    input.addEventListener('input', () => {
      if (!isConnected) renderOfflinePlanner();
    });
    input.addEventListener('change', () => {
      if (!isConnected) renderOfflinePlanner();
    });
  }
}

init();
