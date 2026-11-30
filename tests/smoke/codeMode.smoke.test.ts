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
  waitForSidebarText,
  SELECTORS,
  SIDEBAR_POLLING,
} from './sidePanelHelpers.js';
import { type FunctionResponse, type SmokeServer } from './smokeServer.js';

const CHAT_ID = 'smoke-codemode-1';

/** The single tool response carried by the most recent `/api/chat` request. */
function lastFunctionResponse(server: SmokeServer): FunctionResponse {
  const last = server.chatRequests.at(-1);
  const responses = last?.toolResponses ?? [];
  assert.equal(responses.length, 1, 'Expected the last chat turn to carry exactly one tool response');
  return responses[0].functionResponse;
}

/** Waits until no permission card is open, the composer is back, and `reply` is visible. */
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
 * End-to-end verification of WebMCP code mode (`@swissspidy/webmcp-codemode`)
 * inside a real Chrome browser with the built MV3 extension, exercising:
 * - Settings toggle persistence and chat reset
 * - `SandboxedFrameExecutor` (manifest sandbox page + dedicated V8 worker)
 * - `chromeTabSource` (`chrome.scripting`, `chrome.webNavigation`, `document.modelContext`)
 * - Multi-tool chaining, write/consequential permission prompts mid-script
 * - Cross-document navigation and late-registering tools inside one script
 * - Same-origin navigation restriction, sandbox CSP isolation, outputSchema, and spotlighting
 */
