/**
 * Try a real Leopards login against our own Leopards code. Run: npm run leopards:check
 *
 * Easiest: npm run leopards:check -- --saved
 *   uses the Leopards account already connected in your app (read from the database in .env; nothing is printed or changed).
 *
 * Or put these in .env (which is never committed):
 *   LEOPARDS_API_KEY=...
 *   LEOPARDS_API_PASSWORD=...
 *   LEOPARDS_LIVE=true        only if the login is for the live server; leave out for the test server
 *
 * Without options it only reads. Options (after --):
 *   --track=<number>   track one parcel and check its payment
 *   --book             book one test parcel, track it, then cancel it. On the live server this is a REAL booking,
 *                      so it also needs --real
 */
require('reflect-metadata');
const { LeopardsAdapter } = require('../dist/couriers/adapters/leopards.adapter.js');

const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
let apiKey, apiPassword, live, ctx;

/** The newest active Leopards account in the app's own database. */
async function savedAccount() {
  const { PrismaClient } = require('@prisma/client');
  const { CryptoService } = require('../dist/common/crypto.service.js');
  const db = new PrismaClient();
  try {
    const where = { courier: 'LEOPARDS', active: true, deletedAt: null };
    const account = await db.courierAccount.findFirst({ where, orderBy: { createdAt: 'desc' } });
    if (!account) throw new Error('No active Leopards account is connected in this database.');
    const credentials = new CryptoService({ get: () => process.env.ENCRYPTION_KEY }).decryptJson(account.credentialsEnc);
    return { sandbox: account.sandbox, credentials };
  } finally {
    await db.$disconnect();
  }
}

async function setUp() {
  if (args.includes('--saved')) {
    const { sandbox, credentials } = await savedAccount();
    ({ apiKey, apiPassword } = credentials);
    live = !sandbox;
    ctx = { id: 'check', courier: 'LEOPARDS', sandbox, credentials };
  } else {
    ({ LEOPARDS_API_KEY: apiKey, LEOPARDS_API_PASSWORD: apiPassword } = process.env);
    live = process.env.LEOPARDS_LIVE === 'true';
    ctx = { id: 'check', courier: 'LEOPARDS', sandbox: !live, credentials: { apiKey, apiPassword } };
  }
  if (!apiKey || !apiPassword) throw new Error('No login: use --saved, or add LEOPARDS_API_KEY and LEOPARDS_API_PASSWORD to .env.');
  if (args.includes('--book') && live && !args.includes('--real')) throw new Error('This is the LIVE server: --book would make a real booking. Add --real if you mean it.');
}

const leopards = new LeopardsAdapter();
let failed = 0;

async function step(name, run) {
  try {
    console.log(`OK    ${name}: ${(await run()) ?? ''}`);
    return true;
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${e.message}`);
    return false;
  }
}

async function follow(trackingNumber) {
  await step('Track', async () => {
    const r = await leopards.track(ctx, trackingNumber);
    const steps = r.events.map((e) => `${e.rawStatus} = ${e.status}`).join('; ');
    return r.found ? `"${r.rawStatus}" = ${r.status}${steps ? ` | steps: ${steps}` : ''}` : 'not found';
  });
  await step('Payment check', async () => JSON.stringify(await leopards.getPaymentStatus(ctx, trackingNumber)));
}

(async () => {
  try {
    await setUp();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  console.log(`Leopards ${live ? 'LIVE' : 'TEST'} server\n`);
  const connected = await step('Login and city list', async () => `${(await leopards.getCities(ctx, true)).length} cities`);
  if (!connected) {
    console.log(`\nThe login was not accepted on the ${live ? 'live' : 'test'} server. If it belongs to the other one, ${live ? 'remove LEOPARDS_LIVE' : 'set LEOPARDS_LIVE=true'}.`);
    process.exit(1);
  }
  await step('Wrong password is refused', async () => {
    const wrong = { ...ctx, credentials: { apiKey, apiPassword: `${apiPassword}-wrong` } };
    const accepted = await leopards.verifyCredentials(wrong).then(() => true, () => false);
    if (accepted) throw new Error('Leopards accepted a wrong password on this call');
    return 'yes';
  });
  await step('Payout list', async () => `${(await leopards.listSettlements(ctx, {})).meta.count} payout(s)`);
  await step('Failed deliveries', async () => `${(await leopards.listShipperAdvices(ctx, {})).length} open in the last 30 days`);

  if (option('track')) await follow(option('track'));

  if (args.includes('--book')) {
    const orderRef = `TEST-${Date.now()}`;
    let booked;
    await step('Book', async () => {
      booked = await leopards.book(ctx, {
        orderRef, codAmount: 100, weightKg: 0.5, pieces: 1, remarks: 'API TEST - please ignore',
        consignee: { name: 'API Test', phone: '03001234567', address: 'API test, do not deliver', city: option('city') ?? 'Lahore' },
      });
      return `${booked.trackingNumber}, label: ${booked.labelUrl ?? 'none'}`;
    });
    if (booked) {
      await step('Find by order number', async () => JSON.stringify(await leopards.findByOrderRef(ctx, orderRef)));
      await follow(booked.trackingNumber);
      const cancelled = await step('Cancel', async () => (await leopards.cancel(ctx, booked.trackingNumber)).message);
      if (!cancelled) console.log(`\nCancel ${booked.trackingNumber} yourself in the Leopards portal.`);
    } else {
      console.log(`\nIf the booking timed out, look for order ${orderRef} in the Leopards portal and cancel it.`);
    }
  }
  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
  process.exit(failed ? 1 : 0);
})();
