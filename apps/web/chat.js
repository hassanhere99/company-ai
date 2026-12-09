// Minimal chat client. EventSource cannot POST, so we read the SSE stream with fetch.
const log = document.getElementById('log');
const form = document.getElementById('form');
const input = document.getElementById('input');
const send = document.getElementById('send');

let conversationId; // kept so follow-up questions continue the same conversation

function addMessage(kind, text) {
  const el = document.createElement('div');
  el.className = `msg ${kind}`;
  el.textContent = text;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}

// Turn one SSE block ("event: x\ndata: {...}") into { event, data }.
function parseBlock(block) {
  let event = 'message';
  const data = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data.push(line.slice(6));
  }
  return { event, data: JSON.parse(data.join('\n')) };
}

// Yield SSE events as they arrive. A block can be split across network chunks, so keep the tail.
async function* readEvents(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (block.trim()) yield parseBlock(block);
    }
  }
}

async function ask(message) {
  addMessage('user', message);
  const reply = addMessage('assistant', '');
  const res = await fetch('/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, conversationId }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    reply.className = 'msg error';
    reply.textContent = body.error?.message ?? `Request failed (${res.status})`;
    return;
  }
  conversationId = res.headers.get('x-conversation-id') ?? conversationId;
  const sources = addMessage('sources', '');
  for await (const { event, data } of readEvents(res)) {
    if (event === 'token') {
      reply.textContent += data.text;
      log.scrollTop = log.scrollHeight;
    } else if (event === 'citation') {
      // Sources arrive before the first token. The answer refers to them as [n].
      sources.textContent += `${sources.textContent ? '\n' : ''}[${data.n}] ${data.headingPath} (${data.score.toFixed(2)})`;
    } else if (event === 'error') {
      reply.className = 'msg error';
      reply.textContent += `\n[${data.message}]`;
    }
  }
  if (!sources.textContent) sources.remove();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const message = input.value.trim();
  if (!message) return;
  input.value = '';
  send.disabled = true;
  try {
    await ask(message);
  } catch {
    addMessage('error', 'Could not reach the server.');
  } finally {
    send.disabled = false;
    input.focus();
  }
});
