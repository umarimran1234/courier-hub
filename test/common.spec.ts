import { createServer } from 'http';
import { AddressInfo } from 'net';
import axios from 'axios';
import { guardedAxios, isPrivateIp, requirePublicUrl } from '../src/common/public-url';
import { CourierHttp } from '../src/couriers/http-client';
import { dateRange } from '../src/couriers/util';

describe('addresses merchants choose', () => {
  const before = process.env.ALLOW_PRIVATE_URLS;
  beforeEach(() => (process.env.ALLOW_PRIVATE_URLS = 'false'));
  afterEach(() => (before === undefined ? delete process.env.ALLOW_PRIVATE_URLS : (process.env.ALLOW_PRIVATE_URLS = before)));

  it.each(['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])('%s is private', (ip) => expect(isPrivateIp(ip)).toBe(true));
  it.each(['8.8.8.8', '172.32.0.1', '2606:4700::1111'])('%s is public', (ip) => expect(isPrivateIp(ip)).toBe(false));
  it.each(['http://localhost:3000/x', 'http://127.0.0.1', 'http://0x7f.1/', 'http://[::1]/', 'http://169.254.169.254/latest', 'ftp://8.8.8.8/', 'nonsense'])('refuses to save %s', async (url) => {
    await expect(requirePublicUrl(url, 'url')).rejects.toThrow('url');
  });
  it('accepts a public address, and a private one where that is allowed', async () => {
    await requirePublicUrl('https://8.8.8.8/hook', 'url');
    process.env.ALLOW_PRIVATE_URLS = 'true';
    await requirePublicUrl('http://localhost:3000', 'url');
  });
  it('never connects, even by name or redirect', async () => {
    let hits = 0;
    const server = createServer((_q, s) => (hits++, s.end('secret')));
    await new Promise<void>((r) => server.listen(0, () => r()));
    const port = (server.address() as AddressInfo).port;
    await expect(axios.get(`http://localhost:${port}`, guardedAxios)).rejects.toThrow('private address');
    for (const host of ['localhost', '127.0.0.1']) await expect(new CourierHttp('X', `http://${host}:${port}`).request({ url: '/' }, { retries: 0 })).rejects.toThrow('EPRIVATEADDRESS');
    expect(() => guardedAxios.beforeRedirect({ href: `http://127.0.0.1:${port}/` })).toThrow('private');
    expect(hits).toBe(0);
    process.env.ALLOW_PRIVATE_URLS = 'true';
    expect((await axios.get(`http://localhost:${port}`, guardedAxios)).data).toBe('secret');
    server.closeAllConnections();
    server.close();
  });
});

describe('date filter', () => {
  it('a date is the whole day in Pakistan', () => {
    expect(dateRange('2026-12-19', '2026-12-19')).toEqual({ gte: new Date('2026-12-18T19:00:00Z'), lte: new Date('2026-12-19T18:59:59.999Z') });
  });
  it('a timestamp is taken as it is', () => expect(dateRange('2026-12-19T10:00:00Z')).toEqual({ gte: new Date('2026-12-19T10:00:00Z') }));
  it.each(['19/12/2026', '2026-13-40', 'x'])('refuses %s', (v) => expect(() => dateRange(v)).toThrow('YYYY-MM-DD'));
});
