'use strict';
/**
 * AI Maintenance Center: compatibility engine + retailer-specific prompts for Claude Code (or any
 * compatible AI coding assistant). Prompts are built from the retailer's actual install record:
 * version, customizations, installed innovations, business rules and authoritative systems.
 * Nothing here runs code or deploys anything; it only writes instructions a person reviews.
 */

function semverGte(v, min) {
  const a = String(v).replace(/-.*/, '').split('.').map(Number), b = String(min).replace(/-.*/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) > (b[i] || 0)) return true; if ((a[i] || 0) < (b[i] || 0)) return false; }
  return true;
}

/** Compatible · Adaptation required · Conflict detected · Not verified · Already installed */
function compatibility(retailer, inv) {
  const findings = [];
  if ((retailer.installedInnovations || []).indexOf(inv.id) !== -1) return { result: 'Already installed', findings: ['This package is already recorded in your install history.'] };
  const min = String(inv.compatibleVersions || '').replace('>=', '');
  if (!min || !semverGte(retailer.appVersion, min)) return { result: 'Not verified', findings: ['Package is not verified against your app version ' + retailer.appVersion + '.'] };
  let result = 'Compatible';
  const invFiles = inv.files || [];
  (retailer.customizations || []).forEach(function (c) {
    const sameFile = (c.files || []).filter(function (f) { return invFiles.indexOf(f) !== -1; });
    if (sameFile.length) { result = 'Conflict detected'; findings.push('Your customization "' + c.title + '" changed ' + sameFile.join(', ') + ', which this package also changes.'); }
    else if ((inv.modules || []).indexOf(c.module) !== -1 && result !== 'Conflict detected') { result = 'Adaptation required'; findings.push('Your customization "' + c.title + '" touches the ' + c.module + ' module this package extends.'); }
  });
  if (inv.touchesFinancialLogic) { findings.push('Touches financial logic (quote totals): regression tests on quote totals are mandatory.'); if (result === 'Compatible') result = 'Adaptation required'; }
  if (inv.certification && inv.certification.status !== 'certified') { findings.push('Package is not certified yet. Install only in a test copy.'); if (result === 'Compatible') result = 'Not verified'; }
  if (!findings.length) findings.push('No overlapping customizations, database changes are additive, version ' + retailer.appVersion + ' is supported.');
  return { result: result, findings: findings };
}

