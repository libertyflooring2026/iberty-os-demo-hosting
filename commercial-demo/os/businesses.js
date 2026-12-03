'use strict';
/**
 * The three FICTIONAL flooring retailers of the Liberty OS demo, one per size: about $1M, $3M and $5M of annual sales.
 * Every name, person, phone number, address, price and number below is invented. Change a name here and rebuild.
 *
 *   annualRevenue   booked sales a year (signed quotes, before tax) the history is calibrated to; 18 months ≈ 1.5 × this
 *   staff           sells: true = takes consultations and has a monthly goal (goal = monthly dollar goal in Liberty OS)
 *   crews           installers / subcontract crews and the floors they install (no crew is booked twice on a day)
 *   realtors        how many realtor partners the business works with; sellersSolShare = share of realtor-referred home
 *                   sellers who use the Seller's Solutions Program ($100 down, balance at closing)
 *
 * Phone numbers use the reserved 555-01xx range; e-mail domains end in .example; street names are invented.
 * Cities, ZIP codes and counties are real public places (the app needs them to work out sales tax).
 */
const BUSINESSES = [
  {
    key: 'oakstone', port: 4611, idDigit: 1, seed: 1101, costFactor: 1.0, size: '1M', annualRevenue: 1000000,
    name: 'Oak & Stone Flooring Co.', short: 'Oak & Stone', tagline: 'FLOORING CO.', color: '#1b6f5a', dark: '#1d3a34', light: '#cfe8de',
    kind: 'About $1M a year · one showroom, owner-led, residential',
    phone: '(555) 010-2000', domain: 'oakandstone.example', email: 'hello@oakandstone.example',
    city: 'Durham', state: 'NC', zip: '27701', county: 'Durham', street: '410 Ninth St',
    locations: [{ id: 'loc_main', name: 'Durham showroom', address: '410 Ninth St, Durham, NC 27701' }],
    staff: [
      { id: 'emp_jimmy', name: 'Dana Whitfield', role: 'admin', title: 'Owner', pin: '1234', sells: true, share: 0.4 },
      { id: 'emp_avery', name: 'Avery Calloway', role: 'sales', title: 'Flooring consultant', pin: '2345', sells: true, share: 0.35 },
      { id: 'emp_jordan', name: 'Jordan Prescott', role: 'sales', title: 'Flooring consultant (part-time)', pin: '3456', sells: true, share: 0.25 },
      { id: 'emp_morgan', name: 'Morgan Ellison', role: 'admin', title: 'Office & scheduling', pin: '4567', office: true },
    ],
    crews: [
      { name: 'Ashby Install Crew', lead: 'Blake Ashby', trades: ['carpet', 'lvt', 'laminate'], phone: '(555) 014-1001' },
      { name: 'Thornbury Flooring', lead: 'Rowan Thornbury', trades: ['lvt', 'laminate', 'pre_wood', 'eng_wood', 'refinish'], phone: '(555) 014-1002' },
      { name: 'Kincaid Tile & Stone', lead: 'Casey Kincaid', trades: ['tile'], phone: '(555) 014-1003' },
    ],
    towns: [['Durham', '27701'], ['Durham', '27705'], ['Durham', '27707'], ['Durham', '27713'], ['Chapel Hill', '27514'], ['Chapel Hill', '27516'], ['Hillsborough', '27278'], ['Morrisville', '27560']],
    avgScale: 1.0, mix: { carpet: 0.32, lvt: 0.38, laminate: 0.06, eng_wood: 0.1, tile: 0.08, refinish: 0.06 },
    season: [0.75, 0.8, 1.05, 1.2, 1.2, 1.05, 0.95, 0.95, 1.1, 1.2, 1.1, 0.75], winRate: 0.46, depositPct: 50, payDays: [0, 21], lateShare: 0.08,
    leadSources: [['Google', 0.3], ['Showroom walk-in', 0.18], ['Realtor referral', 0.22], ['Repeat client', 0.14], ['Friend referral', 0.12], ['Home show', 0.04]],
    realtors: 18, sellersSolShare: 0.4, officeVisitsPerMonth: 3,
    agencies: ['Bull City Example Realty', 'Ninth Street Sample Homes', 'Triangle Placeholder Group', 'Eno River Demo Realty', 'Hillside Example Partners'],
    b2b: [],
  },
  {
    key: 'cedarline', port: 4612, idDigit: 2, seed: 2202, costFactor: 1.04, size: '3M', annualRevenue: 3000000,
    name: 'Cedarline Floors & Design', short: 'Cedarline', tagline: 'FLOORS & DESIGN', color: '#7a4a1e', dark: '#3b2412', light: '#f1dfc8',
    kind: 'About $3M a year · two showrooms, shared office, five crews',
    phone: '(555) 011-3000', domain: 'cedarline.example', email: 'design@cedarline.example',
    city: 'Raleigh', state: 'NC', zip: '27609', county: 'Wake', street: '2200 Cedar Grove Rd',
    locations: [{ id: 'loc_raleigh', name: 'Raleigh design center', address: '2200 Cedar Grove Rd, Raleigh, NC 27609' }, { id: 'loc_cary', name: 'Cary showroom', address: '118 Maple Commons Dr, Cary, NC 27511' }],
    staff: [
      { id: 'emp_jimmy', name: 'Grace Holloway', role: 'admin', title: 'Owner', pin: '1234', sells: true, share: 0.12, location: 'loc_raleigh' },
      { id: 'emp_priya', name: 'Priya Raman', role: 'admin', title: 'Office manager (both locations)', pin: '2345', office: true },
      { id: 'emp_tom', name: 'Tomas Reyes', role: 'admin', title: 'Install coordinator', pin: '6789', office: true },
      { id: 'emp_elliot', name: 'Elliot Hayes', role: 'sales', title: 'Design consultant · Raleigh', pin: '3456', sells: true, share: 0.26, location: 'loc_raleigh' },
      { id: 'emp_camila', name: 'Camila Ortiz', role: 'sales', title: 'Design consultant · Cary', pin: '4567', sells: true, share: 0.24, location: 'loc_cary' },
      { id: 'emp_nate', name: 'Nate Brooks', role: 'sales', title: 'Design consultant · both', pin: '5678', sells: true, share: 0.2 },
      { id: 'emp_sofia', name: 'Sofia Lindqvist', role: 'sales', title: 'Design consultant · Raleigh', pin: '7890', sells: true, share: 0.18, location: 'loc_raleigh' },
    ],
    crews: [
      { name: 'Hartwell Install Co.', lead: 'Sam Hartwell', trades: ['lvt', 'laminate', 'eng_wood', 'pre_wood'], phone: '(555) 015-2001' },
      { name: 'Linden Hardwood Crew', lead: 'Jesse Linden', trades: ['eng_wood', 'pre_wood', 'refinish', 'site_wood'], phone: '(555) 015-2002' },
      { name: 'Riverbend Carpet Crew', lead: 'Quinn Riverbend', trades: ['carpet', 'lvt'], phone: '(555) 015-2003' },
      { name: 'Stonegate Tile Works', lead: 'Avery Stonegate', trades: ['tile'], phone: '(555) 015-2004' },
      { name: 'Maplewood Flooring Team', lead: 'Kai Maplewood', trades: ['lvt', 'laminate', 'carpet'], phone: '(555) 015-2005' },
    ],
    towns: [['Raleigh', '27609'], ['Raleigh', '27612'], ['Raleigh', '27615'], ['Cary', '27511'], ['Cary', '27513'], ['Apex', '27502'], ['Wake Forest', '27587'], ['Holly Springs', '27540'], ['Morrisville', '27560']],
    avgScale: 1.15, mix: { carpet: 0.2, lvt: 0.3, laminate: 0.04, eng_wood: 0.2, pre_wood: 0.06, tile: 0.14, refinish: 0.06 },
    season: [0.8, 0.85, 1.1, 1.25, 1.2, 1.0, 0.9, 0.95, 1.1, 1.15, 1.05, 0.7], winRate: 0.42, depositPct: 50, payDays: [0, 18], lateShare: 0.1,
    leadSources: [['Google', 0.26], ['Showroom walk-in', 0.2], ['Realtor referral', 0.18], ['Designer referral', 0.12], ['Builder referral', 0.06], ['Repeat client', 0.12], ['Instagram', 0.06]],
    realtors: 45, sellersSolShare: 0.35, officeVisitsPerMonth: 7,
    agencies: ['Oak City Example Realty', 'Cary Crossing Sample Homes', 'Wake Placeholder Properties', 'Capital Demo Realty Group', 'Crabtree Example Partners', 'Apex Sample Home Team', 'Six Forks Demo Realty'],
    b2b: [{ name: 'Wake Custom Homes (fictional)', kind: 'builder', terms: 30, share: 0.06 }],
  },
  {
    key: 'blueheron', port: 4613, idDigit: 3, seed: 3303, costFactor: 0.97, size: '5M', annualRevenue: 5000000,
    name: 'Blue Heron Flooring Group', short: 'Blue Heron', tagline: 'FLOORING GROUP', color: '#1f4e8c', dark: '#122b4d', light: '#d3e2f5',
    kind: 'About $5M a year · two showrooms + builder/commercial desk, eight crews',
    phone: '(555) 012-4000', domain: 'blueheron.example', email: 'hello@blueheron.example',
    area: 'Cape Fear', city: 'Wilmington', state: 'NC', zip: '28401', county: 'New Hanover', street: '75 Harbor Works Way',
    locations: [{ id: 'loc_wilm', name: 'Wilmington showroom & warehouse', address: '75 Harbor Works Way, Wilmington, NC 28401' }, { id: 'loc_leland', name: 'Leland showroom', address: '20 Example Village Dr, Leland, NC 28451' }],
    staff: [
      { id: 'emp_jimmy', name: 'Marcus Reid', role: 'admin', title: 'Owner', pin: '1234', sells: true, share: 0.06 },
      { id: 'emp_hannah', name: 'Hannah Cole', role: 'admin', title: 'General manager', pin: '2345', office: true },
      { id: 'emp_ruth', name: 'Ruth Okafor', role: 'admin', title: 'Project coordinator', pin: '8901', office: true },
      { id: 'emp_ben', name: 'Ben Castellano', role: 'admin', title: 'Accounts & receivables', pin: '9012', office: true },
      { id: 'emp_devin', name: 'Devin Park', role: 'sales', title: 'Flooring consultant · Wilmington', pin: '3456', sells: true, share: 0.18, location: 'loc_wilm' },
      { id: 'emp_lena', name: 'Lena Fischer', role: 'sales', title: 'Builder & commercial accounts', pin: '4567', sells: true, share: 0.2, b2b: true },
      { id: 'emp_aiden', name: 'Aiden Marsh', role: 'sales', title: 'Flooring consultant · Leland', pin: '5679', sells: true, share: 0.15, location: 'loc_leland' },
      { id: 'emp_tess', name: 'Tess Navarro', role: 'sales', title: 'Flooring consultant · Wilmington', pin: '6780', sells: true, share: 0.15, location: 'loc_wilm' },
      { id: 'emp_omar', name: 'Omar Haddad', role: 'sales', title: 'Flooring consultant · Leland', pin: '7891', sells: true, share: 0.14, location: 'loc_leland' },
      { id: 'emp_june', name: 'June Pemberton', role: 'sales', title: 'Design consultant', pin: '8902', sells: true, share: 0.12 },
    ],
    crews: [
      { name: 'Atlantic Install Crew', lead: 'Drew Atlantic', trades: ['carpet', 'lvt', 'laminate'], phone: '(555) 016-3001' },
      { name: 'Cape Fear Install Group', lead: 'Riley Cape', trades: ['lvt', 'laminate', 'carpet', 'comm_carpet'], phone: '(555) 016-3002' },
      { name: 'Delta Tile Subcontractors', lead: 'Morgan Delta', trades: ['tile'], phone: '(555) 016-3003' },
      { name: 'Seabrook Hardwood Co.', lead: 'Parker Seabrook', trades: ['eng_wood', 'pre_wood', 'refinish', 'site_wood'], phone: '(555) 016-3004' },
      { name: 'Marsh Point Flooring', lead: 'Jamie Marsh', trades: ['lvt', 'laminate', 'eng_wood'], phone: '(555) 016-3005' },
      { name: 'Harbor Carpet Crew', lead: 'Sasha Harbor', trades: ['carpet', 'comm_carpet'], phone: '(555) 016-3006' },
      { name: 'Tideline Tile & Stone', lead: 'Cam Tideline', trades: ['tile'], phone: '(555) 016-3007' },
      { name: 'Coastline Commercial Crew', lead: 'Robin Coastline', trades: ['comm_carpet', 'lvt'], phone: '(555) 016-3008' },
    ],
    towns: [['Wilmington', '28401'], ['Wilmington', '28403'], ['Wilmington', '28405'], ['Wilmington', '28409'], ['Wilmington', '28411'], ['Leland', '28451'], ['Hampstead', '28443'], ['Southport', '28461'], ['Jacksonville', '28540']],
    avgScale: 1.15, mix: { carpet: 0.2, lvt: 0.34, laminate: 0.05, eng_wood: 0.14, pre_wood: 0.04, tile: 0.15, refinish: 0.04, comm_carpet: 0.04 },
    season: [0.85, 0.9, 1.05, 1.15, 1.15, 1.1, 1.05, 1.0, 1.0, 1.05, 0.95, 0.75], winRate: 0.42, depositPct: 50, payDays: [0, 20], lateShare: 0.1,
    leadSources: [['Google', 0.25], ['Showroom walk-in', 0.16], ['Realtor referral', 0.2], ['Repeat client', 0.12], ['Friend referral', 0.08], ['Builder referral', 0.1], ['Property manager', 0.05], ['Instagram', 0.04]],
    realtors: 72, sellersSolShare: 0.35, officeVisitsPerMonth: 12,
    agencies: ['Cape Fear Example Realty', 'Harbor Island Sample Homes', 'Leland Placeholder Realty', 'Wrightsville Demo Properties', 'Coastal Example Home Group', 'Port City Sample Realty', 'Masonboro Demo Partners', 'Hampstead Example Realty'],
    b2b: [
      { name: 'Coastal Ridge Builders (fictional)', kind: 'builder', terms: 30, share: 0.07 },
      { name: 'Harborview Property Management (fictional)', kind: 'property manager', terms: 30, share: 0.05 },
      { name: 'Seaside Medical Group (fictional)', kind: 'business customer', terms: 30, share: 0.03 },
      { name: 'Tidewater Office Partners (fictional)', kind: 'property manager', terms: 30, share: 0.03 },
    ],
  },
];

function byKey(k) { return BUSINESSES.find(function (b) { return b.key === k; }) || null; }
module.exports = { BUSINESSES, byKey };
