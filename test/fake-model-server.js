'use strict';

const http = require('node:http');

// 本地 fake OpenAI-compatible endpoint。
// core v6+ 的推进走"流式优先、失败回退非流式"：同一请求可能带 stream=true。
// 因此 handler 返回的是"回复意图"（reply spec），由本 server 按请求的 stream 字段
// 决定实际用 SSE 流还是普通 JSON 渲染出去。测试只写意图，不关心线路形态。

// 文本回复意图。
function textReply(text) {
  return { kind: 'text', text };
}

// OpenAI-compatible structured assistant content reply intent.
function contentReply(parts) {
  return { kind: 'content', parts };
}

// 工具调用回复意图。
function toolReply(id, name, args) {
  return { kind: 'tool', id, name, args };
}

// 把回复意图渲染成非流式 JSON（OpenAI chat.completions 形状）。
function renderJson(reply) {
  if (reply.kind === 'tool') {
    return {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: reply.id,
                type: 'function',
                function: { name: reply.name, arguments: JSON.stringify(reply.args) },
              },
            ],
          },
        },
      ],
    };
  }
  if (reply.kind === 'content') {
    return { choices: [{ message: { content: reply.parts } }] };
  }
  return { choices: [{ message: { content: reply.text } }] };
}

// 把回复意图渲染成 SSE 帧序列（每帧 `data: {json}\n\n`，末尾 `data: [DONE]`）。
// 文本故意切成多个 delta，模拟真实流式增量，驱动 core 发 text_delta。
function renderSse(reply) {
  const frames = [];
  const push = (payload) => frames.push(`data: ${JSON.stringify(payload)}\n\n`);

  if (reply.kind === 'tool') {
    const argStr = JSON.stringify(reply.args);
    // 工具调用分两帧：先 id+name，再 arguments 片段，验证 core 按 index 折叠。
    push({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: reply.id, function: { name: reply.name, arguments: '' } },
            ],
          },
        },
      ],
    });
    push({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argStr } }] } }],
    });
  } else if (reply.kind === 'content') {
    push({ choices: [{ delta: { content: reply.parts } }] });
  } else {
    // 文本切成不超过 8 字符的片段，产出多个 content delta。
    const text = reply.text || '';
    const chunkSize = 8;
    if (text.length === 0) {
      push({ choices: [{ delta: { content: '' } }] });
    } else {
      for (let i = 0; i < text.length; i += chunkSize) {
        push({ choices: [{ delta: { content: text.slice(i, i + chunkSize) } }] });
      }
    }
  }
  frames.push('data: [DONE]\n\n');
  return frames.join('');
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
      let reply;
      try {
        reply = await handler({ body, request: record, index: requests.length - 1, requests });
      } catch (err) {
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(500);
          response.end(String(err));
        }
        return;
      }
      if (response.destroyed || response.writableEnded) {
        return;
      }

      // 兼容旧意图：handler 若直接返回 OpenAI JSON（有 choices），原样当非流式发。
      const isLegacyJson = reply && Array.isArray(reply.choices);

      if (body.stream === true && !isLegacyJson) {
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        response.end(renderSse(reply));
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(isLegacyJson ? reply : renderJson(reply)));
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
  contentReply,
  startFakeModel,
  textReply,
  toolReply,
  renderJson,
  renderSse,
  waitFor,
};
