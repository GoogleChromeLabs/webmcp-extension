/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';

import { ButtonUI } from '../../extension/sidepanel/components/ButtonUI.js';
import { IPHPopover } from '../../extension/sidepanel/components/IPHPopover.js';
import { WebMCPToolsDialogue } from '../../extension/sidepanel/components/WebMCPToolsDialogue.js';
import { MarkdownText } from '../../extension/sidepanel/components/MarkdownText.js';
import { ActionLog, formatLogLabel } from '../../extension/sidepanel/components/ActionLog.js';
import { AttachedTab } from '../../extension/sidepanel/components/AttachedTab.js';
import { ActionsChip } from '../../extension/sidepanel/components/ActionsChip.js';
import { TextInput } from '../../extension/sidepanel/components/TextInput.js';
import { Toolbar } from '../../extension/sidepanel/components/Toolbar.js';
import { ChatBubble } from '../../extension/sidepanel/components/ChatBubble.js';
import { ConsentScreen } from '../../extension/sidepanel/screens/ConsentScreen.js';
import { Favicon } from '../../extension/sidepanel/components/Favicon.js';
import { Switch } from '../../extension/sidepanel/components/Switch.js';
import { SettingsScreen } from '../../extension/sidepanel/screens/SettingsScreen.js';
import { AllowToolPermissionCard } from '../../extension/sidepanel/components/AllowToolPermissionCard.js';
import { OnDeviceModelStatus, getCompactingFraction } from '../../extension/sidepanel/components/OnDeviceModelStatus.js';
import { ContextMeter } from '../../extension/sidepanel/components/ContextMeter.js';

test('ButtonUI renders Play Arrow and Square Stop buttons with distinct accessible labels and icons', () => {
  const playHtml = renderToString(
    React.createElement(ButtonUI, {
      variant: 'send',
    })
  );
  assert.ok(playHtml.includes('button-ui'));
  assert.ok(playHtml.includes('aria-label="send"'));
  assert.ok(playHtml.includes('<svg'));

  const stopHtml = renderToString(
    React.createElement(ButtonUI, {
      variant: 'stop',
    })
  );
  assert.ok(stopHtml.includes('button-ui'));
  assert.ok(stopHtml.includes('aria-label="stop"'));
  assert.ok(stopHtml.includes('<svg'));
});

test('IPHPopover renders dark blue IPH card text', () => {
  const html = renderToString(
    React.createElement(IPHPopover, {
      onClose: () => {},
      onViewActions: () => {},
      onGotIt: () => {},
    })
  );

  assert.ok(html.includes('Available WebMCP tools'));
  assert.ok(html.includes('View actions'));
  assert.ok(html.includes('Got it'));
});

test('WebMCPToolsDialogue renders tools count and tools list', () => {
  const html = renderToString(
    React.createElement(WebMCPToolsDialogue, {
      domain: 'example.com',
      toolsCount: 2,
      toolsList: ['Search hotels', 'Filter gym'],
      onClose: () => {},
    })
  );

  assert.ok(html.includes('example.com'));
  assert.ok(html.includes('Search hotels'));
  assert.ok(html.includes('Filter gym'));
});

test('MarkdownText renders the container a reply is streamed into, and nothing without one', () => {
  // The Markdown is parsed into the DOM as it arrives rather than into a
  // string, so the element comes out empty here. What goes in it is covered by
  // markdownText.test.ts, which runs the parser against a document.
  const html = renderToString(React.createElement(MarkdownText, { content: '# Heading 1\n\n- Item 1' }));
  assert.equal(html, '<div class="markdown"></div>');

  assert.equal(renderToString(React.createElement(MarkdownText, { content: '' })), '');
});

test('formatLogLabel formats tool names into human readable labels', () => {
  assert.equal(formatLogLabel('apply_filters'), 'Apply filters');
  assert.equal(formatLogLabel('filter_parameters_for_application'), 'Filter parameters for application');
  assert.equal(formatLogLabel(''), 'Thinking...');
});