describe('Smoke — WebMCP Code Mode', { skip: smokeSkipReason(), timeout: 90_000 }, () => {
  let session: SmokeSessionContext;
  const step = createSequentialSteps({
    afterEachStep: () =>
      assert.equal(session.server.pendingReplyCount(), 0, 'Every queued model reply should have been used'),
  });

  before(async () => {
    session = await createSmokeSession({ dismissConsent: true, testPage: '/codemode-shop' });
  });

  after(async () => {
    await session?.close();
  });

  step('enabling Code mode in Settings persists it and resets an existing chat', async () => {
    const { server, sidebar } = session;

    // Start a classic chat first so toggling Code mode proves it resets the session.
    const classicReply = 'Classic mode greeting.';
    server.enqueueReplies({ chatId: 'classic-before-toggle', text: classicReply });
    await submitPromptInSidebar(sidebar, 'Hello before code mode');
    await waitForReply(session, classicReply);
    assert.ok(
      server.chatRequests[0].tools?.some((t) => t.name === '_0_search_items'),
      'Classic mode should declare frame-prefixed page tools'
    );

    await openSettings(sidebar);
    await sidebar.waitForFunction(
      (selector) => document.querySelector(selector)?.getAttribute('aria-checked') === 'false',
      SIDEBAR_POLLING,
      SELECTORS.codeModeSwitch
    );
    assert.equal(await sidebar.evaluate(() => localStorage.getItem('codeMode')), null);

    await clickOrThrow(sidebar, SELECTORS.codeModeSwitch);
    await sidebar.waitForFunction(
      (selector) => document.querySelector(selector)?.getAttribute('aria-checked') === 'true',
      SIDEBAR_POLLING,
      SELECTORS.codeModeSwitch
    );
    assert.equal(await sidebar.evaluate(() => localStorage.getItem('codeMode')), 'true');
    await closeSettings(sidebar);

    await server.waitForResetRequest();
    assert.equal(server.resetRequests.at(-1)?.chatId, 'classic-before-toggle');
    await sidebar.waitForSelector('#welcomeCard');
  });

  step('runs a sandboxed V8 script chaining read-only and write tools with mid-script permission prompt', async () => {
    const { server, page, sidebar } = session;
    const reply = 'Reserved Burr grinder for $129.';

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
                const matches = await tools.search_items({ query: "grinder" });
                const cheapest = matches.sort((a, b) => a.price - b.price)[0];
                console.log("cheapest:", cheapest.name);
                const reservation = await tools.reserve_item({ id: cheapest.id });
                return { cheapest, reservation };
              `,
            },
          },
        ],
      },
      { chatId: CHAT_ID, text: reply }
    );

    const requestCountBefore = server.chatRequests.length;
    await submitPromptInSidebar(sidebar, 'Find the cheapest grinder and reserve it');

    // The read-only search_items runs immediately, then reserve_item pauses the
    // running V8 worker and surfaces the side panel permission prompt.
    const card = await readPermissionCard(sidebar);
    assert.equal(card.title, 'Allow tool actions');
    assert.equal(card.toolName, 'reserve_item');
    assert.equal(card.isConsequential, false);
    assert.ok(card.alwaysAllowText?.includes('Allow on 127.0.0.1'));

    const executedBeforeAllow = await readExecutedTools(page);
    assert.deepEqual(executedBeforeAllow, [{ name: 'search_items', args: { query: 'grinder' } }]);

    // Verify the initial request declared webmcp_api and webmcp_execute with the page's TypeScript API.
    const firstCodeModeReq = server.chatRequests[requestCountBefore];
    assert.deepEqual(
      firstCodeModeReq.tools?.map((t) => t.name),
      ['webmcp_api', 'webmcp_execute']
    );
    const execDesc = firstCodeModeReq.tools?.[1].description ?? '';
    assert.ok(execDesc.includes('search_items'), 'webmcp_execute description should embed search_items API');
    assert.ok(execDesc.includes('reserve_item'), 'webmcp_execute description should embed reserve_item API');
    assert.ok(execDesc.includes('open_checkout'), 'webmcp_execute description should embed open_checkout API');

    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await waitForReply(session, reply);

    const executedAfterAllow = await waitForExecutedToolCount(page, 2);
    assert.deepEqual(executedAfterAllow, [
      { name: 'search_items', args: { query: 'grinder' } },
      { name: 'reserve_item', args: { id: 2 } },
    ]);

    const response = lastFunctionResponse(server);
    assert.equal(response.id, 'call_cm_chain');
    assert.equal(response.name, 'webmcp_execute');
    assert.equal(response.response.error, undefined);
    const text = String(response.response.result);
    assert.ok(text.includes('"name": "Burr grinder"'), text);
    assert.ok(text.includes('"reserved": true'), text);
    assert.ok(text.includes('cheapest: Burr grinder'), text);

    // Expanding the ActionLog lists the script run and every page tool it called.
    await clickOrThrow(sidebar, 'button.action-log__header');
    await sidebar.waitForSelector('.action-log__item-label');
    const labels = await sidebar.$$eval('.action-log__item-label', (items) =>
      items.map((el) => el.textContent?.trim() || '')
    );
    assert.deepEqual(labels, ['Run code', 'Search items', 'Reserve item']);
  });

  step('survives a cross-document navigation and waits for late-registering tools in a single script', async () => {
    const { server, page, sidebar } = session;
    const reply = 'Checkout is ready for Burr grinder.';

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
                const nav = await tools.open_checkout({ item: "Burr grinder" });
                // /codemode-checkout registers get_checkout after a 150 ms hydration delay.
                const checkout = await tools.get_checkout();
                return { nav, checkout, url: await browser.url() };
              `,
            },
          },
        ],
      },
      { chatId: CHAT_ID, text: reply }
    );

    await submitPromptInSidebar(sidebar, 'Open checkout for Burr grinder and verify it');
    await waitForReply(session, reply);

    assert.ok(
      page.url().includes('/codemode-checkout?item=Burr%20grinder'),
      `Expected tab to navigate to checkout, got: ${page.url()}`
    );

    const response = lastFunctionResponse(server);
    assert.equal(response.id, 'call_cm_nav');
    assert.equal(response.response.error, undefined);
    const text = String(response.response.result);
    assert.ok(text.includes('"navigated": true'), text);
    assert.ok(text.includes('"item": "Burr grinder"'), text);
    assert.ok(text.includes('"ready": true'), text);
    assert.ok(text.includes('Page navigated:'), text);
    assert.ok(text.includes('Updated API:'), text);
    assert.ok(text.includes('get_checkout'), text);
    assert.ok(text.includes('confirm_order'), text);

    // The follow-up turn's tool declarations reflect the new page AND remember /codemode-shop in KnownPages.
    const followUp = server.chatRequests.at(-1)!;
    const execDesc = followUp.tools?.find((t) => t.name === 'webmcp_execute')?.description ?? '';
    assert.ok(execDesc.includes('get_checkout'), execDesc);
    assert.ok(execDesc.includes('KnownPages'), execDesc);
    assert.ok(execDesc.includes('/codemode-shop'), execDesc);
  });

  step('enforces same-origin navigation, sandbox isolation, consequential denial, outputSchema, spotlighting, and webmcp_api', async () => {
    const { server, page, sidebar } = session;
    const crossOriginUrl = `${server.frameBaseUrl}/frame-tool`;

    // 1. Navigate back to /codemode-shop (same origin allowed), verify cross-origin goto is denied,
    //    and verify sandboxed V8 worker isolation (null origin, no chrome/document, fetch blocked by CSP).
    const isolationReply = 'Verified navigation boundary and sandbox isolation.';
    server.enqueueReplies(
      {
        chatId: CHAT_ID,
        text: '',
        functionCalls: [
          {
            id: 'call_cm_security',
            name: 'webmcp_execute',
            args: {
              code: `
                let crossOriginError = null;
                try {
                  await browser.goto(${JSON.stringify(crossOriginUrl)});
                } catch (e) {
                  crossOriginError = e.name;
                }
                let fetchError = null;
                try {
                  await fetch(${JSON.stringify(`${server.baseUrl}/codemode-shop`)});
                } catch (e) {
                  fetchError = e.name;
                }
                await browser.goto("/codemode-shop");
                return {
                  crossOriginError,
                  fetchError,
                  origin: self.origin,
                  hasChrome: typeof chrome !== "undefined",
                  hasDocument: typeof document !== "undefined",
                  url: await browser.url(),
                };
              `,
            },
          },
        ],
      },
      { chatId: CHAT_ID, text: isolationReply }
    );

    await submitPromptInSidebar(sidebar, 'Check sandbox isolation and return to shop');
    await waitForReply(session, isolationReply);

    const secOut = String(lastFunctionResponse(server).response.result);
    assert.ok(secOut.includes('"crossOriginError": "NavigationDeniedError"'), secOut);
    assert.ok(secOut.includes('"fetchError": "TypeError"'), secOut);
    assert.ok(secOut.includes('"origin": "null"'), secOut);
    assert.ok(secOut.includes('"hasChrome": false'), secOut);
    assert.ok(secOut.includes('"hasDocument": false'), secOut);
    assert.ok(page.url().endsWith('/codemode-shop'), `Expected tab back on /codemode-shop, got ${page.url()}`);

    // 2. Consequential tool prompts with red card and no session grant; denying throws ToolDeniedError.
    const denyReply = 'Did not delete order 99.';
    server.enqueueReplies(
      {
        chatId: CHAT_ID,
        text: '',
        functionCalls: [
          {
            id: 'call_cm_delete',
            name: 'webmcp_execute',
            args: {
              code: `
                try {
                  await tools.delete_order({ id: 99 });
                  return "deleted";
                } catch (e) {
                  return e.name + ": " + e.message;
                }
              `,
            },
          },
        ],
      },
      { chatId: CHAT_ID, text: denyReply }
    );

    await submitPromptInSidebar(sidebar, 'Delete order 99');
    const card = await readPermissionCard(sidebar);
    assert.equal(card.isConsequential, true);
    assert.equal(card.toolName, 'delete_order');
    assert.equal(card.alwaysAllowText, null);
    await clickOrThrow(sidebar, SELECTORS.permissionDeny);
    await waitForReply(session, denyReply);

    const denyOut = String(lastFunctionResponse(server).response.result);
    assert.match(denyOut, /ToolDeniedError/);
    const executedOnShop = await readExecutedTools(page);
    assert.equal(
      executedOnShop.some((call) => call.name === 'delete_order'),
      false,
      'Denied delete_order must never execute on the page'
    );

    // 3. outputSchema enforcement when the browser exposes Tool.outputSchema (Chrome 159+).
    const supportsOutputSchema = await page.evaluate(async () => {
      const tools = (await document.modelContext?.getTools()) ?? [];
      return tools.some((tool) => 'outputSchema' in tool && tool.outputSchema != null);
    });
    if (supportsOutputSchema) {
      const schemaReply = 'Schema mismatch caught.';
      server.enqueueReplies(
        {
          chatId: CHAT_ID,
          text: '',
          functionCalls: [
            {
              id: 'call_cm_schema',
              name: 'webmcp_execute',
              args: { code: 'return await tools.broken_schema();' },
            },
          ],
        },
        { chatId: CHAT_ID, text: schemaReply }
      );

      await submitPromptInSidebar(sidebar, 'Run broken schema tool');
      await waitForReply(session, schemaReply);
      const schemaResp = lastFunctionResponse(server).response;
      assert.equal(schemaResp.result, undefined);
      assert.match(schemaResp.error ?? '', /does not match the tool's output schema/);
    }

    // 4. Concurrent Promise.all write calls serialize prompts; "Allow for this chat" on the first waives the second.
    const concurrentReply = 'Reserved both items concurrently.';
    server.enqueueReplies(
      {
        chatId: CHAT_ID,
        text: '',
        functionCalls: [
          {
            id: 'call_cm_concurrent',
            name: 'webmcp_execute',
            args: {
              code: `
                const [first, second] = await Promise.all([
                  tools.reserve_item({ id: 1 }),
                  tools.reserve_item({ id: 3 }),
                ]);
                return [first.item, second.item];
              `,
            },
          },
        ],
      },
      { chatId: CHAT_ID, text: concurrentReply }
    );

    await submitPromptInSidebar(sidebar, 'Reserve items 1 and 3');
    const grantCard = await readPermissionCard(sidebar);
    assert.equal(grantCard.toolName, 'reserve_item');
    assert.notEqual(grantCard.alwaysAllowText, null);
    await clickOrThrow(sidebar, SELECTORS.permissionAlwaysAllow);
    await waitForReply(session, concurrentReply);

    const concurrentOut = String(lastFunctionResponse(server).response.result);
    assert.ok(concurrentOut.includes('"Pour-over kettle"'), concurrentOut);
    assert.ok(concurrentOut.includes('"Espresso grinder"'), concurrentOut);

    // 5. Untrusted tool output is usable in JS, then Base64-spotlighted on return to the model.
    const reviewReply = 'Reviews summarized safely.';
    server.enqueueReplies(
      {
        chatId: CHAT_ID,
        text: '',
        functionCalls: [
          {
            id: 'call_cm_reviews',
            name: 'webmcp_execute',
            args: {
              code: `
                const reviews = await tools.read_reviews();
                return { count: reviews.length, author: reviews[0].author, upper: reviews[0].text.slice(0, 14).toUpperCase() };
              `,
            },
          },
        ],
      },
      { chatId: CHAT_ID, text: reviewReply }
    );

    await submitPromptInSidebar(sidebar, 'Summarize reviews');
    await waitForReply(session, reviewReply);
    const rawReviewResult = String(lastFunctionResponse(server).response.result);
    assert.ok(!rawReviewResult.includes('GREAT GRINDER!'), 'Untrusted script output must be Base64-encoded');
    const decodedReviews = Buffer.from(rawReviewResult, 'base64').toString('utf8');
    assert.ok(decodedReviews.includes('"upper": "GREAT GRINDER!"'), decodedReviews);

    // 6. webmcp_api returns the current page's declarations without prompting.
    const apiReply = 'Listed current tools.';
    server.enqueueReplies(
      {
        chatId: CHAT_ID,
        text: '',
        functionCalls: [{ id: 'call_cm_api', name: 'webmcp_api', args: {} }],
      },
      { chatId: CHAT_ID, text: apiReply }
    );

    await submitPromptInSidebar(sidebar, 'What tools are on this page?');
    await waitForSidebarText(sidebar, apiReply);
    const apiResult = String(lastFunctionResponse(server).response.result);
    assert.ok(apiResult.includes('search_items'), apiResult);
    assert.ok(apiResult.includes('KnownPages'), apiResult);
  });
});
