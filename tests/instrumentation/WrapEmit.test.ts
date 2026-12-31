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

import { EventEmitter } from 'events';
import { wrapEmit } from '../../src/core/SwPlugin';
import { Component } from '../../src/trace/Component';
import ContextManager from '../../src/trace/context/ContextManager';

describe('wrapEmit', () => {
  it('leaves no span active when the stop event comes again', () => {
    const span = ContextManager.current.newExitSpan('/test', Component.HTTP);
    const emitter = new EventEmitter();
    const active: any[] = [];

    span.start();
    wrapEmit(span, emitter, true, 'end');
    span.async();
    emitter.on('end', () => active.push(ContextManager.currentSpan));

    for (let i = 0; i < 2; i++) {
      emitter.emit('end');
      expect(ContextManager.currentSpan).toBeUndefined();
    }

    // a listener still belongs to the trace after the span has stopped
    expect(active).toEqual([span, span]);
  });
});
