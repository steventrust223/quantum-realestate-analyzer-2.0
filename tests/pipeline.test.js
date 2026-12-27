// Run with: node --test tests/*.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./fake-sheets');

const MASTER = 'Master Database';
const OFFERS = 'Offer & Disposition';
const STAGING = 'Staging - PropStream';
const WEB = 'Web & Ad Leads';

const oak = {
  'Listing URL': 'http://x/oak', 'Address Raw': '12 Oak St', City: 'Austin', State: 'TX', ZIP: '78701',
  'Price Raw': '$180,000', 'Beds Raw': '3', 'Baths Raw': '2', 'Sqft Raw': '1,500', 'Year Built Raw': '1990',
  'Agent/Seller Name': 'Jane Q Doe', 'Phone/Email': '(512) 555-0100 / jane@example.com', 'ARV Raw': '$420,000'
};
const elm = { ...oak, 'Listing URL': 'http://x/elm', 'Address Raw': '99 Elm Ave', 'ARV Raw': '' };

function setup(...leads) {
  const app = createApp();
  app.gs.initializeAllSheets();
  leads.forEach(lead => app.add(STAGING, lead));
  app.deal = address => app.read(MASTER).find(d => d.Address === address);
  return app;
}
const noErrors = app => assert.deepEqual(app.read('Error Log').map(e => e['Error Message']), []);

test('ARV is imported and scored; a missing ARV is flagged rather than scored PASS', () => {
  const app = setup(oak, elm);
  app.gs.runFullPipeline();
  noErrors(app);

  assert.equal(app.deal('12 Oak St').ARV, 420000);
  assert.ok(['HOT', 'SOLID'].includes(app.deal('12 Oak St').Verdict));

  const missing = app.deal('99 Elm Ave');
  assert.equal(missing.Verdict, 'NEEDS ARV');
  assert.equal(missing['Next Action'], 'RESEARCH');
  assert.equal(missing['MAO Flip'], '');
  assert.equal(missing['MAO Creative'], '');
  assert.equal(app.read(OFFERS).find(o => o.Address === '99 Elm Ave')['Cash Offer'], 'Needs ARV');

  app.set(MASTER, 'Address', '99 Elm Ave', 'ARV', 420000);
  app.gs.runFullPipeline();
  assert.ok(['HOT', 'SOLID'].includes(app.deal('99 Elm Ave').Verdict));
});

test('a lead with an ARV but no asking price is flagged NEEDS PRICE', () => {
  const app = setup({ ...oak, 'Price Raw': '' });
  app.gs.runFullPipeline();
  assert.equal(app.deal('12 Oak St').Verdict, 'NEEDS PRICE');
});

test('every strategy setting changes what the engines calculate', () => {
  const changes = {
    flip_holding_cost_monthly: 0.03, flip_agent_fees: 0.01, flip_closing_costs: 0.08,
    flip_min_profit_margin: 0.9, flip_target_profit_margin: 0.4,
    str_default_occupancy: 0.4, str_management_fee: 0, str_cleaning_per_turn: 150,
    str_furnishing_cost: 20000, str_platform_fee: 0.1,
    mtr_avg_stay_length: 6, mtr_vacancy_between_stays: 3, mtr_utilities_bundle: 500, mtr_management_fee: 0.3,
    ltr_vacancy_rate: 0.3, ltr_maintenance_reserve: 0.2, ltr_capex_reserve: 0.2,
    ltr_property_management: 0.2, ltr_target_dscr: 1.6,
    creative_sub2_discount: 0.2, creative_wrap_spread_min: 0.02, creative_wrap_spread_max: 0.05,
    creative_seller_carry_rate: 0.09, creative_lease_option_fee: 0.06
  };
  const app = setup(oak);
  app.gs.runFullPipeline();
  const snapshot = () => {
    app.gs.runAllStrategyEngines();
    app.gs.generateOfferPack();
    return JSON.stringify([MASTER, OFFERS, 'Flip Engine', 'STR Engine', 'MTR Engine', 'LTR Engine',
      'Creative Finance Engine'].map(app.read));
  };
  const baseline = snapshot();
  for (const [key, value] of Object.entries(changes)) {
    const original = app.gs.getSetting(key);
    app.gs.setSetting(key, String(value));
    assert.notEqual(snapshot(), baseline, `${key} had no effect`);
    app.gs.setSetting(key, original);
    assert.equal(snapshot(), baseline, `${key} did not restore`);
  }
});

test('default settings match the built-in defaults, and rates accept percent forms', () => {
  const { gs } = setup();
  assert.equal(JSON.stringify(gs.getStrategyConfig_()), JSON.stringify(gs.CONFIG.STRATEGIES));
  for (const value of ['0.06', '6%', '6']) assert.equal(gs.parseSettingNumber_(value, 1, true), 0.06);
  assert.equal(gs.parseSettingNumber_('0', 0.2, true), 0);
  for (const value of ['', 'abc', '-1']) assert.equal(gs.parseSettingNumber_(value, 0.2, true), 0.2);
});