test('ActionLog renders initiation, running, and completed states', () => {
  // 1. Initiation
  const initHtml = renderToString(
    React.createElement(ActionLog, {
      status: 'initiation',
    })
  );
  assert.ok(initHtml.includes('Just a sec...'));
  assert.ok(initHtml.includes('action-log__dots'));

  // 2. Running
  const runningHtml = renderToString(
    React.createElement(ActionLog, {
      status: 'running',
      activityLogs: [
        { id: 1, name: 'apply_filters', done: true },
        { id: 2, name: 'search_items', done: false },
      ],
    })
  );
  assert.ok(runningHtml.includes('Apply filters...'));
  assert.ok(runningHtml.includes('action-log__item-check'));
  assert.ok(runningHtml.includes('action-log__item-circle'));

  // 3. Completed: collapsed until the user asks to see the steps
  const completedHtml = renderToString(
    React.createElement(ActionLog, {
      status: 'completed',
      activityLogs: [
        { id: 1, name: 'apply_filters', done: true },
      ],
    })
  );
  assert.ok(completedHtml.includes('Show thinking'));
  assert.ok(completedHtml.includes('aria-expanded="false"'));
  assert.ok(!completedHtml.includes('action-log__item-label'));
});

test('AttachedTab renders domain and tools count label conditionally', () => {
  const openHtml = renderToString(
    React.createElement(AttachedTab, {
      domain: 'example.com',
      toolsCountLabel: '3 tools',
      hasTools: true,
    })
  );

  assert.ok(openHtml.includes('example.com'));
  assert.ok(openHtml.includes('3 tools'));
  assert.ok(openHtml.includes('actions-chip'));

  const noToolsHtml = renderToString(
    React.createElement(AttachedTab, {
      domain: 'example.com',
      toolsCountLabel: '',
      hasTools: false,
    })
  );
  assert.ok(noToolsHtml.includes('example.com'));
  assert.ok(!noToolsHtml.includes('actions-chip'));
});

test('ActionsChip renders label and automation icon', () => {
  const html = renderToString(
    React.createElement(ActionsChip, {
      label: '4 tools',
    })
  );

  assert.ok(html.includes('actions-chip'));
  assert.ok(html.includes('4 tools'));
});

test('TextInput and ChatBubble render cleanly', () => {
  const textHtml = renderToString(
    React.createElement(TextInput, {
      value: 'Hello Agent',
      placeholder: 'Ask Agent anything',
      onChange: () => {},
    })
  );
  assert.ok(textHtml.includes('Hello Agent'));

  const bubbleHtml = renderToString(
    React.createElement(ChatBubble, {
      showTab: true,
      tabProps: { domain: 'example.com', toolsCountLabel: '2 tools', hasTools: true },
      textProps: { value: 'test', onChange: () => {} },
      toolbarProps: { actionVariant: 'send' },
    })
  );
  assert.ok(bubbleHtml.includes('chat-bubble'));
  assert.ok(bubbleHtml.includes('example.com'));
});

test('ConsentScreen renders feature cards, disclaimers, and action buttons', () => {
  const html = renderToString(
    React.createElement(ConsentScreen, {
      onGotIt: () => {},
      onClose: () => {},
    })
  );

  assert.ok(html.includes('Reach your goals, faster'));
  assert.ok(html.includes('Use it on trusted sites'));
  assert.ok(html.includes('Stay in control'));
  assert.ok(html.includes('Terms &amp; Notices'));
  assert.ok(html.includes('Got it'));
  assert.ok(html.includes('Close'));
});

test('Favicon renders customSrc and fallback gracefully', () => {
  const customHtml = renderToString(
    React.createElement(Favicon, {
      customSrc: 'https://example.com/icon.png',
    })
  );
  assert.ok(customHtml.includes('https://example.com/icon.png'));
  assert.ok(customHtml.includes('fav__img'));

  const fallbackHtml = renderToString(React.createElement(Favicon));
  assert.ok(fallbackHtml.includes('data:image/svg+xml'));
});

