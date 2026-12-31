import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const asset = (name) => readFileSync(new URL('../worker/public/' + name, import.meta.url), 'utf8');
const logger = asset('app-health-log.js');
const project = asset('fleet-engagement.js').match(/tracker\.dataset\.project = '([^']+)'/)[1];
const ignoreKey = 'h:' + project + ':ignore';

function mount() {
  const calls = [], handlers = {}, preferences = new Map();
  const on = (name, handler) => { handlers[name] = handler; };
  const browser = {
    localStorage: {getItem: key => preferences.get(key)},
    addEventListener: on,
    document: {addEventListener: on, visibilityState: 'visible'},
    crypto: {randomUUID: () => 'id'},
    location: {pathname: '/'},
    navigator: {sendBeacon: () => calls.push('beacon')},
    fetch: async () => calls.push('fetch'),
    Blob,
  };
  browser.window = browser;
  runInNewContext(logger, browser);
  return {browser, calls, handlers, preferences};
}

test('the tracker project opt-out suppresses all logs before and after SDK load', () => {
  const {browser, handlers, calls, preferences} = mount();
  preferences.set(ignoreKey, '1');
  handlers.submit({target: {tagName: 'FORM', id: 'form'}});
  handlers.click({target: {closest: () => ({getAttribute: () => 'choice'})}});
  handlers.error({message: 'failed'});
  handlers.unhandledrejection({reason: 'failure'});
  browser.appHealthLog('recommendation.result_shown');
  browser.document.visibilityState = 'hidden';
  browser.appHealthLog('recommendation.feedback_saved');
  assert.deepEqual(calls, []);
  preferences.delete(ignoreKey);
  browser.appHealthLog('recommendation.result_shown');
  assert.deepEqual(calls, ['beacon']);
  browser.document.visibilityState = 'visible';
  preferences.set('h:another-project:ignore', '1');
  handlers.error({message: 'normal'});
  assert.deepEqual(calls, ['beacon', 'fetch']);
});

test('in-memory opt-out is respected when localStorage is unavailable', () => {
  const {browser, calls} = mount();
  browser.appHealth = {isIgnored: () => true};
  Object.defineProperty(browser, 'localStorage', {get() {throw new Error('blocked');}});
  browser.appHealthLog('composition.failed');
  assert.deepEqual(calls, []);
  browser.appHealth.isIgnored = () => false;
  browser.appHealthLog('composition.failed');
  assert.deepEqual(calls, ['fetch']);
});
