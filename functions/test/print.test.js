const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const vm = require('node:vm');

function createImage({ complete = false, width = 0, decode = () => Promise.resolve() } = {}) {
  return { complete, naturalWidth: width, decode, onload: null, onerror: null };
}

function createPrintHarness(source, frameImages = [], fallbackImages = []) {
  let currentFrame;
  let nextImages = frameImages;
  let clock = 0;
  let timerId = 0;
  const timers = new Map();
  const counts = { print: 0, fallback: 0, alerts: 0 };
  const printArea = { innerHTML: '', querySelectorAll: () => fallbackImages };
  const context = {
    console: { error() {} },
    alert() { counts.alerts++; },
    setTimeout(callback, delay) {
      const id = ++timerId;
      timers.set(id, { callback, time: clock + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    window: { print() { counts.fallback++; } },
    document: {
      getElementById(id) { return id === 'printArea' ? printArea : currentFrame; },
      createElement() {
        const images = nextImages;
        const frame = {
          style: {},
          contentWindow: {
            document: {
              open() {},
              write() {},
              close() {},
              querySelectorAll() { return images; },
            },
            focus() {},
            print() { counts.print++; },
          },
          remove() {
            if (currentFrame === frame) currentFrame = null;
          },
        };
        return frame;
      },
      body: { appendChild(frame) { currentFrame = frame; } },
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return {
    counts,
    start() { context.triggerOfficialPrint('<html></html>'); },
    nextImages(images) { nextImages = images; },
    advance(milliseconds) {
      clock += milliseconds;
      let ready;
      while ((ready = [...timers.entries()].find(([, timer]) => timer.time <= clock))) {
        timers.delete(ready[0]);
        ready[1].callback();
      }
    },
  };
}

function settlePromises() {
  return new Promise(resolve => setImmediate(resolve));
}

for (const filename of ['index.html', 'tef_results_webapp.html']) {
  describe(`${filename} print image readiness`, () => {
    const html = readFileSync(path.join(__dirname, '..', '..', filename), 'utf8');
    const start = html.indexOf('function triggerOfficialPrint(fullHtml)');
    const end = html.indexOf('\nfunction printCurrentClassResults()', start);
    assert.ok(start >= 0 && end > start, 'print function can be extracted');
    const source = html.slice(start, end);

    it('prints a document without images', () => {
      const harness = createPrintHarness(source);
      harness.start();
      harness.advance(300);
      assert.equal(harness.counts.print, 1);
    });

    it('prints cached images after decoding', async () => {
      const harness = createPrintHarness(source, [createImage({ complete: true, width: 100 })]);
      harness.start();
      await settlePromises();
      harness.advance(300);
      assert.equal(harness.counts.print, 1);
      assert.equal(harness.counts.alerts, 0);
    });

    it('waits for an image that takes longer than the previous 800 ms deadline', async () => {
      const image = createImage();
      const harness = createPrintHarness(source, [image]);
      harness.start();
      harness.advance(1200);
      assert.equal(harness.counts.print, 0);
      image.complete = true;
      image.naturalWidth = 100;
      image.onload();
      await settlePromises();
      harness.advance(300);
      assert.equal(harness.counts.print, 1);
    });

    it('stops printing when an image fails to load', async () => {
      const image = createImage();
      const harness = createPrintHarness(source, [image]);
      harness.start();
      image.onerror();
      await settlePromises();
      harness.advance(20000);
      assert.equal(harness.counts.print, 0);
      assert.equal(harness.counts.fallback, 0);
      assert.equal(harness.counts.alerts, 1);
    });

    it('rejects a cached broken image', async () => {
      const harness = createPrintHarness(source, [createImage({ complete: true })]);
      harness.start();
      await settlePromises();
      harness.advance(20000);
      assert.equal(harness.counts.print, 0);
      assert.equal(harness.counts.alerts, 1);
    });

    it('waits until decoding finishes', async () => {
      let finishDecoding;
      const image = createImage({
        complete: true,
        width: 100,
        decode: () => new Promise(resolve => { finishDecoding = resolve; }),
      });
      const harness = createPrintHarness(source, [image]);
      harness.start();
      harness.advance(1200);
      assert.equal(harness.counts.print, 0);
      finishDecoding();
      await settlePromises();
      harness.advance(300);
      assert.equal(harness.counts.print, 1);
    });

    it('stops printing when decoding fails', async () => {
      const image = createImage({
        complete: true,
        width: 100,
        decode: () => Promise.reject(new Error('Decode failed')),
      });
      const harness = createPrintHarness(source, [image]);
      harness.start();
      await settlePromises();
      harness.advance(20000);
      assert.equal(harness.counts.print, 0);
      assert.equal(harness.counts.alerts, 1);
    });

    it('times out once and ignores an image that becomes ready afterward', async () => {
      const image = createImage();
      const harness = createPrintHarness(source, [image]);
      harness.start();
      const lateLoad = image.onload;
      harness.advance(15000);
      assert.equal(harness.counts.print, 0);
      assert.equal(harness.counts.alerts, 1);
      image.naturalWidth = 100;
      lateLoad();
      await settlePromises();
      harness.advance(300);
      assert.equal(harness.counts.print, 0);
      assert.equal(image.onload, null);
      assert.equal(image.onerror, null);
    });

    it('also waits for images in the window.print fallback copy', async () => {
      const fallbackImage = createImage();
      const harness = createPrintHarness(
        source,
        [createImage({ complete: true, width: 100 })],
        [fallbackImage],
      );
      harness.start();
      await settlePromises();
      harness.advance(1200);
      assert.equal(harness.counts.print, 0);
      fallbackImage.naturalWidth = 100;
      fallbackImage.onload();
      await settlePromises();
      harness.advance(300);
      assert.equal(harness.counts.print, 1);
    });

    it('ignores a replaced frame when its pending image finishes', async () => {
      const image = createImage();
      const harness = createPrintHarness(source, [image]);
      harness.start();
      const oldLoad = image.onload;
      harness.nextImages([]);
      harness.start();
      harness.advance(300);
      assert.equal(harness.counts.print, 1);
      image.naturalWidth = 100;
      oldLoad();
      await settlePromises();
      harness.advance(300);
      assert.equal(harness.counts.print, 1);
      assert.equal(harness.counts.alerts, 0);
    });

    it('prints only the newest request when two print delays overlap', () => {
      const harness = createPrintHarness(source);
      harness.start();
      harness.start();
      harness.advance(300);
      assert.equal(harness.counts.print, 1);
    });
  });
}
