/**
 * A Dark Room — Resource Optimization & Rate Estimation Engine
 *
 * Pure JS module usable in Chrome Extension (content/popup via window.ADROptimizer)
 * and in Node.js tests (via module.exports).
 *
 * All worker income formulas and trap drop probabilities match
 * doublespeakgames/adarkroom (script/outside.js & script/room.js).
 */
(function (root) {
  'use strict';

  const TICK_SECONDS = 10; // Outside._INCOME delay = 10s
  const GATHER_COOLDOWN = 60; // Outside._GATHER_DELAY = 60s
  const TRAPS_COOLDOWN = 90; // Outside._TRAPS_DELAY = 90s

  // Topological order of worker roles (upstream -> downstream)
  const WORKER_ORDER = [
    'gatherer',
    'hunter',
    'trapper',
    'tanner',
    'charcutier',
    'iron miner',
    'coal miner',
    'sulphur miner',
    'steelworker',
    'armourer'
  ];

  // Net resource delta per worker per 10s tick (Outside._INCOME)
  const WORKER_INCOME = {
    'gatherer':      { wood: 1 },
    'hunter':        { fur: 0.5, meat: 0.5 },
    'trapper':       { meat: -1, bait: 1 },
    'tanner':        { fur: -5, leather: 1 },
    'charcutier':    { meat: -5, wood: -5, 'cured meat': 1 },
    'iron miner':    { 'cured meat': -1, iron: 1 },
    'coal miner':    { 'cured meat': -1, coal: 1 },
    'sulphur miner': { 'cured meat': -1, sulphur: 1 },
    'steelworker':   { iron: -1, coal: -1, steel: 1 },
    'armourer':      { steel: -1, sulphur: -1, bullets: 1 }
  };

  // Expected drops per single trap roll (Outside.TrapDrops)
  const TRAP_DROP_RATES = {
    fur: 0.50,
    meat: 0.25,
    scales: 0.10,
    teeth: 0.08,
    cloth: 0.065,
    charm: 0.005
  };

  const ALL_RESOURCES = [
    { id: 'wood',       label: 'Wood',       source: 'worker+gather' },
    { id: 'fur',        label: 'Fur',        source: 'worker+traps' },
    { id: 'meat',       label: 'Meat',       source: 'worker+traps' },
    { id: 'bait',       label: 'Bait',       source: 'worker' },
    { id: 'leather',    label: 'Leather',    source: 'worker' },
    { id: 'cured meat', label: 'Cured Meat', source: 'worker' },
    { id: 'iron',       label: 'Iron',       source: 'worker' },
    { id: 'coal',       label: 'Coal',       source: 'worker' },
    { id: 'sulphur',    label: 'Sulphur',    source: 'worker' },
    { id: 'steel',      label: 'Steel',      source: 'worker' },
    { id: 'bullets',    label: 'Bullets',    source: 'worker' },
    { id: 'scales',     label: 'Scales',     source: 'traps' },
    { id: 'teeth',      label: 'Teeth',      source: 'traps' },
    { id: 'cloth',      label: 'Cloth',      source: 'traps' },
    { id: 'charm',      label: 'Charm',      source: 'traps' }
  ];

  const RESOURCE_IDS = ALL_RESOURCES.map(r => r.id);

  // Prerequisite hints for resources when production is 0
  const RESOURCE_REQUIREMENTS = {
    wood: { worker: 'gatherer', building: 'Outdoors unlocked' },
    fur: { worker: 'hunter', building: 'Hunting Lodge (or Traps)' },
    meat: { worker: 'hunter', building: 'Hunting Lodge (or Traps)' },
    bait: { worker: 'trapper', building: 'Hunting Lodge + Trappers unlocked' },
    leather: { worker: 'tanner', building: 'Tannery' },
    'cured meat': { worker: 'charcutier', building: 'Smokehouse' },
    iron: { worker: 'iron miner', building: 'Iron Mine cleared on map' },
    coal: { worker: 'coal miner', building: 'Coal Mine cleared on map' },
    sulphur: { worker: 'sulphur miner', building: 'Sulphur Mine cleared on map' },
    steel: { worker: 'steelworker', building: 'Steelworks' },
    bullets: { worker: 'armourer', building: 'Armoury' },
    scales: { worker: null, building: 'Traps (auto-check traps)' },
    teeth: { worker: null, building: 'Traps (auto-check traps)' },
    cloth: { worker: null, building: 'Traps (auto-check traps)' },
    charm: { worker: null, building: 'Traps (auto-check traps)' }
  };

  function emptyResourceMap() {
    const m = {};
    for (const r of RESOURCE_IDS) m[r] = 0;
    return m;
  }

  /**
   * Simulates exact steady-state production rates (per 10s tick) given an integer
   * worker allocation and game environment options.
   *
   * Follows StateManager.collectIncome() semantics:
   * - Upstream resources are produced before downstream consumers in the recipe DAG.
   * - If a worker role's input supply is lower than its full-tick demand, the role
   *   runs at a duty cycle proportional to available supply (matching tick-buffering).
   * - If burnStockpile is true and currentStores has positive balance, deficits are
   *   allowed up to currentStores and time-to-empty is reported.
   */
  function simulateSteadyState(allocation, context) {
    const ctx = normalizeContext(context);
    const workers = {};
    for (const role of WORKER_ORDER) {
      workers[role] = Math.max(0, Math.round(allocation[role] || 0));
    }

    const breakdown = {
      workers: emptyResourceMap(),
      gather: emptyResourceMap(),
      traps: emptyResourceMap(),
      builder: emptyResourceMap(),
      thieves: emptyResourceMap(),
      net: emptyResourceMap()
    };

    const supply = emptyResourceMap();
    const dutyFactors = {};

    // 1. Gather button (+10 or +50 wood every 60s = per 6 ticks of 10s)
    if (ctx.autoGather && ctx.outsideUnlocked) {
      const woodPer10s = (ctx.hasCart ? 50 : 10) / (GATHER_COOLDOWN / TICK_SECONDS);
      breakdown.gather.wood = woodPer10s;
      supply.wood += woodPer10s;
    }

    // 2. Builder (+2 wood every 10s once builder.level >= 4)
    if (ctx.hasBuilder) {
      breakdown.builder.wood = 2;
      supply.wood += 2;
    }

    // 3. Thieves (-10 wood, -5 fur, -5 meat every 10s if active)
    if (ctx.hasThieves) {
      breakdown.thieves.wood = -10;
      breakdown.thieves.fur = -5;
      breakdown.thieves.meat = -5;
      supply.wood -= 10;
      supply.fur -= 5;
      supply.meat -= 5;
    }

    // 4. Primary worker gatherer & hunter (no resource inputs)
    for (const role of ['gatherer', 'hunter']) {
      const count = workers[role];
      dutyFactors[role] = count > 0 ? 1 : 0;
      if (count > 0) {
        for (const [res, delta] of Object.entries(WORKER_INCOME[role])) {
          const val = delta * count;
          breakdown.workers[res] += val;
          supply[res] += val;
        }
      }
    }

    // 5. Trapper (consumes meat, produces bait) BEFORE traps so bait feeds traps
    {
      const count = workers.trapper;
      if (count > 0) {
        const demandMeat = count * 1;
        const availMeat = Math.max(0, supply.meat);
        let duty = availMeat >= demandMeat ? 1 : availMeat / demandMeat;
        if (ctx.burnStockpile && (ctx.currentStores.meat || 0) > 0) {
          duty = 1;
        }
        dutyFactors.trapper = duty;
        const active = count * duty;
        breakdown.workers.meat -= active;
        breakdown.workers.bait += active;
        supply.meat -= active;
        supply.bait += active;
      } else {
        dutyFactors.trapper = 0;
      }
    }

    // 6. Traps (#trapsButton every 90s = per 9 ticks of 10s)
    // Uses up to numTraps bait per 90s (= numTraps/9 per 10s)
    let trapRollsPer10s = 0;
    let baitConsumedPer10s = 0;
    if (ctx.autoTraps && ctx.numTraps > 0) {
      const baseRolls = ctx.numTraps / (TRAPS_COOLDOWN / TICK_SECONDS);
      const steadyBait = Math.max(0, supply.bait);
      const stockBaitBoost = ctx.burnStockpile && (ctx.currentStores.bait || 0) > 0 ? baseRolls : 0;
      baitConsumedPer10s = Math.min(baseRolls, Math.max(steadyBait, stockBaitBoost));
      trapRollsPer10s = baseRolls + baitConsumedPer10s;

      breakdown.traps.bait = -baitConsumedPer10s;
      supply.bait -= baitConsumedPer10s;

      for (const [res, prob] of Object.entries(TRAP_DROP_RATES)) {
        const gain = trapRollsPer10s * prob;
        breakdown.traps[res] = gain;
        supply[res] += gain;
      }
    }

    // 7. Remaining downstream workers in strict topological order
    const downstreamRoles = [
      'tanner',
      'charcutier',
      'iron miner',
      'coal miner',
      'sulphur miner',
      'steelworker',
      'armourer'
    ];

    // Special case: multiple miners compete for cured meat if supply is tight
    const minerRoles = ['iron miner', 'coal miner', 'sulphur miner'];

    // Run tanner & charcutier first
    for (const role of ['tanner', 'charcutier']) {
      const count = workers[role];
      if (count <= 0) {
        dutyFactors[role] = 0;
        continue;
      }
      let duty = 1;
      for (const [res, delta] of Object.entries(WORKER_INCOME[role])) {
        if (delta < 0) {
          const req = -delta * count;
          const avail = Math.max(0, supply[res]);
          const ratio = avail >= req ? 1 : avail / req;
          if (!(ctx.burnStockpile && (ctx.currentStores[res] || 0) > 0)) {
            duty = Math.min(duty, ratio);
          }
        }
      }
      dutyFactors[role] = duty;
      const active = count * duty;
      for (const [res, delta] of Object.entries(WORKER_INCOME[role])) {
        const val = delta * active;
        breakdown.workers[res] += val;
        supply[res] += val;
      }
    }

    // Shared cured meat pool across miners
    {
      const totalMiners = minerRoles.reduce((acc, r) => acc + workers[r], 0);
      if (totalMiners > 0) {
        const availCured = Math.max(0, supply['cured meat']);
        let sharedDuty = availCured >= totalMiners ? 1 : availCured / totalMiners;
        if (ctx.burnStockpile && (ctx.currentStores['cured meat'] || 0) > 0) {
          sharedDuty = 1;
        }
        for (const role of minerRoles) {
          const count = workers[role];
          dutyFactors[role] = count > 0 ? sharedDuty : 0;
          if (count > 0) {
            const active = count * sharedDuty;
            for (const [res, delta] of Object.entries(WORKER_INCOME[role])) {
              const val = delta * active;
              breakdown.workers[res] += val;
              supply[res] += val;
            }
          }
        }
      } else {
        for (const role of minerRoles) dutyFactors[role] = 0;
      }
    }

    // Steelworker & Armourer
    for (const role of ['steelworker', 'armourer']) {
      const count = workers[role];
      if (count <= 0) {
        dutyFactors[role] = 0;
        continue;
      }
      let duty = 1;
      for (const [res, delta] of Object.entries(WORKER_INCOME[role])) {
        if (delta < 0) {
          const req = -delta * count;
          const avail = Math.max(0, supply[res]);
          const ratio = avail >= req ? 1 : avail / req;
          if (!(ctx.burnStockpile && (ctx.currentStores[res] || 0) > 0)) {
            duty = Math.min(duty, ratio);
          }
        }
      }
      dutyFactors[role] = duty;
      const active = count * duty;
      for (const [res, delta] of Object.entries(WORKER_INCOME[role])) {
        const val = delta * active;
        breakdown.workers[res] += val;
        supply[res] += val;
      }
    }

    // Compute final net per 10s, per min, per hour
    const per10s = emptyResourceMap();
    const perMin = emptyResourceMap();
    const perHour = emptyResourceMap();
    const bottlenecks = [];

    for (const r of RESOURCE_IDS) {
      const net =
        breakdown.workers[r] +
        breakdown.gather[r] +
        breakdown.traps[r] +
        breakdown.builder[r] +
        breakdown.thieves[r];
      breakdown.net[r] = net;
      per10s[r] = net;
      perMin[r] = net * 6;
      perHour[r] = net * 360;

      if (net < -1e-9 && (ctx.currentStores[r] || 0) >= 0) {
        const store = ctx.currentStores[r] || 0;
        const secondsLeft = store > 0 ? (store / (-net / TICK_SECONDS)) : 0;
        bottlenecks.push({
          resource: r,
          deficitPerMin: -net * 6,
          secondsUntilEmpty: secondsLeft
        });
      }
    }

    return {
      workers,
      dutyFactors,
      trapRollsPerMin: trapRollsPer10s * 6,
      per10s,
      perMin,
      perHour,
      breakdown,
      bottlenecks
    };
  }

  function normalizeContext(context) {
    const ctx = context || {};
    const unlocked = new Set(ctx.unlockedWorkers || ['gatherer']);
    if ((ctx.population || 0) > 0) unlocked.add('gatherer');

    return {
      population: Math.max(0, Math.floor(ctx.population || 0)),
      unlockedWorkers: WORKER_ORDER.filter(r => unlocked.has(r)),
      outsideUnlocked: ctx.outsideUnlocked !== false,
      autoGather: Boolean(ctx.autoGather),
      autoTraps: Boolean(ctx.autoTraps),
      hasCart: Boolean(ctx.hasCart),
      numTraps: Math.max(0, Math.floor(ctx.numTraps || 0)),
      hasBuilder: Boolean(ctx.hasBuilder),
      hasThieves: Boolean(ctx.hasThieves),
      burnStockpile: Boolean(ctx.burnStockpile),
      currentStores: ctx.currentStores || {}
    };
  }

  /**
   * Two-Phase Simplex LP solver for:
   *   maximize c^T x
   *   subject to:
   *     A_eq x = b_eq
   *     A_le x <= b_le
   *     x >= 0
   * Small problem dimensions (<= 15 vars, <= 20 constraints).
   */
  function solveLPMax(numVars, c, eqConstraints, leConstraints) {
    // Build standard form:
    // - For a_i^T x <= b_i with b_i >= 0: add slack s_i >= 0
    // - For a_i^T x <= b_i with b_i < 0: flip to (-a_i)^T x >= -b_i, add surplus & artificial
    // - For equality constraints: add artificial (flipping sign if b_i < 0)
    const numLe = leConstraints.length;
    const numEq = eqConstraints.length;
    const negLeIndices = [];
    for (let i = 0; i < numLe; i++) {
      if (leConstraints[i].rhs < -1e-12) negLeIndices.push(i);
    }

    const numArt = numEq + negLeIndices.length;
    const totalCols = numVars + numLe + numArt; // +1 for RHS
    const rows = [];
    const basic = [];

    let extraArtOffset = numVars + numLe + numEq;
    for (let i = 0; i < numLe; i++) {
      const con = leConstraints[i];
      const row = new Array(totalCols + 1).fill(0);
      const rhs = con.rhs;
      if (rhs >= -1e-12) {
        for (let j = 0; j < numVars; j++) {
          row[j] = con.coeffs[j] || 0;
        }
        row[numVars + i] = 1; // slack
        basic.push(numVars + i);
        row[totalCols] = Math.max(0, rhs);
        rows.push(row);
      } else {
        // (-a)^T x - surplus + artificial = -rhs (> 0)
        for (let j = 0; j < numVars; j++) {
          row[j] = -(con.coeffs[j] || 0);
        }
        row[numVars + i] = -1; // surplus
        row[extraArtOffset] = 1; // artificial
        basic.push(extraArtOffset);
        extraArtOffset++;
        row[totalCols] = -rhs;
        rows.push(row);
      }
    }

    for (let i = 0; i < numEq; i++) {
      const con = eqConstraints[i];
      const row = new Array(totalCols + 1).fill(0);
      const sign = con.rhs < 0 ? -1 : 1;
      for (let j = 0; j < numVars; j++) {
        row[j] = (con.coeffs[j] || 0) * sign;
      }
      const artCol = numVars + numLe + i;
      row[artCol] = 1;
      row[totalCols] = con.rhs * sign;
      basic.push(artCol);
      rows.push(row);
    }

    function pivot(tableau, basicVars, r, col) {
      const piv = tableau[r][col];
      const cols = tableau[0].length;
      for (let j = 0; j < cols; j++) {
        tableau[r][j] /= piv;
      }
      for (let i = 0; i < tableau.length; i++) {
        if (i === r) continue;
        const factor = tableau[i][col];
        if (Math.abs(factor) < 1e-12) continue;
        for (let j = 0; j < cols; j++) {
          tableau[i][j] -= factor * tableau[r][j];
        }
      }
      basicVars[r] = col;
    }

    function runSimplex(tableau, basicVars, objRow, maxCols) {
      const numRows = tableau.length;
      const rhsCol = tableau[0].length - 1;
      for (let iter = 0; iter < 300; iter++) {
        // Bland's rule: first negative reduced cost
        let enterCol = -1;
        let bestVal = -1e-9;
        for (let j = 0; j < maxCols; j++) {
          if (objRow[j] < bestVal) {
            bestVal = objRow[j];
            enterCol = j;
          }
        }
        if (enterCol === -1) break; // Optimal

        let leaveRow = -1;
        let minRatio = Infinity;
        for (let i = 0; i < numRows; i++) {
          const a = tableau[i][enterCol];
          if (a > 1e-9) {
            const ratio = tableau[i][rhsCol] / a;
            if (ratio < minRatio - 1e-11 || (Math.abs(ratio - minRatio) <= 1e-11 && basicVars[i] < (basicVars[leaveRow] ?? Infinity))) {
              minRatio = ratio;
              leaveRow = i;
            }
          }
        }
        if (leaveRow === -1) return false; // Unbounded

        pivot(tableau, basicVars, leaveRow, enterCol);
        const factor = objRow[enterCol];
        for (let j = 0; j <= rhsCol; j++) {
          objRow[j] -= factor * tableau[leaveRow][j];
        }
      }
      return true;
    }

    const rhsCol = totalCols;

    // Phase 1: minimize sum of artificial variables (maximize -sum(art))
    if (numArt > 0) {
      const obj1 = new Array(totalCols + 1).fill(0);
      for (let i = 0; i < numArt; i++) {
        obj1[numVars + numLe + i] = 1;
      }
      // Eliminate basic artificials from obj1
      for (let r = 0; r < rows.length; r++) {
        if (basic[r] >= numVars + numLe) {
          for (let j = 0; j <= rhsCol; j++) {
            obj1[j] -= rows[r][j];
          }
        }
      }
      runSimplex(rows, basic, obj1, totalCols);
      if (obj1[rhsCol] < -1e-6) {
        return null; // Infeasible
      }
      // Pivot out any remaining basic artificials at 0 level
      for (let r = 0; r < rows.length; r++) {
        if (basic[r] >= numVars + numLe) {
          for (let col = 0; col < numVars + numLe; col++) {
            if (Math.abs(rows[r][col]) > 1e-9) {
              pivot(rows, basic, r, col);
              break;
            }
          }
        }
      }
    }

    // Phase 2: maximize c^T x -> minimize -c^T x
    const obj2 = new Array(totalCols + 1).fill(0);
    for (let j = 0; j < numVars; j++) {
      obj2[j] = -(c[j] || 0);
    }
    for (let r = 0; r < rows.length; r++) {
      const bCol = basic[r];
      if (bCol < numVars + numLe && Math.abs(obj2[bCol]) > 1e-12) {
        const factor = obj2[bCol];
        for (let j = 0; j <= rhsCol; j++) {
          obj2[j] -= factor * rows[r][j];
        }
      }
    }

    const ok = runSimplex(rows, basic, obj2, numVars + numLe);
    if (!ok) return null;

    const sol = new Array(numVars).fill(0);
    for (let r = 0; r < rows.length; r++) {
      if (basic[r] < numVars) {
        sol[basic[r]] = Math.max(0, rows[r][rhsCol]);
      }
    }
    return { x: sol, objValue: obj2[rhsCol] };
  }

  /**
   * Computes continuous optimal allocation for a single objective vector over resources
   * using LP, enforcing non-negative net flow on intermediate resources (or relaxing
   * thief deficits if unavoidable).
   */
  function solveContinuousLP(ctx, targetRatesObj, extraTargetsLambda) {
    const roles = ctx.unlockedWorkers;
    const nR = roles.length;
    if (nR === 0) return null;

    // Variables:
    // 0..nR-1: worker counts
    // nR: baitUsedPer10s (if traps active)
    // nR+1 (optional): lambda for max-min multi-target
    const useTraps = ctx.autoTraps && ctx.numTraps > 0;
    const trapVarIdx = nR;
    const lambdaIdx = extraTargetsLambda ? nR + 1 : -1;
    const numVars = nR + 1 + (extraTargetsLambda ? 1 : 0);

    const maxBaitPer10s = useTraps ? ctx.numTraps / (TRAPS_COOLDOWN / TICK_SECONDS) : 0;

    // Constant inflows (gather + builder - thieves? Wait: only subtract thieves if feasible!)
    function buildAndSolve(includeThievesInHardConstraints) {
      const eqCons = [];
      const leCons = [];

      // Sum(workers) = population
      const popCoeffs = new Array(numVars).fill(0);
      for (let i = 0; i < nR; i++) popCoeffs[i] = 1;
      eqCons.push({ coeffs: popCoeffs, rhs: ctx.population });

      // baitUsed <= maxBaitPer10s
      const baitCap = new Array(numVars).fill(0);
      baitCap[trapVarIdx] = 1;
      leCons.push({ coeffs: baitCap, rhs: maxBaitPer10s });

      // External net inflow per resource (per 10s)
      const ext = emptyResourceMap();
      if (ctx.autoGather && ctx.outsideUnlocked) {
        ext.wood += (ctx.hasCart ? 50 : 10) / (GATHER_COOLDOWN / TICK_SECONDS);
      }
      if (ctx.hasBuilder) ext.wood += 2;
      if (includeThievesInHardConstraints && ctx.hasThieves) {
        ext.wood -= 10;
        ext.fur -= 5;
        ext.meat -= 5;
      }
      if (useTraps) {
        for (const [res, prob] of Object.entries(TRAP_DROP_RATES)) {
          ext[res] += maxBaitPer10s * prob;
        }
      }

      // Helper: coefficients of net(res) in terms of variables
      function netCoeffs(res) {
        const coeffs = new Array(numVars).fill(0);
        for (let i = 0; i < nR; i++) {
          const delta = WORKER_INCOME[roles[i]][res] || 0;
          coeffs[i] += delta;
        }
        if (useTraps) {
          if (res === 'bait') coeffs[trapVarIdx] -= 1;
          if (TRAP_DROP_RATES[res]) coeffs[trapVarIdx] += TRAP_DROP_RATES[res];
        }
        return coeffs;
      }

      // Enforce net(res) >= 0 for intermediate resources (when not burnStockpile)
      // Specifically: -netCoeffs(res) <= ext[res]
      if (!ctx.burnStockpile) {
        const intermediate = ['wood', 'fur', 'meat', 'bait', 'cured meat', 'iron', 'coal', 'sulphur', 'steel'];
        for (const res of intermediate) {
          // Only enforce if ext[res] >= 0 (if thieves cause ext < 0, handled in fallback)
          if (ext[res] >= -1e-9) {
            const nc = netCoeffs(res);
            const le = nc.map(v => -v);
            leCons.push({ coeffs: le, rhs: Math.max(0, ext[res]) });
          }
        }
      }

      // Multi-target max-min constraints:
      // net(t) >= lambda * (weight_t * rMax_t)  =>  lambda * w * rMax - netCoeffs(t) <= ext[t]
      if (extraTargetsLambda) {
        for (const item of extraTargetsLambda) {
          if (item.rMax <= 1e-9) continue;
          const nc = netCoeffs(item.resource);
          const le = nc.map(v => -v);
          le[lambdaIdx] = item.weight * item.rMax;
          leCons.push({ coeffs: le, rhs: ext[item.resource] });
        }
      }

      // Objective vector
      const c = new Array(numVars).fill(0);
      if (extraTargetsLambda) {
        c[lambdaIdx] = 1000;
      }
      if (targetRatesObj) {
        for (const [res, w] of Object.entries(targetRatesObj)) {
          if (!w) continue;
          const nc = netCoeffs(res);
          for (let j = 0; j < numVars; j++) {
            c[j] += w * nc[j];
          }
        }
      }
      // Tiny preference for gatherer over idle wastage when tied
      const gIdx = roles.indexOf('gatherer');
      if (gIdx !== -1) c[gIdx] += 1e-5;
      // Tiny preference to use traps bait if beneficial/free
      if (useTraps) c[trapVarIdx] += 1e-4;

      const res = solveLPMax(numVars, c, eqCons, leCons);
      if (!res) return null;

      const alloc = {};
      for (let i = 0; i < nR; i++) {
        alloc[roles[i]] = res.x[i];
      }
      return { alloc, baitUsed: res.x[trapVarIdx], lambda: extraTargetsLambda ? res.x[lambdaIdx] : 0 };
    }

    let result = buildAndSolve(true);
    if (!result && ctx.hasThieves) {
      result = buildAndSolve(false);
    }
    return result;
  }

  /**
   * Optimizes villager allocation to farm the requested target resources with
   * maximum efficiency, then returns exact steady-state collection estimates.
   *
   * @param {Object} request
   * @param {Array<string>|Object} request.targets - array of resource IDs or map { resourceId: weight }
   * @param {Object} context - live game context (population, unlockedWorkers, etc.)
   */
  function optimizeAllocation(request, context) {
    const ctx = normalizeContext(context);
    const req = request || {};

    // Normalize targets into { resourceId: weight }
    const targetWeights = {};
    if (Array.isArray(req.targets)) {
      for (const r of req.targets) {
        if (RESOURCE_IDS.includes(r)) targetWeights[r] = 1;
      }
    } else if (req.targets && typeof req.targets === 'object') {
      for (const [r, w] of Object.entries(req.targets)) {
        if (RESOURCE_IDS.includes(r) && Number(w) > 0) {
          targetWeights[r] = Number(w);
        }
      }
    }

    const targetList = Object.keys(targetWeights);

    // Helper to build target diagnostic analysis & unlock hints
    function buildDiagnostics(sim) {
      const targetAnalysis = [];
      const warnings = [];
      if (ctx.population === 0) {
        warnings.push('No villagers yet — build huts or gather wood manually.');
      }
      if (ctx.hasThieves) {
        warnings.push('Thieves are stealing -60 wood, -30 fur, -30 meat/min! Resolve "The Thief" event to stop losses.');
      }

      for (const res of targetList) {
        const rateMin = sim.perMin[res];
        const reqInfo = RESOURCE_REQUIREMENTS[res];
        let hint = null;

        if (rateMin <= 1e-6) {
          if (reqInfo && reqInfo.worker && !ctx.unlockedWorkers.includes(reqInfo.worker)) {
            hint = `Requires "${reqInfo.worker}" (${reqInfo.building}).`;
          } else if (reqInfo && reqInfo.worker === null && (!ctx.autoTraps || ctx.numTraps === 0)) {
            hint = ctx.numTraps === 0
              ? 'Build Traps and enable Auto-Check Traps to collect this.'
              : 'Enable Auto-Check Traps to collect this.';
          } else if (ctx.population === 0) {
            hint = 'Build huts to attract villagers.';
          } else {
            hint = 'Not enough villagers to sustain full production chain yet.';
          }
        }

        targetAnalysis.push({
          resource: res,
          weight: targetWeights[res],
          per10s: sim.per10s[res],
          perMin: rateMin,
          perHour: sim.perHour[res],
          hint
        });
      }
      return { targetAnalysis, warnings };
    }

    // Fallback if nothing selected or 0 population
    if (targetList.length === 0 || ctx.population === 0) {
      const baseAlloc = {};
      for (const role of WORKER_ORDER) baseAlloc[role] = 0;
      if (ctx.population > 0) baseAlloc.gatherer = ctx.population;
      const sim = simulateSteadyState(baseAlloc, ctx);
      const { targetAnalysis, warnings } = buildDiagnostics(sim);
      return {
        allocation: sim.workers,
        simulation: sim,
        targets: targetWeights,
        targetAnalysis,
        warnings
      };
    }

    // Step 1: Find max achievable rate R_max(t) for each selected target individually
    const rMaxMap = {};
    for (const res of targetList) {
      const lp = solveContinuousLP(ctx, { [res]: 1 }, null);
      if (lp) {
        // Evaluate continuous approx via linear formula (or round test)
        const floorAlloc = {};
        for (const r of WORKER_ORDER) floorAlloc[r] = lp.alloc[r] || 0;
        // Compute direct linear rate
        let rate = 0;
        for (const role of ctx.unlockedWorkers) {
          rate += (WORKER_INCOME[role][res] || 0) * (lp.alloc[role] || 0);
        }
        if (ctx.autoGather && ctx.outsideUnlocked && res === 'wood') {
          rate += (ctx.hasCart ? 50 : 10) / (GATHER_COOLDOWN / TICK_SECONDS);
        }
        if (ctx.hasBuilder && res === 'wood') rate += 2;
        if (ctx.autoTraps && ctx.numTraps > 0 && TRAP_DROP_RATES[res]) {
          const baseRolls = ctx.numTraps / (TRAPS_COOLDOWN / TICK_SECONDS);
          rate += (baseRolls + lp.baitUsed) * TRAP_DROP_RATES[res];
        }
        rMaxMap[res] = Math.max(0, rate);
      } else {
        rMaxMap[res] = 0;
      }
    }

    // Step 2: Solve balanced multi-target LP (normalized weighted max-min + tie-break)
    const lambdaTargets = targetList
      .filter(r => rMaxMap[r] > 1e-9)
      .map(r => ({
        resource: r,
        weight: targetWeights[r],
        rMax: rMaxMap[r]
      }));

    // Normalized tie-break weights so multi-target doesn't collapse to wood
    const tieWeights = {};
    for (const r of targetList) {
      const norm = rMaxMap[r] > 1e-9 ? 1 / rMaxMap[r] : 1;
      tieWeights[r] = targetWeights[r] * norm * 0.05;
    }

    const balancedLP = solveContinuousLP(
      ctx,
      tieWeights,
      lambdaTargets.length > 0 ? lambdaTargets : null
    );

    // Scoring function on exact integer simulator
    function scoreSimulation(sim) {
      if (targetList.length === 1) {
        const t = targetList[0];
        // Primary: net output of target; secondary: keep wood/meat non-negative & prefer wood surplus
        const primary = sim.per10s[t];
        const deficitPenalty = sim.bottlenecks.reduce((s, b) => s + b.deficitPerMin, 0) * 0.01;
        const woodBonus = (sim.per10s.wood > 0 ? sim.per10s.wood : 0) * 1e-4;
        return primary - deficitPenalty + woodBonus;
      }

      // Multi-target: weighted max-min of normalized rates + small average bonus
      let minNorm = Infinity;
      let sumNorm = 0;
      let activeTargets = 0;

      for (const r of targetList) {
        const rMax = rMaxMap[r];
        if (rMax <= 1e-9) continue;
        activeTargets++;
        const norm = Math.max(0, sim.per10s[r]) / (rMax * targetWeights[r]);
        if (norm < minNorm) minNorm = norm;
        sumNorm += (Math.max(0, sim.per10s[r]) / rMax) * targetWeights[r];
      }

      if (activeTargets === 0) return 0;
      const deficitPenalty = sim.bottlenecks.reduce((s, b) => s + b.deficitPerMin, 0) * 0.005;
      const woodBonus = Math.max(0, sim.per10s.wood) * 1e-5;
      return minNorm + 0.05 * (sumNorm / activeTargets) - deficitPenalty + woodBonus;
    }

    // Step 3: Integerize candidate seeds + local search (1-for-1 and 2-for-1 swaps)
    const candidateSeeds = [];

    if (balancedLP) {
      // Seed A: floor LP, put remainder on gatherer
      const seedFloor = {};
      let sumFloor = 0;
      for (const role of ctx.unlockedWorkers) {
        const v = Math.floor(balancedLP.alloc[role] || 0);
        seedFloor[role] = v;
        sumFloor += v;
      }
      seedFloor.gatherer = (seedFloor.gatherer || 0) + (ctx.population - sumFloor);
      candidateSeeds.push(seedFloor);

      // Seed B: ceil downstream targets with fractional values >= 0.05 (enables duty-cycled farming at low pop!)
      const seedCeil = {};
      let sumCeil = 0;
      const reversed = [...ctx.unlockedWorkers].reverse();
      for (const role of reversed) {
        if (role === 'gatherer') continue;
        const raw = balancedLP.alloc[role] || 0;
        let v = raw - Math.floor(raw) >= 0.05 ? Math.ceil(raw) : Math.floor(raw);
        if (sumCeil + v > ctx.population) v = Math.max(0, ctx.population - sumCeil);
        seedCeil[role] = v;
        sumCeil += v;
      }
      seedCeil.gatherer = Math.max(0, ctx.population - sumCeil);
      candidateSeeds.push(seedCeil);
    }

    // Seed C: all gatherers baseline
    const seedGather = { gatherer: ctx.population };
    candidateSeeds.push(seedGather);

    let bestAlloc = null;
    let bestSim = null;
    let bestScore = -Infinity;

    for (const seed of candidateSeeds) {
      const curr = {};
      for (const role of ctx.unlockedWorkers) curr[role] = seed[role] || 0;

      let currSim = simulateSteadyState(curr, ctx);
      let currScore = scoreSimulation(currSim);

      // Hill-climb via 1-for-1 swaps among unlocked workers
      let improved = true;
      let guard = 0;
      while (improved && guard++ < 200) {
        improved = false;
        let stepBestScore = currScore;
        let stepBestSwap = null;

        for (const fromRole of ctx.unlockedWorkers) {
          if (curr[fromRole] <= 0) continue;
          for (const toRole of ctx.unlockedWorkers) {
            if (fromRole === toRole) continue;
            curr[fromRole]--;
            curr[toRole]++;
            const sim = simulateSteadyState(curr, ctx);
            const sc = scoreSimulation(sim);
            if (sc > stepBestScore + 1e-9) {
              stepBestScore = sc;
              stepBestSwap = [fromRole, toRole];
            }
            curr[toRole]--;
            curr[fromRole]++;
          }
        }

        if (stepBestSwap) {
          const [f, t] = stepBestSwap;
          curr[f]--;
          curr[t]++;
          currSim = simulateSteadyState(curr, ctx);
          currScore = stepBestScore;
          improved = true;
        }
      }

      if (currScore > bestScore + 1e-9) {
        bestScore = currScore;
        bestAlloc = { ...curr };
        bestSim = currSim;
      }
    }

    const { targetAnalysis, warnings } = buildDiagnostics(bestSim);

    return {
      allocation: bestSim.workers,
      simulation: bestSim,
      targets: targetWeights,
      targetAnalysis,
      warnings
    };
  }

  const api = {
    TICK_SECONDS,
    GATHER_COOLDOWN,
    TRAPS_COOLDOWN,
    WORKER_ORDER,
    WORKER_INCOME,
    TRAP_DROP_RATES,
    ALL_RESOURCES,
    RESOURCE_IDS,
    RESOURCE_REQUIREMENTS,
    simulateSteadyState,
    optimizeAllocation
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.ADROptimizer = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
