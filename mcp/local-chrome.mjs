import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export function localChromeCandidates() {
  if (process.env.MEME_LAB_CHROMIUM_PATH) return [process.env.MEME_LAB_CHROMIUM_PATH];
  return process.platform === 'darwin'
    ? [macChrome, 'chromium']
    : ['google-chrome', 'chromium', 'chromium-browser'];
}

export function localChromeArguments(directory) {
  return [
    '--headless', '--disable-background-networking', '--disable-component-update',
    '--disable-extensions', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${join(directory, 'profile')}`,
  ];
}

export function localChromeEnvironment(directory) {
  const keys = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'WINDIR'];
  const env = Object.fromEntries(keys.flatMap((key) =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]],
  ));
  env.TMPDIR = directory;
  return env;
}

async function launchPipe(directory) {
  for (const browser of localChromeCandidates()) {
    const child = spawn(browser, [
      ...localChromeArguments(directory),
      '--autoplay-policy=no-user-gesture-required',
      '--remote-debugging-pipe',
      'about:blank',
    ], {
      cwd: directory,
      env: localChromeEnvironment(directory),
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    });
    try {
      await once(child, 'spawn');
      return child;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('Chrome or Chromium is required to export. Set MEME_LAB_CHROMIUM_PATH to its executable.');
}

function chromePipe(child) {
  const [,,,, output] = child.stdio;
  const input = child.stdio[3];
  let buffer = '';
  let id = 0;
  let closed;
  const pending = new Map();
  const subscriptions = new Set();

  function fail(error) {
    closed ??= error;
    for (const { reject } of pending.values()) reject(closed);
    pending.clear();
    for (const { reject } of subscriptions) reject(closed);
    subscriptions.clear();
  }

  function receive(message) {
    const reply = pending.get(message.id);
    if (reply) {
      pending.delete(message.id);
      if (message.error) reply.reject(new Error('Chrome rejected a local export operation.'));
      else reply.resolve(message.result);
    }
    for (const listener of subscriptions) {
      if (message.method === listener.method && message.sessionId === listener.sessionId) {
        subscriptions.delete(listener);
        listener.resolve(message.params);
      }
    }
  }

  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 64_000_000) return fail(new Error('Chrome returned an oversized export.'));
    for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
      const wire = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        receive(JSON.parse(wire));
      } catch {
        fail(new Error('Chrome returned an unreadable export response.'));
      }
    }
  });
  child.once('exit', () => fail(new Error('Chrome closed before finishing the export.')));
  input.once('error', () => fail(new Error('Chrome disconnected during the export.')));
  output.once('error', () => fail(new Error('Chrome disconnected during the export.')));

  return {
    fail,
    send(method, params = {}, sessionId) {
      if (closed) return Promise.reject(closed);
      return new Promise((resolve, reject) => {
        const request = ++id;
        pending.set(request, { resolve, reject });
        input.write(JSON.stringify({ id: request, method, params, sessionId }) + '\0');
      });
    },
    wait(method, sessionId) {
      if (closed) return Promise.reject(closed);
      return new Promise((resolve, reject) => subscriptions.add({ method, sessionId, resolve, reject }));
    },
  };
}

export async function evaluateLocalClip(page, directory, { signal } = {}) {
  signal?.throwIfAborted();
  const child = await launchPipe(directory);
  const pipe = chromePipe(child);
  const cancel = () => pipe.fail(new Error('The local video export was cancelled.'));
  const expire = setTimeout(() => pipe.fail(new Error('The local video export timed out.')), 58_000);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
    await pipe.send('Page.enable', {}, sessionId);
    const load = pipe.wait('Page.loadEventFired', sessionId);
    await Promise.all([pipe.send('Page.navigate', { url: pathToFileURL(page).href }, sessionId), load]);
    const result = await pipe.send('Runtime.evaluate', {
      expression: 'globalThis.memeLabClip',
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    if (result.exceptionDetails || !result.result?.value) throw new Error('Chrome did not return a video.');
    return result.result.value;
  } finally {
    clearTimeout(expire);
    signal?.removeEventListener('abort', cancel);
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 1500);
      try {
        await exit;
      } finally {
        clearTimeout(force);
      }
    }
  }
}
