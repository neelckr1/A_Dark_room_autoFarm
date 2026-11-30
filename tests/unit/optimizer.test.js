'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Opt = require('../../src/core/optimizer.js');

const ALL_WORKERS = [...Opt.WORKER_ORDER];

test('single target wood with cart + builder uses all villagers as gatherers', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['wood'] },
    {
      population: 12,
      unlockedWorkers: ALL_WORKERS,
      autoGather: true,
      hasCart: true,
      hasBuilder: true
    }
  );
  assert.equal(res.allocation.gatherer, 12);
  // 12 gatherers (12/10s) + cart gather (50/60s = 8.333/10s) + builder (2/10s) = 22.3333/10s = 134/min
  assert.ok(Math.abs(res.simulation.perMin.wood - 134) < 1e-6);
  assert.ok(Math.abs(res.simulation.perHour.wood - 134 * 60) < 1e-4);
});

test('gather wood without cart yields +10/min instead of +50/min', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['wood'] },
    { population: 0, unlockedWorkers: [], autoGather: true, hasCart: false }
  );
  assert.ok(Math.abs(res.simulation.perMin.wood - 10) < 1e-6);
});

test('single target fur and meat maximize hunters', () => {
  const resFur = Opt.optimizeAllocation(
    { targets: ['fur'] },
    { population: 8, unlockedWorkers: ALL_WORKERS }
  );
  assert.equal(resFur.allocation.hunter, 8);
  assert.ok(Math.abs(resFur.simulation.perMin.fur - 24) < 1e-6);
  assert.ok(Math.abs(resFur.simulation.perMin.meat - 24) < 1e-6);
});

test('single target bait allocates 2 hunters per 1 trapper', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['bait'] },
    { population: 9, unlockedWorkers: ALL_WORKERS }
  );
  assert.equal(res.allocation.hunter, 6);
  assert.equal(res.allocation.trapper, 3);
  assert.ok(Math.abs(res.simulation.perMin.bait - 18) < 1e-6);
  assert.ok(Math.abs(res.simulation.perMin.meat) < 1e-6);
});

test('single target leather at exact 11 pop gives 10 hunters + 1 tanner = 6/min', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['leather'] },
    { population: 11, unlockedWorkers: ALL_WORKERS }
  );
  assert.equal(res.allocation.hunter, 10);
  assert.equal(res.allocation.tanner, 1);
  assert.ok(Math.abs(res.simulation.perMin.leather - 6) < 1e-6);
  assert.ok(Math.abs(res.simulation.perMin.fur) < 1e-6);
  assert.ok(Math.abs(res.simulation.perMin.meat - 30) < 1e-6);
});

test('single target leather at 10 pop duty-cycles 9 hunters + 1 tanner = 5.4/min', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['leather'] },
    { population: 10, unlockedWorkers: ALL_WORKERS }
  );
  assert.equal(res.allocation.hunter, 9);
  assert.equal(res.allocation.tanner, 1);
  assert.ok(Math.abs(res.simulation.perMin.leather - 5.4) < 1e-6);
  assert.ok(Math.abs(res.simulation.dutyFactors.tanner - 0.9) < 1e-6);
});

test('single target cured meat balances gatherers, hunters, and charcutier', () => {
  // 1 charcutier needs 5 meat (10 hunters) + 5 wood (5 gatherers) => 16 pop = 6/min
  const res = Opt.optimizeAllocation(
    { targets: ['cured meat'] },
    { population: 16, unlockedWorkers: ALL_WORKERS }
  );
  assert.equal(res.allocation.gatherer, 5);
  assert.equal(res.allocation.hunter, 10);
  assert.equal(res.allocation.charcutier, 1);
  assert.ok(Math.abs(res.simulation.perMin['cured meat'] - 6) < 1e-6);
});

