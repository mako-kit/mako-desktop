'use strict';

const http = require('node:http');

function textReply(text) {
  return { choices: [{ message: { content: text } }] };
}

function toolReply(id, name, args) {
  return {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            {
              id,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  };
}

async function startFakeModel(handler) {
  const requests = [];
  const server = http.createServer((request, response) => {
    if (request.method !== 'POST' || !request.url.endsWith('/chat/completions')) {
      response.writeHead(404);
      response.end();
      return;
    }

    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', async () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch (err) {
        response.writeHead(400);
        response.end(String(err));
        return;
      }

      const record = { body, headers: request.headers };
      requests.push(record);
      try {
        const reply = await handler({ body, request: record, index: requests.length - 1, requests });
        if (response.destroyed || response.writableEnded) {
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(reply));
      } catch (err) {
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(500);
          response.end(String(err));
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function waitFor(predicate, { timeoutMs = 5000, intervalMs = 10 } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      let value;
      try {
        value = predicate();
      } catch (err) {
        reject(err);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error('timed out waiting for condition'));
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

module.exports = {
  startFakeModel,
  textReply,
  toolReply,
  waitFor,
};
