/**
 * Read-only check of a courier account already connected in this app. Run (after `npm run build`):
 *
 *   node --env-file=.env scripts/courier-check.js <leopards|trax|instaworld|postex|mnp> [--limit=5]
 *
 * It takes the newest active account of that courier from the database, decrypts the login inside this process
 * (secrets are never printed; only the NAMES of the saved fields are), then:
 *   1. checks the login          2. loads the city list         3. reads the account details (where the courier has them)
 *   4. tracks your most recent stored parcels live and compares the courier's answer with what the app has saved
 * Nothing is booked, cancelled or written to the database.
 */
require('reflect-metadata');
const { PrismaClient } = require('@prisma/client');
const { CryptoService } = require('../dist/common/crypto.service.js');

const ADAPTERS = {
  leopards: ['LEOPARDS', '../dist/couriers/adapters/leopards.adapter.js', 'LeopardsAdapter'],
  trax: ['TRAX', '../dist/couriers/adapters/trax.adapter.js', 'TraxAdapter'],
  instaworld: ['INSTAWORLD', '../dist/couriers/adapters/instaworld.adapter.js', 'InstaworldAdapter'],
  postex: ['POSTEX', '../dist/couriers/adapters/postex.adapter.js', 'PostexAdapter'],
  mnp: ['MNP', '../dist/couriers/adapters/mnp.adapter.js', 'MnpAdapter'],
};

const args = process.argv.slice(2);
const name = (args.find((a) => !a.startsWith('--')) || '').toLowerCase();
const limit = Number((args.find((a) => a.startsWith('--limit=')) || '--limit=5').split('=')[1]) || 5;
if (!ADAPTERS[name]) {
  console.log(`Usage: node --env-file=.env scripts/courier-check.js <${Object.keys(ADAPTERS).join('|')}> [--limit=5]`);
  process.exit(2);
}

let failed = 0;
async function step(title, run) {
  try {
    console.log(`OK    ${title}: ${(await run()) ?? ''}`);
    return true;
  } catch (e) {
    failed++;
    console.log(`FAIL  ${title}: ${e.message}`);
    return false;
  }
}

(async () => {
  const [courier, file, cls] = ADAPTERS[name];
  const db = new PrismaClient();
  try {
    const account = await db.courierAccount.findFirst({ where: { courier, active: true, deletedAt: null }, orderBy: { createdAt: 'desc' } });
    if (!account) throw new Error(`No active ${courier} account is connected in this database.`);
    const credentials = new CryptoService({ get: () => process.env.ENCRYPTION_KEY }).decryptJson(account.credentialsEnc);
    const adapter = new (require(file)[cls])();
    const ctx = { id: account.id, courier, sandbox: account.sandbox, credentials };

    console.log(`${courier} account ${account.id}  server: ${account.sandbox ? 'TEST (sandbox)' : 'LIVE'}`);
    console.log(`saved fields: ${Object.keys(credentials).sort().join(', ')}`);

    await step('Login', async () => {
      await adapter.verifyCredentials(ctx);
      return 'accepted';
    });

    let cities = [];
    await step('Cities', async () => {
      cities = await adapter.getCities(ctx);
      const names = cities.map((c) => c.name ?? c.city ?? c.cityName).filter(Boolean);
      return `${names.length} cities (e.g. ${names.slice(0, 4).join(', ')})`;
    });

    if (adapter.getAccountInfo) {
      await step('Account details', async () => {
        const info = await adapter.getAccountInfo(ctx);
        if (name === 'instaworld') {
          const cred = info.credential || {};
          const locs = (info.locations || []).map((l) => `${l.id}=${l.name}${l.is_active === false ? ' (inactive)' : ''}`).join('; ');
          const couriers = Array.isArray(info.couriers) ? info.couriers.map((c) => c.name).join(', ') : JSON.stringify(info.couriers);
          return `key type ${cred.type}, scopes [${(cred.scopes || []).join(', ')}], locations [${locs}], couriers [${couriers}]`;
        }
        const list = Array.isArray(info) ? info : info?.pickupAddresses || [];
        return Array.isArray(list)
          ? `${list.length} pickup address(es) [${list.map((a) => `${a.id} ${a.city?.name ?? ''} ${a.status === 1 ? 'active' : 'status ' + a.status}`.trim()).join('; ')}]`
          : `keys: ${Object.keys(info || {}).join(', ')}`;
      });
    }

    const rows = await db.shipment.findMany({
      where: { accountId: account.id, redactedAt: null },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { trackingNumber: true, status: true, rawStatus: true, orderRef: true },
    });
    console.log(`\nStored parcels on this account: tracking the newest ${rows.length}`);
    for (const row of rows) {
      await step(`Track ${row.trackingNumber}`, async () => {
        const r = await adapter.track(ctx, row.trackingNumber);
        if (!r.found) return 'courier says: not found';
        const same = r.status === row.status ? 'matches the app' : `DIFFERS from the app (${row.status})`;
        return `"${r.rawStatus}" = ${r.status}, ${r.events.length} step(s), ${same}`;
      });
    }
  } catch (e) {
    failed++;
    console.log(`FAIL  ${e.message}`);
  } finally {
    await db.$disconnect();
  }
  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
  process.exit(failed ? 1 : 0);
})();
