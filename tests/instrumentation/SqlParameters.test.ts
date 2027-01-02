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

import config from '../../src/config/AgentConfig';
import { tagSqlParameters } from '../../src/core/SqlParameters';

describe('tagSqlParameters', () => {
  const { sqlTraceParameters, sqlParametersMaxLength } = config;

  const record = (values: any): string | undefined => {
    const tags: any[] = [];

    tagSqlParameters({ tag: (tag: any) => tags.push(tag) } as any, values);

    return tags[0]?.val;
  };

  beforeEach(() => {
    config.sqlTraceParameters = true;
    config.sqlParametersMaxLength = 512;
  });

  afterAll(() => {
    Object.assign(config, { sqlTraceParameters, sqlParametersMaxLength });
  });

  it('keeps the format of the values', () => {
    expect(record([1, 'a', null, undefined, true, { b: 2 }])).toBe('[1, "a", null, undefined, true, {"b":2}]');
    expect(record([])).toBe('[]');
  });

  it('never throws', () => {
    const circular: any = {};

    circular.self = circular;

    expect(record([BigInt(10), { id: BigInt(10) }, circular])).toBe('[10, [object Object], [object Object]]');
    expect(record('a')).toBe('["a"]');
    expect(record({ id: 1 })).toBe('[{"id":1}]');
  });

  it('cuts a long text', () => {
    config.sqlParametersMaxLength = 5;

    expect(record(['abcdef'])).toBe('["abcd ...]');
  });

  it('records nothing when it is disabled or without values', () => {
    expect(record(undefined)).toBeUndefined();

    config.sqlTraceParameters = false;

    expect(record([1])).toBeUndefined();
  });
});