test('ActionLog renders aria-expanded and aria-controls for accessibility', () => {
  const html = renderToString(
    React.createElement(ActionLog, {
      status: 'completed',
      activityLogs: [
        { id: 1, name: 'search_items', done: true },
      ],
    })
  );

  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('aria-controls='));
});

test('Switch renders checked and unchecked states with accessibility attributes', () => {
  const checkedHtml = renderToString(
    React.createElement(Switch, {
      checked: true,
      onChange: () => { },
      'aria-label': 'Test Switch',
    })
  );
  assert.ok(checkedHtml.includes('cdds-switch--checked'));
  assert.ok(checkedHtml.includes('role="switch"'));
  assert.ok(checkedHtml.includes('aria-checked="true"'));
  assert.ok(checkedHtml.includes('aria-label="Test Switch"'));

  const uncheckedHtml = renderToString(
    React.createElement(Switch, {
      checked: false,
      onChange: () => { },
      'aria-label': 'Test Switch',
    })
  );
  assert.ok(!uncheckedHtml.includes('cdds-switch--checked'));
  assert.ok(uncheckedHtml.includes('aria-checked="false"'));
});

test('SettingsScreen renders header, permissions section, sensitive action alerts, and switch', () => {
  const html = renderToString(
    React.createElement(SettingsScreen, {
      sensitiveActionAlerts: true,
      onToggleSensitiveActionAlerts: () => { },
      onDeviceModel: false,
      onToggleOnDeviceModel: () => { },
      onDeviceModelSupported: true,
      onClose: () => { },
    })
  );

  assert.ok(html.includes('Settings'));
  assert.ok(html.includes('Permissions'));
  assert.ok(html.includes('Sensitive action alerts'));
  assert.ok(html.includes('Get a prompt before tools make changes to your data or accounts'));
  assert.ok(html.includes('Tools'));
  assert.ok(html.includes('Code mode'));
  assert.ok(html.includes('aria-label="Code mode"'));
  assert.ok(html.includes('aria-label="Close settings"'));
  assert.ok(html.includes('cdds-switch--checked'));
});

test('SettingsScreen reflects Code mode state and locks it while a response is in progress', () => {
  const enabledHtml = renderToString(
    React.createElement(SettingsScreen, {
      sensitiveActionAlerts: false,
      onToggleSensitiveActionAlerts: () => { },
      onDeviceModel: false,
      onToggleOnDeviceModel: () => { },
      onDeviceModelSupported: false,
      codeMode: true,
      onToggleCodeMode: () => { },
      responseInProgress: true,
      onClose: () => { },
    })
  );

  assert.match(enabledHtml, /aria-checked="true"[^>]*aria-label="Code mode"|aria-label="Code mode"[^>]*aria-checked="true"/);
  assert.ok(enabledHtml.includes('Can be changed once the current response has finished.'));
  assert.match(enabledHtml, /aria-label="Code mode"[^>]*aria-disabled="true"/);
});

test('AllowToolPermissionCard renders shield icon, title, tool details, and allow/deny buttons', () => {
  const html = renderToString(
    React.createElement(AllowToolPermissionCard, {
      toolName: 'book_table',
      toolDescription: 'Books a restaurant reservation at the selected time.',
      onAllow: () => { },
      onDeny: () => { },
    })
  );

  assert.ok(html.includes('Allow tool actions'));
  assert.ok(html.includes('Let this tool complete task for you'));
  assert.ok(html.includes('book_table'));
  assert.ok(html.includes('Books a restaurant reservation at the selected time.'));
  assert.ok(html.includes('Don’t allow'));
  assert.ok(html.includes('Allow'));
});

test('Toolbar renders settings gear button when onSettingsClick is provided', () => {
  const withSettingsHtml = renderToString(
    React.createElement(Toolbar, {
      actionVariant: 'live',
      onSettingsClick: () => { },
    })
  );
  assert.ok(withSettingsHtml.includes('toolbar__settings-btn'));
  assert.ok(withSettingsHtml.includes('aria-label="Settings"'));

  const withoutSettingsHtml = renderToString(
    React.createElement(Toolbar, {
      actionVariant: 'live',
    })
  );
  assert.ok(!withoutSettingsHtml.includes('toolbar__settings-btn'));
});

