'use strict';
/**
 * Fictional demonstration dataset. EVERY business, person, customer, figure and license here is
 * invented. Nothing is copied from Liberty Flooring Solutions' records. City-centre coordinates of
 * real towns are used so distances are believable; no street addresses are real.
 *
 * Dates are relative to the moment of reset so the licensing states (active / expiring / expired /
 * permanent) always demonstrate correctly, whatever day the demo runs.
 */
const crypto = require('crypto');
const lic = require('./licensing');

const MARKER = 'liberty-os-commercial-demo-v2';
const DAY = 86400000;
const APP_VERSION = '1.0.0-demo';

function rng(seedNum) { // mulberry32, deterministic
  let a = seedNum >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pick(r, arr) { return arr[Math.floor(r() * arr.length)]; }
function iso(ms) { return new Date(ms).toISOString(); }
function ymd(ms) { return new Date(ms).toISOString().slice(0, 10); }

const FIRST = ['Avery', 'Jordan', 'Casey', 'Morgan', 'Riley', 'Taylor', 'Quinn', 'Harper', 'Elliot', 'Rowan', 'Sawyer', 'Reese', 'Parker', 'Logan', 'Blake', 'Cameron', 'Drew', 'Hayden', 'Kendall', 'Skyler', 'Emerson', 'Finley', 'Marlowe', 'Sutton'];
const LAST = ['Calloway', 'Prescott', 'Whitaker', 'Ellison', 'Lindqvist', 'Okafor', 'Delacroix', 'Hargrove', 'Pemberton', 'Ashby', 'Kincaid', 'Vance', 'Thornbury', 'Mercer', 'Galloway', 'Fairbanks', 'Sterling', 'Holloway', 'Brannigan', 'Castellano', 'Whitlock', 'Ainsley'];
const STREETS = ['Demo Oak Ln', 'Sample Ridge Dr', 'Fictional Creek Ct', 'Example Pine Way', 'Mock Meadow Rd', 'Placeholder Hill Dr'];

// Brand-neutral fictional catalog (no real manufacturer names or SKUs).
const CATALOG = [
  { sku: 'DM-LVP-HO7', name: 'Harbor Oak SPC LVP 7"', category: 'LVP/LVT', unit: 'SF', costCents: 289 },
  { sku: 'DM-LVP-SG9', name: 'Sandstone Grey SPC LVP 9"', category: 'LVP/LVT', unit: 'SF', costCents: 319 },
  { sku: 'DM-LVT-SL12', name: 'Slate Tile-Look LVT 12x24', category: 'LVP/LVT', unit: 'SF', costCents: 349 },
  { sku: 'DM-LAM-CW8', name: 'Cottage White Oak Laminate 8mm', category: 'Laminate', unit: 'SF', costCents: 189 },
  { sku: 'DM-LAM-HK12', name: 'Hickory Trail Laminate 12mm', category: 'Laminate', unit: 'SF', costCents: 239 },
  { sku: 'DM-HW-WO5', name: 'Engineered White Oak 5" Natural', category: 'Hardwood', unit: 'SF', costCents: 529 },
  { sku: 'DM-HW-MA7', name: 'Engineered Maple 7" Smoke', category: 'Hardwood', unit: 'SF', costCents: 589 },
  { sku: 'DM-CPT-PL', name: 'Plush Cut Pile "Morning Fog"', category: 'Carpet', unit: 'SY', costCents: 2199 },
  { sku: 'DM-CPT-BB', name: 'Berber Loop "Trailhead"', category: 'Carpet', unit: 'SY', costCents: 1849 },
  { sku: 'DM-CPT-FR', name: 'Frieze Twist "Copper Field"', category: 'Carpet', unit: 'SY', costCents: 2449 },
  { sku: 'DM-TL-PC24', name: 'Porcelain 24x24 "Marble Mist"', category: 'Tile', unit: 'SF', costCents: 399 },
  { sku: 'DM-TL-SUB3', name: 'Ceramic Subway 3x6 Gloss', category: 'Tile', unit: 'SF', costCents: 249 },
];

const RETAILER_DEFS = [
  {
    id: 'dlr_a', letter: 'A', name: 'Oak & Stone Flooring Co.', short: 'Oak & Stone', owner: 'Dana Whitfield',
    city: 'Durham', state: 'NC', lat: 35.9940, lng: -78.8986, plan: 'network-50', color: '#1b6f5a',
    founding: true, employees: 9, revenueRange: '$2M–$5M',
    license: 'eval_active', membership: 'complimentary', seed: 11,
    rules: { targetMarginPct: 42, depositPct: 50, waste: { lvp: 10, laminate: 10, hardwood: 10, tile: 15, herringbone: 18 }, laborMinCents: { carpet: 27500, hardSurface: 37500, tile: 60000 }, taxState: 'NC' },
    pricingSource: 'Retailer price book (CSV import)', accountingSystem: 'QuickBooks Online (read-only)',
    customizations: [
      { id: 'cz_a1', title: 'Showroom appointment reminders by text', module: 'scheduling', files: ['src/scheduling/reminders.js'], date: -30 },
      { id: 'cz_a2', title: 'Herringbone waste raised to 18% on the quote builder', module: 'quotes', files: ['src/logic/waste.js'], date: -12 },
    ],
  },
  {
    id: 'dlr_b', letter: 'B', name: 'Triad Floor Gallery', short: 'Triad Floor', owner: 'Marcus Bell',
    city: 'Winston-Salem', state: 'NC', lat: 36.0999, lng: -80.2442, plan: 'network-100', color: '#8a3b12',
    founding: true, employees: 14, revenueRange: '$5M–$10M',
    license: 'eval_expiring', membership: 'complimentary', seed: 22,
    rules: { targetMarginPct: 40, depositPct: 40, waste: { lvp: 8, laminate: 10, hardwood: 10, tile: 12, herringbone: 18 }, laborMinCents: { carpet: 25000, hardSurface: 35000, tile: 55000 }, taxState: 'NC' },
    pricingSource: 'Distributor pricing feed (configured by retailer)', accountingSystem: 'QuickBooks Desktop (export only)',
    customizations: [
      { id: 'cz_b1', title: 'Quote builder: stair step pricing table', module: 'quotes', files: ['src/logic/stairs.js', 'public/quote-builder.js'], date: -20 },
    ],
  },
  {
    id: 'dlr_c', letter: 'C', name: 'Smoky Mountain Floors', short: 'Smoky Mountain', owner: 'Rachel Ortiz',
    city: 'Knoxville', state: 'TN', lat: 35.9606, lng: -83.9207, plan: 'network-50', color: '#3d4f8f',
    founding: true, employees: 7, revenueRange: '$1M–$2M',
    license: 'perpetual', membership: 'complimentary_postpurchase', seed: 33,
    rules: { targetMarginPct: 44, depositPct: 50, waste: { lvp: 10, laminate: 10, hardwood: 12, tile: 15, herringbone: 20 }, laborMinCents: { carpet: 30000, hardSurface: 40000, tile: 65000 }, taxState: 'TN' },
    pricingSource: 'Retailer price book', accountingSystem: 'Xero (read-only)',
    customizations: [],
  },
  {
    id: 'dlr_d', letter: 'D', name: 'Coastal Carolina Carpet & Tile', short: 'Coastal Carolina', owner: 'Victor Ames',
    city: 'Wilmington', state: 'NC', lat: 34.2257, lng: -77.9447, plan: 'network-50', color: '#0f6e8c',
    founding: true, employees: 5, revenueRange: '$500K–$1M', locationUnverified: true,
    license: 'eval_expired', membership: 'lapsed', seed: 44,
    rules: { targetMarginPct: 38, depositPct: 50, waste: { lvp: 10, laminate: 10, hardwood: 10, tile: 15, herringbone: 18 }, laborMinCents: { carpet: 25000, hardSurface: 32500, tile: 50000 }, taxState: 'NC' },
    pricingSource: 'Retailer price book', accountingSystem: 'None connected',
    customizations: [],
  },
];

// Liberty Flooring Solutions as a founding retailer: profile only, NO business records in the demo.
const LFS_PROFILE = {
  id: 'dlr_lfs', letter: 'L', name: 'Liberty Flooring Solutions', short: 'Liberty Flooring', owner: '(profile only)',
  city: 'Matthews', state: 'NC', lat: 35.1168, lng: -80.7237, plan: 'network-50', color: '#1b3461',
  founding: true, profileOnly: true,
};

function buildOps(def, now) {
  const r = rng(def.seed);
  const employees = [
    { id: def.id + '_e1', name: def.owner, role: 'Owner' },
    { id: def.id + '_e2', name: pick(r, FIRST) + ' ' + pick(r, LAST), role: 'Sales consultant' },
    { id: def.id + '_e3', name: pick(r, FIRST) + ' ' + pick(r, LAST), role: 'Sales consultant' },
    { id: def.id + '_e4', name: pick(r, FIRST) + ' ' + pick(r, LAST), role: 'Office manager' },
    { id: def.id + '_e5', name: pick(r, FIRST) + ' ' + pick(r, LAST), role: 'Installer (subcontractor)' },
    { id: def.id + '_e6', name: pick(r, FIRST) + ' ' + pick(r, LAST), role: 'Installer (subcontractor)' },
  ];
  const sellers = employees.slice(0, 3);
  const realtors = [];
  for (let i = 0; i < 5; i++) {
    realtors.push({ id: def.id + '_r' + i, name: pick(r, FIRST) + ' ' + pick(r, LAST), brokerage: pick(r, ['Demo Realty Group', 'Sample Home Partners', 'Example Key Properties', 'Fictional Crest Realty']), referrals: 1 + Math.floor(r() * 7), lastContact: ymd(now - Math.floor(r() * 25) * DAY) });
  }
  const customers = [];
  for (let i = 0; i < 14; i++) {
    const fn = pick(r, FIRST), ln = pick(r, LAST);
    customers.push({
      id: def.id + '_c' + i, name: fn + ' ' + ln, phone: '(555) 01' + String(10 + i).padStart(2, '0') + '-' + String(1000 + Math.floor(r() * 8999)).slice(0, 4),
      email: (fn + '.' + ln).toLowerCase() + '@example.com', address: (100 + Math.floor(r() * 9800)) + ' ' + pick(r, STREETS) + ', ' + def.city + ', ' + def.state,
      source: pick(r, ['Realtor referral', 'Google', 'Showroom walk-in', 'Repeat client', 'Builder']), createdAt: iso(now - Math.floor(r() * 80 + 3) * DAY),
      realtorId: r() < 0.4 ? pick(r, realtors).id : null,
    });
  }
  const quotes = [], jobs = [];
  const statuses = ['Sent', 'Viewed', 'Accepted', 'Accepted', 'Accepted', 'Draft', 'Declined', 'Sent', 'Accepted', 'Viewed', 'Accepted', 'Accepted'];
  for (let i = 0; i < 12; i++) {
    const c = customers[i];
    const prod = pick(r, CATALOG);
    const qty = prod.unit === 'SY' ? 40 + Math.floor(r() * 110) : 350 + Math.floor(r() * 1400);
    const wastePct = prod.category === 'Tile' ? def.rules.waste.tile : prod.category === 'Carpet' ? 0 : def.rules.waste.lvp;
    const materialCents = Math.round(qty * (1 + wastePct / 100) * prod.costCents);
    const laborCents = Math.round(qty * (prod.unit === 'SY' ? 650 : 245) * (0.9 + r() * 0.3));
    const costCents = materialCents + laborCents;
    const marginPct = def.rules.targetMarginPct + Math.round((r() * 8 - 4) * 10) / 10;
    const priceCents = Math.round(costCents / (1 - marginPct / 100));
    const seller = pick(r, sellers);
    const created = now - Math.floor(r() * 50 + 2) * DAY;
    const q = {
      id: def.id + '_q' + i, number: def.letter + '-' + (2400 + i), customerId: c.id, customerName: c.name,
      product: prod.name, sku: prod.sku, qty: qty, unit: prod.unit, wastePct: wastePct, status: statuses[i],
      priceCents: priceCents, costCents: costCents, marginPct: Math.round((1 - costCents / priceCents) * 1000) / 10,
      sellerId: seller.id, sellerName: seller.name, createdAt: iso(created),
    };
    quotes.push(q);
    if (q.status === 'Accepted') {
      const done = r() < 0.5;
      const installDay = done ? now - Math.floor(r() * 20 + 1) * DAY : now + Math.floor(r() * 13 + 1) * DAY;
      const installer = pick(r, employees.slice(4));
      const job = {
        id: def.id + '_j' + jobs.length, quoteId: q.id, number: 'J-' + def.letter + (700 + jobs.length), customerName: c.name,
        product: prod.name, status: done ? 'Completed' : 'Scheduled', installDate: ymd(installDay), installer: installer.name,
        revenueCents: priceCents, depositCents: Math.round(priceCents * def.rules.depositPct / 100),
        // Actual cost is known only once the job is closed and bills are entered. One completed job is
        // deliberately left without verified costs so reports show "Insufficient Data", never 0.
        actualCostCents: done ? Math.round(costCents * (0.97 + r() * 0.08)) : null,
        costVerified: done, balanceCents: done ? 0 : priceCents - Math.round(priceCents * def.rules.depositPct / 100),
      };
      jobs.push(job);
    }
  }
  const firstDone = jobs.find(function (j) { return j.status === 'Completed'; });
  if (firstDone && def.id === 'dlr_b') { firstDone.actualCostCents = null; firstDone.costVerified = false; firstDone.balanceCents = Math.round(firstDone.revenueCents * 0.6); firstDone.status = 'Completed — awaiting bills'; }
  const schedule = jobs.filter(function (j) { return j.status === 'Scheduled'; }).map(function (j) {
    return { id: j.id + '_s', date: j.installDate, title: 'Install · ' + j.product, customer: j.customerName, installer: j.installer, jobId: j.id };
  }).concat([
    { id: def.id + '_m1', date: ymd(now + 1 * DAY), title: 'Measure appointment', customer: customers[12].name, installer: sellers[1].name },
    { id: def.id + '_m2', date: ymd(now + 2 * DAY), title: 'Showroom consultation', customer: customers[13].name, installer: sellers[2].name },
  ]).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  return { employees, realtors, customers, quotes, jobs, schedule, catalog: CATALOG.slice(), nextNumber: 2412 };
}

function innovation(o) {
  return Object.assign({
    certification: { status: 'not_submitted', checks: {} }, installs: 0, rating: null, ratingCount: 0,
    dependencies: 'None (Node built-ins only)', compatibleVersions: '>=1.0.0', dbChanges: 'None',
    security: 'No new external calls. Reads existing records only.', rollback: 'Revert the innovation commit; no data to undo.',
    history: [], attachments: 2, submittedToNetwork: true,
  }, o);
}

const CHECK_EVIDENCE = {
  functionalTesting: 'Package test suite run on clean 1.0.0 with fictional data — all cases pass',
  securityReview: 'Reviewed: no new external calls, no credentials, server-side validation present',
  dataIntegrity: 'Additive fields only; Data Health report clean before and after install',
  compatibility: 'Installed on 1.0.0 and on a customized test install; full suite passes',
  sensitiveScan: 'Scanned package for customer, employee, financial data and secrets — none found',
  ipDependencyReview: 'Original work by the submitting retailer; zero third-party dependencies',
  installRollback: 'Installed, rolled back, reinstalled on a scratch copy; records unchanged',
};
function withEvidence(list, now) {
  list.forEach(function (inv) {
    const ev = {};
    Object.keys(inv.certification.checks || {}).forEach(function (k) { if (inv.certification.checks[k] === true) ev[k] = { text: CHECK_EVIDENCE[k] + ' (demo record)', at: new Date(now - 10 * DAY).toISOString(), by: 'Liberty OS HQ' }; });
    inv.certification.evidence = ev;
  });
  return list;
}

function buildInnovations(now) {
  return withEvidence([
    innovation({
      id: 'inv_a_openhouse', ownerId: 'dlr_a', sharing: 'TERRITORY_PROTECTED', category: 'Sales & marketing',
      name: 'Open-House Realtor Follow-Up Kit', summary: 'Log realtors met at open houses and send a timed, personal follow-up sequence from the realtor record.',
      problem: 'Realtor contacts gathered at open houses were lost in notebooks; follow-ups happened days late or never.',
      benefits: ['Follow-up sent same day from the realtor card', '3-touch cadence with reminders on the owner home screen', 'Referral count per realtor for the sales report'],
      modules: ['realtors', 'messaging', 'home'], files: ['src/realtors/openHouse.js', 'public/realtor-openhouse.js'], tests: ['test-openhouse-followup.js (6 cases)'],
      dbChanges: 'Adds openHouseVisits[] to the realtor record (additive, no migration of existing fields).',
      installs: 4, rating: 4.8, ratingCount: 4, certification: { status: 'certified', checks: allChecks(true), certifiedAt: iso(now - 9 * DAY) },
      history: [{ at: iso(now - 26 * DAY), by: 'Oak & Stone Flooring Co.', note: 'Submitted v1' }, { at: iso(now - 9 * DAY), by: 'Liberty OS HQ', note: 'Certified v1.1' }],
    }),
    innovation({
      id: 'inv_a_photos', ownerId: 'dlr_a', sharing: 'SHARE_WITH_ALL', category: 'Installation & operations',
      name: 'Install-Day Photo Checklist', summary: 'Installers complete a before/after photo checklist on their phone; the job closes only when required photos are in.',
      problem: 'Warranty disputes with no proof of subfloor condition or finished work.',
      benefits: ['Required photo slots per flooring type', 'Photos attached to the job record', 'Fewer warranty disputes'],
      modules: ['jobs', 'installer-portal'], files: ['src/jobs/photoChecklist.js', 'public/installer-photos.js'], tests: ['test-photo-checklist.js (9 cases)'],
      installs: 11, rating: 4.6, ratingCount: 9, certification: { status: 'certified', checks: allChecks(true), certifiedAt: iso(now - 20 * DAY) },
      history: [{ at: iso(now - 40 * DAY), by: 'Oak & Stone Flooring Co.', note: 'Submitted' }, { at: iso(now - 20 * DAY), by: 'Liberty OS HQ', note: 'Certified' }],
    }),
    innovation({
      id: 'inv_a_samples', ownerId: 'dlr_a', sharing: 'PRIVATE', category: 'Showroom', submittedToNetwork: false,
      name: 'Showroom Sample Checkout Tracker', summary: 'Track which sample boards went home with which client and text a reminder to return them.',
      problem: 'Sample boards disappear and nobody knows who has them.', benefits: ['Checkout and return log', 'Automatic return reminder'],
      modules: ['clients', 'messaging'], files: ['src/samples/checkout.js'], tests: ['test-sample-checkout.js (4 cases)'],
      history: [{ at: iso(now - 6 * DAY), by: 'Oak & Stone Flooring Co.', note: 'Built locally — kept private' }],
    }),
    innovation({
      id: 'inv_b_stairs', ownerId: 'dlr_b', sharing: 'TERRITORY_PROTECTED', category: 'Quoting',
      name: 'Stair & Landing Quote Builder', summary: 'Quote stairs by step type (box, open, pie) with landings and nosing, priced from the retailer\'s own labor table.',
      problem: 'Stair quotes were hand-calculated and often under-priced pie steps and nosing.',
      benefits: ['Step-type pricing table', 'Pie steps count correctly', 'Stair labor shown separately on the work order'],
      modules: ['quotes', 'work-orders'], files: ['src/logic/stairs.js', 'public/quote-stairs.js'], tests: ['test-stairs-quote.js (14 cases)'],
      dbChanges: 'Adds stairs[] to quote line items (additive).', security: 'Touches quote totals — financial logic; requires regression tests on quote totals.',
      touchesFinancialLogic: true, installs: 2, rating: 4.9, ratingCount: 2, certification: { status: 'in_review', checks: Object.assign(allChecks(true), { securityReview: false, installRollback: false }) },
      history: [{ at: iso(now - 15 * DAY), by: 'Triad Floor Gallery', note: 'Submitted for certification' }],
    }),
    innovation({
      id: 'inv_b_moisture', ownerId: 'dlr_b', sharing: 'SHARE_WITH_ALL', category: 'Installation & operations',
      name: 'Slab Moisture Test Log', summary: 'Record calcium-chloride / RH readings per room before install; flags readings above the product\'s limit.',
      problem: 'Moisture failures on slab jobs with no record that testing was done.', benefits: ['Readings stored on the job', 'Warning when over the product limit', 'Printable report for the homeowner'],
      modules: ['jobs', 'work-orders'], files: ['src/jobs/moisture.js'], tests: ['test-moisture-log.js (7 cases)'],
      installs: 6, rating: 4.4, ratingCount: 5, certification: { status: 'certified', checks: allChecks(true), certifiedAt: iso(now - 33 * DAY) },
      history: [{ at: iso(now - 50 * DAY), by: 'Triad Floor Gallery', note: 'Submitted' }, { at: iso(now - 33 * DAY), by: 'Liberty OS HQ', note: 'Certified' }],
    }),
    innovation({
      id: 'inv_c_bidpacket', ownerId: 'dlr_c', sharing: 'TERRITORY_PROTECTED', category: 'Commercial',
      name: 'Commercial Bid Packet Generator', summary: 'Turns a quote into a commercial bid packet: scope, exclusions, product data sheets and schedule of values.',
      problem: 'Commercial bids took half a day to assemble by hand.', benefits: ['Bid packet in minutes', 'Standard exclusions library', 'Schedule of values from quote lines'],
      modules: ['quotes', 'documents'], files: ['src/documents/bidPacket.js'], tests: ['test-bid-packet.js (8 cases)'],
      installs: 3, rating: 4.7, ratingCount: 3, certification: { status: 'certified', checks: allChecks(true), certifiedAt: iso(now - 12 * DAY) },
      history: [{ at: iso(now - 30 * DAY), by: 'Smoky Mountain Floors', note: 'Submitted' }, { at: iso(now - 12 * DAY), by: 'Liberty OS HQ', note: 'Certified' }],
    }),
    innovation({
      id: 'inv_c_reviews', ownerId: 'dlr_c', sharing: 'SHARE_WITH_ALL', category: 'Sales & marketing',
      name: 'Review Request After Final Payment', summary: 'When the final payment posts, the client gets a thank-you text with the retailer\'s review link — once, never twice.',
      problem: 'Review requests went out inconsistently or before the job was finished.', benefits: ['Triggered by paid-in-full, not by a person remembering', 'One request per job', 'Opt-out respected'],
      modules: ['payments', 'messaging'], files: ['src/messaging/reviewRequest.js'], tests: ['test-review-request.js (5 cases)'],
      installs: 9, rating: 4.5, ratingCount: 8, certification: { status: 'certified', checks: allChecks(true), certifiedAt: iso(now - 18 * DAY) },
      history: [{ at: iso(now - 35 * DAY), by: 'Smoky Mountain Floors', note: 'Submitted' }, { at: iso(now - 18 * DAY), by: 'Liberty OS HQ', note: 'Certified' }],
    }),
    innovation({
      id: 'inv_hq_datahealth', ownerId: 'hq', official: true, sharing: 'SHARE_WITH_ALL', category: 'Data integrity',
      name: 'Data Health Report (official)', summary: 'Read-only daily check of every store: unreadable files, future timestamps, balances that don\'t reconcile. Repairs nothing automatically.',
      problem: 'Damaged or inconsistent records were only discovered when a number looked wrong.', benefits: ['Critical/high/moderate findings', 'Never treats missing data as zero', 'Owner-only report page'],
      modules: ['core', 'integrity'], files: ['src/integrity/engine.js', 'src/integrity/checks.js', 'public/data-health.html'], tests: ['test-data-integrity.js (26 cases)'],
      installs: 14, rating: 5.0, ratingCount: 6, certification: { status: 'certified', checks: allChecks(true), certifiedAt: iso(now - 2 * DAY) },
      history: [{ at: iso(now - 2 * DAY), by: 'Liberty OS HQ', note: 'Official release 1.0' }],
    }),
  ], now);
}

function allChecks(v) {
  return { functionalTesting: v, securityReview: v, dataIntegrity: v, compatibility: v, sensitiveScan: v, ipDependencyReview: v, installRollback: v };
}

function buildCommunity(now) {
  const posts = [
    { id: 'post_1', authorId: 'dlr_c', topic: 'Sales & marketing', visibility: 'ALL', at: -2.1, title: 'Review requests after final payment doubled our Google reviews',
      body: 'We moved the review text from "job complete" to "paid in full". Clients are happier at that point and we stopped asking people who still had a punch-list item. 31 reviews in 6 weeks vs 14 before. The innovation is shared with everyone if you want it.' },
    { id: 'post_2', authorId: 'dlr_a', topic: 'Sales & marketing', visibility: 'TERRITORY', at: -1.4, title: 'Our open-house realtor play (territory protected)',
      body: 'Every Saturday two of us visit open houses with a sample kit. Realtor gets a same-day follow-up and a second touch on day 4. It is our biggest referral source this year, so I am keeping this one protected around Durham.' },
    { id: 'post_3', authorId: 'dlr_b', topic: 'Installation & operations', visibility: 'ALL', at: -3.3, title: 'Slab moisture: what readings do you stop a job at?',
      body: 'We had two LVP callbacks this fall on slabs. Now we log readings per room before install and compare with the product limit. Curious what everyone\'s process is for documenting this with the homeowner.' },
    { id: 'post_4', authorId: 'dlr_b', topic: 'Liberty OS help', visibility: 'TERRITORY', at: -0.8, title: 'Stair builder pricing table — protected for now',
      body: 'Our stair builder is in certification. Keeping the pricing-table approach protected inside our 100-mile area until we have run it for a full quarter.' },
    { id: 'post_5', authorId: 'dlr_a', topic: 'Business leadership', visibility: 'ALL', at: -4.2, title: 'How do you run a weekly sales meeting with 3 consultants?',
      body: 'We do 30 minutes Monday: last week\'s closed deals, quotes going cold, and one skill. The Liberty OS scorecard made the "going cold" list automatic. What does yours look like?' },
    { id: 'post_6', authorId: 'dlr_c', topic: 'Feature requests', visibility: 'ALL', at: -1.9, title: 'Feature request: installer availability on the quote screen',
      body: 'Would love to see the next open install day for the right crew while I\'m still sitting with the client.' },
    { id: 'post_7', authorId: 'dlr_c', topic: 'Innovation showcases', visibility: 'ALL', at: -5.0, title: 'Showcase: commercial bid packets in 10 minutes',
      body: 'Short walkthrough of our bid packet generator. It is territory protected, so you will only see it in the Innovation Network if you are outside our area.' },
    { id: 'post_8', authorId: 'dlr_a', topic: 'Retailer achievements', visibility: 'ALL', at: -0.4, title: 'First month with zero lost sample boards',
      body: 'Small win, but the sample checkout tracker (private for now) got every board back this month.' },
    { id: 'post_9', authorId: 'dlr_b', topic: 'Products & manufacturers', visibility: 'ALL', at: -2.7, title: 'Waterproof laminate — how are you positioning it vs SPC?',
      body: 'Clients keep asking. We present it as "real wood look, warmer underfoot" and keep SPC for basements and slabs.' },
    { id: 'post_10', authorId: 'dlr_c', topic: 'Industry trends', visibility: 'ALL', at: -6.1, title: 'Seeing more wide-plank requests (9" and up)',
      body: 'Over a third of hard-surface quotes this quarter were 9" or wider. Anyone else?' },
    { id: 'post_11', authorId: 'dlr_a', topic: 'General discussion', visibility: 'SELECTED', selected: ['dlr_c'], at: -1.1, title: 'Rachel — swap notes on commercial bids?',
      body: 'Shared only with Smoky Mountain Floors. Would love 20 minutes on how you price commercial exclusions.' },
    { id: 'post_12', authorId: 'dlr_b', topic: 'Sales & marketing', visibility: 'DRAFT', at: -0.2, title: '(Draft) Spring promo ideas',
      body: 'Private draft — only the author sees this.' },
  ].map(function (p) { return Object.assign({ selected: [], reactions: {}, reports: [], status: 'published' }, p, { createdAt: iso(now + p.at * DAY) }); });
  posts.forEach(function (p) { delete p.at; });
  const comments = [
    { id: 'cm_1', postId: 'post_1', authorId: 'dlr_a', body: 'Same experience. Asking before the punch list is finished backfires.', at: -1.9 },
    { id: 'cm_2', postId: 'post_1', authorId: 'dlr_b', body: 'Installing this one this week. Does it respect opt-outs?', at: -1.7 },
    { id: 'cm_3', postId: 'post_1', authorId: 'dlr_c', body: 'Yes — one request per job and it skips anyone who opted out.', at: -1.6 },
    { id: 'cm_4', postId: 'post_2', authorId: 'dlr_c', body: 'Great idea. We would run this in Knoxville the same way.', at: -1.2 },
    { id: 'cm_5', postId: 'post_3', authorId: 'dlr_c', body: 'We photograph the meter reading and attach it to the job. Settles every dispute.', at: -3.0 },
    { id: 'cm_6', postId: 'post_3', authorId: 'dlr_a', body: 'The photo checklist innovation has a slot for exactly that.', at: -2.8 },
    { id: 'cm_7', postId: 'post_4', authorId: 'dlr_c', body: 'Looking forward to it once it is certified.', at: -0.6 },
    { id: 'cm_8', postId: 'post_5', authorId: 'dlr_b', body: 'We added a 5-minute "install issues" round. Keeps sales honest about what they sold.', at: -4.0 },
    { id: 'cm_9', postId: 'post_6', authorId: 'dlr_a', body: '+1. Would close more deals at the kitchen table.', at: -1.5 },
    { id: 'cm_10', postId: 'post_11', authorId: 'dlr_c', body: 'Happy to — Thursday works.', at: -0.9 },
  ].map(function (c) { const o = Object.assign({}, c, { createdAt: iso(now + c.at * DAY) }); delete o.at; return o; });
  posts[0].reactions = { dlr_a: 'insightful', dlr_b: 'like' };
  posts[2].reactions = { dlr_c: 'helpful' };
  posts[4].reactions = { dlr_b: 'like', dlr_c: 'like' };
  posts[6].reactions = { dlr_a: 'insightful' };
  posts[1].reactions = { dlr_c: 'like' };
  posts[9].reports = [];
  return { posts, comments };
}

function build(now) {
  now = now == null ? Date.now() : now;
  // Public (hosted) edition: no free evaluation offered anywhere. Every retailer owns a perpetual license; memberships are
  // paid (Retailer D cancelled its own, to show the software keeps running), and the founding profile is left out.
  const PUBLIC = process.env.DEMO_HOSTED === '1';
  const DEFS = PUBLIC ? RETAILER_DEFS.map(function (d) { return Object.assign({}, d, { founding: false, license: 'perpetual', membership: d.id === 'dlr_d' ? 'cancelled' : 'paid' }); }) : RETAILER_DEFS;
  const keys = lic.generateKeys();
  const retailers = DEFS.map(function (d) {
    const loc = { id: d.id + '_loc1', label: d.city + ' showroom (fictional)', city: d.city, state: d.state, lat: d.lat, lng: d.lng, verification: d.locationUnverified ? 'pending' : 'verified' };
    let membership;
    if (d.membership === 'paid') membership = { plan: d.plan, status: 'active', basis: 'Paid membership', startedAt: iso(now - 120 * DAY), endsAt: null, autoBill: true };
    else if (d.membership === 'cancelled') membership = { plan: d.plan, status: 'lapsed', basis: 'Membership cancelled by the retailer · the software keeps running', startedAt: iso(now - 190 * DAY), endsAt: iso(now - 5 * DAY), autoBill: false };
    else if (d.membership === 'complimentary') membership = { plan: d.plan, status: 'complimentary', basis: 'Founding retailer evaluation', startedAt: iso(now - 45 * DAY), endsAt: null, autoBill: false };
    else if (d.membership === 'complimentary_postpurchase') membership = { plan: d.plan, status: 'complimentary', basis: '90 days included with perpetual purchase', startedAt: iso(now - 30 * DAY), endsAt: iso(now + 60 * DAY), autoBill: false };
    else membership = { plan: d.plan, status: 'lapsed', basis: 'Evaluation ended without purchase', startedAt: iso(now - 190 * DAY), endsAt: iso(now - 5 * DAY), autoBill: false };
    return {
      id: d.id, letter: d.letter, name: d.name, short: d.short, owner: d.owner, color: d.color, founding: d.founding,
      employees: d.employees, revenueRange: d.revenueRange, locations: [loc], membership: membership,
      instanceId: 'inst_' + crypto.createHash('sha256').update(d.id + MARKER).digest('hex').slice(0, 12),
      appVersion: APP_VERSION, rules: d.rules, pricingSource: d.pricingSource, accountingSystem: d.accountingSystem,
      customizations: d.customizations.map(function (c) { return Object.assign({}, c, { date: ymd(now + c.date * DAY) }); }),
      installedInnovations: d.id === 'dlr_b' ? ['inv_c_reviews', 'inv_hq_datahealth'] : d.id === 'dlr_c' ? ['inv_a_photos', 'inv_hq_datahealth'] : d.id === 'dlr_a' ? ['inv_hq_datahealth'] : [],
      credits: [], clock: { highWaterMs: now },
    };
  });
  if (!PUBLIC) retailers.push({
    id: LFS_PROFILE.id, letter: 'L', name: LFS_PROFILE.name, short: LFS_PROFILE.short, owner: LFS_PROFILE.owner, color: LFS_PROFILE.color, founding: true, profileOnly: true,
    locations: [{ id: 'dlr_lfs_loc1', label: 'Matthews, NC', city: 'Matthews', state: 'NC', lat: LFS_PROFILE.lat, lng: LFS_PROFILE.lng, verification: 'verified' }],
    membership: { plan: 'network-50', status: 'complimentary', basis: 'Founding retailer (demo profile)', startedAt: iso(now - 45 * DAY), endsAt: null, autoBill: false },
    instanceId: 'inst_lfs_profile', appVersion: APP_VERSION, customizations: [], installedInnovations: [], credits: [], clock: { highWaterMs: now },
  });

  const licenses = [];
  const txns = [];
  DEFS.forEach(function (d) {
    const retailer = retailers.find(function (x) { return x.id === d.id; });
    let payload;
    if (d.license === 'eval_active') payload = lic.evaluationPayload({ licenseId: 'lic_' + d.letter.toLowerCase() + '1', retailerId: d.id, instanceId: retailer.instanceId, issuedAt: now - 45 * DAY, startsAt: now - 45 * DAY, expiresAt: now + 137 * DAY });
    if (d.license === 'eval_expiring') payload = lic.evaluationPayload({ licenseId: 'lic_' + d.letter.toLowerCase() + '1', retailerId: d.id, instanceId: retailer.instanceId, issuedAt: now - 170 * DAY, startsAt: now - 170 * DAY, expiresAt: now + 12 * DAY });
    if (d.license === 'eval_expired') payload = lic.evaluationPayload({ licenseId: 'lic_' + d.letter.toLowerCase() + '1', retailerId: d.id, instanceId: retailer.instanceId, issuedAt: now - 187 * DAY, startsAt: now - 187 * DAY, expiresAt: now - 5 * DAY });
    if (d.license === 'perpetual') {
      const bought = PUBLIC ? { dlr_a: 210, dlr_b: 400, dlr_c: 30, dlr_d: 260 }[d.id] || 30 : 30;
      payload = lic.perpetualPayload({ licenseId: 'lic_' + d.letter.toLowerCase() + '2', retailerId: d.id, instanceId: retailer.instanceId, issuedAt: now - bought * DAY, convertedFrom: PUBLIC ? null : 'lic_c1' });
      txns.push({ id: 'txn_' + d.letter.toLowerCase() + '1', retailerId: d.id, kind: 'perpetual_purchase', amountCents: 1499500, simulated: true, at: iso(now - bought * DAY), note: 'SIMULATED — no payment collected' });
    }
    licenses.push({ id: payload.licenseId, retailerId: d.id, token: lic.sign(payload, keys.privateKeyPem), issuedAt: payload.issuedAt });
  });

  const ops = {};
  RETAILER_DEFS.forEach(function (d) { ops[d.id] = buildOps(d, now); });
  const community = buildCommunity(now);

  return {
    marker: MARKER, builtAt: iso(now), appVersion: APP_VERSION,
    keys: { publicKeyPem: keys.publicKeyPem, note: 'Retailer installs receive ONLY this public verification key.' },
    __hqPrivateKeyPem: keys.privateKeyPem, // moved to a separate HQ-only file by store.js; never kept in the retailer state
    retailers, licenses, transactions: txns, ops,
    innovations: buildInnovations(now), posts: community.posts, comments: community.comments,
    applications: [
      { id: 'app_1', businessName: 'Blue Heron Floors (fictional)', ownerName: 'Morgan Ellison', email: 'morgan@example.com', phone: '(555) 010-4471', website: 'https://example.com', location: 'Savannah, GA', research: { provider: 'Other', providerOther: 'Spreadsheets', monthlySoftware: 420, softwareUsers: 5, frustrations: ['Too many separate systems', 'Slow or outdated'], features: ['Faster quoting', 'Customer follow-up'], interestOwnership: 'Very interested', interestNetwork: 'Somewhat interested', interestCommunity: 'Very interested', interestFounding: 'Very interested' }, locations: 1, employees: '6–10', revenue: '$1M–$2M', software: 'Spreadsheets + QuickBooks', frustrations: 'Quotes take too long; no follow-up system.', aiExperience: 'Some (ChatGPT)', improvements: 'Faster quotes, realtor tracking', feedback: true, status: 'New', at: iso(now - 1.5 * DAY) },
      { id: 'app_2', businessName: 'Prairie Line Flooring (fictional)', ownerName: 'Elliot Kincaid', email: 'elliot@example.com', phone: '(555) 010-2290', website: '', location: 'Wichita, KS', research: { provider: 'RFMS', monthlySoftware: 1650, softwareUsers: 14, frustrations: ['Too expensive', 'Hard to customize'], features: ['Custom reports', 'Profitability by job'], interestOwnership: 'Very interested', interestNetwork: 'Very interested', interestCommunity: 'Somewhat interested', interestFounding: 'Very interested' }, locations: 2, employees: '11–25', revenue: '$5M–$10M', software: 'RFMS', frustrations: 'Expensive, hard to customize.', aiExperience: 'None yet', improvements: 'Own our software', feedback: true, status: 'Reviewing', at: iso(now - 4 * DAY) },
    ],
    sampleSurveys: [
      ['QFloors', 980, 9, ['Too expensive', 'Poor support'], ['Mobile app for the team', 'Faster quoting'], 'Somewhat interested', 'Not sure'],
      ['RollMaster', 1200, 11, ['Hard to customize', 'Reporting is weak'], ['Custom reports', 'Commission tracking'], 'Very interested', 'Somewhat interested'],
      ['Floorzap', 310, 4, ['Missing features'], ['Installer management', 'Job scheduling'], 'Somewhat interested', 'Very interested'],
      ['No flooring-specific software', 150, 3, ['Too many separate systems'], ['Faster quoting', 'Customer follow-up'], 'Very interested', 'Very interested'],
      ['RFMS', 2100, 22, ['Too expensive', 'Hard to learn'], ['Accounting integration', 'Custom reports'], 'Not sure', 'Not interested'],
      ['Pacific Solutions', 760, 7, ['Slow or outdated', 'Doesn\u2019t fit our workflow'], ['Profitability by job', 'Realtor / builder tracking'], 'Very interested', 'Somewhat interested'],
    ].map(function (r, i) { return { ref: 'SRV-SAMPLE-' + (i + 1), sample: true, research: { provider: r[0], monthlySoftware: r[1], softwareUsers: r[2], frustrations: r[3], features: r[4], interestOwnership: r[5], interestNetwork: r[6], interestCommunity: 'Somewhat interested', interestFounding: r[5] } }; }),
    bugs: [
      { id: 'bug_1', retailerId: 'dlr_b', title: 'Stair quote total off by one step on pie stairs', module: 'quotes', status: 'Investigating', attribution: 'undetermined', evidence: '', sanitized: true, at: iso(now - 3 * DAY), summary: 'Reported after a retailer customization to src/logic/stairs.js. Reproduction on the clean 1.0.0 release pending.' },
      { id: 'bug_2', retailerId: 'dlr_a', title: 'Calendar shows install on the wrong day after 7 PM', module: 'scheduling', status: 'Fixed in official update', attribution: 'core_defect', evidence: 'Reproduced on clean 1.0.0 with fictional data: "today" computed in UTC. Official fix 1.0.1 restores local-time date.', sanitized: true, at: iso(now - 10 * DAY), summary: 'Same behaviour on the clean release → original Liberty OS defect; repair package issued free.' },
    ],
    moderation: [],
    activity: [],
  };
}

module.exports = { build, MARKER, APP_VERSION, CATALOG };
