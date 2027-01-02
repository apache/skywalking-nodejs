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
/* global BigInt */

import mysql from 'mysql2';
import { AddressInfo } from 'net';
import config, { finalizeConfig } from '../../src/config/AgentConfig';
import { emitter } from '../../src/lib/EventEmitter';
import MySQL2Plugin from '../../src/plugins/MySQL2Plugin';
import ContextManager from '../../src/trace/context/ContextManager';
import Segment from '../../src/trace/context/Segment';
import SpanContext from '../../src/trace/context/SpanContext';

jest.setTimeout(10000);

// The protocol of a MySQL server with one table: a statement with "missing" fails, any other statement returns OK.
const startServer = async (): Promise<any> => {
  const server = (mysql as any).createServer();

  server.on('connection', (connection: any) => {
    // a response starts with sequence id 1, and the next command of the client with 0
    const respond = (write: () => void) => {
      connection.sequenceId = 1;
      write();
      connection.sequenceId = 0;
    };
    const result = (sql: string, ok: () => void) =>
      respond(() => (sql.includes('missing') ? connection.writeError({ message: 'No such table', code: 1146 }) : ok()));

    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.0.0',
      connectionId: 1,
      statusFlags: 2,
      characterSet: 33,
      capabilityFlags: 0xffffff ^ 2048, // no TLS
    });
    connection.on('query', (sql: string) => result(sql, () => connection.writeOk()));
    connection.on('stmt_prepare', (sql: string) =>
      result(sql, () => {
        const nParams = sql.split('?').length - 1;

        // length (3), sequence id (1), status (1), statement id (4), columns (2), parameters (2), filler (1), warnings (2)
        connection.stream.write(Buffer.from([12, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, nParams, 0, 0, 0, 0]));
        connection.sequenceId = 2;

        if (nParams) connection.writeEof();
      }),
    );
    connection.on('stmt_execute', () => respond(() => connection.writeOk()));
    connection.on('error', () => undefined);
  });

  await new Promise((resolve) => server._server.listen(0, '127.0.0.1', resolve));

  return server;
};

