'use strict';
/**
 * Starting outreach strategies. These are only the FIRST version of each — admins change every part of
 * them in the Strategy Builder, and every save becomes a new version (older ones can be restored).
 *
 * Step:    { id, name, day, method, objective, instructions, script, emailSubject, record, nextAction, enabled, outcomes[] }
 *   day     = "Day N" of the strategy (Day 1 = the day it starts). Later steps are due (this day − previous day) after
 *             the previous step is completed, so a step done late doesn't make the next one instantly overdue.
 *   method  = call | text | email | meeting | task | custom
 * Outcome: { key, label, then, stepId?, playbookId?, days?, status?, addTask? }
 *   then    = next (the next step) | step (go to stepId) | repeat (this step again) | playbook (move to another strategy)
 *             | pause | end
 *   days    = when the next task is due, overriding the step's timing (0 = today)
 *   status  = status ROLE to set (new, attempted, established, followup, meeting, developing, partner, inactive, dnc)
 *   addTask = an extra one-off task to create as well, e.g. { name, method, days }
 * Tokens in scripts: [First Name] [Realtor Name] [Consultant Name] [Property Address] [Brokerage] [Program Link] [Client Name]
 */

// The outcomes a consultant can pick. Labels are what they see; keys never change.
const OUTCOMES = [
  ['answered', 'Answered — we talked'], ['no_answer', 'No answer'], ['voicemail', 'Left voicemail'],
  ['text_sent', 'Text sent'], ['email_sent', 'Email sent'], ['info_sent', "Sent Seller's Solutions info"],
  ['responded', 'Realtor responded'], ['interested', 'Interested'], ['info_requested', "Asked for Seller's Solutions info"],
  ['meeting_scheduled', 'Meeting scheduled'], ['meeting_done', 'Meeting completed'], ['no_show', 'Meeting didn’t happen'],
  ['referral_received', 'Referral received'], ['not_interested', 'Not interested'], ['dnc', 'Asked not to be contacted'], ['done', 'Done'],
];
const OUTCOME_LABEL = {}; OUTCOMES.forEach(function (o) { OUTCOME_LABEL[o[0]] = o[1]; });

function o(key, then, extra) { return Object.assign({ key: key, label: OUTCOME_LABEL[key] || key, then: then }, extra || {}); }
// Outcomes that mean the same thing on every prospecting step.
function common() {
  return [
    o('info_requested', 'next', { status: 'established', addTask: { name: "Send Seller's Solutions info", method: 'text', days: 0 } }),
    o('meeting_scheduled', 'playbook', { playbookId: 'pb_meeting', status: 'meeting' }),
    o('referral_received', 'playbook', { playbookId: 'pb_partner', status: 'partner' }),
    o('not_interested', 'end', { status: 'inactive' }),
    o('dnc', 'end', { status: 'dnc' }),
  ];
}
function step(id, day, method, name, f) {
  return Object.assign({ id: id, day: day, method: method, name: name, objective: '', instructions: '', script: '', emailSubject: '', record: '', nextAction: '', enabled: true, outcomes: [] }, f);
}

const PROGRAM = "Seller's Solutions Program";
// The first written message to a realtor always carries the program flyer, so they can share it with their clients and team.
const FIRST_LINK = "\n\nHere's our " + PROGRAM + " to share with your clients and your team:\n[View Our Seller’s Solutions Program]([Program Link])";
const PROGRAM_PITCH = "sellers put just $100 down, most projects are done within two weeks, and the rest is paid at closing";

