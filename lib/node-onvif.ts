/**
 * Finds ONVIF cameras on the local network with WS-Discovery.
 *
 * Derived from node-onvif, Copyright (c) 2016 - 2017, Futomi Hatano,
 * released under the MIT license.
 */

import { randomUUID } from 'crypto';
import type { RemoteInfo, Socket } from 'dgram';
import type { NetworkInterfaceInfo } from 'os';

import type { OnvifDeviceLike, OnvifDiscoveryDevice, OnvifSoapLike, UnknownRecord } from './types';

const mDgram = require('dgram') as typeof import('dgram');
const mNet = require('net') as typeof import('net');
const mOs = require('os') as typeof import('os');
const { discovery: mConfig } = require('./config/defaults') as {
  discovery: { interval: number; retryMax: number; wait: number; multicastAddress: string; port: number };
};
const mSoap = require('./modules/soap') as OnvifSoapLike;
const OnvifDevice = require('./modules/device') as new (params: { address?: string; xaddr?: string; keepAddr?: boolean }) => OnvifDeviceLike;

const PROBED_TYPES = ['NetworkVideoTransmitter', 'Device', 'NetworkVideoDisplay'];

function toRecord(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null ? value as UnknownRecord : null;
}

// The text of an element, which is an object when the element has attributes.
function toText(value: unknown): string {
  const text = typeof value === 'string' ? value : toRecord(value)?.['_'];
  return typeof text === 'string' ? text.trim() : '';
}

function toStringList(value: unknown): string[] {
  return toText(value).split(/\s+/).filter(Boolean);
}

/**
 * The IPv4 addresses of the network interfaces to search for cameras on. None
 * when the preferred one is not there: whoever has chosen one network does not
 * want all the others to be searched because the address has changed.
 */
function getProbeAddresses(
  preferred: string | undefined,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = mOs.networkInterfaces()
): string[] {
  const addresses = Object.values(interfaces)
    .flatMap((infos) => infos ?? [])
    // Node.js 18.0 to 18.3 reported the family as a number.
    .filter((info) => !info.internal && (info.family === 'IPv4' || (info.family as unknown) === 4))
    .map((info) => info.address);
  return preferred ? addresses.filter((address) => address === preferred) : addresses;
}

/**
 * Orders the addresses a camera announces by how likely they are to work.
 * Cameras list link-local, IPv6 and outdated addresses too, but the address the
 * reply came from is certain to be reachable.
 */
function sortXaddrs(xaddrs: string[], responder: string | undefined): string[] {
  const rank = (xaddr: string): number => {
    let host: string;
    try {
      host = new URL(xaddr).hostname;
    } catch (_error) {
      return 4;
    }
    if (host === responder) {
      return 0;
    }
    if (host.startsWith('[') || host.startsWith('169.254.')) {
      return 3;
    }
    return mNet.isIPv4(host) ? 1 : 2;
  };
  return [...xaddrs].sort((a, b) => rank(a) - rank(b));
}

function parseProbeMatch(probeMatch: UnknownRecord, responder: string | undefined): OnvifDiscoveryDevice | null {
  const urn = toText(toRecord(probeMatch['EndpointReference'])?.['Address']);
  const xaddrs = sortXaddrs(toStringList(probeMatch['XAddrs']), responder);
  const scopes = toStringList(probeMatch['Scopes']);
  if (!urn || xaddrs.length === 0) {
    return null;
  }
  const getScope = (category: string): string => {
    const prefix = `onvif://www.onvif.org/${category}/`;
    return scopes.filter((scope) => scope.startsWith(prefix)).pop()?.split('/').pop() ?? '';
  };
  return {
    urn,
    name: getScope('name').replace(/_/g, ' '),
    hardware: getScope('hardware'),
    location: getScope('location'),
    types: toStringList(probeMatch['Types']),
    xaddrs,
    scopes
  };
}

function parseProbeMatches(result: unknown, responder?: string): OnvifDiscoveryDevice[] {
  const probeMatches = toRecord(toRecord(toRecord(result)?.['Body'])?.['ProbeMatches'])?.['ProbeMatch'];
  return (Array.isArray(probeMatches) ? probeMatches : [probeMatches])
    .map((value) => toRecord(value))
    .map((probeMatch) => probeMatch && parseProbeMatch(probeMatch, responder))
    .filter((device): device is OnvifDiscoveryDevice => device !== null);
}

