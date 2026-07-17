/**
 * Unit tests for URL normalization.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUrl,
  InvalidUrlError,
  detectIpLiteral,
  isPlausibleHostname,
  stripIpv6Brackets,
} from '../src/utils/url.js';

test('bare domain gets an https scheme', () => {
  const t = normalizeUrl('google.com');
  assert.equal(t.hostname, 'google.com');
  assert.equal(t.isHttps, true);
  assert.equal(t.port, 443);
});

test('explicit http scheme is preserved with port 80', () => {
  const t = normalizeUrl('http://example.com');
  assert.equal(t.isHttps, false);
  assert.equal(t.port, 80);
});

test('www and paths are preserved', () => {
  const t = normalizeUrl('https://www.example.com/path?q=1');
  assert.equal(t.hostname, 'www.example.com');
  assert.equal(t.parsed.pathname, '/path');
});

test('hostname is lower-cased', () => {
  const t = normalizeUrl('HTTPS://EXAMPLE.COM');
  assert.equal(t.hostname, 'example.com');
});

test('explicit non-default port is captured', () => {
  const t = normalizeUrl('example.com:8443');
  assert.equal(t.port, 8443);
});

test('leading/trailing whitespace is trimmed', () => {
  const t = normalizeUrl('  example.com  ');
  assert.equal(t.hostname, 'example.com');
});

test('empty input throws InvalidUrlError', () => {
  assert.throws(() => normalizeUrl('   '), InvalidUrlError);
});

test('unsupported scheme throws InvalidUrlError', () => {
  assert.throws(() => normalizeUrl('ftp://example.com'), InvalidUrlError);
});

test('malformed hostname throws InvalidUrlError', () => {
  assert.throws(() => normalizeUrl('ht!tp://##'), InvalidUrlError);
});

test('detectIpLiteral recognizes IPv4 and IPv6', () => {
  assert.equal(detectIpLiteral('1.1.1.1'), 4);
  assert.equal(detectIpLiteral('256.1.1.1'), null); // out of range
  assert.equal(detectIpLiteral('::1'), 6);
  assert.equal(detectIpLiteral('[2606:4700:4700::1111]'), 6);
  assert.equal(detectIpLiteral('example.com'), null);
});

test('isPlausibleHostname accepts domains, IPs, localhost', () => {
  assert.equal(isPlausibleHostname('example.com'), true);
  assert.equal(isPlausibleHostname('a.b.c.example.co.uk'), true);
  assert.equal(isPlausibleHostname('localhost'), true);
  assert.equal(isPlausibleHostname('1.1.1.1'), true);
  assert.equal(isPlausibleHostname('ht!tp'), false);
  assert.equal(isPlausibleHostname('nodot'), false);
  assert.equal(isPlausibleHostname('-bad.com'), false);
});

test('stripIpv6Brackets removes brackets', () => {
  assert.equal(stripIpv6Brackets('[::1]'), '::1');
  assert.equal(stripIpv6Brackets('example.com'), 'example.com');
});
