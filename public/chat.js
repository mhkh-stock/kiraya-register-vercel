// Kiraya Register chat — WhatsApp-like thread per tenancy.
// CREDIT-SAFE POLLING (Netlify free plan is shared across all sites):
//  - One batched request per poll: new messages (cursor) + tick updates
//    + unread counts. No separate badge/presence/typing loops — there
//    is no typing indicator or online status, same as the original.
//  - Fast (5s) only while the conversation is active (a message sent
//    or received, or typing, in the last minute). Idle polls back off
//    5s -> 10s -> 20s -> 40s -> 60s max.
//  - Tab hidden or closed: polling STOPS completely (0 requests).
//    Returning to the tab polls once immediately.
//  - 30 minutes with no activity: polling stops until the user taps /
//    types / refocuses — a forgotten open tab costs nothing.
//  - Empty polls send an ETag and usually get a tiny 304 back.
// Ticks, honestly: sent = stored; delivered = their app fetched it;
// read = they opened this chat. No message delete (record is proof).
(function () {
  'use strict';
  var POLL_ACTIVE_MS = 5000;
  var POLL_MAX_MS = 60000;
  var IDLE_STOP_MS = 30 * 60 * 1000;
  var me = null;
  var tenancyId = null;
  var cursor = 0;        // last message id seen
  var statusCursor = 0;  // last tick-update timestamp seen
  var etag = null;
  var hasMoreOlder = false;
  var timer = null;
  var idlePolls = 0;
  var lastActivityAt = Date.now();
  var stoppedForIdle = false;
  var inFlight = false;

  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtTime(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function tickHtml(m) {
    if (m.sender_id !== (me && me.id)) return '';
    if (m.ticks === 'read') return ' <span class="ticks read" title="They opened this chat">✓✓</span>';
    if (m.ticks === 'delivered') return ' <span class="ticks" title="Their app fetched the message">✓✓</span>';
    return ' <span class="ticks" title="Stored on the server">✓</span>';
  }
  function bubbleHtml(m) {
    var own = m.sender_id === (me && me.id);
    var inner = '';
    if (m.photo_url) inner += '<img src="' + escHtml(m.photo_url) + '" alt="Photo message" loading="lazy">';
    if (m.body) inner += '<div class="bubble-text">' + escHtml(m.body) + '</div>';
    inner += '<div class="bubble-meta"><span class="time">' + escHtml(fmtTime(m.created_at)) + '</span>' + tickHtml(m) + '</div>';
    return '<div class="bubble ' + (own ? 'own' : 'theirs') + '" data-mid="' + m.id + '">' + inner + '</div>';
  }
  function noteActivity() {
    lastActivityAt = Date.now();
    idlePolls = 0;
    if (stoppedForIdle) { stoppedForIdle = false; setRefreshNote(''); schedule(0); }
  }
  function setRefreshNote(text) {
    var el = document.getElementById('refresh-note');
    if (el) el.textContent = text;
  }
  function applyCounts(data) {
    if (window.setChatBadgeCount && typeof data.unread_total === 'number') {
      window.setChatBadgeCount(data.unread_total);
    }
    if (window.setBellCount && typeof data.notifications_unread === 'number') {
      window.setBellCount(data.notifications_unread);
    }
  }
  function applyStatusUpdates(list) {
    (list || []).forEach(function (u) {
      var el = document.querySelector('[data-mid="' + u.id + '"] .ticks');
      if (!el) return;
      el.className = 'ticks' + (u.ticks === 'read' ? ' read' : '');
      el.textContent = u.ticks === 'sent' ? '✓' : '✓✓';
      el.title = u.ticks === 'read' ? 'They opened this chat'
        : (u.ticks === 'delivered' ? 'Their app fetched the message' : 'Stored on the server');
    });
  }
  function renderMessages(list, mode) {
    var box = document.getElementById('messages');
    if (mode === 'replace') box.innerHTML = '';
    var html = list.map(bubbleHtml).join('');
    if (mode === 'prepend') {
      var oldHeight = box.scrollHeight;
      box.insertAdjacentHTML('afterbegin', html);
      box.scrollTop += box.scrollHeight - oldHeight;
    } else {
      var nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
      box.insertAdjacentHTML('beforeend', html);
      if (mode === 'replace' || nearBottom) box.scrollTop = box.scrollHeight;
    }
    var older = document.getElementById('load-older');
    if (older) older.hidden = !hasMoreOlder;
  }

  // One batched poll. Returns true if anything new arrived.
  async function poll(initial) {
    if (!tenancyId || inFlight) return false;
    inFlight = true;
    try {
      var url = '/api/chat/' + tenancyId + '/messages'
        + (initial ? '?initial=1' : '?after_id=' + cursor + '&status_after=' + statusCursor);
      var headers = {};
      if (etag && !initial) headers['If-None-Match'] = etag;
      var res = await fetch(url, { headers: headers });
      if (res.status === 401) { window.location.href = '/login'; return false; }
      if (res.status === 304) return false; // nothing new, tiny response
      if (!res.ok) return false;
      etag = res.headers.get('ETag') || etag;
      var data = await res.json().catch(function () { return {}; });
      applyCounts(data);
      applyStatusUpdates(data.status_updates);
      if (typeof data.status_cursor === 'number') statusCursor = data.status_cursor;
      if (initial) {
        hasMoreOlder = !!data.has_more;
        cursor = data.cursor || 0;
        renderMessages(data.messages || [], 'replace');
        return true;
      }
      var fresh = (data.messages || []).filter(function (m) { return m.id > cursor; });
      if (typeof data.cursor === 'number' && data.cursor > cursor) cursor = data.cursor;
      if (fresh.length) renderMessages(fresh, 'append');
      return fresh.length > 0 || (data.status_updates || []).length > 0;
    } catch (e) {
      return false; // dropped connection: backoff schedule retries
    } finally {
      inFlight = false;
    }
  }
  function schedule(delay) {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!tenancyId || document.hidden || stoppedForIdle) return;
    timer = setTimeout(tick, delay);
  }
  async function tick() {
    timer = null;
    if (!tenancyId || document.hidden) return;
    if (Date.now() - lastActivityAt > IDLE_STOP_MS) {
      stoppedForIdle = true;
      setRefreshNote('Chat paused to save data — tap here or type to refresh.');
      return;
    }
    var gotNew = await poll(false);
    if (gotNew) { lastActivityAt = Date.now(); idlePolls = 0; }
    else idlePolls++;
    var delay = Math.min(POLL_MAX_MS, POLL_ACTIVE_MS * Math.pow(2, idlePolls));
    schedule(delay);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (timer) clearTimeout(timer);
      timer = null; // hidden tab = zero requests
    } else if (tenancyId && !stoppedForIdle) {
      idlePolls = 0;
      schedule(0); // one immediate catch-up poll on return
    }
  });

  async function loadThreads() {
    var box = document.getElementById('threads');
    var res;
    try { res = await fetch('/api/chat/threads'); }
    catch (e) { box.innerHTML = '<p class="error">Could not load chats.</p>'; return null; }
    if (res.status === 401) { window.location.href = '/login'; return null; }
    if (!res.ok) { box.innerHTML = '<p class="error">Could not load chats.</p>'; return null; }
    var data = await res.json().catch(function () { return {}; });
    applyCounts(data);
    var threads = data.threads || [];
    if (!threads.length) {
      box.innerHTML = '<p class="muted">No active chats yet. Chat starts after your owner approves the link — a requested tenancy has no chat.</p>';
      return data;
    }
    box.innerHTML = threads.map(function (t) {
      var preview = t.last_message
        ? (t.last_message.photo_url ? '📷 Photo' : t.last_message.body)
        : 'No messages yet';
      var badge = t.unread_count ? ' <span class="badge">' + escHtml(String(t.unread_count)) + '</span>' : '';
      return '<a class="chat-thread" href="/chat?id=' + t.tenancy_id + '">'
        + '<span class="chat-thread-name">' + escHtml(t.other_name) + badge + '</span>'
        + '<span class="chat-thread-sub">' + escHtml(t.house_title) + '</span>'
        + '<span class="chat-thread-preview">' + escHtml(preview) + '</span></a>';
    }).join('');
    return data;
  }
  // Thread-list page: same discipline — 15s while fresh, backoff to
  // 60s, nothing while hidden, stop after 30 idle minutes.
  var listIdle = 0;
  var listTimer = null;
  function scheduleList(delay) {
    if (listTimer) clearTimeout(listTimer);
    listTimer = null;
    if (tenancyId || document.hidden) return;
    if (Date.now() - lastActivityAt > IDLE_STOP_MS) return;
    listTimer = setTimeout(async function () {
      var before = document.getElementById('threads').innerHTML;
      await loadThreads();
      listIdle = document.getElementById('threads').innerHTML === before ? listIdle + 1 : 0;
      scheduleList(Math.min(POLL_MAX_MS, 15000 * Math.pow(2, listIdle)));
    }, delay);
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && !tenancyId) { listIdle = 0; scheduleList(0); }
    if (document.hidden && listTimer) { clearTimeout(listTimer); listTimer = null; }
  });

  async function openThread(id, threadsData) {
    tenancyId = id;
    document.getElementById('thread-view').hidden = false;
    var t = ((threadsData && threadsData.threads) || []).find(function (x) { return x.tenancy_id === id; });
    if (t) {
      document.getElementById('thread-title').textContent = t.house_title + ' — ' + t.other_name;
      document.getElementById('thread-sub').textContent = 'Tenancy active since ' + t.tenancy_active_since;
    }
    noteActivity();
    await poll(true);
    schedule(POLL_ACTIVE_MS);
  }
  async function loadOlder() {
    var first = document.querySelector('#messages .bubble');
    if (!first) return;
    try {
      var res = await fetch('/api/chat/' + tenancyId + '/messages?before_id=' + first.getAttribute('data-mid'));
      if (!res.ok) return;
      var data = await res.json().catch(function () { return {}; });
      hasMoreOlder = !!data.has_more;
      renderMessages(data.messages || [], 'prepend');
    } catch (e) { /* keep what is on screen */ }
  }
  async function sendText(ev) {
    ev.preventDefault();
    var input = document.getElementById('chat-input');
    var msg = document.getElementById('chat-msg');
    var body = input.value;
    if (!body.trim()) { msg.textContent = 'Type a message first.'; return; }
    if (body.length > 2000) { msg.textContent = 'Message is too long (max 2000 characters).'; return; }
    var res;
    try {
      res = await fetch('/api/chat/' + tenancyId + '/messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: body }),
      });
    } catch (e) { msg.textContent = 'Could not reach the server. Please try again.'; return; }
    if (res.status === 401) { window.location.href = '/login'; return; }
    if (!res.ok) {
      var err = await res.json().catch(function () { return {}; });
      msg.textContent = err.error || 'Could not send the message.';
      return;
    }
    input.value = '';
    msg.textContent = '';
    noteActivity();
    await poll(false); // one catch-up; schedule stays adaptive
    schedule(POLL_ACTIVE_MS);
  }
  async function sendPhoto(file) {
    var msg = document.getElementById('chat-msg');
    if (!file) return;
    var shrunk = window.shrinkPhoto ? await window.shrinkPhoto(file) : file;
    if (shrunk.size > 1536 * 1024) { msg.textContent = 'Photo is too large — max 1.5MB after shrinking.'; return; }
    var fd = new FormData();
    fd.append('photo', shrunk);
    var res;
    try {
      res = await fetch('/api/chat/' + tenancyId + '/messages/photo', { method: 'POST', body: fd });
    } catch (e) { msg.textContent = 'Could not reach the server. Please try again.'; return; }
    if (res.status === 401) { window.location.href = '/login'; return; }
    if (!res.ok) {
      var err = await res.json().catch(function () { return {}; });
      msg.textContent = err.error || 'Could not send the photo.';
      return;
    }
    msg.textContent = '';
    noteActivity();
    await poll(false);
    schedule(POLL_ACTIVE_MS);
  }
  async function init() {
    var meRes;
    try { meRes = await fetch('/api/auth/me'); }
    catch (e) { window.location.href = '/login'; return; }
    if (meRes.status !== 200) { window.location.href = '/login'; return; }
    me = (await meRes.json()).user;
    var threadsData = await loadThreads();
    var id = Number(new URLSearchParams(window.location.search).get('id'));
    if (id) await openThread(id, threadsData);
    else scheduleList(15000);
    document.getElementById('composer').addEventListener('submit', sendText);
    document.getElementById('chat-input').addEventListener('input', noteActivity);
    document.getElementById('photo-input').addEventListener('change', function (ev) {
      var file = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      sendPhoto(file);
    });
    var older = document.getElementById('load-older');
    if (older) older.addEventListener('click', loadOlder);
    var note = document.getElementById('refresh-note');
    if (note) note.addEventListener('click', noteActivity);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
