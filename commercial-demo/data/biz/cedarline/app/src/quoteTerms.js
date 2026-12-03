'use strict';
/** Terms shown with every customer quote — fictional demo wording in this copy (each retailer writes its own). */

const VERSION = '2026-11-23';

const FTYPE_TO_CAT = {
  carpet: 'carpet', runrug: 'runner', comm_carpet: 'commercial',
  pre_wood: 'prefinished', eng_wood: 'prefinished', laminate: 'prefinished', lvt: 'prefinished', lvt_tile: 'prefinished',
  site_wood: 'sitefinished', refinish: 'sitefinished', tile: 'tile',
};
const CAT_ORDER = ['carpet', 'runner', 'commercial', 'prefinished', 'sitefinished', 'tile'];
const CAT_TITLE = {
  carpet: 'Carpet',
  runner: 'Carpet runners & area rugs',
  commercial: 'Commercial carpet tile',
  prefinished: 'Prefinished wood, engineered wood, laminate & LVP',
  sitefinished: 'Site-finished wood & refinishing',
  tile: 'Tile: what to expect',
};
// short names for the sentence "…Terms & Expectations for X and Y"
const CAT_SHORT = { carpet: 'carpet', runner: 'carpet runners and rugs', commercial: 'commercial carpet tile', prefinished: 'prefinished flooring', sitefinished: 'site-finished wood / refinishing', tile: 'tile' };
// When two categories repeat the same item (same key) the first one in this order wins,
// so a mixed quote never shows two different dollar amounts for the same rule.
const DEDUPE_PRIORITY = ['sitefinished', 'prefinished', 'tile', 'commercial', 'carpet', 'runner'];

function J(key, text, extra) { return Object.assign({ key: key, text: text, src: 'company' }, extra || {}); }
function N(key, text, extra) { return Object.assign({ key: key, text: text, src: 'new' }, extra || {}); }