function createProbeMessage(type: string): Buffer {
  return Buffer.from('<?xml version="1.0" encoding="UTF-8"?>'
    + '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing">'
    + '<s:Header>'
    + '<a:Action s:mustUnderstand="1">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</a:Action>'
    + `<a:MessageID>uuid:${randomUUID()}</a:MessageID>`
    + '<a:ReplyTo><a:Address>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:Address></a:ReplyTo>'
    + '<a:To s:mustUnderstand="1">urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>'
    + '</s:Header>'
    + '<s:Body>'
    + '<Probe xmlns="http://schemas.xmlsoap.org/ws/2005/04/discovery">'
    + '<d:Types xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dp0="http://www.onvif.org/ver10/network/wsdl">'
    + `dp0:${type}</d:Types>`
    + '</Probe>'
    + '</s:Body>'
    + '</s:Envelope>', 'utf8');
}

class Probe {
  public readonly result: Promise<OnvifDiscoveryDevice[]>;
  private readonly devices = new Map<string, OnvifDiscoveryDevice>();
  private readonly sockets = new Set<Socket>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private settle: { resolve(devices: OnvifDiscoveryDevice[]): void; reject(error: Error): void } | null = null;

  constructor(addresses: string[]) {
    this.result = new Promise((resolve, reject) => {
      this.settle = { resolve, reject };
    });
    // Repeats use the same message ID, so that cameras can recognise them.
    const messages = PROBED_TYPES.map(createProbeMessage);
    // Without a known interface, leave the choice to the operating system.
    (addresses.length > 0 ? addresses : [undefined]).forEach((address) => this.probeInterface(address, messages));
    this.after(mConfig.wait, () => this.finish(null));
  }

  public cancel(): void {
    this.finish(new Error('Discovery was cancelled'));
  }

  private after(milliseconds: number, callback: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      callback();
    }, milliseconds);
    this.timers.add(timer);
  }

  private finish(error: Error | null): void {
    this.timers.forEach((timer) => clearTimeout(timer));
    this.timers.clear();
    this.sockets.forEach((socket) => this.closeSocket(socket));
    if (error) {
      this.settle?.reject(error);
    } else {
      this.settle?.resolve(Array.from(this.devices.values()));
    }
    this.settle = null;
  }

  private closeSocket(socket: Socket): void {
    this.sockets.delete(socket);
    try {
      socket.close();
    } catch (_error) {
      // Already closed.
    }
  }

  private probeInterface(address: string | undefined, messages: Buffer[]): void {
    const socket = mDgram.createSocket('udp4');
    this.sockets.add(socket);
    // This listener stays: an 'error' event without one would crash the server.
    // An interface may be down or have no route, so carry on with the others.
    socket.on('error', (error: Error) => {
      this.closeSocket(socket);
      if (this.sockets.size === 0) {
        this.finish(error);
      }
    });
    socket.on('message', (message: Buffer, remote?: RemoteInfo) => {
      mSoap.parse(message.toString()).then((result) => {
        parseProbeMatches(result, remote?.address).forEach((device) => {
          if (!this.devices.has(device.urn)) {
            this.devices.set(device.urn, device);
          }
        });
      }).catch(() => {
        // Anyone can send anything to this port.
      });
    });
    socket.bind(address ? { address } : {}, () => {
      if (address) {
        try {
          socket.setMulticastInterface(address);
        } catch (_error) {
          // The address was removed just now; the default interface will do.
        }
      }
      this.send(socket, Array.from({ length: mConfig.retryMax }, () => messages).flat());
    });
  }

  private send(socket: Socket, [message, ...remaining]: Buffer[]): void {
    if (!message || !this.sockets.has(socket)) {
      return;
    }
    // Failures are reported by the socket's 'error' event.
    socket.send(message, 0, message.length, mConfig.port, mConfig.multicastAddress);
    this.after(mConfig.interval, () => this.send(socket, remaining));
  }
}

class Onvif {
  public readonly OnvifDevice = OnvifDevice;
  public readonly getProbeAddresses = getProbeAddresses;
  public readonly parseProbeMatches = parseProbeMatches;
  private probe: Probe | null = null;

  /**
   * Searches for cameras on every network interface, or only on the one with the
   * given address. A search that is already in progress is shared.
   */
  public startProbe(ipAddress?: string): Promise<OnvifDiscoveryDevice[]> {
    if (this.probe) {
      return this.probe.result;
    }
    const probe = new Probe(getProbeAddresses(ipAddress));
    this.probe = probe;
    return probe.result.finally(() => {
      if (this.probe === probe) {
        this.probe = null;
      }
    });
  }

  /** Cancels the search in progress, if any. */
  public stopProbe(): void {
    this.probe?.cancel();
    this.probe = null;
  }
}

module.exports = new Onvif();