test('single target iron, coal, sulphur, and steel balance full supply chains', () => {
  for (const resId of ['iron', 'coal', 'sulphur']) {
    const r = Opt.optimizeAllocation(
      { targets: [resId] },
      { population: 20, unlockedWorkers: ALL_WORKERS, autoGather: true, hasCart: true }
    );
    assert.ok(r.simulation.perMin[resId] > 5, `${resId} should exceed 5/min`);
    assert.equal(r.simulation.bottlenecks.length, 0);
  }

  const steel = Opt.optimizeAllocation(
    { targets: ['steel'] },
    { population: 35, unlockedWorkers: ALL_WORKERS, autoGather: true, hasCart: true }
  );
  assert.ok(steel.simulation.perMin.steel > 5);
  assert.equal(steel.allocation.steelworker >= 1, true);
  assert.equal(steel.simulation.bottlenecks.length, 0);
});

test('trap-only resources (scales, teeth, cloth, charm) optimize bait via trapper', () => {
  for (const trapRes of ['scales', 'teeth', 'cloth', 'charm']) {
    const res = Opt.optimizeAllocation(
      { targets: [trapRes] },
      {
        population: 10,
        unlockedWorkers: ALL_WORKERS,
        autoTraps: true,
        numTraps: 9
      }
    );
    assert.equal(res.allocation.trapper, 1);
    assert.ok(res.allocation.hunter >= 2);
    const expected = 2 * Opt.TRAP_DROP_RATES[trapRes] * 6;
    assert.ok(Math.abs(res.simulation.perMin[trapRes] - expected) < 1e-6);
  }
});

test('excess trappers are not assigned beyond trap bait capacity when farming scales', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['scales', 'wood'] },
    {
      population: 15,
      unlockedWorkers: ALL_WORKERS,
      autoTraps: true,
      numTraps: 9
    }
  );
  // 9 traps consume at most 1 bait/10s -> 1 trapper + 2 hunters saturates traps; rest go to gatherer
  assert.equal(res.allocation.trapper, 1);
  assert.ok(res.allocation.gatherer >= 10);
});

test('bullets optimization allocates full sustainable supply chain with zero bottlenecks', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['bullets'] },
    {
      population: 50,
      unlockedWorkers: ALL_WORKERS,
      autoGather: true,
      hasCart: true,
      hasBuilder: true
    }
  );
  assert.ok(res.simulation.perMin.bullets > 6.0);
  assert.equal(res.simulation.bottlenecks.length, 0);
  const sum = Object.values(res.allocation).reduce((a, b) => a + b, 0);
  assert.equal(sum, 50);
});

test('low population (15) bullets optimization still produces via duty cycling', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['bullets'] },
    {
      population: 15,
      unlockedWorkers: ALL_WORKERS,
      autoGather: true,
      hasCart: true,
      hasBuilder: true
    }
  );
  assert.ok(res.simulation.perMin.bullets > 1.0);
});

test('multi-target [wood, leather, cured meat] produces positive net rate for all selected targets', () => {
  const res = Opt.optimizeAllocation(
    { targets: { wood: 1, leather: 1, 'cured meat': 1 } },
    {
      population: 30,
      unlockedWorkers: ALL_WORKERS,
      autoGather: true,
      hasCart: true
    }
  );
  assert.ok(res.simulation.perMin.wood > 0);
  assert.ok(res.simulation.perMin.leather > 0);
  assert.ok(res.simulation.perMin['cured meat'] > 0);
  assert.equal(res.simulation.bottlenecks.length, 0);
});

test('priority weights bias allocation toward higher-weighted target', () => {
  const equal = Opt.optimizeAllocation(
    { targets: { wood: 1, leather: 1 } },
    { population: 22, unlockedWorkers: ALL_WORKERS }
  );
  const preferWood = Opt.optimizeAllocation(
    { targets: { wood: 3, leather: 1 } },
    { population: 22, unlockedWorkers: ALL_WORKERS }
  );
  assert.ok(preferWood.simulation.perMin.wood >= equal.simulation.perMin.wood);
});

