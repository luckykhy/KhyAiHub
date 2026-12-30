'use strict';
const http = require('http');
const MultiFreeService = require('../src/services/multiFreeService');
const server = http.createServer((req, res) => {
  req.resume();
  if (req.url === '/hang-before') return;
  if (req.url === '/hang-after') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: started\n\n');
    return;
  }
  req.on('end', () => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
    setTimeout(() => res.end('data: [DONE]\n\n'), 5);
  });
});
server.listen(0, '127.0.0.1');
const serverReady = new Promise((resolve) => server.once('listening', resolve));
afterAll(() => server.close());

describe('Multi Free Service native Http', () => {
  test('multi-provider HTTP seam returns a real stream', async () => {
      // listen() is async: address().port is null until the 'listening' event
      // fires, so gate the URL on readiness instead of racing the callback.
      await serverReady;
      const url = `http://127.0.0.1:${server.address().port}/stream`;
      const response = await MultiFreeService.httpClient.post(url, { stream: true }, {
        headers: { 'Content-Type': 'application/json' },
        responseType: 'stream',
        timeout: 1000,
      });
      let text = '';
      for await (const chunk of response.data) text += chunk;
      expect(response.status).toBe(200);
      expect(text).toMatch(/hello/);
      expect(text).toMatch(/\[DONE\]/);
  });

  test('abort before response headers rejects the hanging native request', async () => {
      await serverReady;
      const controller = new AbortController();
      const url = `http://127.0.0.1:${server.address().port}/hang-before`;
      const pending = MultiFreeService.httpClient.post(url, {}, {
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        timeout: 60000,
      });
      const rejected = expect(pending).rejects.toThrow(/aborted/i);
      controller.abort();
      await rejected;
  });

  test('abort after response headers terminates a hanging native stream', async () => {
      await serverReady;
      const controller = new AbortController();
      const url = `http://127.0.0.1:${server.address().port}/hang-after`;
      const response = await MultiFreeService.httpClient.post(url, {}, {
        headers: { 'Content-Type': 'application/json' },
        responseType: 'stream',
        signal: controller.signal,
        timeout: 60000,
      });
      const failed = new Promise((resolve, reject) => {
        response.data.once('error', reject);
        response.data.once('close', resolve);
        response.data.resume();
      });
      controller.abort();
      await expect(failed).rejects.toThrow(/aborted/i);
  });

});

