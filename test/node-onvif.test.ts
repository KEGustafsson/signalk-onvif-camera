/**
 * Tests for WS-Discovery, against a real UDP socket standing in for the network.
 */

import { createSocket } from 'dgram';
import type { Socket } from 'dgram';
import type { AddressInfo } from 'net';

import type { OnvifDiscoveryDevice } from '../lib/types';

const os = require('os') as typeof import('os');
const onvif = require('../lib/node-onvif') as {
  startProbe(ipAddress?: string): Promise<OnvifDiscoveryDevice[]>;
  stopProbe(): void;
  getProbeAddresses(preferred: string | undefined, interfaces: Record<string, unknown[]>): string[];
  parseProbeMatches(result: unknown, responder?: string): OnvifDiscoveryDevice[];
};
const { discovery: config } = require('../lib/config/defaults') as {
  discovery: { interval: number; wait: number; multicastAddress: string; port: number };
};

function probeMatch(urn: string, xaddrs: string, scopes = ''): string {
  return `<d:ProbeMatch><a:EndpointReference><a:Address>${urn}</a:Address></a:EndpointReference>`
    + `<d:Scopes>${scopes}</d:Scopes><d:XAddrs>${xaddrs}</d:XAddrs></d:ProbeMatch>`;
}

function envelope(matches: string): string {
  return `<s:Envelope xmlns:s="s" xmlns:a="a" xmlns:d="d"><s:Body><d:ProbeMatches>${matches}</d:ProbeMatches></s:Body></s:Envelope>`;
}

describe('startProbe', () => {
  const original = { ...config };
  let network: Socket;
  let probes: string[];
  let replies: string[];

  beforeEach(async () => {
    probes = [];
    replies = [];
    network = createSocket('udp4');
    network.on('message', (message, { port, address }) => {
      probes.push(message.toString());
      replies.forEach((reply) => network.send(reply, port, address));
    });
    await new Promise<void>((resolve) => network.bind(0, '127.0.0.1', resolve));
    Object.assign(config, { multicastAddress: '127.0.0.1', port: (network.address() as AddressInfo).port, interval: 5, wait: 150 });
    // Loopback is not a network to search, so the operating system picks one.
    jest.spyOn(os, 'networkInterfaces').mockReturnValue({});
  });

  afterEach(async () => {
    onvif.stopProbe();
    Object.assign(config, original);
    jest.restoreAllMocks();
    await new Promise<void>((resolve) => network.close(() => resolve()));
  });

  test('finds cameras, once each, and ignores garbage', async () => {
    replies = [
      'garbage',
      '<unrelated/>',
      envelope(probeMatch('urn:1', 'http://10.0.0.30/onvif/device_service', 'onvif://www.onvif.org/name/Camera_One onvif://www.onvif.org/location/Bridge')),
      envelope(probeMatch('urn:2', 'http://10.0.0.31/onvif/device_service'))
    ];
    await expect(onvif.startProbe()).resolves.toMatchObject([
      { urn: 'urn:1', name: 'Camera One', location: 'Bridge', xaddrs: ['http://10.0.0.30/onvif/device_service'] },
      { urn: 'urn:2', name: '' }
    ]);
  });

  test('asks for every device type repeatedly, with the same message IDs', async () => {
    await onvif.startProbe();
    expect(probes).toHaveLength(9);
    expect(new Set(probes.map((probe) => probe.match(/MessageID>(.*?)</)?.[1])).size).toBe(3);
  });

  test('shares a search that is in progress, and starts anew afterwards', async () => {
    const [first, second] = await Promise.all([onvif.startProbe(), onvif.startProbe()]);
    expect(second).toEqual(first);
    expect(probes).toHaveLength(9);
    await onvif.startProbe();
    expect(probes).toHaveLength(18);
  });

  test('ends a search that is cancelled', async () => {
    const search = onvif.startProbe();
    onvif.stopProbe();
    await expect(search).rejects.toThrow('Discovery was cancelled');
    await expect(onvif.startProbe()).resolves.toEqual([]);
  });

  test('fails when no network can be searched', async () => {
    config.multicastAddress = '999.999.999.999';
    await expect(onvif.startProbe()).rejects.toThrow();
  });
});

describe('getProbeAddresses', () => {
  const interfaces = {
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    eth0: [{ family: 'IPv4', address: '10.0.0.5', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }],
    wlan0: [{ family: 4, address: '192.168.1.5', internal: false }]
  };

  test('returns every external IPv4 address, or only the configured one', () => {
    expect(onvif.getProbeAddresses(undefined, interfaces)).toEqual(['10.0.0.5', '192.168.1.5']);
    expect(onvif.getProbeAddresses('192.168.1.5', interfaces)).toEqual(['192.168.1.5']);
    expect(onvif.getProbeAddresses('172.16.0.1', interfaces)).toEqual(['10.0.0.5', '192.168.1.5']);
  });
});

describe('parseProbeMatches', () => {
  function parse(match: Record<string, unknown>, responder?: string): OnvifDiscoveryDevice[] {
    return onvif.parseProbeMatches({ Body: { ProbeMatches: { ProbeMatch: match } } }, responder);
  }

  test('prefers the address that replied, then ones likely to be reachable', () => {
    const XAddrs = 'http://[fe80::1]/onvif http://169.254.1.1/onvif http://cam.local/onvif http://192.168.1.2/onvif http://10.0.0.7/onvif nonsense';
    expect(parse({ EndpointReference: { Address: 'a' }, XAddrs }, '10.0.0.7')[0].xaddrs).toEqual([
      'http://10.0.0.7/onvif', 'http://192.168.1.2/onvif', 'http://cam.local/onvif', 'http://[fe80::1]/onvif', 'http://169.254.1.1/onvif', 'nonsense'
    ]);
  });

  test('reads elements that have attributes and does not require scopes', () => {
    expect(parse({ EndpointReference: { Address: { _: ' urn:x ', $: {} } }, XAddrs: { _: 'http://10.0.0.7/onvif' } })).toMatchObject([{ urn: 'urn:x', scopes: [] }]);
  });

  test('skips incomplete matches', () => {
    expect(parse({ EndpointReference: { Address: 'a' } })).toEqual([]);
    expect(parse({ XAddrs: 'http://10.0.0.7/onvif' })).toEqual([]);
    expect(onvif.parseProbeMatches(null)).toEqual([]);
  });
});
