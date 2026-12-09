/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSmokeSession, smokeSkipReason, type SmokeSessionContext } from './chromeHarness.js';
import { createSequentialSteps } from './sequentialSteps.js';
import {
  clickOrThrow,
  closeSettings,
  openSettings,
  readExecutedTools,
  readPermissionCard,
  submitPromptInSidebar,
  waitForExecutedToolCount,
  SELECTORS,
  SIDEBAR_POLLING,
} from './sidePanelHelpers.js';
import { NAMED_TOOLS, type FunctionResponse, type SmokeServer } from './smokeServer.js';

const CHAT_ID = 'smoke-codemode-1';

function lastFunctionResponse(server: SmokeServer): FunctionResponse {
  const responses = server.chatRequests.at(-1)?.toolResponses ?? [];
  assert.equal(responses.length, 1, 'Expected the last chat turn to carry one tool response');
  return responses[0].functionResponse;
}

async function waitForReply(session: SmokeSessionContext, reply: string): Promise<void> {
  await session.sidebar.waitForFunction(
    (selectors, text) =>
      !document.querySelector(selectors.permissionCard) &&
      Boolean(document.querySelector(selectors.composerInput)) &&
      document.body.innerText.includes(text),
    SIDEBAR_POLLING,
    SELECTORS,
    reply
  );
}

/**
 * Verifies WebMCP code mode end-to-end in Chrome: the Settings switch,
 * `SandboxedFrameExecutor` (manifest sandbox page + V8 worker), `chromeTabSource`,
 * mid-script permission prompts, and cross-document navigation.
 */
describe('Smoke — WebMCP Code Mode', { skip: smokeSkipReason(), timeout: 60_000 }, () => {
  let session: SmokeSessionContext;
  const step = createSequentialSteps({
    afterEachStep: () =>
      assert.equal(session.server.pendingReplyCount(), 0, 'Every queued model reply should have been used'),
  });

  before(async () => {
    session = await createSmokeSession({ dismissConsent: true });
  });

  after(async () => {
    await session?.close();
  });

  step('enabling Code mode in Settings persists it and resets an existing chat', async () => {
    const { server, sidebar } = session;

    server.enqueueReplies({ chatId: 'classic-chat', text: 'Classic reply.' });
    await submitPromptInSidebar(sidebar, 'Hello before code mode');
    await waitForReply(session, 'Classic reply.');

    await openSettings(sidebar);
    await sidebar.waitForFunction(
      (sel) => document.querySelector(sel)?.getAttribute('aria-checked') === 'false',
      SIDEBAR_POLLING,
      SELECTORS.codeModeSwitch
    );
    await clickOrThrow(sidebar, SELECTORS.codeModeSwitch);
    await sidebar.waitForFunction(
      (sel) => document.querySelector(sel)?.getAttribute('aria-checked') === 'true',
      SIDEBAR_POLLING,
      SELECTORS.codeModeSwitch
    );
    assert.equal(await sidebar.evaluate(() => localStorage.getItem('codeMode')), 'true');
    await closeSettings(sidebar);

    await server.waitForResetRequest();
    assert.equal(server.resetRequests.at(-1)?.chatId, 'classic-chat');
    await sidebar.waitForSelector('#welcomeCard');
  });

  step('runs a sandboxed V8 script chaining read-only and write tools with a mid-script permission prompt', async () => {
    const { server, page, sidebar } = session;
    const reply = 'Booked WM101 to Tokyo.';

    server.enqueueReplies(
      {
        chatId: CHAT_ID,
        text: '',
        functionCalls: [
          {
            id: 'call_cm_chain',
            name: 'webmcp_execute',
            args: {
              code: `
                const { flights } = await tools.get_flights({ destination: "Tokyo" });
                const booking = await tools.book_flight({ flightCode: flights[0].code });
                return { flight: flights[0].code, confirmation: booking.confirmationCode };
              `,
            },
          },
        ],
      },
      { chatId: CHAT_ID, text: reply }
    );

    const requestIdx = server.chatRequests.length;
    await submitPromptInSidebar(sidebar, 'Find a flight to Tokyo and book it');

    // Read-only get_flights runs immediately; book_flight pauses the V8 worker to ask permission.
    const card = await readPermissionCard(sidebar);
    assert.equal(card.toolName, NAMED_TOOLS.bookFlight.name);
    assert.deepEqual(await readExecutedTools(page), [
      { name: NAMED_TOOLS.getFlights.name, args: { destination: 'Tokyo' } },
    ]);

    const initialDecls = server.chatRequests[requestIdx].tools ?? [];
    assert.deepEqual(initialDecls.map((t) => t.name), ['webmcp_api', 'webmcp_execute']);
    assert.ok(initialDecls[1].description.includes(NAMED_TOOLS.getFlights.name));

    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await waitForReply(session, reply);

    assert.deepEqual(await waitForExecutedToolCount(page, 2), [
      { name: NAMED_TOOLS.getFlights.name, args: { destination: 'Tokyo' } },
      { name: NAMED_TOOLS.bookFlight.name, args: { flightCode: 'WM101' } },
    ]);
    const out = String(lastFunctionResponse(server).response.result);
    assert.ok(out.includes('CONF-WM101'), out);

    await clickOrThrow(sidebar, 'button.action-log__header');
    await sidebar.waitForSelector('.action-log__item-label');
    const labels = await sidebar.$$eval('.action-log__item-label', (els) => els.map((e) => e.textContent?.trim()));
    assert.deepEqual(labels, ['Run code', 'Get flights', 'Book flight']);
  });

  step('enforces same-origin navigation and updates tool declarations across cross-document navigation', async () => {
    const { server, page, sidebar } = session;
    const reply = 'Navigated to the hotel page.';

    server.enqueueReplies(
      {
        chatId: CHAT_ID,
        text: '',
        functionCalls: [
          {
            id: 'call_cm_nav',
            name: 'webmcp_execute',
            args: {
              code: `
                let crossOriginError = null;
                try { await browser.goto(${JSON.stringify(`${server.frameBaseUrl}/frame-tool`)}); }
                catch (e) { crossOriginError = e.name; }
                await browser.goto("/long-description");
                const pageTools = (await browser.tools()).map((t) => t.name);
                return { crossOriginError, pageTools, url: await browser.url() };
              `,
            },
          },
        ],
      },
      { chatId: CHAT_ID, text: reply }
    );

    await submitPromptInSidebar(sidebar, 'Open the hotel page');
    await waitForReply(session, reply);

    assert.ok(page.url().endsWith('/long-description'), `Unexpected page URL: ${page.url()}`);
    const out = String(lastFunctionResponse(server).response.result);
    assert.ok(out.includes('"crossOriginError": "NavigationDeniedError"'), out);
    assert.ok(out.includes('"book_hotel"'), out);
    assert.ok(out.includes('Page navigated:'), out);
    assert.ok(out.includes('Updated API:'), out);

    const followUpDesc = server.chatRequests.at(-1)?.tools?.find((t) => t.name === 'webmcp_execute')?.description ?? '';
    assert.ok(followUpDesc.includes('book_hotel') && followUpDesc.includes('KnownPages'), followUpDesc);
  });
});