const YARD = {
  id: 'pb_yard', name: 'Yard Sign Realtor Outreach', kind: 'prospecting', active: true,
  description: 'For realtors we find from a yard sign or new listing: introduce Oak & Stone and the ' + PROGRAM + ', then build the relationship over 90 days.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('y1', 1, 'call', 'Initial Phone Call', {
      objective: 'Introduce Oak & Stone Flooring Co. and make a personal connection.',
      instructions: 'Call before texting. Be friendly and brief — this is an introduction, not a pitch. If they answer, ask about their listings and whether they know the ' + PROGRAM + '. Write down anything personal they share (family, how long they have been selling, their brokerage).',
      script: "Hey [First Name], this is [Consultant Name] with Oak & Stone Flooring Co. in Durham. I noticed your listing at [Property Address] and wanted to introduce myself.\n\nWe work with local realtors helping sellers get their homes ready for the market.\n\nHave you heard about our " + PROGRAM + "?",
      record: 'Did they answer? What did you talk about? Anything personal worth remembering? Are they interested?',
      nextAction: 'No answer or voicemail → send the intro text today. Talked → follow-up call on Day 4.',
      outcomes: [
        o('no_answer', 'step', { stepId: 'y2', days: 0, status: 'attempted' }),
        o('voicemail', 'step', { stepId: 'y2', days: 0, status: 'attempted' }),
        o('answered', 'step', { stepId: 'y3', status: 'established' }),
        o('interested', 'step', { stepId: 'y4', days: 2, status: 'developing', addTask: { name: "Send Seller's Solutions info", method: 'text', days: 0 } }),
      ].concat(common()),
    }),
    step('y2', 1, 'text', 'Personalized Text Message', {
      objective: 'Introduce Oak & Stone and give them something useful.',
      instructions: 'Personalize it — mention their listing. Send it from your phone, then come back and tap Mark Sent.',
      script: "Hi [First Name]! This is [Consultant Name] with Oak & Stone Flooring Co. in Durham. I noticed your sign at [Property Address]. Congratulations on the listing!\n\nWe work with local realtors to help get homes market-ready, including flooring solutions that allow eligible sellers to pay at closing.\n\nI'd love to introduce myself and learn more about your business. Are you familiar with our " + PROGRAM + "?" + FIRST_LINK,
      record: 'Confirm the text was sent. Note any reply.',
      nextAction: 'Follow-up call on Day 4.',
      outcomes: [
        o('text_sent', 'next', { status: 'attempted' }),
        o('responded', 'next', { days: 1, status: 'established' }),
        o('interested', 'step', { stepId: 'y4', days: 2, status: 'developing', addTask: { name: "Send Seller's Solutions info", method: 'text', days: 0 } }),
      ].concat(common()),
    }),
    step('y3', 4, 'call', 'Follow-Up Phone Call', {
      objective: "Follow up and talk about how Oak & Stone can help their buyers and sellers.",
      instructions: 'Reference your earlier call or text. Ask questions about their business before talking about ours. Listen for upcoming listings or buyers who want new floors.',
      script: "Hi [First Name], it's [Consultant Name] with Oak & Stone Flooring — I reached out a few days ago about your listing at [Property Address]. I'll keep it quick.\n\nHow's the market treating you right now? Do you have any listings coming up where the floors might hold the house back in photos or showings?\n\nThat's exactly where our " + PROGRAM + " helps — " + PROGRAM_PITCH + ". Would it be helpful if I sent you our one-page flyer so you have it handy?",
      record: 'Outcome of the call, what they said about their listings, and whether they want the program info.',
      nextAction: 'Value follow-up on Day 10.',
      outcomes: [
        o('no_answer', 'next'), o('voicemail', 'next'),
        o('answered', 'next', { status: 'established' }),
        o('interested', 'next', { status: 'developing', addTask: { name: "Send Seller's Solutions info", method: 'text', days: 0 } }),
      ].concat(common()),
    }),
    step('y4', 10, 'text', 'Value-Based Follow-Up', {
      objective: 'Give them useful information about the ' + PROGRAM + '.',
      instructions: 'Send the flyer link by text or email (whichever they prefer), or call if you have been talking. Nothing is sent for you — send it yourself, then mark what you did.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring here. Here's our " + PROGRAM + " flyer so you have it for your next listing:\n[View Our Seller’s Solutions Program]([Program Link])\n\nThe short version: " + PROGRAM_PITCH + ". Flooring is one of the highest-ROI pre-sale improvements, and it makes listings photograph better.\n\nHappy to walk any of your sellers through it — next-day consultations.",
      emailSubject: PROGRAM + ' — $100 down, balance at closing',
      record: 'How you sent it (text, email or call) and any reply.',
      nextAction: 'Relationship follow-up on Day 30.',
      outcomes: [
        o('text_sent', 'next'), o('email_sent', 'next'), o('info_sent', 'next'),
        o('answered', 'next', { status: 'established' }), o('responded', 'next', { status: 'established' }),
        o('interested', 'next', { status: 'developing' }),
      ].concat(common()),
    }),
    step('y5', 30, 'call', 'Relationship Follow-Up', {
      objective: 'Keep building familiarity and find out if they have any upcoming flooring needs.',
      instructions: 'No hard sell. Ask about their business, congratulate wins, and ask if any listings or buyers need floors. Offer to come by their office.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring. Just checking in — how have things been? Anything coming up where your sellers or buyers could use help with floors?\n\nI'd also love to stop by your office sometime and drop off flyers for your team.",
      record: 'What is going on in their business and any upcoming needs.',
      nextAction: 'Check-in on Day 60.',
      outcomes: [
        o('no_answer', 'next'), o('voicemail', 'next'), o('text_sent', 'next'),
        o('answered', 'next', { status: 'developing' }), o('interested', 'next', { status: 'developing' }),
      ].concat(common()),
    }),
    step('y6', 60, 'text', 'Relationship Check-In', {
      objective: 'Stay in touch without too much contact.',
      instructions: 'Keep it short and personal. No ask.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. No ask today — just wanted to say we're here whenever a seller or buyer needs floors. Hope business is great!",
      record: 'Confirm it was sent and note any reply.',
      nextAction: 'Long-term relationship touch on Day 90.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next', { status: 'developing' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('y7', 90, 'call', 'Long-Term Relationship Development', {
      objective: 'Keep developing the relationship.',
      instructions: 'Call, or visit their office or an open house. Ask how you can be more helpful to them. After this step they move to Long-Term Relationship Maintenance.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. It's been a few months since we first connected — I wanted to ask what would make us more useful to you. Are there listings coming up where I could help a seller get the home ready?",
      record: 'What they need from us and any upcoming listings.',
      nextAction: 'Moves to Long-Term Relationship Maintenance.',
      outcomes: [
        o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next', { status: 'developing' }), o('interested', 'next', { status: 'developing' }),
      ].concat(common()),
    }),
  ],
};

const MEETING = {
  id: 'pb_meeting', name: 'Meeting Follow-Up', kind: 'meeting', active: true,
  description: 'When a realtor agrees to meet: confirm, meet, thank them and keep it going. Generic prospecting steps stop while they are here.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('m1', 1, 'meeting', 'Meeting', {
      objective: 'Meet in person, learn about their business, and walk them through the ' + PROGRAM + '.',
      instructions: 'Bring the flyer and a few samples. Ask about their listings, their sellers’ usual objections, and how they like to work with vendors.',
      script: "Talking points: how long they've been selling and where; their next 2–3 listings; what holds sellers back from updating floors (cash up front?); the " + PROGRAM + " — " + PROGRAM_PITCH + "; next-day consultations.",
      record: 'Did the meeting happen? What did you learn? Any listings to look at?',
      nextAction: 'Thank-you text the next day.',
      outcomes: [
        o('meeting_done', 'next', { status: 'developing' }),
        o('no_show', 'repeat', { days: 2 }),
        o('referral_received', 'playbook', { playbookId: 'pb_partner', status: 'partner' }),
        o('not_interested', 'end', { status: 'inactive' }), o('dnc', 'end', { status: 'dnc' }),
      ],
    }),
    step('m2', 2, 'text', 'Thank-You Text', {
      objective: 'Thank them and make the next step easy.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. Thanks again for meeting with me! Save this number — any time a seller or buyer needs floors, text me the address and I'll take it from there. Here's the flyer for your team: [Program Link]",
      record: 'Confirm it was sent.',
      nextAction: 'Follow-up call in a week.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next')].concat(common().slice(1)),
    }),
    step('m3', 9, 'call', 'One-Week Follow-Up Call', {
      objective: 'Turn the meeting into a first referral.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring. Following up from our meeting — do you have a listing or buyer I could help with this month?",
      record: 'Any listings or referrals mentioned.',
      nextAction: 'Value text in two weeks.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next'), o('interested', 'next')].concat(common().slice(1)),
    }),
    step('m4', 23, 'text', 'Value Touch', {
      objective: 'Stay top of mind with something useful.',
      script: "Hi [First Name], [Consultant Name] here. Quick tip for your listings: fresh flooring is one of the highest-ROI pre-sale improvements, and with our " + PROGRAM + " your sellers only put $100 down. Let me know if one of your sellers could use it!",
      record: 'Confirm it was sent.',
      nextAction: 'Moves to Long-Term Relationship Maintenance.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next')].concat(common().slice(1)),
    }),
  ],
};

