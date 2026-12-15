// lib/server/propagation-engine.js
// Multi-hop shock propagation engine with BFS transmission, hidden exposure detection,
// custom shock-vector propagation, and sector contagion vulnerability matrix.

import { SECTOR_SENSITIVITIES, SECTOR_DEFAULT_BETAS } from './quant-engine.js';

export const MACRO_SHOCKS = [
  { id: 'oil', label: 'Oil +25%', name: 'Oil price spike', originIndex: 0 },
  { id: 'rates', label: 'Rates +100 bps', name: 'Interest-rate hike', originIndex: 1 },
  { id: 'conflict', label: 'Conflict', name: 'Geopolitical conflict', originIndex: 2 },
  { id: 'scandal', label: 'Scandal', name: 'Major company scandal', originIndex: 3 },
];

export const SECTORS = [
  { id: 'energy', label: 'Energy' },
  { id: 'airlines', label: 'Airlines' },
  { id: 'banks', label: 'Banks' },
  { id: 'auto', label: 'Autos' },
  { id: 'it', label: 'IT services' },
  { id: 'pharma', label: 'Pharma' },
  { id: 'fmcg', label: 'Consumer' },
];

const EXTRA_SECTOR_LABELS = {
  financials: 'Financials',
  consumer: 'Consumer Disc.',
  healthcare: 'Healthcare',
  industrials: 'Industrials',
  metals: 'Metals',
  realty: 'Realty',
  telecom: 'Telecom',
  utilities: 'Utilities',
  other: 'Other',
};

// Baseline factor-to-sector transmission matrix (impact in percent)
export const SECTOR_TRANSMISSION = {
  oil: {
    energy: 6.5,
    airlines: -12.0,
    banks: -2.2,
    auto: -5.8,
    it: -0.8,
    pharma: -0.5,
    fmcg: -3.4,
    financials: -2.6,
    consumer: -4.2,
    healthcare: -0.4,
    industrials: -4.0,
    metals: -2.5,
    realty: -3.0,
    telecom: -0.8,
    utilities: -1.5,
    other: -2.5,
  },
  rates: {
    energy: -0.8,
    airlines: -2.5,
    banks: -4.8,
    auto: -6.2,
    it: -2.1,
    pharma: -0.4,
    fmcg: -1.6,
    financials: -5.4,
    consumer: -3.6,
    healthcare: -0.7,
    industrials: -3.2,
    metals: -2.8,
    realty: -6.8,
    telecom: -1.8,
    utilities: -2.4,
    other: -2.2,
  },
  conflict: {
    energy: 4.2,
    airlines: -9.0,
    banks: -4.1,
    auto: -3.3,
    it: -3.8,
    pharma: 1.2,
    fmcg: -1.4,
    financials: -4.5,
    consumer: -2.9,
    healthcare: 0.8,
    industrials: -3.4,
    metals: -1.8,
    realty: -3.5,
    telecom: -1.2,
    utilities: -1.0,
    other: -2.8,
  },
  scandal: {
    energy: 0.0,
    airlines: 0.0,
    banks: -3.1,
    auto: -14.0,
    it: 0.0,
    pharma: 0.0,
    fmcg: -0.6,
    financials: -4.8,
    consumer: -1.2,
    healthcare: 0.0,
    industrials: -2.4,
    metals: -1.0,
    realty: -2.0,
    telecom: 0.0,
    utilities: 0.0,
    other: -1.5,
  },
};

// Curated indirect and cross-sector supply-chain / financing links
export const HIDDEN_EXPOSURE_LINKS = [
  {
    from: 'banks',
    to: 'tata',
    targetSector: 'auto',
    note: 'Auto loans are funded by banks you also hold. Credit tightening hits vehicle sales directly.',
    strength: 0.75,
  },
  {
    from: 'energy',
    to: 'indigo',
    targetSector: 'airlines',
    note: 'Jet fuel accounts for 35-40% of airline operating costs. Crude spikes squeeze margins immediately.',
    strength: 0.85,
  },
  {
    from: 'it',
    to: 'hdfc',
    targetSector: 'banks',
    note: 'Banking digitization and IT vendor spend create cost & operational coupling between IT and private banks.',
    strength: 0.45,
  },
  {
    from: 'energy',
    to: 'itc',
    targetSector: 'fmcg',
    note: 'Packaging, agricultural transport, and raw commodity input costs rise when energy costs surge.',
    strength: 0.55,
  },
  {
    from: 'energy',
    to: 'consumer',
    targetSector: 'consumer',
    note: 'Higher fuel & logistics costs squeeze discretionary consumer margins and household budgets.',
    strength: 0.55,
  },
  {
    from: 'banks',
    to: 'financials',
    targetSector: 'financials',
    note: 'Wholesale funding stress in banks transmits rapidly to NBFCs and diversified financials.',
    strength: 0.8,
  },
  {
    from: 'banks',
    to: 'industrials',
    targetSector: 'industrials',
    note: 'Tighter project credit and higher working capital rates slow industrial capex execution.',
    strength: 0.6,
  },
  {
    from: 'energy',
    to: 'industrials',
    targetSector: 'industrials',
    note: 'Rising crude and freight costs compress industrial manufacturing and logistics margins.',
    strength: 0.5,
  },
  {
    from: 'it',
    to: 'pharma',
    targetSector: 'pharma',
    note: 'Shared USD/INR export sensitivity links IT services and export-oriented pharmaceuticals.',
    strength: 0.4,
  },
  {
    from: 'it',
    to: 'healthcare',
    targetSector: 'healthcare',
    note: 'Digital health and export revenue dynamics create moderate cross-sector coupling.',
    strength: 0.35,
  },
];