test('speed-to-lead thresholds come from Settings', () => {
  const { gs } = setup();
  assert.equal(gs.getSLATier(10).status, 'ACCEPTABLE');
  gs.setSetting('stl_tier1_minutes', '12');
  assert.equal(gs.getSLATier(10).status, 'OPTIMAL');
});

test('re-initializing keeps saved settings; reset restores defaults', () => {
  const { gs } = setup();
  gs.setSetting('crm_smsit_api_key', 'secret');
  gs.setSetting('crm_smsit_enabled', 'true');
  gs.initializeAllSheets();
  assert.equal(gs.getSetting('crm_smsit_api_key'), 'secret');
  assert.equal(gs.getSetting('crm_smsit_enabled'), 'true');
  gs.resetToDefaults();
  assert.equal(gs.getSetting('crm_smsit_api_key', ''), '');
});

test('offer tracking survives re-runs', () => {
  const app = setup(oak, elm);
  app.gs.runFullPipeline();
  const before = app.read(OFFERS).find(o => o.Address === '12 Oak St');
  app.set(OFFERS, 'Address', '12 Oak St', 'Status', 'Accepted');
  app.set(OFFERS, 'Address', '12 Oak St', 'Sent Date', '2026-01-05');
  app.set(OFFERS, 'Address', '99 Elm Ave', 'Notes', 'call back Friday');
  app.set(MASTER, 'Address', '12 Oak St', 'ARV', 300000);
  app.set(MASTER, 'Address', '99 Elm Ave', 'ARV', 400000);
  app.gs.runFullPipeline();

  const sent = app.read(OFFERS).find(o => o.Address === '12 Oak St');
  assert.deepEqual(sent, { ...before, Status: 'Accepted', 'Sent Date': '2026-01-05' });
  const draft = app.read(OFFERS).find(o => o.Address === '99 Elm Ave');
  assert.equal(draft.Notes, 'call back Friday');
  assert.notEqual(draft['Cash Offer'], 'Needs ARV');

  // The deal disappears from the Master Database: only the tracked offer is kept
  app.sheets[MASTER].deleteRow(2);
  app.gs.generateOfferPack();
  assert.equal(app.read(OFFERS).filter(o => o.Address === '12 Oak St').length, 1);
  assert.equal(app.read(OFFERS).length, 2);
});

test('buyer Dispo Status survives re-runs', () => {
  const app = setup(oak);
  app.gs.addBuyer({ name: 'Bea', zips: '78701', strategy: 'Any', budgetMin: 1, budgetMax: 900000 });
  app.gs.runFullPipeline();
  app.set('Buyer Matching Engine', 'Address', '12 Oak St', 'Dispo Status', 'Sent');
  app.gs.runFullPipeline();
  assert.equal(app.read('Buyer Matching Engine')[0]['Dispo Status'], 'Sent');
});

test('web leads run through the pipeline with contact details, and only once', () => {
  const app = setup();
  app.gs.addWebAdLead({ source: 'FB', name: 'Bob Ray', phone: '555-0101', email: 'b@example.com',
    address: '7 Lake Dr', city: 'Tampa', state: 'FL', zip: '33601', askingPrice: '200000', arv: '400000' });
  app.gs.runFullPipeline();
  app.gs.runFullPipeline();
  assert.equal(app.read(MASTER).length, 1);
  const deal = app.deal('7 Lake Dr');
  assert.deepEqual([deal['Seller Name'], deal['Seller Phone'], deal['Seller Email'], deal.ARV],
    ['Bob Ray', '555-0101', 'b@example.com', 400000]);
  assert.notEqual(deal.Verdict, '');
});

test('leads without an address are not merged just because they share a ZIP', () => {
  const app = setup();
  app.gs.addWebAdLead({ name: 'Ann', phone: '555-0102', zip: '33601' });
  app.gs.addWebAdLead({ name: 'Ben', phone: '555-0103', zip: '33601' });
  app.gs.runFullPipeline();
  assert.deepEqual(app.read(MASTER).map(d => d['Seller Name']), ['Ann', 'Ben']);
});

test('combined phone/email values are split', () => {
  const { gs } = setup();
  const parse = v => ({ ...gs.parseContact_(v) });
  assert.deepEqual(parse('(512) 555-0100 / jane@example.com'), { phone: '(512) 555-0100', email: 'jane@example.com' });
  assert.deepEqual(parse('bob99887766@example.com'), { phone: '', email: 'bob99887766@example.com' });
  assert.deepEqual(parse(5125550100), { phone: '5125550100', email: '' });
  assert.deepEqual(parse(''), { phone: '', email: '' });
});