const PARTNER = {
  id: 'pb_partner', name: 'Active Referral Partner', kind: 'partner', active: true,
  description: 'Post-referral follow-up: thank them, keep them updated on their client, and keep the referrals coming.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('p1', 1, 'text', 'Thank You for the Referral', {
      objective: 'Thank them right away — it earns the next referral.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. Thank you for sending [Client Name] our way! We'll take great care of them and keep you posted.",
      record: 'Confirm it was sent.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next'), o('dnc', 'end', { status: 'dnc' })],
    }),
    step('p2', 4, 'call', 'Client Update Call', {
      objective: 'Close the loop on their client so they look good.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring — quick update on [Client Name]'s project, and thanks again for the referral. Anyone else I can help?",
      record: 'What you told them and any new referrals.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next'), o('referral_received', 'next'), o('dnc', 'end', { status: 'dnc' })],
    }),
    step('p3', 30, 'text', 'Partner Check-In', {
      objective: 'Stay top of mind.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. Just checking in — anything coming up where your sellers or buyers need floors? We're always here for you.",
      record: 'Confirm it was sent.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next'), o('referral_received', 'next'), o('dnc', 'end', { status: 'dnc' })],
    }),
    step('p4', 60, 'meeting', 'Coffee or Lunch', {
      objective: 'Invest in the relationship in person.',
      instructions: 'Offer coffee, lunch, or a Lunch & Learn for their office.',
      script: "Hi [First Name], [Consultant Name] here — I'd love to take you to coffee or lunch as a thank-you for the referrals. Any day next week work?",
      record: 'Did you meet? What did you learn?',
      outcomes: [o('meeting_done', 'next'), o('no_show', 'repeat', { days: 7 }), o('answered', 'next'), o('referral_received', 'next'), o('dnc', 'end', { status: 'dnc' })],
    }),
  ],
};

