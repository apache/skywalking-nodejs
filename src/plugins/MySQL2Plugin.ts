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

import SwPlugin, { wrapEmit, wrapCallback } from '../core/SwPlugin';
import ContextManager from '../trace/context/ContextManager';
import { Component } from '../trace/Component';
import Tag from '../Tag';
import { SpanLayer } from '../proto/language-agent/Tracing_pb';
import PluginInstaller from '../core/PluginInstaller';
import { tagSqlParameters } from '../core/SqlParameters';
import { AsyncResource } from 'async_hooks';
import * as fs from 'fs';
import * as path from 'path';

class MySQL2Plugin implements SwPlugin {
  readonly module = 'mysql2';
  readonly versions = '*';

  getVersion(installer: PluginInstaller): string {
    // TODO: this method will not work in a bundle
    try {
      let indexPath = installer.resolve(this.module);
      let packageJsonStr = fs.readFileSync(`${path.dirname(indexPath)}${path.sep}package.json`, { encoding: 'utf-8' });
      const pkg = JSON.parse(packageJsonStr);
      return pkg.version;
    } catch {
      return '';
    }
  }

  install(installer: PluginInstaller): void {
    const { Connection, Pool } = installer.require?.('mysql2') ?? require('mysql2');

    this.interceptStatement(Connection, 'query');
    this.interceptStatement(Connection, 'execute'); // prepared statements
    if (Pool) this.interceptGetConnection(Pool); // not exported before mysql2 1.5.0
  }

  private interceptGetConnection(Pool: any) {
    const _getConnection = Pool.prototype.getConnection;

    // a callback that waits for a connection is called by the request that releases one, but it belongs to its caller
    Pool.prototype.getConnection = function (cb: any) {
      return _getConnection.call(this, typeof cb === 'function' ? AsyncResource.bind(cb) : cb);
    };
  }

  private interceptStatement(Connection: any, method: 'query' | 'execute') {
    const _method = Connection.prototype[method];

    Connection.prototype[method] = function (sql: any, values: any, cb: any) {
      let command: any;

      const host = `${this.config.host}:${this.config.port}`;
      const span = ContextManager.current.newExitSpan(`mysql/${method}`, Component.MYSQL);

      span.start();

      try {
        span.component = Component.MYSQL;
        span.layer = SpanLayer.DATABASE;
        span.peer = host;

        span.tag(Tag.dbType('Mysql'));
        span.tag(Tag.dbInstance(`${this.config.database}`));

        const _sql = typeof sql === 'object' ? sql.sql : sql;
        const _values = values === undefined || typeof values === 'function' ? sql.values : values;
        let streaming = false;

        if (typeof cb === 'function') cb = wrapCallback(span, cb, 0);
        else if (typeof values === 'function') values = wrapCallback(span, values, 0);
        // a pool passes a Query object that already has its callback
        else if (typeof sql.onResult === 'function') sql.onResult = wrapCallback(span, sql.onResult, 0);
        else streaming = true;

        span.tag(Tag.dbStatement(`${_sql}`));

        tagSqlParameters(span, _values);

        command = _method.call(this, sql, values, cb);

        if (streaming) wrapEmit(span, command, true, 'end');
      } catch (e) {
        span.error(e);
        span.stop();

        throw e;
      }

      span.async();

      return command;
    };
  }
}

// noinspection JSUnusedGlobalSymbols
export default new MySQL2Plugin();
