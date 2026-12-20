import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Field, SelectMenu } from '../../src/components/ui.tsx';
import { ErrorBoundary } from '../../src/components/ErrorBoundary.tsx';

test('Field labels native inputs with a matching htmlFor and keeps action buttons outside label', () => {
  const html = renderToStaticMarkup(React.createElement(Field, { label: '模型名称', hint: '输入模型 ID', required: true, action: React.createElement('button', { type: 'button' }, '读取模型') }, React.createElement('div', null, React.createElement('input', { id: 'model-name' }))));
  assert.match(html, /^<div class="form-field/);
  assert.match(html, /<label[^>]+for="model-name"/);
  assert.match(html, /<input[^>]+id="model-name"[^>]+aria-labelledby="[^"]+"[^>]+aria-describedby="[^"]+"/);
  assert.doesNotMatch(html, /<label[^>]*>[^]*?<button[^]*?<\/label>/);
});

test('SelectMenu receives its Field accessible label without nesting its trigger in a label', () => {
  const html = renderToStaticMarkup(React.createElement(Field, { label: '模型选择' }, React.createElement(SelectMenu, { value: 'first', onChange() {}, options: [{ value: 'first', label: 'First model' }] })));
  const labelId = html.match(/<label id="([^"]+)"/)[1];
  assert.ok(html.includes(`aria-labelledby="${labelId}" aria-haspopup="listbox"`));
  assert.match(html, /<button[^>]+class="select-trigger"/);
  assert.doesNotMatch(html, /<label[^>]*>[^]*?<button[^]*?<\/label>/);
});

test('ErrorBoundary renders a recovery path after a render or lazy-loading failure', () => {
  const boundary = new ErrorBoundary({ children: React.createElement('span', null, 'content') });
  boundary.state = ErrorBoundary.getDerivedStateFromError(new Error('fixture'));
  const html = renderToStaticMarkup(boundary.render());
  assert.match(html, /role="alert"/);
  assert.match(html, /重新加载/);
  assert.match(html, /href="\/"/);
  assert.doesNotMatch(html, /fixture/);
});