const MAINTAIN = {
  id: 'pb_maintain', name: 'Long-Term Relationship Maintenance', kind: 'maintenance', active: true,
  description: 'A light, repeating touch every few weeks for realtors who have finished another strategy.',
  afterLast: { loop: true },
  steps: [
    step('l1', 1, 'text', 'Value Text', {
      objective: 'Stay top of mind with something useful.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. If any of your sellers need floors before listing, our " + PROGRAM + " lets them put $100 down and pay the rest at closing. Here's the flyer: [Program Link]",
      record: 'Confirm it was sent.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next')].concat(common().slice(1)),
    }),
    step('l2', 46, 'call', 'Check-In Call', {
      objective: 'Have a real conversation and ask about upcoming listings.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring — how's business? Anything coming up I can help with?",
      record: 'What they said.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next'), o('interested', 'next')].concat(common().slice(1)),
    }),
    step('l3', 91, 'text', 'No-Ask Touch', {
      objective: 'Give without asking.',
      script: "Hi [First Name], [Consultant Name] here. No ask — just wanted to say thanks for the work you do. We're here whenever you need us!",
      record: 'Confirm it was sent.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next')].concat(common().slice(1)),
    }),
  ],
};

const LISTING = {
  id: 'pb_listing', name: 'New Listing Outreach', kind: 'prospecting', active: true,
  description: 'For a realtor we already know who just listed a home: offer help getting that listing ready.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('n1', 1, 'text', 'Congrats on the New Listing', {
      objective: 'Offer help with this specific listing.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. Congrats on the new listing at [Property Address]! If the floors need attention before photos, we can do a next-day consultation, and with our " + PROGRAM + " the seller only puts $100 down." + FIRST_LINK,
      record: 'Confirm it was sent and note any reply.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next'), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('n2', 3, 'call', 'Listing Follow-Up Call', {
      objective: 'See if the seller wants a consultation.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring — following up on [Property Address]. Would the seller be open to a quick consultation? I can be there tomorrow.",
      record: 'Outcome and any consultation booked.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next'), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
  ],
};