function money(c) { return '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 }); }

function contextBlock(retailer) {
  const r = retailer.rules || {};
  const w = r.waste || {}, lm = r.laborMinCents || {};
  const cz = (retailer.customizations || []);
  return [
    '## Your install (read from your Liberty OS install record)',
    '- Retailer: ' + retailer.name + ' · instance ' + retailer.instanceId + ' · app version Liberty OS ' + retailer.appVersion,
    '- Pricing source of truth: ' + retailer.pricingSource + '. Accounting system: ' + retailer.accountingSystem + ' — Liberty OS never writes to it.',
    '- Business rules: target margin ' + r.targetMarginPct + '%, deposit ' + r.depositPct + '%, waste LVP ' + w.lvp + '% / laminate ' + w.laminate + '% / hardwood ' + w.hardwood + '% / tile ' + w.tile + '% / herringbone ' + w.herringbone + '%, labor minimums carpet ' + money(lm.carpet || 0) + ' / hard surface ' + money(lm.hardSurface || 0) + ' / tile ' + money(lm.tile || 0) + ', sales-tax state ' + r.taxState + '.',
    '- Your customizations (' + cz.length + '): ' + (cz.length ? cz.map(function (c) { return '"' + c.title + '" (' + c.module + ': ' + c.files.join(', ') + ', ' + c.date + ')'; }).join('; ') : 'none — you are on the clean official release.'),
    '- Installed Innovation Network packages: ' + ((retailer.installedInnovations || []).join(', ') || 'none'),
  ].join('\n');
}

const GUARDRAILS = [
  '## Rules you must follow',
  '1. Read AGENTS.md and docs/ai/MASTER_CONTEXT.md first. Work on a new branch; never commit to main.',
  '2. Make a backup (Maintenance Center → Backup) and confirm it restores before changing anything.',
  '3. Reuse the existing shared formulas in src/logic/. Money is integer cents. Missing figures show "Insufficient Data", never 0.',
  '4. Do not change, remove or overwrite any of the customizations listed above without asking me first.',
  '5. Add or update tests (scripts/test-*.js) using fictional data only. Run the full suite and show me the results.',
  '6. Do not deploy. Do not add npm dependencies. Do not put customer, employee or financial data, or any password or key, in code, tests, logs or docs.',
  '7. When done, record the change in docs/ai/CUSTOMIZATIONS.md (what, files, tests, how to undo) so provenance stays accurate.',
].join('\n');

function featurePrompt(retailer, input) {
  const goal = (input && input.goal) || 'Add a "Next open install day" badge to the quote screen that shows the earliest free day for the right crew.';
  return [
    '# Build a feature in my Liberty OS', '', '## What I want', goal, '', contextBlock(retailer), '',
    '## Plan before code',
    '- List the existing modules and files this touches (start with docs/ai/FEATURE_REGISTRY.json and docs/ai/DATA_AUTHORITY_REGISTRY.json).',
    '- Say which store is the source of truth for every figure the feature shows; do not create a second copy.',
    '- Show me the plan and wait for my OK before writing code.', '', GUARDRAILS,
  ].join('\n');
}

function customizationPrompt(retailer, input) {
  const change = (input && input.change) || 'Change our tile waste factor and make carpet labor minimums apply per room instead of per job.';
  return [
    '# Customize my Liberty OS', '', '## The change', change, '', contextBlock(retailer), '',
    '## How to make it safely',
    '- Business-rule values belong in config/retailer.json (retailer configuration layer), not hard-coded in screens.',
    '- If the rule already exists in config/retailer.json, change the value there and update the matching test expectations.',
    '- Show before/after totals for 3 fictional sample quotes so I can see the effect on price and margin.', '', GUARDRAILS,
  ].join('\n');
}

function bugPrompt(retailer, input) {
  const symptom = (input && input.symptom) || 'The stair quote total is one step short on pie stairs.';
  return [
    '# Investigate a bug in my Liberty OS', '', '## Symptom', symptom, '', contextBlock(retailer), '',
    '## Investigation method (do not guess)',
    '1. Reproduce the bug on my install using a copy with fictional data only.',
    '2. Check out the clean official release ' + retailer.appVersion + ' (tag liberty-os-v' + retailer.appVersion + ') in a separate worktree and try the same steps.',
    '3. Bisect between the clean release and my install: official updates, then each customization above, then each installed package.',
    '4. Classify the cause with evidence as one of: Original Liberty OS defect · Retailer customization defect · Innovation Network defect · Compatibility conflict · External service defect · Undetermined.',
    '   Do not blame a customization only because it touched a related file. If you cannot reproduce it, say Undetermined.',
    '5. Write a sanitized bug report (no customer, employee, financial data, source code or credentials) and show it to me before anything is sent to headquarters.', '', GUARDRAILS,
  ].join('\n');
}

function installPrompt(retailer, inv) {
  const comp = compatibility(retailer, inv);
  return {
    compatibility: comp,
    prompt: [
      '# Install an Innovation Network package into my Liberty OS', '',
      '## Package', '- ' + inv.name + ' (' + inv.id + ') — ' + inv.summary,
      '- Certification: ' + (inv.certification && inv.certification.status === 'certified' ? 'Certified' : 'NOT certified — install in a test copy only'),
      '- Changes files: ' + (inv.files || []).join(', '), '- Database changes: ' + inv.dbChanges, '- Dependencies: ' + inv.dependencies,
      '- Security notes: ' + inv.security, '- Tests shipped: ' + (inv.tests || []).join(', '), '- Rollback: ' + inv.rollback, '',
      '## Compatibility check for my install: ' + comp.result, comp.findings.map(function (f) { return '- ' + f; }).join('\n'), '',
      contextBlock(retailer), '',
      '## Steps',
      '1. Backup, then create branch innovation/' + inv.id + '.',
      comp.result === 'Conflict detected' || comp.result === 'Adaptation required'
        ? '2. Merge the package around my customizations listed above. Keep my behaviour; show me a diff of every file we both change and wait for my OK.'
        : '2. Apply the package files as shipped.',
      '3. Run the package tests and my full test suite; all must pass.',
      '4. Record the install in docs/ai/CUSTOMIZATIONS.md with the package id and version (provenance).',
      '5. Stop. I decide when it goes live.', '', GUARDRAILS,
    ].join('\n'),
  };
}

module.exports = { compatibility, featurePrompt, customizationPrompt, bugPrompt, installPrompt, semverGte };