describe('MySQL2Plugin', () => {
  const { Connection, Pool } = mysql as any;
  const { query, execute } = Connection.prototype;
  const { getConnection } = Pool.prototype;
  const { sqlTraceParameters } = config;
  let segments: Segment[];
  let server: any;
  let connection: any;
  let pool: any;

  const onSegment = (segment: Segment) => segments.push(segment);

  const expectOneSpan = (operation: string, statement: string, errored = false) => {
    expect(segments).toHaveLength(1);
    expect(segments[0].spans).toHaveLength(1);
    expect(SpanContext.nTotalSegments).toBe(0);

    const [span] = segments[0].spans;
    const tags: { [key: string]: any } = {};

    span.tags.forEach(({ key, val }) => (tags[key] = val));

    expect(span.operation).toBe(operation);
    expect(span.peer).toBe(`127.0.0.1:${(server._server.address() as AddressInfo).port}`);
    expect(span.errored).toBe(errored);
    expect(tags['db.statement']).toBe(statement);

    return tags;
  };

  const settled = (run: (callback: (err: any) => void) => void) =>
    new Promise<any>((resolve) => run((err) => setImmediate(() => resolve(err))));

  beforeAll(async () => {
    finalizeConfig(config);
    MySQL2Plugin.install({} as any);
    emitter.on('segment-finished', onSegment);

    server = await startServer();

    const { port } = server._server.address();
    const options = { host: '127.0.0.1', port, user: 'root', database: 'test' };

    connection = mysql.createConnection(options);
    pool = mysql.createPool({ ...options, connectionLimit: 1 });
  });

  beforeEach(() => {
    segments = [];
    config.sqlTraceParameters = false;
  });

  afterAll(async () => {
    config.sqlTraceParameters = sqlTraceParameters;
    emitter.off('segment-finished', onSegment);
    Object.assign(Connection.prototype, { query, execute });
    Object.assign(Pool.prototype, { getConnection });

    await new Promise((resolve) => pool.end(resolve));
    await new Promise((resolve) => connection.end(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  const calls: [string, (target: any, sql: string, callback: (err: any) => void) => void][] = [
    ['(sql, callback)', (target, sql, callback) => target(sql, callback)],
    ['(sql, values, callback)', (target, sql, callback) => target(sql, [1], callback)],
    ['(options, callback)', (target, sql, callback) => target({ sql, values: [1] }, callback)],
    ['(options, values, callback)', (target, sql, callback) => target({ sql }, [1], callback)],
  ];

  describe.each(['query', 'execute'])('%s', (method) => {
    const bind = (target: any) => target[method].bind(target);

    it.each(calls)('traces connection%s', async (name, call) => {
      const sql = name === '(sql, callback)' ? 'DELETE FROM t' : 'DELETE FROM t WHERE id = ?';

      expect(await settled((callback) => call(bind(connection), sql, callback))).toBeFalsy();
      expectOneSpan(`mysql/${method}`, sql);
    });

    it.each(calls)('traces a failed pool%s', async (_name, call) => {
      const sql = 'DELETE FROM missing WHERE id = ?';

      expect(await settled((callback) => call(bind(pool), sql, callback))).toMatchObject({ errno: 1146 });
      expectOneSpan(`mysql/${method}`, sql, true);
    });

    it('traces the promise API', async () => {
      await bind(connection.promise())('DELETE FROM t WHERE id = ?', [1]);
      expectOneSpan(`mysql/${method}`, 'DELETE FROM t WHERE id = ?');

      segments = [];

      await expect(bind(pool.promise())('DELETE FROM missing')).rejects.toMatchObject({ errno: 1146 });
      expectOneSpan(`mysql/${method}`, 'DELETE FROM missing', true);
    });

    it('traces a command without a callback', async () => {
      await settled((callback) => bind(connection)('DELETE FROM t').on('end', callback));
      expectOneSpan(`mysql/${method}`, 'DELETE FROM t');

      segments = [];

      const errors: any[] = [];

      await settled((callback) =>
        bind(connection)('DELETE FROM missing')
          .on('error', (err: any) => errors.push(err))
          .on('end', callback),
      );
      expect(errors).toHaveLength(1);
      expectOneSpan(`mysql/${method}`, 'DELETE FROM missing', true);
    });

    it('records parameters that JSON.stringify() cannot handle', async () => {
      config.sqlTraceParameters = true;

      const sql = 'DELETE FROM t WHERE id = ? AND name = ?';

      expect(await settled((callback) => bind(connection)(sql, [BigInt(10), 'a'], callback))).toBeFalsy();
      expect(expectOneSpan(`mysql/${method}`, sql)['db.sql.parameters']).toBe('[10, "a"]');
    });
  });

  it('records a value that is not in an array', async () => {
    config.sqlTraceParameters = true;

    expect(await settled((callback) => connection.query('INSERT INTO t SET ?', { id: 1 }, callback))).toBeFalsy();
    expect(expectOneSpan('mysql/query', 'INSERT INTO t SET ?')['db.sql.parameters']).toBe('[{"id":1}]');
  });

  it('installs with mysql2 before 1.5.0, which does not export Pool', () => {
    class OldConnection {
      query() {}
      execute() {}
    }

    const { query: oldQuery, execute: oldExecute } = OldConnection.prototype;

    MySQL2Plugin.install({ require: () => ({ Connection: OldConnection }) } as any);

    expect(OldConnection.prototype.query).not.toBe(oldQuery);
    expect(OldConnection.prototype.execute).not.toBe(oldExecute);
  });

  const options = () => ({ host: '127.0.0.1', port: server._server.address().port, user: 'root', database: 'test' });

  it.each(['query', 'execute'])('leaves no span active when %s() fails without a callback', async (method) => {
    const own: any = mysql.createConnection(options());

    await new Promise((resolve) =>
      own[method]('DELETE FROM missing')
        .on('error', () => undefined)
        .on('end', () => setImmediate(resolve)),
    );

    const active = await new Promise<any>((resolve) =>
      own.query('DELETE FROM t', () => resolve(ContextManager.currentSpan)),
    );

    own.destroy();
    expect(active?.operation).toBeUndefined();
  });

  it.each(['query', 'execute'])('keeps a waiting pool.%s() in the trace of its caller', async (method) => {
    const own: any = mysql.createPool({ ...options(), connectionLimit: 1 });
    const request = async (id: number) => {
      await new Promise((resolve) => setImmediate(resolve));

      const entry = ContextManager.current.newEntrySpan(`/request-${id}`);

      entry.start();
      await own.promise()[method](`SELECT ${id}`);
      entry.stop();
    };

    await Promise.all([1, 2, 3].map(request));
    await new Promise((resolve) => own.end(resolve));

    const found = segments.map(({ spans }) =>
      spans
        .map((span) => span.tags.find(({ key }) => key === 'db.statement')?.val ?? span.operation)
        .sort()
        .join(' + '),
    );

    expect(found.sort()).toEqual([1, 2, 3].map((id) => `/request-${id} + SELECT ${id}`));
  });
});