const BROKERAGE = {
  id: 'pb_brokerage', name: 'Brokerage Relationship Development', kind: 'prospecting', active: true,
  description: 'Get in front of a whole brokerage office: managing broker, Lunch & Learn, then individual agents.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('b1', 1, 'call', 'Call the Managing Broker', {
      objective: 'Offer a free Lunch & Learn for their office.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring Co. in Durham. We do a free Lunch & Learn for agent offices — we bring lunch and spend 20 minutes on how flooring affects sale price and our " + PROGRAM + ". Would [Brokerage] be open to that?",
      record: 'Their answer and the best person to schedule with.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next'), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('b2', 3, 'email', 'Lunch & Learn Email', {
      objective: 'Put the offer in writing.',
      emailSubject: 'Free Lunch & Learn for [Brokerage]',
      script: "Hi [First Name],\n\nThanks for your time. As mentioned, we'd love to bring lunch to your office and share a quick 20-minute talk on preparing listings with new flooring — including our " + PROGRAM + " ($100 down, balance at closing).\n\nHere's our flyer: [View Our Seller’s Solutions Program]([Program Link])\n\nWhat day works best for your team?\n\n[Consultant Name]\nOak & Stone Flooring Co. · (555) 010-2000",
      record: 'Confirm it was sent.',
      outcomes: [o('email_sent', 'next'), o('responded', 'next')].concat(common()),
    }),
    step('b3', 10, 'call', 'Schedule Follow-Up', {
      objective: 'Get the Lunch & Learn on the calendar.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring — following up on the Lunch & Learn for [Brokerage]. Is there a day that works?",
      record: 'Date booked, or what is in the way.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next')].concat(common()),
    }),
  ],
};

const REENGAGE = {
  id: 'pb_reengage', name: 'Existing Realtor Re-engagement', kind: 'prospecting', active: true,
  description: 'For realtors who went quiet or were marked inactive: a fresh, low-pressure restart.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('r1', 1, 'text', 'Fresh Start Text', {
      objective: 'Restart the conversation without pressure.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring Co.. It's been a while! We've been helping a lot of sellers with our " + PROGRAM + " — $100 down and the rest at closing. Would it be a bad idea to catch up for 10 minutes?" + FIRST_LINK,
      record: 'Confirm it was sent and note any reply.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('r2', 5, 'call', 'Catch-Up Call', {
      objective: 'Have a real conversation again.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring. Just wanted to reconnect — how's business? Anything coming up we could help with?",
      record: 'What they said.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('r3', 20, 'text', 'Have You Given Up?', {
      objective: 'A short question that gets replies.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring here. Have you given up on having a go-to flooring company for your clients?",
      record: 'Confirm it was sent and note any reply.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next', { status: 'established' })].concat(common()),
    }),
  ],
};