function buildSectorList(userHoldings = []) {
  const sectorsList = [...SECTORS];
  const seen = new Set(sectorsList.map((s) => s.id));
  for (const h of userHoldings) {
    const sid = String(h.sector || 'other').toLowerCase();
    if (!seen.has(sid)) {
      seen.add(sid);
      sectorsList.push({
        id: sid,
        label: EXTRA_SECTOR_LABELS[sid] || sid.replace(/^./, (c) => c.toUpperCase()),
      });
    }
  }
  return sectorsList;
}

function computePropagationCore(shockMeta, sectorImpact, userHoldings = [], sectorsList = SECTORS) {
  const holdingImpacts = userHoldings.map((h) => {
    const sectorKey = String(h.sector || 'other').toLowerCase();
    const sectorVal = Number(sectorImpact[sectorKey] ?? sectorImpact.other ?? 0);
    const beta = Number(h.beta) || SECTOR_DEFAULT_BETAS[sectorKey] || 1.0;
    const directImpact = Math.round(sectorVal * beta * 10) / 10;

    const indirectLink = HIDDEN_EXPOSURE_LINKS.find(
      (l) => l.to === h.id || l.targetSector === sectorKey
    );
    let indirectImpact = 0;
    if (indirectLink && sectorImpact[indirectLink.from]) {
      const parentVal = sectorImpact[indirectLink.from];
      indirectImpact = Math.round(parentVal * indirectLink.strength * 0.6 * beta * 10) / 10;
    }

    const totalCalculated = Math.round((directImpact + indirectImpact * 0.25) * 10) / 10;

    return {
      id: h.id,
      name: h.name,
      ticker: h.ticker,
      sector: sectorKey,
      weight: h.weight,
      beta,
      impact_pct: directImpact,
      composite_impact_pct: totalCalculated,
      has_indirect: Boolean(indirectLink && Math.abs(sectorImpact[indirectLink.from] || 0) >= 1),
    };
  });

  const paths = holdingImpacts
    .filter((x) => Math.abs(x.impact_pct) >= 0.5)
    .sort((a, b) => Math.abs(b.impact_pct) - Math.abs(a.impact_pct))
    .slice(0, 4)
    .map((h) => {
      const sectorObj = sectorsList.find((s) => s.id === h.sector);
      return {
        holding_id: h.id,
        name: h.name,
        sector: sectorObj?.label || h.sector,
        path_nodes: [shockMeta.name, sectorObj?.label || h.sector, h.name],
        impact_pct: h.impact_pct,
      };
    });

  const seenPairs = new Set();
  const activeHidden = HIDDEN_EXPOSURE_LINKS.map((l) => {
    const parentAffected = Math.abs(sectorImpact[l.from] || 0) >= 1;
    if (!parentAffected) return null;
    const matchedHolding =
      userHoldings.find((h) => h.id === l.to) ||
      userHoldings.find(
        (h) =>
          String(h.ticker || '').toLowerCase().includes(l.to) ||
          String(h.name || '').toLowerCase().includes(l.to)
      ) ||
      userHoldings.find((h) => String(h.sector || '').toLowerCase() === l.targetSector);
    if (!matchedHolding) return null;
    const pairKey = `${l.from}:${matchedHolding.id}`;
    if (seenPairs.has(pairKey)) return null;
    seenPairs.add(pairKey);
    const fromSector = sectorsList.find((s) => s.id === l.from)?.label || l.from;
    return {
      from: l.from,
      from_label: fromSector,
      to: matchedHolding.id,
      to_label: matchedHolding.name,
      targetSector: l.targetSector,
      path_nodes: [fromSector, matchedHolding.name],
      note: l.note,
    };
  }).filter(Boolean);

  const sectorVulnerabilities = sectorsList
    .map((s) => {
      const direct = Number(sectorImpact[s.id] ?? 0);
      const absDirect = Math.abs(direct);
      const indirectWeight = HIDDEN_EXPOSURE_LINKS.filter(
        (l) => l.from === s.id || l.targetSector === s.id
      ).reduce((acc, l) => acc + Math.abs(sectorImpact[l.from] || 0) * l.strength, 0);

      const score = Math.min(96, Math.max(8, Math.round(absDirect * 5.8 + indirectWeight * 4.2)));

      let status = 'Resilient';
      let tone = 'mint';
      if (score >= 75) {
        status = 'Severe';
        tone = 'ember';
      } else if (score >= 55) {
        status = 'High';
        tone = 'ember';
      } else if (score >= 35) {
        status = 'Moderate';
        tone = 'neutral';
      }

      return {
        id: s.id,
        label: s.label,
        score,
        status,
        tone,
        impact_pct: Math.round(direct * 10) / 10,
      };
    })
    .sort((a, b) => b.score - a.score);

  return {
    shock: shockMeta,
    sector_impact: sectorImpact,
    holding_impacts: holdingImpacts,
    strongest_paths: paths,
    hidden_exposures: activeHidden,
    sectors: sectorsList,
    sector_vulnerabilities: sectorVulnerabilities,
  };
}