test('burnStockpile mode allows running tanner directly from stored fur and reports runtime', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['leather'] },
    {
      population: 3,
      unlockedWorkers: ['gatherer', 'hunter', 'tanner'],
      burnStockpile: true,
      currentStores: { fur: 300 }
    }
  );
  assert.equal(res.allocation.tanner, 3);
  assert.ok(Math.abs(res.simulation.perMin.leather - 18) < 1e-6);
  // 3 tanners burn 15 fur/10s = 90 fur/min => 300 fur lasts 200s
  const furBottleneck = res.simulation.bottlenecks.find(b => b.resource === 'fur');
  assert.ok(furBottleneck);
  assert.ok(Math.abs(furBottleneck.secondsUntilEmpty - 200) < 1e-6);
});

test('locked workers are never assigned and missing unlock hints are reported', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['steel', 'scales'] },
    { population: 10, unlockedWorkers: ['gatherer', 'hunter'], numTraps: 0 }
  );
  assert.equal(res.allocation.steelworker, 0);
  assert.equal(res.allocation['iron miner'], 0);
  assert.equal(res.targetAnalysis.length, 2);
  assert.match(res.targetAnalysis[0].hint, /steelworker/i);
  assert.match(res.targetAnalysis[1].hint, /traps/i);
});

test('thieves active triggers warning and does not crash LP', () => {
  const res = Opt.optimizeAllocation(
    { targets: ['wood'] },
    { population: 4, unlockedWorkers: ['gatherer'], hasThieves: true }
  );
  assert.equal(res.allocation.gatherer, 4);
  assert.ok(res.warnings.length > 0);
  assert.ok(Math.abs(res.simulation.perMin.wood - (-36)) < 1e-6);
});

test('edge cases: 0 population still gives targetAnalysis hints, thieves+multi-target LP succeeds', () => {
  const zeroPop = Opt.optimizeAllocation({ targets: ['wood', 'steel', 'invalid_res'] }, { population: 0 });
  assert.equal(zeroPop.allocation.gatherer, 0);
  assert.ok(zeroPop.warnings.length > 0);
  assert.equal(zeroPop.targetAnalysis.length, 2);
  assert.match(zeroPop.targetAnalysis[1].hint, /steelworker/i);

  const thiefMulti = Opt.optimizeAllocation(
    { targets: ['wood', 'leather'] },
    { population: 25, unlockedWorkers: ALL_WORKERS, hasThieves: true, autoGather: true, hasCart: true }
  );
  assert.ok(thiefMulti.warnings.length > 0);
  assert.equal(Object.values(thiefMulti.allocation).reduce((a, b) => a + b, 0), 25);

  const emptyTargets = Opt.optimizeAllocation({ targets: [] }, { population: 5 });
  assert.equal(emptyTargets.allocation.gatherer, 5);

  // Breakdown sum equals net for every resource
  const sim = Opt.simulateSteadyState(
    { gatherer: 5, hunter: 10, trapper: 1, tanner: 1, charcutier: 1 },
    {
      population: 18,
      unlockedWorkers: ALL_WORKERS,
      autoGather: true,
      autoTraps: true,
      numTraps: 5,
      hasCart: true,
      hasBuilder: true
    }
  );
  for (const r of Opt.RESOURCE_IDS) {
    const sum =
      sim.breakdown.workers[r] +
      sim.breakdown.gather[r] +
      sim.breakdown.traps[r] +
      sim.breakdown.builder[r] +
      sim.breakdown.thieves[r];
    assert.ok(Math.abs(sum - sim.per10s[r]) < 1e-9, `Breakdown mismatch for ${r}`);
    assert.ok(Math.abs(sim.perMin[r] - sim.per10s[r] * 6) < 1e-9);
    assert.ok(Math.abs(sim.perHour[r] - sim.per10s[r] * 360) < 1e-9);
  }
});