// Realtors we met in person at their open house. Step 1 is Dana's open-house follow-up email (his wording, Oct 2026).
const OPEN_HOUSE_EMAIL = "Hi [First Name],\n\nIt was a pleasure meeting you at your open house. I hope you had a lot of good visitors! I enjoyed connecting with you and wanted to follow up with some information about our Seller’s Solutions Program that could be a great resource for you and your clients.\n\nHere’s how it works:\n\n• Your sellers put just $100 down.\n• We can typically have their new flooring installed within two weeks.\n• The remaining balance isn’t due until closing.\n\nFlooring can make a tremendous difference in how a home shows, photographs, and ultimately sells. Our goal is to help your sellers maximize their home’s potential without the burden of paying for improvements upfront.\n\n[View Our Seller’s Solutions Program]([Program Link])\n\nWe offer next-day consultations and would be happy to help you evaluate any upcoming listings, whether your clients need new flooring or simply some professional advice.\n\nI look forward to staying connected and hopefully working together soon!\n\nBest regards,";
const OPEN_HOUSE = {
  id: 'pb_openhouse', name: 'Open House Follow-Up', kind: 'prospecting', active: true,
  description: 'For realtors we met at their open house: the follow-up email with the ' + PROGRAM + ', a check-in text, then a call.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('oh1', 1, 'email', 'Open House Follow-Up Email', {
      objective: 'Thank them for the open house and send the ' + PROGRAM + '.',
      instructions: 'Send within a day of the open house. Use this email as written; change the greeting line if you talked about something specific.',
      emailSubject: 'Great meeting you at your open house',
      script: OPEN_HOUSE_EMAIL,
      record: 'Confirm it was sent. Note anything they shared at the open house (upcoming listings, how long they have been selling).',
      nextAction: 'Check-in text in 3 days.',
      outcomes: [o('email_sent', 'next', { status: 'attempted' }), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('oh2', 4, 'text', 'Check-In Text', {
      objective: 'Make sure the email landed and open a conversation.',
      script: "Hi [First Name], it's [Consultant Name] with Oak & Stone Flooring. We met at your open house. Just wanted to make sure my email with the " + PROGRAM + " came through. Anything coming up I could help with?",
      record: 'Confirm it was sent and note any reply.',
      nextAction: 'Follow-up call in a week.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('oh3', 11, 'call', 'Follow-Up Call', {
      objective: 'Turn the open house connection into a first listing or referral.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring. We met at your open house. Do you have any listings coming up where the floors could use some help? I can do a next-day consultation.",
      record: 'What they said; any listings to look at.',
      nextAction: 'Moves to Long-Term Relationship Maintenance.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
  ],
};

// Realtors we met by stopping in at their office (the "Stopped in office" log). Day 1 is the day of the stop-in.
const OFFICE_EMAIL = "Hi [First Name],\n\nThank you for taking a few minutes to talk with me when I stopped by your office. I enjoyed meeting you and wanted to follow up with some information about our Seller’s Solutions Program that could be a great resource for you and your clients.\n\nHere’s how it works:\n\n• Your sellers put just $100 down.\n• We can typically have their new flooring installed within two weeks.\n• The remaining balance isn’t due until closing.\n\nFlooring can make a tremendous difference in how a home shows, photographs, and ultimately sells. Our goal is to help your sellers maximize their home’s potential without the burden of paying for improvements upfront.\n\n[View Our Seller’s Solutions Program]([Program Link])\n\nWe offer next-day consultations and would be happy to help you evaluate any upcoming listings.\n\nBest regards,";
const OFFICE_VISIT = {
  id: 'pb_office', name: 'Office Drop-In Follow-Up', kind: 'prospecting', active: true,
  description: 'For realtors we met by stopping in at their office: a thank-you text the same day, the ' + PROGRAM + ' email, a follow-up call, then a note to stop back in.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('of1', 1, 'text', 'Thank-You Text', {
      objective: 'Be remembered the same day we stopped in.',
      script: "Hi [First Name], it's [Consultant Name] with Oak & Stone Flooring. Great meeting you at your office. Thanks for taking a minute to talk. Anything coming up I can help with?" + FIRST_LINK,
      record: 'Confirm it was sent and note any reply.',
      nextAction: 'Seller’s Solutions email in 3 days.',
      outcomes: [o('text_sent', 'next', { status: 'attempted' }), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('of2', 4, 'email', 'Seller’s Solutions Email', {
      objective: 'Send the ' + PROGRAM + ' to someone we met face to face.',
      emailSubject: 'Great meeting you at your office',
      script: OFFICE_EMAIL,
      record: 'Confirm it was sent. Note anything they said when we stopped in.',
      nextAction: 'Follow-up call in about a week.',
      outcomes: [o('email_sent', 'next'), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('of3', 10, 'call', 'Follow-Up Call', {
      objective: 'Turn the office visit into a first listing or referral.',
      script: "Hey [First Name], [Consultant Name] with Oak & Stone Flooring. I stopped by your office a little while back. Do you have any listings coming up where the floors could use some help? I can do a next-day consultation.",
      record: 'What they said; any listings to look at.',
      nextAction: 'Stop back in about three weeks later.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('of4', 30, 'task', 'Stop Back In', {
      objective: 'Keep the office relationship warm with a second face-to-face visit.',
      instructions: 'Drop by the office again (log it with Stopped in office). Bring a few flyers or a treat for the front desk.',
      record: 'Who you saw and what they said.',
      nextAction: 'Moves to Long-Term Relationship Maintenance.',
      outcomes: [o('done', 'next'), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
  ],
};

// Agents who came to one of our Lunch & Learns. Day 1 is the day of the Lunch & Learn: the thank-you email goes the same day,
// the call waits a few days so it doesn't land on top of the email.
const LUNCH_EMAIL = "Hi [First Name],\n\nThank you for joining us at our Lunch & Learn. It was great to meet you. Here is a quick recap of what we covered:\n• How flooring affects sale price\n• What buyers care about\n• How to handle floor repairs in negotiations\n\nWays we can help your clients:\n• A free pre-listing floor check\n• Our Seller’s Solutions Program: sellers put just $100 down, most projects are done within two weeks, and the balance isn’t due until closing. Details: [View Our Seller’s Solutions Program]([Program Link])\n• Quotes back within 24 hours\n\nIf you have a listing or a buyer who needs floors, send me the address and I’ll take it from there. I’d also love to hear which topics would be most helpful for a future session.\n\nThank you,\n[Consultant Name]";
const LUNCH_LEARN = {
  id: 'pb_lunch', name: 'Lunch & Learn Follow-Up', kind: 'prospecting', active: true,
  description: 'For agents who attended our Lunch & Learn: a thank-you email the same day, a follow-up call a few days later, then a check-in text.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('lu1', 1, 'email', 'Lunch & Learn Thank-You Email', {
      objective: 'Thank them while the Lunch & Learn is fresh and remind them how we can help.',
      instructions: 'Send it the same day. Open the realtor and use the Email button, then tap Mark Sent.',
      emailSubject: 'Thank you for joining our Lunch & Learn',
      script: LUNCH_EMAIL,
      record: 'Confirm it was sent. Note anything they said at the Lunch & Learn.',
      nextAction: 'Follow-up call in about 3 days.',
      outcomes: [o('email_sent', 'next'), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('lu2', 4, 'call', 'Follow-Up Call', {
      objective: 'Turn the Lunch & Learn into a first listing or referral.',
      instructions: 'Reference the Lunch & Learn and the email. Ask about their upcoming listings and buyers.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. Thanks again for coming to our Lunch & Learn. I wanted to see if you have any listings coming up where the floors could use some help, or a buyer who wants new floors before moving in. I can do a next-day consultation.",
      record: 'What they said; any listings or buyers to follow up on.',
      nextAction: 'Check-in text on Day 10.',
      outcomes: [o('no_answer', 'next'), o('voicemail', 'next'), o('answered', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('lu3', 10, 'text', 'Check-In Text', {
      objective: 'Stay in touch without a hard ask.',
      instructions: 'Keep it short and friendly. Send it from your phone, then tap Mark Sent.',
      script: "Hi [First Name], [Consultant Name] with Oak & Stone Flooring. Hope you’re having a great week! If you have a listing or a buyer who needs floors, text me the address and I’ll get you a quote within 24 hours.",
      record: 'Confirm it was sent and note any reply.',
      nextAction: 'Moves to Long-Term Relationship Maintenance.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
  ],
};

// Realtors we met socially or out and about (a party, a networking event, around town): no sales pitch up front, just build the friendship.
// Day 1 is the day we met. The Seller's Solutions mention comes late and soft.
const SOCIAL_EMAIL = "Hi [First Name],\n\nIt was great getting to know you. I really enjoyed our conversation.\n\nWhenever you have a listing where the floors could use some help, or a buyer who wants new floors before moving in, I'm happy to help. One thing realtors have liked is our " + PROGRAM + ": " + PROGRAM_PITCH + ". It makes it easy for your sellers to get their home ready.\n\nNo pressure at all. I'd just like to be someone you can call.\n\n[Consultant Name]\nOak & Stone Flooring Co.";
const SOCIAL = {
  id: 'pb_social', name: 'Personal Connection — Relationship Building', kind: 'prospecting', active: true,
  description: 'For realtors we met socially (a party, an event, out and about) where we just want to build a relationship: a friendly text, connect on social media, a coffee invite, then a soft email.',
  afterLast: { playbookId: 'pb_maintain' },
  steps: [
    step('so1', 1, 'text', 'Nice to Meet You Text', {
      objective: 'Be remembered as a friendly face, with no sales pitch.',
      instructions: 'Send it the same day or the next morning. Mention where you met and something you talked about.',
      script: "Hi [First Name], it's [Consultant Name]. Really enjoyed meeting you! Let's stay in touch." + FIRST_LINK,
      record: 'Confirm it was sent. Note where you met and anything personal you learned (family, hobbies, how long they have been selling).',
      nextAction: 'Connect on social media in 2 days.',
      outcomes: [o('text_sent', 'next', { status: 'attempted' }), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('so2', 3, 'task', 'Connect on Social Media', {
      objective: 'Stay visible in their world.',
      instructions: 'Follow or connect with them on Instagram, Facebook or LinkedIn, wherever they are active. Like or comment on a recent post or listing.',
      record: 'Which platform you connected on.',
      nextAction: 'Coffee or lunch invite in about 10 days.',
      outcomes: [o('done', 'next'), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('so3', 14, 'text', 'Coffee or Lunch Invite', {
      objective: 'Turn the introduction into a real relationship.',
      instructions: 'Keep it casual. Offer to buy coffee or lunch. No agenda other than getting to know each other.',
      script: "Hi [First Name], [Consultant Name] here. Would you like to grab coffee or lunch sometime in the next couple of weeks? My treat. I'd love to hear more about your business.",
      record: 'Whether they said yes, and the date if you set one.',
      nextAction: 'Soft email in about two weeks.',
      outcomes: [o('text_sent', 'next'), o('responded', 'next', { status: 'established' }), o('meeting_scheduled', 'playbook', { playbookId: 'pb_meeting', status: 'meeting' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
    step('so4', 28, 'email', 'Soft Follow-Up Email', {
      objective: 'Let them know how we can help, with no pressure.',
      emailSubject: 'Great getting to know you',
      script: SOCIAL_EMAIL,
      record: 'Confirm it was sent and note any reply.',
      nextAction: 'Moves to Long-Term Relationship Maintenance.',
      outcomes: [o('email_sent', 'next'), o('responded', 'next', { status: 'established' }), o('interested', 'next', { status: 'developing' })].concat(common()),
    }),
  ],
};

const PLAYBOOKS = [YARD, MEETING, PARTNER, MAINTAIN, LISTING, BROKERAGE, REENGAGE, OPEN_HOUSE, OFFICE_VISIT, LUNCH_LEARN, SOCIAL];

module.exports = { FIRST_LINK: FIRST_LINK, PLAYBOOKS: PLAYBOOKS, OUTCOMES: OUTCOMES, OUTCOME_LABEL: OUTCOME_LABEL };