test('ChatBubble renders AllowToolPermissionCard when permissionProps is passed', () => {
  const permissionBubbleHtml = renderToString(
    React.createElement(ChatBubble, {
      showTab: true,
      tabProps: { domain: 'restaurant.com', toolsCountLabel: '1 tool', hasTools: true },
      permissionProps: {
        toolName: 'create_reservation',
        toolDescription: 'Create dinner booking',
        onAllow: () => { },
        onDeny: () => { },
      },
    })
  );

  assert.ok(permissionBubbleHtml.includes('chat-bubble--permission'));
  assert.ok(permissionBubbleHtml.includes('restaurant.com'));
  assert.ok(permissionBubbleHtml.includes('Allow tool actions'));
  assert.ok(permissionBubbleHtml.includes('create_reservation'));
  assert.ok(permissionBubbleHtml.includes('Create dinner booking'));
  assert.ok(!permissionBubbleHtml.includes('chat-bubble__input-field'));
});

test('ActionLog renders Waiting for permission state with atom logo and header', () => {
  const html = renderToString(
    React.createElement(ActionLog, {
      status: 'permission',
      statusText: 'Waiting for permission',
      activityLogs: [
        { id: 1, name: 'delete_account', done: false },
      ],
    })
  );

  assert.ok(html.includes('Waiting for permission'));
  assert.ok(html.includes('Delete account'));
});

test('OnDeviceModelStatus renders its download and compacting elements hidden until they are needed', () => {
  const html = renderToString(React.createElement(OnDeviceModelStatus));

  assert.match(html, /<p class="model-status__hint" hidden="">/);
  assert.match(html, /<button type="button" class="model-status__btn" hidden="">Download model<\/button>/);
  assert.match(html, /<progress class="model-status__progress" aria-label="On-device model download" hidden="">/);
  assert.match(html, /<div class="model-status__compacting" hidden="">/);
});

test('the compacting progress bar fills from the status, and is indeterminate without a count', () => {
  assert.equal(getCompactingFraction('Compacting message 3 of 12…'), 0.25);
  assert.equal(getCompactingFraction('Compacting message 12 of 12…'), 1);
  assert.equal(getCompactingFraction('Compacting the conversation…'), null);
  assert.equal(getCompactingFraction('Compacting message 1 of 0…'), null);
});

test('ContextMeter shows the share of the context in use, with the token counts for assistive technology', () => {
  const html = renderToString(React.createElement(ContextMeter, { used: 2107, window: 9216 }));
  // Named by its visible label.
  const id = /<label for="([^"]+)" class="context-meter__name">Context window<\/label>/.exec(html)?.[1];
  assert.ok(id, html);
  assert.ok(html.includes(`<meter id="${id}" class="context-meter__bar" min="0" max="9216" value="2107"`), html);
  assert.ok(!html.includes('aria-label'));
  assert.match(html, /aria-valuetext="23%, 2,107 of 9,216 tokens"/);
  assert.match(html, />23%<\/span>/);

  // Past the window, it stays at full.
  assert.match(renderToString(React.createElement(ContextMeter, { used: 9500, window: 9216 })), />100%<\/span>/);
  // Without a window to measure against, nothing.
  assert.equal(renderToString(React.createElement(ContextMeter, { used: 0, window: 0 })), '');
});

test('ActionLog can stay in the page while hidden', () => {
  const props = {
    status: 'completed' as const,
    activityLogs: [{ id: 1, name: 'search_location', done: true }],
  };
  const hidden = renderToString(React.createElement(ActionLog, { ...props, hidden: true }));
  assert.match(hidden, /^<div class="action-log" hidden="">/);
  assert.ok(hidden.includes('Show thinking'));

  const shown = renderToString(React.createElement(ActionLog, props));
  assert.match(shown, /^<div class="action-log">/);
});