/**
 * Run BFS propagation algorithm across the macro -> sector -> holding graph for a preset shock.
 */
export function runPropagation(shockId = 'oil', userHoldings = []) {
  const shockMeta = MACRO_SHOCKS.find((s) => s.id === shockId) || MACRO_SHOCKS[0];
  const sectorImpact = SECTOR_TRANSMISSION[shockMeta.id] || SECTOR_TRANSMISSION.oil;
  const sectorsList = buildSectorList(userHoldings);
  return computePropagationCore(shockMeta, sectorImpact, userHoldings, sectorsList);
}

/**
 * Run propagation for a custom simulation's shock vector (from saved run shocks_json).
 */
export function runPropagationForShocks(
  scenarioName = 'Custom Simulation',
  shocks = [],
  userHoldings = [],
  horizonDays = 10
) {
  const sectorsList = buildSectorList(userHoldings);
  const horizonScale = Math.sqrt(Math.max(1, Math.min(90, Number(horizonDays) || 10)) / 10);

  const readShock = (factor, key) => {
    const found = shocks.filter((s) => s.factor === factor);
    return found.reduce((sum, s) => sum + (Number(s[key] ?? s.value) || 0), 0);
  };

  const oilShock = readShock('oil_price', 'change_pct');
  const rateShockBps = readShock('policy_rate', 'change_bps');
  const fxShock = readShock('usd_inr', 'change_pct') + readShock('fx', 'change_pct');
  const volShock = readShock('volatility', 'change_pct') + readShock('market_volatility', 'change_pct');
  const geoShock = readShock('geopolitical_risk', 'change_pct') + readShock('conflict', 'change_pct');
  const equityShock = readShock('broad_equity', 'change_pct');

  const stressDrag = volShock > 0 ? (volShock / 100) * -1.2 * horizonScale : 0;

  const sectorImpact = {};
  for (const s of sectorsList) {
    const sens = SECTOR_SENSITIVITIES[s.id] || SECTOR_SENSITIVITIES.other;
    const impact =
      (sens.oil_price * oilShock +
        sens.policy_rate * rateShockBps +
        sens.usd_inr * fxShock +
        sens.volatility * (volShock / 10) +
        sens.geopolitical * (geoShock / 10) +
        equityShock +
        stressDrag) *
      horizonScale;
    sectorImpact[s.id] = Math.round(impact * 10) / 10;
  }

  // Pick closest shock origin visual pill based on dominant factor
  let originId = 'oil';
  if (Math.abs(rateShockBps) >= 75 && Math.abs(oilShock) < 15) originId = 'rates';
  else if (Math.abs(geoShock) >= 15) originId = 'conflict';
  else if (volShock >= 30 && Math.abs(oilShock) < 10 && Math.abs(rateShockBps) < 50) originId = 'scandal';

  const shockMeta = {
    id: originId,
    label: scenarioName.slice(0, 28),
    name: scenarioName,
    originIndex: MACRO_SHOCKS.findIndex((m) => m.id === originId),
  };

  return computePropagationCore(shockMeta, sectorImpact, userHoldings, sectorsList);
}