function enableCRMs(app, ...names) {
  names.forEach(name => {
    app.gs.setSetting(`crm_${name}_enabled`, 'true');
    app.gs.setSetting(`crm_${name}_api_url`, `https://${name}.test`);
    app.gs.setSetting(`crm_${name}_api_key`, 'k');
  });
}

test('each enabled CRM gets the lead exactly once, with the seller contact', () => {
  const app = setup(oak, elm);
  enableCRMs(app, 'smsit', 'companyhub');
  app.gs.runFullPipeline();
  app.gs.runFullPipeline();
  assert.deepEqual(app.requests.map(r => r.url), ['https://smsit.test/contacts', 'https://companyhub.test/deals']);
  const { firstName, lastName, phone, email } = app.requests[0].body;
  assert.deepEqual([firstName, lastName, phone, email], ['Jane', 'Q Doe', '(512) 555-0100', 'jane@example.com']);
  assert.equal(app.requests[1].body.properties.sellerEmail, 'jane@example.com');
  assert.equal(app.deal('12 Oak St')['CRM Synced'], 'Yes');
  noErrors(app);
});

test('a CRM enabled later still gets earlier leads', () => {
  const app = setup(oak);
  enableCRMs(app, 'smsit');
  app.gs.runFullPipeline();
  enableCRMs(app, 'companyhub');
  app.gs.runFullPipeline();
  assert.equal(app.requests.length, 2);
});

test('SMS-iT waits for contact details instead of sending a blank contact', () => {
  const app = setup({ ...oak, 'Phone/Email': '' });
  enableCRMs(app, 'smsit');
  app.gs.runFullPipeline();
  assert.equal(app.requests.length, 0);
  app.set(MASTER, 'Address', '12 Oak St', 'Seller Phone', '512-555-0100');
  app.gs.syncToSMSiT();
  assert.equal(app.requests.length, 1);
});

test('MAO columns are filled, and MAO Final follows the best strategy', () => {
  const app = setup(oak);
  app.gs.runFullPipeline();
  const deal = app.deal('12 Oak St');
  ['Flip', 'STR', 'MTR', 'LTR', 'Creative', 'Final'].forEach(name =>
    assert.equal(typeof deal[`MAO ${name}`], 'number', `MAO ${name}`));
  assert.equal(deal['MAO Final'], deal[`MAO ${deal['Best Strategy']}`]);
  assert.equal(deal['MAO Creative'], 171000);

  // Price plus rehab never exceeds the resale value
  const rehabMid = (deal['Est Rehab Low'] + deal['Est Rehab High']) / 2;
  ['Flip', 'STR', 'MTR', 'LTR', 'Creative'].forEach(name =>
    assert.ok(deal[`MAO ${name}`] + rehabMid <= deal.ARV, `MAO ${name} exceeds ARV`));

  // Flip MAO is the same figure behind the cash offer
  const cash = app.gs.generateDealOfferPack(deal).cashOffer;
  assert.equal(deal['MAO Flip'], Math.round(cash.mao));

  // At the LTR MAO (plus rehab), NOI covers the loan at the target DSCR
  const ltr = app.read('LTR Engine')[0];
  assert.ok(deal['MAO LTR'] > 0);
  const debt = app.gs.calculateMortgagePayment((deal['MAO LTR'] + rehabMid) * 0.75, 0.07, 30);
  assert.ok(Math.abs(ltr['NOI Monthly'] / debt - 1.25) < 0.01);
});

test('a workbook from the previous version is upgraded in place', () => {
  const app = setup(oak, elm);
  app.gs.runFullPipeline();
  // Strip the new columns, as an existing workbook would look
  [[MASTER, 'Seller Name'], [STAGING, 'ARV Raw'], [WEB, 'ARV']].forEach(([name, first]) => {
    const at = app.sheets[name].rows[0].indexOf(first);
    app.sheets[name].rows.forEach(row => row.splice(at));
  });
  // Both leads were marked synced; the log only shows Oak going to SMS-iT
  ['12 Oak St', '99 Elm Ave'].forEach(a => app.set(MASTER, 'Address', a, 'CRM Synced', 'Yes'));
  app.gs.logSync('SMS-iT', 'CREATE', app.deal('12 Oak St')['Deal ID'], 'SUCCESS', 'R9');
  app.set(MASTER, 'Address', '99 Elm Ave', 'ARV', 420000);
  // Clearing "Processed" re-imports a lead and back-fills its contact
  app.set(STAGING, 'Address Raw', '12 Oak St', 'Processed', '');

  enableCRMs(app, 'smsit', 'companyhub');
  app.gs.runFullPipeline();
  noErrors(app);
  assert.equal(app.read(MASTER).length, 2);
  assert.equal(app.deal('12 Oak St')['Seller Name'], 'Jane Q Doe');
  assert.equal(app.deal('12 Oak St').ARV, 420000);
  assert.deepEqual(app.requests.map(r => [r.url, r.body.name]), [['https://companyhub.test/deals', '12 Oak St']]);
});