const GENERAL = [
  J('hidden', 'These are fictional demonstration terms for Cedarline Floors & Design; each retailer uses its own attorney-reviewed terms.'),
  N('extra-work', 'Your project manager reviews the rooms with you before work begins and notes any existing conditions.'),
  N('variation', 'Final product, color and layout are confirmed with you in writing before materials are ordered.'),
  N('schedule', 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.'),
  N('walkthrough', 'If a hidden condition needs extra work, we explain it and get your approval before we continue.'),
];


const TILE = [
  J('furniture', 'Please keep children and pets away from the work area while the crew is installing.'),
  N('tile-demo-head', 'Removal of your old flooring', { heading: true }),
  N('tile-demo', 'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.'),
  N('tile-demo-subfloor', 'We leave usable extra material with you for future repairs when the order allows it.'),
  N('tile-prep-head', 'The floor under your tile', { heading: true }),
  N('tile-substrate', 'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.'),
  N('tile-flat', 'Please clear small items, decor and valuables from the rooms before installation day.'),
  N('tile-cracks', 'Our crew cleans up and removes packaging and old flooring from the work area when finished.'),
  N('tile-height', 'Report any concern within seven days of completion so we can come back and look at it.'),
  N('tile-look-head', 'How your tile will look', { heading: true }),
  N('tile-variation', 'Manufacturer warranties apply as written by the manufacturer; your care sheet explains how to keep them valid.'),
  N('tile-lot', 'Your project manager reviews the rooms with you before work begins and notes any existing conditions.'),
  N('tile-lippage', 'Final product, color and layout are confirmed with you in writing before materials are ordered.'),
  N('tile-layout', 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.'),
  N('tile-grout', 'If a hidden condition needs extra work, we explain it and get your approval before we continue.'),
  N('tile-joints', 'Please keep children and pets away from the work area while the crew is installing.'),
  N('tile-after-head', 'After installation', { heading: true }),
  N('tile-cure', 'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.'),
  N('tile-seal', 'We leave usable extra material with you for future repairs when the order allows it.'),
  N('tile-site', 'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.'),
  N('tile-wet', 'Please clear small items, decor and valuables from the rooms before installation day.'),
  N('tile-other-head', 'Also please note', { heading: true }),
  J('appliances', 'Our crew cleans up and removes packaging and old flooring from the work area when finished.'),
  N('tile-baseboard', 'Report any concern within seven days of completion so we can come back and look at it.'),
  J('paint-pre', 'Manufacturer warranties apply as written by the manufacturer; your care sheet explains how to keep them valid.', { bold: true }),
  J('demo', 'Your project manager reviews the rooms with you before work begins and notes any existing conditions.'),
];
const PLANK_FTYPES = { laminate: 1, lvt: 1 };
const PLANK = [
  J('plank-head', 'Final product, color and layout are confirmed with you in writing before materials are ordered.', { heading: true }),
  J('plank-repeat', 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.'),
];

const SECTIONS = {
  carpet: [
    J('paint-carpet', 'If a hidden condition needs extra work, we explain it and get your approval before we continue.'),
    J('seams', 'Please keep children and pets away from the work area while the crew is installing.'),
    N('seam-location', 'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.'),
    N('pattern', 'We leave usable extra material with you for future repairs when the order allows it.'),
    N('shading', 'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.'),
    J('furniture-carpet', 'Please clear small items, decor and valuables from the rooms before installation day.'),
    J('resp-head', 'Client responsibilities include:', { heading: true }),
    J('resp-1', 'Our crew cleans up and removes packaging and old flooring from the work area when finished.', { bullet: true }),
    J('resp-2', 'Closet floors completely clear', { bullet: true }),
    J('resp-3', 'Report any concern within seven days of completion so we can come back and look at it.', { bullet: true }),
    J('resp-4', 'All electronics disassembled', { bullet: true }),
    J('resp-5', 'All beds stripped', { bullet: true }),
    J('resp-6', 'Manufacturer warranties apply as written by the manufacturer; your care sheet explains how to keep them valid.', { bullet: true }),
    J('resp-fee', 'Your project manager reviews the rooms with you before work begins and notes any existing conditions.', { bold: true }),
  ],
  
  runner: [
    N('rr-furn', 'Final product, color and layout are confirmed with you in writing before materials are ordered.'),
    N('rr-custom', 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.'),
    N('rr-roll', 'If a hidden condition needs extra work, we explain it and get your approval before we continue.'),
    N('rr-edge-head', 'Finished edges: serging and binding', { heading: true }),
    N('rr-edge', 'Please keep children and pets away from the work area while the crew is installing.'),
    N('rr-edge-look', 'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.'),
    N('rr-edge-size', 'We leave usable extra material with you for future repairs when the order allows it.'),
    N('rr-edge-care', 'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.'),
    N('rr-stairs-head', 'On stairs', { heading: true }),
    N('rr-template', 'Please clear small items, decor and valuables from the rooms before installation day.'),
    N('rr-stairs-fit', 'Our crew cleans up and removes packaging and old flooring from the work area when finished.'),
    N('rr-stairs-condition', 'Report any concern within seven days of completion so we can come back and look at it.'),
    N('rr-stairs-turns', 'Manufacturer warranties apply as written by the manufacturer; your care sheet explains how to keep them valid.'),
    N('rr-wear', 'Your project manager reviews the rooms with you before work begins and notes any existing conditions.'),
    N('rr-rug-head', 'Area rugs', { heading: true }),
    N('rr-rug-pad', 'Final product, color and layout are confirmed with you in writing before materials are ordered.'),
    N('rr-rug-floor', 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.'),
    N('rr-other-head', 'Also please note', { heading: true }),
  ],
  
  commercial: [
    N('comm-furniture', 'If a hidden condition needs extra work, we explain it and get your approval before we continue.'),
    N('comm-site', 'Please keep children and pets away from the work area while the crew is installing.'),
    N('comm-subfloor', 'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.'),
    N('comm-lot', 'We leave usable extra material with you for future repairs when the order allows it.'),
    N('comm-cure', 'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.'),
    J('comm-paint', 'Please clear small items, decor and valuables from the rooms before installation day.'),
  ],
  prefinished: [
    J('furniture', 'Our crew cleans up and removes packaging and old flooring from the work area when finished.'),
    J('moisture', 'Report any concern within seven days of completion so we can come back and look at it.'),
    J('match', 'Manufacturer warranties apply as written by the manufacturer; your care sheet explains how to keep them valid.'),
    J('shoe', 'Your project manager reviews the rooms with you before work begins and notes any existing conditions.'),
    J('dust-pre', 'Final product, color and layout are confirmed with you in writing before materials are ordered.'),
    J('trim-pre', 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.'),
    J('thickness', 'If a hidden condition needs extra work, we explain it and get your approval before we continue.'),
    J('paint-pre', 'Please keep children and pets away from the work area while the crew is installing.', { bold: true }),
    J('appliances', 'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.'),
    J('demo', 'We leave usable extra material with you for future repairs when the order allows it.'),
    N('acclimation', 'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.'),
    N('wood-variation', 'Please clear small items, decor and valuables from the rooms before installation day.'),
    N('seasonal', 'Our crew cleans up and removes packaging and old flooring from the work area when finished.'),
  ],
  sitefinished: [
    J('furniture', 'Report any concern within seven days of completion so we can come back and look at it.'),
    J('moisture', 'Manufacturer warranties apply as written by the manufacturer; your care sheet explains how to keep them valid.'),
    J('match', 'Your project manager reviews the rooms with you before work begins and notes any existing conditions.'),
    J('shoe', 'Final product, color and layout are confirmed with you in writing before materials are ordered.'),
    J('paint-site', 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.'),
    J('dust-site', 'If a hidden condition needs extra work, we explain it and get your approval before we continue.'),
    J('fridge', 'Please keep children and pets away from the work area while the crew is installing.'),
    J('appliances', 'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.'),
    J('demo', 'We leave usable extra material with you for future repairs when the order allows it.'),
    N('refinish-limits', 'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.'),
    N('stain-color', 'Please clear small items, decor and valuables from the rooms before installation day.'),
    N('cure', 'Our crew cleans up and removes packaging and old flooring from the work area when finished.'),
  ],
  tile: TILE,
};
['paint-carpet', 'pattern', 'shading'].forEach(function (k) { SECTIONS.runner.push(SECTIONS.carpet.filter(function (i) { return i.key === k; })[0]); });
const MAT_GENERAL = [
  N('variation', 'Report any concern within seven days of completion so we can come back and look at it.'),
];
function matItems(some) {
  return [
    N('mo-scope', some
      ? 'Manufacturer warranties apply as written by the manufacturer; your care sheet explains how to keep them valid.'
      : 'Your project manager reviews the rooms with you before work begins and notes any existing conditions.'),
    N('mo-qty', 'Final product, color and layout are confirmed with you in writing before materials are ordered.'),
    N('mo-lot', 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.'),
    N('mo-special', 'If a hidden condition needs extra work, we explain it and get your approval before we continue.'),
    N('mo-inspect', 'Please keep children and pets away from the work area while the crew is installing.'),
    N('mo-storage', 'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.'),
    N('mo-install', 'We leave usable extra material with you for future repairs when the order allows it.'),
    N('mo-delivery', 'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.'),
  ];
}
function matDepositText(opt) {
  const dep = Number(opt && opt.dep) || 0;
  return (dep > 0 ? 'A deposit of ' + money(dep) : 'A deposit') + ' and your signature confirm the materials order (fictional demo wording).';
}
const FINAL_MAT = 'Our crew cleans up and removes packaging and old flooring from the work area when finished.';
function money(n) { return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function depositText(opt) {
  const dep = Number(opt && opt.dep) || 0;
  if (opt && opt.cashCarry === true) { const t = Number(opt.total) || 0; return 'This is a materials-only order. Payment' + (t > 0 ? ' of ' + money(t) : '') + ' is due when you place it (fictional demo wording; each retailer sets its own payment and cancellation terms).'; }
  return (dep > 0 ? 'A deposit of ' + money(dep) : 'A deposit') + ' and your signature confirm the order (fictional demo wording; each retailer sets its own deposit and cancellation terms).';
}
const FINAL_WOOD = 'Final product, color and layout are confirmed with you in writing before materials are ordered.';
const FINAL_CASH_CARRY = 'Natural products vary in shade and texture; the installed floor may differ slightly from samples.';
const FINAL_CARPET = 'If a hidden condition needs extra work, we explain it and get your approval before we continue.';
const SELLERS_SOL = [
  ['1. Program Overview and Initial Deposit',
    'The Seller’s Solutions Program allows qualifying homeowners to complete approved flooring improvements prior to selling their property, with a reduced initial payment and the remaining balance deferred in accordance with the terms below.',
    'A nonrefundable $100 deposit is required to secure approved pricing, initiate material ordering, and schedule installation. The deposit will be credited toward the total contract price. Any refund rights required by applicable law remain in effect.'],
  ['2. Payment Upon Closing',
    'The remaining contract balance becomes immediately due and payable upon the closing of the sale of the property.',
    'The homeowner agrees to notify Cedarline Floors & Design of the scheduled closing date at least five business days before closing and to provide the closing attorney’s or settlement agent’s contact information.',
    'The homeowner authorizes Cedarline Floors & Design to provide the outstanding invoice and payment instructions to the closing attorney or settlement agent and agrees to execute any additional payment authorization reasonably necessary to facilitate payment from available seller proceeds at closing.',
    'The homeowner remains personally responsible for the full outstanding balance regardless of whether the closing attorney or settlement agent disburses payment.'],
  ['3. Property Listing Requirements',
    'The property must be actively listed for sale with a licensed real estate broker or otherwise publicly marketed for sale within 30 calendar days following substantial completion of the flooring installation.',
    'The homeowner agrees to make reasonable efforts to market and sell the property.',
    'If the property is not listed within 30 days, the remaining contract balance becomes due 15 calendar days after written notice from Cedarline Floors & Design, unless an extension is approved in writing.'],
  ['4. Maximum Payment Deferral Period',
    'The Seller’s Solutions Program is a temporary payment deferral arrangement and does not provide indefinite financing.',
    'The outstanding balance becomes due upon the earliest of:',
    ['Closing of the sale of the property.', '160 calendar days following substantial completion of installation.', 'Removal of the property from the market without a written extension.', 'The homeowner’s decision to retain the property rather than sell it.', 'Transfer of ownership, whether through sale, gift, or other conveyance, subject to applicable law.', 'Failure to satisfy the program’s listing requirements following the applicable notice period.'],
    'If the property remains unsold after 130 calendar days following substantial completion, the homeowner agrees to contact Cedarline Floors & Design to discuss payment arrangements.',
    'Any installment payment arrangement must be approved in writing by Cedarline Floors & Design. No installment arrangement is guaranteed, and discussions regarding payment arrangements do not automatically extend the final payment deadline.'],
  ['5. Cancellation or Withdrawal from Sale',
    'If the homeowner cancels the listing, withdraws the property from the market, decides not to sell, or otherwise discontinues reasonable efforts to sell the property, the outstanding balance becomes due within 15 calendar days following written notice from Cedarline Floors & Design.',
    'The homeowner acknowledges that payment obligations are not contingent upon successfully selling the property.'],
  ['6. Homeowner’s Responsibility for Payment',
    'The homeowner signing this agreement is personally responsible for payment of the full contract amount.',
    'The obligation to pay is not dependent upon:',
    ['The property’s final selling price.', 'The amount of equity available in the property.', 'The homeowner receiving sufficient proceeds at closing.', 'The buyer obtaining financing.', 'The property receiving an acceptable appraisal.', 'The availability of proceeds after mortgages, liens, commissions, taxes, and other closing expenses.'],
    'If the property sells for less than anticipated or the seller receives insufficient proceeds, the homeowner remains responsible for any unpaid balance.'],
  ['7. Property Ownership and Authorization',
    'The homeowner represents that they are an owner of the property or are otherwise legally authorized to enter into this agreement and authorize the proposed improvements.',
    'All property owners whose authorization is required must approve the work.',
    'The homeowner agrees to disclose any ownership disputes, pending foreclosure proceedings, bankruptcy proceedings, or other known circumstances that could materially interfere with payment or the sale of the property.',
    'Cedarline Floors & Design reserves the right to decline participation in the program before work begins based on reasonable eligibility and payment-risk considerations, subject to applicable law.'],
  ['8. Scope of Work and Additional Charges',
    'The deferred payment arrangement applies only to the flooring products and installation services specifically identified in the approved written proposal.',
    'Any additional work, including unforeseen subfloor repairs, moisture mitigation, leveling, structural corrections, or other services not included in the original proposal, must be approved in writing before the additional work is performed.',
    'Approved additional charges will be added to the outstanding contract balance unless otherwise agreed in writing.',
    'Changes to the scope of work may affect the installation schedule and final contract price.'],
  ['9. Completion and Customer Concerns',
    'Work will be considered substantially complete when the contracted flooring is installed and suitable for its intended use, notwithstanding minor punch-list items that do not materially impair its use.',
    'The homeowner agrees to notify Cedarline Floors & Design promptly of any concerns regarding installation or workmanship.',
    'Cedarline Floors & Design will address valid warranty obligations in accordance with its applicable written warranties.',
    'A good-faith dispute concerning a specific portion of the work does not automatically excuse payment of unrelated, undisputed amounts, subject to applicable law.'],
  ['10. Late Payments and Collection',
    'If payment is not received by the applicable due date, Cedarline Floors & Design may issue written notice requesting payment.',
    'Any late fees, interest, collection costs, or attorney’s fees will be assessed only to the extent expressly authorized by a separately enforceable agreement and permitted under applicable North Carolina and federal law.',
    'Cedarline Floors & Design reserves the right to pursue lawful collection remedies for unpaid balances.',
    'Nothing in this agreement waives any lien rights or other remedies available under applicable law.'],
  ['11. No Guarantee of Sale or Property Value',
    'Cedarline Floors & Design does not guarantee that flooring improvements will increase the property’s value, result in a higher sales price, shorten the time required to sell, or guarantee a successful sale.',
    'The homeowner acknowledges that the decision to proceed with improvements is their own and that the obligation to pay for completed work remains enforceable regardless of the outcome of the property sale.'],
  ['12. Changes to the Agreement',
    'Any modification to payment deadlines, installment arrangements, or other material terms must be documented in writing and approved by Cedarline Floors & Design and the homeowner.',
    'Verbal representations by real estate agents, contractors, sales representatives, or other third parties do not modify the written agreement.'],
  ['13. Relationship to Other Contract Terms',
    'These Seller’s Solutions Program terms supplement the signed flooring proposal and Cedarline Floors & Design’ standard terms and conditions.',
    'In the event of a conflict concerning the timing of payment, these program-specific payment provisions will control, except where applicable law requires otherwise.'],
  ['14. Homeowner Acknowledgment',
    'By signing below, the homeowner acknowledges and agrees that:',
    ['The initial deposit is $100.', 'The remaining balance is deferred, not forgiven.', 'Payment is due at closing or upon an earlier payment-triggering event described above.', 'The final payment deadline is 160 calendar days following substantial completion, regardless of whether the property sells.', 'The homeowner remains personally responsible for the full contract balance.', 'The homeowner has read, understands, and agrees to these additional program terms.']],
];
function sellersSolItems() {
  const out = []; let n = 0;
  SELLERS_SOL.forEach(function (sec, si) {
    out.push({ key: 'ss-h' + (si + 1), text: sec[0], heading: true });
    sec.slice(1).forEach(function (it) {
      if (Array.isArray(it)) it.forEach(function (b) { out.push({ key: 'ss-' + (++n), text: b, bullet: true }); });
      else out.push({ key: 'ss-' + (++n), text: it });
    });
  });
  return out;
}
const FINAL_SELLERS_SOL = 'The remaining balance is deferred, not forgiven. It is due at the closing of the sale of the property, or earlier as described in the Seller’s Solutions Program terms above, and in every case no later than 160 calendar days after substantial completion of installation.';
function sellersSolDepositText(opt) {
  const dep = Number(opt && opt.dep) || 0;
  if (opt && opt.depCovered) {   // the client already signed another quote on the program: one $100 deposit covers both
    return (dep > 0 ? 'A nonrefundable deposit of ' + money(dep) + ' is due for the items on this quote that are not part of the Seller’s Solutions Program. ' : '') +
      'No second Seller’s Solutions deposit is due: the nonrefundable $100 deposit on Quote #' + String(opt.depCovered.qn || '') + ' covers this quote too, and this signed quote is necessary to guarantee pricing, secure product, and schedule installation, as described in the Seller’s Solutions Program terms above. If installation is cancelled after the product has been shipped, a 50% product restocking fee, plus shipping charges, plus any credit card fees incurred must be charged back to the customer.';
  }
  return 'A nonrefundable deposit of ' + money(dep || 100) + ' and signed quote is necessary to guarantee pricing, secure product, and schedule installation, as described in the Seller’s Solutions Program terms above. If installation is cancelled after the product has been shipped, a 50% product restocking fee, plus shipping charges, plus any credit card fees incurred must be charged back to the customer.';
}
function catsFor(ftypes) {
  const seen = {};
  (Array.isArray(ftypes) ? ftypes : []).forEach(function (t) { const c = FTYPE_TO_CAT[String(t || '')]; if (c) seen[c] = 1; });
  return CAT_ORDER.filter(function (c) { return seen[c]; });
}
function cleanFtypes(v) {
  return (Array.isArray(v) ? v : []).map(function (x) { return String(x || '').slice(0, 20); })
    .filter(function (x, i, a) { return /^[a-z_]+$/.test(x) && a.indexOf(x) === i; }).slice(0, 10);
}
function live(items) { return items.filter(function (i) { return i.enabled !== false; }); }
function pub(i) {
  const o = { key: i.key, text: i.text };
  if (i.heading) o.heading = true; if (i.bullet) o.bullet = true; if (i.bold) o.bold = true; if (i.initial) o.initial = true;
  return o;
}

/**
 * The terms one option carries.  opt = a sanitized option ({ftypes, dep, total}).
 * Returns null for old quotes that were sent before terms existed (so they behave as before).
 */
const FURN_KEYS = { 'furniture-carpet': 1, 'resp-head': 1, 'resp-1': 1, 'resp-2': 1, 'resp-3': 1, 'resp-4': 1, 'resp-5': 1, 'resp-6': 1, 'resp-fee': 1 };
const HOMEOWNER_FURNITURE = SECTIONS.prefinished[0];   // "Homeowner is responsible for removing furniture … up to $200"
function forOption(opt) {
  if (!opt || !Array.isArray(opt.ftypes)) return null;
  const cashCarry = opt.cashCarry === true;   // Cash & Carry is materials only by definition, paid in full up front
  if (opt.matOnly === 'all' || cashCarry) {   // nothing on this option is installed: the materials-only terms replace the installation terms
    return {
      version: VERSION, cats: ['materials'], scope: 'your materials-only order',
      sections: [
        { id: 'general', title: 'Before we begin', items: live(MAT_GENERAL).map(pub) },
        { id: 'matonly', title: 'Materials-only order', items: live(matItems(false)).map(pub) },
        { id: 'payment', title: cashCarry ? 'Payment & cancellation' : 'Deposit, cancellation & final payment', items: [
          { key: 'deposit', text: cashCarry ? depositText(opt) : matDepositText(opt), src: cashCarry ? 'company' : 'new', initial: true },
          { key: 'final', text: cashCarry ? FINAL_CASH_CARRY : FINAL_MAT, src: cashCarry ? 'company' : 'new', initial: true },
        ] },
      ],
      initialKeys: ['deposit', 'final'],
    };
  }
  const cats = catsFor(opt.ftypes);
  const furn = opt.furn === true;
  const claimed = {};
  const byCat = {};
  DEDUPE_PRIORITY.forEach(function (c) {
    if (cats.indexOf(c) < 0) return;
    byCat[c] = live(SECTIONS[c]).filter(function (i) { if (furn && i.key === 'furniture') return false; if (i.heading || i.bullet || /^resp-/.test(i.key)) return true; if (claimed[i.key]) return false; claimed[i.key] = 1; return true; });
  });
  const cc = opt.cashCarry === true;   // materials only: nothing is scheduled, so the installation-scheduling line does not apply
  const sections = [{ id: 'general', title: 'Before we begin', items: live(GENERAL).filter(function (i) { return !(cc && i.key === 'schedule'); }).map(pub) }];
  if (byCat.prefinished && opt.ftypes.some(function (t) { return PLANK_FTYPES[t]; })) byCat.prefinished = byCat.prefinished.concat(live(PLANK));   // laminate / LVP: the pattern-repetition disclaimer
  CAT_ORDER.forEach(function (c) { if (byCat[c] && byCat[c].length) sections.push({ id: c, title: CAT_TITLE[c], items: byCat[c].map(pub) }); });
  // Furniture: any flooring type that is not carpet (carpet's own page already carries this).
  if (cats.indexOf('carpet') < 0 && !(cats.length === 1 && cats[0] === 'commercial')) {   // commercial carpet tile has its own no-furniture-moving wording
    if (furn) {
      const items = live(SECTIONS.carpet).filter(function (i) { return FURN_KEYS[i.key]; });
      if (items.length) sections.push({ id: 'furnmove', title: 'Furniture moving', items: items.map(pub) });
    } else if (!cats.length) {   // no flooring page of its own (tile): the homeowner-removes line
      sections.push({ id: 'furnmove', title: 'Furniture', items: live([HOMEOWNER_FURNITURE]).map(pub) });
    }
  }
  if (opt.matOnly === 'some') sections.push({ id: 'matonly', title: 'Materials-only items on this quote', items: live(matItems(true)).map(pub) });
  const wood = cats.indexOf('prefinished') >= 0 || cats.indexOf('sitefinished') >= 0;
  const sellers = opt.sellersSol === true && !cc;   // the Seller’s Solutions ($100 down) box: the program terms are added, and the balance is deferred
  if (sellers) sections.push({ id: 'sellers', title: 'Seller’s Solutions Program — Payment Terms & Conditions', items: sellersSolItems() });
  sections.push({ id: 'payment', title: (opt && opt.cashCarry === true) ? 'Payment & cancellation' : 'Deposit, cancellation & final payment', items: [
    { key: 'deposit', text: sellers ? sellersSolDepositText(opt) : depositText(opt), src: 'company', initial: true },
    { key: 'final', text: opt && opt.cashCarry === true ? FINAL_CASH_CARRY : (sellers ? FINAL_SELLERS_SOL : (wood ? FINAL_WOOD : FINAL_CARPET)), src: 'company', initial: true },
  ] });
  return {
    version: VERSION, cats: cats,
    scope: cats.length ? cats.map(function (c) { return CAT_SHORT[c]; }).join(', ').replace(/, ([^,]+)$/, cats.length > 2 ? ', and $1' : ' and $1') : 'your flooring',
    sections: sections,
    initialKeys: ['deposit', 'final'],
  };
}

/** Validate what the customer submitted against the terms for the option they chose. */
function checkAcknowledgment(terms, body) {
  if (!terms) return { ok: true, record: null };
  if (!body || body.ack !== true) return { ok: false, message: 'Please check the box to confirm you have read and agree to the Terms & Expectations.' };
  const init = {};
  const given = (body.initials && typeof body.initials === 'object') ? body.initials : {};
  for (let i = 0; i < terms.initialKeys.length; i++) {
    const k = terms.initialKeys[i];
    const v = String(given[k] == null ? '' : given[k]).replace(/[^A-Za-z .'\-]/g, '').trim().slice(0, 6);
    if (v.length < 1) return { ok: false, message: 'Please add your initials next to the deposit and final payment terms.' };
    init[k] = v.toUpperCase();
  }
  return { ok: true, record: { version: terms.version, cats: terms.cats, scope: terms.scope, initials: init, agreed: true, sections: terms.sections } };
}

module.exports = { VERSION, forOption, sellersSolItems, catsFor, cleanFtypes, checkAcknowledgment, depositText, FTYPE_TO_CAT, CAT_TITLE, _content: { GENERAL, SECTIONS, PLANK, MAT_GENERAL, matItems } };
