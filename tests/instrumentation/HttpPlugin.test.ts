/*!
 *
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 */

/* eslint-env jest */

import * as http from 'http';
import * as https from 'https';
import { AddressInfo } from 'net';
import { parse } from 'url';
import config, { finalizeConfig } from '../../src/config/AgentConfig';
import { emitter } from '../../src/lib/EventEmitter';
import HttpPlugin from '../../src/plugins/HttpPlugin';
import Segment from '../../src/trace/context/Segment';
import SpanContext from '../../src/trace/context/SpanContext';
import { SpanType } from '../../src/proto/language-agent/Tracing_pb';

jest.setTimeout(10000);

describe('HttpPlugin client requests', () => {
  // require() gives the real modules, `import * as` gives read-only copies of them
  const originals = [require('http'), require('https')].map((module) => ({
    module,
    get: module.get,
    request: module.request,
  }));
  const originalOn = http.Server.prototype.on;
  const originalAddListener = http.Server.prototype.addListener;
  let received: http.IncomingHttpHeaders[];
  let segments: Segment[];
  let server: http.Server;
  let port: number;

  const onSegment = (segment: Segment) => segments.push(segment);

  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));

    expect(condition()).toBe(true);
  };

  const expectOneExitSpan = async (path: string) => {
    await until(() => segments.length === 1);

    const [span] = segments[0].spans;

    expect(segments[0].spans).toHaveLength(1);
    expect(span.type).toBe(SpanType.EXIT);
    expect(span.operation).toBe(path);
    expect(span.peer).toBe(`127.0.0.1:${port}`);
    expect(span.errored).toBe(false);
    expect(SpanContext.nTotalSegments).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0].sw8).toMatch(/^1-/);
  };

  beforeAll(async () => {
    finalizeConfig(config);

    // created before the plugin is installed, so only the client side makes spans
    server = http.createServer((req, res) => {
      received.push(req.headers);
      res.end('x'.repeat(200000));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    port = (server.address() as AddressInfo).port;

    HttpPlugin.install();
    emitter.on('segment-finished', onSegment);
  });

  beforeEach(() => {
    received = [];
    segments = [];
  });

  afterAll(async () => {
    emitter.off('segment-finished', onSegment);
    originals.forEach(({ module, get, request }) => Object.assign(module, { get, request }));
    http.Server.prototype.on = originalOn;
    http.Server.prototype.addListener = originalAddListener;

    await new Promise((resolve) => server.close(resolve));
  });

  it('traces http.get(url, callback)', async () => {
    const status = await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/callback?a=1`, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        })
        .on('error', reject);
    });

    expect(status).toBe(200);
    await expectOneExitSpan('/callback');
  });

  it('traces http.get(options) with a response listener', async () => {
    await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/listener' })
        .on('response', (res) => res.resume().on('end', resolve))
        .on('error', reject);
    });

    await expectOneExitSpan('/listener');
  });

  it('traces https.get', async () => {
    // the server speaks plain HTTP, so the TLS handshake fails, but the attempt still makes a span
    await new Promise((resolve) => https.get(`https://127.0.0.1:${port}/tls`).on('error', resolve));
    await until(() => segments.length === 1);

    expect(segments[0].spans[0].operation).toBe('/tls');
    expect(segments[0].spans[0].errored).toBe(true);
  });

  it('lets Node.js discard a response that has no listener', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    http.get({ host: '127.0.0.1', port, path: '/discard', agent });

    await expectOneExitSpan('/discard');

    agent.destroy();
  });

  it.each([
    ['a flat header array', ['x-test', '1', 'Host', 'localhost']],
    [
      'an array of header pairs',
      [
        ['x-test', '1'],
        ['Host', 'localhost'],
      ],
    ],
    ['an Expect header', { 'x-test': '1', Expect: '100-continue' }],
  ])('sends the trace context with %s', async (_name, headers: any) => {
    const before = JSON.stringify(headers);

    await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/headers`, { headers }, (res) => res.resume().on('end', resolve))
        .on('error', reject);
    });

    await expectOneExitSpan('/headers');
    expect(received[0]['x-test']).toBe('1');
    expect(JSON.stringify(headers)).toBe(before);
  });

  const sw8 = '1-dHJhY2U=-c2VnbWVudA==-0-c2VydmljZQ==-aW5zdGFuY2U=-L3Vw-cGVlcg==';

  it.each([
    ['a flat header array', ['Host', 'localhost', 'sw8', sw8, 'x-test', '1', 'SW8', sw8]],
    [
      'an array of header pairs',
      [
        ['sw8', sw8],
        ['Host', 'localhost'],
        ['SW8', sw8],
        ['x-test', '1'],
      ],
    ],
    ['an Expect header', { SW8: sw8, 'x-test': '1', Expect: '100-continue' }],
  ])('replaces the trace context that is already in %s', async (_name, headers: any) => {
    const before = JSON.stringify(headers);

    await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/forward', headers }, (res) => res.resume().on('end', resolve))
        .on('error', reject);
    });

    await expectOneExitSpan('/forward');
    expect(received[0].sw8).not.toContain(',');
    expect(received[0].sw8).not.toBe(sw8);
    expect(received[0]['x-test']).toBe('1');
    expect(JSON.stringify(headers)).toBe(before);
  });

  it('accepts the Expect header in any letter case', async () => {
    const headers = { EXPECT: '100-continue' };

    await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/expect', headers }, (res) => res.resume().on('end', resolve))
        .on('error', reject);
    });

    await expectOneExitSpan('/expect');
  });

  it('reports the peer once for options from url.parse()', async () => {
    await new Promise((resolve, reject) => {
      http.get(parse(`http://127.0.0.1:${port}/parsed`), (res) => res.resume().on('end', resolve)).on('error', reject);
    });

    await expectOneExitSpan('/parsed');
  });
});
