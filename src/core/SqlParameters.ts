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

import config from '../config/AgentConfig';
import Span from '../trace/span/Span';
import Tag from '../Tag';

const toText = (value: any): string => {
  if (typeof value === 'bigint') return value.toString(); // JSON.stringify() throws for a BigInt

  try {
    return `${JSON.stringify(value)}`;
  } catch {
    return Object.prototype.toString.call(value);
  }
};

/**
 * Record the parameter values of a statement, when that is enabled. This never throws, because an error here would stop
 * the query of the application. The drivers also accept a single value instead of an array.
 */
export const tagSqlParameters = (span: Span, values: any): void => {
  if (!config.sqlTraceParameters || !values) return;

  const maxLength = config.sqlParametersMaxLength!;
  const text = (Array.isArray(values) ? values : [values]).map(toText).join(', ');

  span.tag(Tag.dbSqlParameters(`[${text.length > maxLength ? text.slice(0, maxLength) + ' ...' : text}]`));
};
