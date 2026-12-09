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

// Tool activity ("Calling hr.get_leave_balance ...") is shown as small grey lines under the answer.
function addToolLine(text, isError) {
  const el = addMessage(isError ? 'tool error' : 'tool', text);
  return el;
}

// A write action waits for a human. Show what will be done and let them approve or reject it.
// Answering opens a new stream (POST /chat/confirm) that carries on with the same conversation.
function addConfirmation(data) {
  const card = document.createElement('div');
  card.className = 'msg confirm';
  const text = document.createElement('div');
  text.textContent = `Approve ${data.tool}?\n${data.argsSummary}`;
  const approve = document.createElement('button');
  approve.textContent = 'Approve';
  const reject = document.createElement('button');
  reject.textContent = 'Reject';
  const answer = async (approved) => {
    approve.disabled = reject.disabled = true;
    text.textContent += approved ? '\n(approved)' : '\n(rejected)';
    const res = await fetch('/chat/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: data.actionId, approve: approved }),
    });
    await showStream(res);
  };
  approve.addEventListener('click', () => void answer(true).catch(showFailure));
  reject.addEventListener('click', () => void answer(false).catch(showFailure));
  card.append(text, approve, reject);
  log.appendChild(card);
  log.scrollTop = log.scrollHeight;
}

function showFailure() {
  addMessage('error', 'Could not reach the server.');
}

// Show one response stream: tokens, sources, tool activity, or a confirmation card.
async function showStream(res) {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    addMessage('error', body.error?.message ?? `Request failed (${res.status})`);
    return;
  }
  conversationId = res.headers.get('x-conversation-id') ?? conversationId;
  let reply = null; // created on the first token, so tool lines come before the answer text
  const sources = addMessage('sources', '');
  for await (const { event, data } of readEvents(res)) {
    if (event === 'token') {
      reply ??= addMessage('assistant', '');
      reply.textContent += data.text;
      log.scrollTop = log.scrollHeight;
    } else if (event === 'citation') {
      // Sources arrive before the first token. The answer refers to them as [n].
      sources.textContent += `${sources.textContent ? '\n' : ''}[${data.n}] ${data.headingPath} (${data.score.toFixed(2)})`;
    } else if (event === 'tool_call') {
      reply = null; // text after the tool runs goes in a new bubble
      addToolLine(`Calling ${data.name}(${JSON.stringify(data.arguments)})`, false);
    } else if (event === 'tool_result') {
      addToolLine(`${data.name}: ${data.result}`, data.isError);
    } else if (event === 'confirmation_required') {
      addConfirmation(data);
    } else if (event === 'error') {
      addMessage('error', data.message);
    }
  }
  if (!sources.textContent) sources.remove();
}

async function ask(message) {
  addMessage('user', message);
  const res = await fetch('/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, conversationId }),
  });
  await showStream(res);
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
    showFailure();
  } finally {
    send.disabled = false;
    input.focus();
  }
});
