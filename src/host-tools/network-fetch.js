'use strict';

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const {
  HostToolError,
  assertKeys,
  assertObject,
  throwIfAborted,
} = require('./errors');

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function ipv4Number(address) {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
}

function inV4Range(value, base, bits) {
  const shift = 32 - bits;
  return value >>> shift === base >>> shift;
}

function ipv6Number(address) {
  let value = address.toLowerCase();
  if (value.includes('.')) {
    const split = value.lastIndexOf(':');
    const ipv4 = ipv4Number(value.slice(split + 1));
    if (split < 0 || ipv4 === null) return null;
    value = `${value.slice(0, split)}:${(ipv4 >>> 16).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.reduce((total, group) => (total << 16n) | BigInt(`0x${group}`), 0n);
}

function inV6Range(value, base, bits) {
  const shift = 128n - BigInt(bits);
  return value >> shift === base >> shift;
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    const blocked = [
      ['0.0.0.0', 8],
      ['10.0.0.0', 8],
      ['100.64.0.0', 10],
      ['127.0.0.0', 8],
      ['169.254.0.0', 16],
      ['172.16.0.0', 12],
      ['192.0.0.0', 24],
      ['192.0.2.0', 24],
      ['192.88.99.0', 24],
      ['192.168.0.0', 16],
      ['198.18.0.0', 15],
      ['198.51.100.0', 24],
      ['203.0.113.0', 24],
      ['224.0.0.0', 4],
      ['240.0.0.0', 4],
    ];
    return !blocked.some(([base, bits]) => inV4Range(value, ipv4Number(base), bits));
  }
  if (family === 6) {
    const value = ipv6Number(address);
    if (value === null || !inV6Range(value, ipv6Number('2000::'), 3)) return false;
    const blocked = [
      ['2001::', 23],
      ['2001:db8::', 32],
      ['2002::', 16],
      ['3fff::', 20],
    ];
    return !blocked.some(([base, bits]) => inV6Range(value, ipv6Number(base), bits));
  }
  return false;
}

function isTextContentType(value) {
  const type = String(value || '').split(';', 1)[0].trim().toLowerCase();
  return type.startsWith('text/') || type === 'application/json' || type.endsWith('+json');
}

class NetworkFetch {
  constructor({
    allowedOrigins = [],
    lookup = dns.promises.lookup,
    requestImpl = null,
    allowHttpForTests = false,
    allowPrivateForTests = false,
  } = {}) {
    this.allowedOrigins = new Set(allowedOrigins);
    this.lookup = lookup;
    this.requestImpl = requestImpl;
    this.allowHttpForTests = allowHttpForTests;
    this.allowPrivateForTests = allowPrivateForTests;
  }

  validateUrl(value) {
    let url;
    try {
      url = new URL(value);
    } catch (_error) {
      throw new HostToolError('invalid_arguments', 'url must be valid');
    }
    const allowedProtocol = url.protocol === 'https:' || (this.allowHttpForTests && url.protocol === 'http:');
    if (!allowedProtocol) {
      throw new HostToolError('permission_denied', 'only HTTPS URLs are allowed');
    }
    if (!url.hostname || url.username || url.password || url.hash) {
      throw new HostToolError('permission_denied', 'URL credentials and fragments are not allowed');
    }
    if ((url.protocol === 'https:' && url.port && url.port !== '443') ||
        (url.protocol === 'http:' && url.port && !this.allowHttpForTests)) {
      throw new HostToolError('permission_denied', 'custom URL ports are not allowed');
    }
    if (net.isIP(url.hostname) && !this.allowPrivateForTests) {
      throw new HostToolError('permission_denied', 'IP literal URLs are not allowed');
    }
    if (!this.allowedOrigins.has(url.origin)) {
      throw new HostToolError('permission_denied', 'URL origin is not allowlisted');
    }
    return url;
  }

  async resolvedAddress(url) {
    let records;
    try {
      records = await this.lookup(url.hostname, { all: true, verbatim: true });
    } catch (_error) {
      throw new HostToolError('unavailable', 'DNS lookup failed', { retryable: true });
    }
    const list = Array.isArray(records) ? records : [records];
    if (list.length === 0 || list.some((record) => !record || !record.address)) {
      throw new HostToolError('unavailable', 'DNS lookup returned no addresses', { retryable: true });
    }
    if (!this.allowPrivateForTests && list.some((record) => !isPublicAddress(record.address))) {
      throw new HostToolError('permission_denied', 'URL resolves to a non-public address');
    }
    return list[0];
  }

  async requestOnce(url, signal) {
    throwIfAborted(signal);
    const pinned = await this.resolvedAddress(url);
    throwIfAborted(signal);
    const client = url.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (action, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        action(value);
      };
      const request = client.request(
        url,
        {
          method: 'GET',
          headers: {
            accept: 'text/plain, application/json, text/*;q=0.9, application/*+json;q=0.9',
            'accept-encoding': 'identity',
          },
          lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
          servername: url.hostname,
        },
        (response) => {
          const status = response.statusCode || 0;
          if (REDIRECT_CODES.has(status) && response.headers.location) {
            response.resume();
            try {
              finish(resolve, { redirect: new URL(response.headers.location, url).toString() });
            } catch (_error) {
              finish(reject, new HostToolError('failed', 'redirect location is invalid'));
            }
            return;
          }
          const encoding = String(response.headers['content-encoding'] || 'identity').toLowerCase();
          const contentType = String(response.headers['content-type'] || '');
          const declared = Number(response.headers['content-length'] || 0);
          if (encoding !== 'identity') {
            response.destroy();
            finish(reject, new HostToolError('failed', 'compressed responses are not accepted'));
            return;
          }
          if (!isTextContentType(contentType)) {
            response.destroy();
            finish(reject, new HostToolError('failed', 'response is not text or JSON'));
            return;
          }
          if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
            response.destroy();
            finish(reject, new HostToolError('failed', 'response exceeds the size limit'));
            return;
          }
          const chunks = [];
          let size = 0;
          response.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              response.destroy(new HostToolError('failed', 'response exceeds the size limit'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', (error) => finish(reject, error));
          response.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            finish(resolve, { status, contentType, body });
          });
        },
      );
      const onAbort = () => {
        request.destroy();
        finish(reject, new HostToolError('cancelled', 'Network request was cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      request.on('error', (error) => {
        if (error instanceof HostToolError) {
          finish(reject, error);
        } else {
          finish(reject, new HostToolError('unavailable', 'Network request failed', { retryable: true }));
        }
      });
      request.end();
    });
  }

  async fetch(args, signal) {
    assertObject(args);
    assertKeys(args, new Set(['url']));
    if (typeof args.url !== 'string' || args.url.length === 0) {
      throw new HostToolError('invalid_arguments', 'url must be a non-empty string');
    }
    let url = this.validateUrl(args.url);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = this.requestImpl
        ? await this.requestImpl(url, signal)
        : await this.requestOnce(url, signal);
      if (response.redirect) {
        if (redirects === MAX_REDIRECTS) {
          throw new HostToolError('failed', 'too many redirects');
        }
        url = this.validateUrl(response.redirect);
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new HostToolError('failed', `HTTP ${response.status}`, {
          details: {
            status: response.status,
            content_type: response.contentType,
            body: response.body,
          },
        });
      }
      return {
        url: url.toString(),
        status: response.status,
        content_type: response.contentType,
        body: response.body,
        truncated: false,
      };
    }
    throw new HostToolError('failed', 'redirect handling failed');
  }
}

module.exports = {
  MAX_REDIRECTS,
  MAX_RESPONSE_BYTES,
  NetworkFetch,
  ipv6Number,
  isPublicAddress,
};
