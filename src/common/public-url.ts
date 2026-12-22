import { BadRequestException } from '@nestjs/common';
import { lookup as dnsLookup } from 'dns';
import { Agent as HttpAgent } from 'http';
import { Agent as HttpsAgent } from 'https';
import { BlockList, isIP } from 'net';

/**
 * Merchants choose some addresses we call (webhook URL, a courier `baseUrl`). Without a check they could point our
 * server at itself or at private systems next to it. Checked when saved, and again on every connection, because a
 * name can start pointing somewhere else later.
 */
const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) blocked.addSubnet(net, bits, 'ipv6');

export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) return blocked.check(ip, 'ipv4');
  return /^::ffff:/i.test(ip) || blocked.check(ip, 'ipv6');
}

/** Private addresses are fine on a developer's machine. In production they need ALLOW_PRIVATE_URLS=true. */
const privateAllowed = () => (process.env.ALLOW_PRIVATE_URLS ? process.env.ALLOW_PRIVATE_URLS === 'true' : process.env.NODE_ENV !== 'production');

const refused = (host: string) => Object.assign(new Error(`${host} is a private address`), { code: 'EPRIVATEADDRESS' });

/** An IP written directly in a URL never reaches the DNS check below. */
export function assertNotPrivateLiteral(url: string) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (!privateAllowed() && isIP(host) && isPrivateIp(host)) throw refused(host);
}

function guardedLookup(host: string, options: any, done: any) {
  dnsLookup(host, options, (err: any, address: any, family: any) => {
    const found: string[] = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!err && !privateAllowed() && found.some(isPrivateIp)) return done(refused(host));
    done(err, address, family);
  });
}

/** axios options for any address a merchant may have had a say in. */
export const guardedAxios = {
  httpAgent: new HttpAgent({ keepAlive: true, lookup: guardedLookup } as any),
  httpsAgent: new HttpsAgent({ keepAlive: true, lookup: guardedLookup } as any),
  beforeRedirect: (options: any) => assertNotPrivateLiteral(String(options.href)),
};

/** For saving: a clear 400 instead of failing later. */
export async function requirePublicUrl(value: unknown, field: string) {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new BadRequestException(`${field} must be a full web address`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new BadRequestException(`${field} must start with https://`);
  if (privateAllowed()) return;
  try {
    assertNotPrivateLiteral(url.href);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!isIP(host)) await new Promise<void>((ok, fail) => guardedLookup(host, { all: true }, (e: any) => (e ? fail(e) : ok())));
  } catch (e: any) {
    throw new BadRequestException(e.code === 'EPRIVATEADDRESS' ? `${field} points to a private address` : `${field} could not be found (${url.hostname})`);
  }
}
