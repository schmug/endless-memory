import test from 'node:test';
import assert from 'node:assert/strict';
import {
  judge, checkOnce, confirm, reconcile, ON_AIR, OFF_AIR, UNKNOWN, PENDING, ALERT_TITLE,
  RECHECK_MS, STALE_MS,
} from './onair.mjs';

// Shapes follow the YouTube Data API v3 playlistItems.list and videos.list responses.
// No live API in tests.
const UPLOADS = { items: [{ contentDetails: { videoId: 'abc123' } }, { contentDetails: { videoId: 'old456' } }] };
const LIVE = { items: [
  { id: 'abc123', snippet: { liveBroadcastContent: 'live' } },
  { id: 'old456', snippet: { liveBroadcastContent: 'none' } },
] };
const EMPTY = { items: [{ id: 'abc123', snippet: { liveBroadcastContent: 'none' } }] };
const QUOTA = { error: { code: 403, message: 'The request cannot be completed because you have exceeded your quota.' } };

// Answers in call order. A check is two calls: the uploads playlist, then the videos.
const respond = (...answers) => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const [status, body] = answers[Math.min(calls.length - 1, answers.length - 1)];
    return { status, json: async () => body };
  };
  return { fetchImpl, calls };
};

test('a live item is ON_AIR and names the broadcast', () => {
  assert.deepEqual(judge(200, LIVE), { state: ON_AIR, videoIds: ['abc123'] });
});

test('no live items is OFF_AIR', () => {
  assert.equal(judge(200, EMPTY).state, OFF_AIR);
  // An upcoming broadcast is not on the air.
  assert.equal(judge(200, { items: [{ id: 'x', snippet: { liveBroadcastContent: 'upcoming' } }] }).state, OFF_AIR);
});

// The property that keeps the alert trustworthy: a broken key or spent quota says
// nothing about the station, so it must never open an off-air issue.
test('an API error is UNKNOWN, never OFF_AIR', () => {
  assert.equal(judge(403, QUOTA).state, UNKNOWN);
  assert.match(judge(403, QUOTA).reason, /quota/);
  assert.equal(judge(200, null).state, UNKNOWN);
  assert.equal(judge(500, {}).state, UNKNOWN);
});

test('a network failure is UNKNOWN', async () => {
  const v = await checkOnce({ apiKey: 'k', channelId: 'c', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  assert.equal(v.state, UNKNOWN);
});

test('it reads the channel\'s uploads playlist, then asks about those videos', async () => {
  const { fetchImpl, calls } = respond([200, UPLOADS], [200, LIVE]);
  const v = await checkOnce({ apiKey: 'k', channelId: 'UCchan', fetchImpl });
  assert.deepEqual(v, { state: ON_AIR, videoIds: ['abc123'] });
  const first = new URL(calls[0]);
  assert.match(first.pathname, /\/playlistItems$/);
  assert.equal(first.searchParams.get('playlistId'), 'UUchan');
  const second = new URL(calls[1]);
  assert.match(second.pathname, /\/videos$/);
  assert.equal(second.searchParams.get('id'), 'abc123,old456');
});

// search.list said "not live" about a public, audible broadcast on 2026-10-10 (#66).
test('it never uses channel search, which missed a live broadcast', async () => {
  const { fetchImpl, calls } = respond([200, UPLOADS], [200, LIVE]);
  await checkOnce({ apiKey: 'k', channelId: 'UCchan', fetchImpl });
  assert.ok(calls.every((c) => !new URL(c).pathname.endsWith('/search')));
});

// A mistyped channel id makes the uploads playlist a 404. That is a setup problem.
test('a missing uploads playlist is UNKNOWN, not OFF_AIR', async () => {
  const { fetchImpl, calls } = respond([404, { error: { message: 'The playlist identified with the request\'s playlistId parameter cannot be found.' } }]);
  const v = await checkOnce({ apiKey: 'k', channelId: 'UCwrong', fetchImpl });
  assert.equal(v.state, UNKNOWN);
  assert.equal(calls.length, 1);
});

test('a quota error on the second call is UNKNOWN', async () => {
  const { fetchImpl } = respond([200, UPLOADS], [403, QUOTA]);
  assert.equal((await checkOnce({ apiKey: 'k', channelId: 'UCc', fetchImpl })).state, UNKNOWN);
});

// The second answer comes from the next run, through the state the last run left.
const T0 = new Date('2026-12-30T12:00:00Z');
const later = (ms) => new Date(T0.getTime() + ms);
const OFF = { state: OFF_AIR, reason: 'none live' };
const ON = { state: ON_AIR, videoIds: ['abc123'] };

// A restart briefly ends the broadcast. One not-live answer must not be an outage.
test('a first not-live answer is PENDING and remembers when', () => {
  const r = confirm(OFF, null, T0);
  assert.equal(r.verdict.state, PENDING);
  assert.deepEqual(r.state, { offSince: T0.toISOString(), checkedAt: T0.toISOString() });
});

test('not-live on the next run is OFF_AIR, dated from the first answer', () => {
  const first = confirm(OFF, null, T0);
  const r = confirm(OFF, first.state, later(60 * 60_000));
  assert.equal(r.verdict.state, OFF_AIR);
  assert.equal(r.verdict.offSince, T0.toISOString());
});

test('OFF_AIR then ON_AIR on the next run is ON_AIR and clears the state', () => {
  const first = confirm(OFF, null, T0);
  const r = confirm(ON, first.state, later(60 * 60_000));
  assert.equal(r.verdict.state, ON_AIR);
  assert.equal(r.state.offSince, null);
  assert.equal(confirm(OFF, r.state, later(2 * 60 * 60_000)).verdict.state, PENDING);
});

// A hand-run right after a scheduled one is not a second witness to an outage.
test('two not-live answers closer than RECHECK_MS stay PENDING', () => {
  const first = confirm(OFF, null, T0);
  assert.equal(confirm(OFF, first.state, later(RECHECK_MS - 1)).verdict.state, PENDING);
  assert.equal(confirm(OFF, first.state, later(RECHECK_MS)).verdict.state, OFF_AIR);
});

test('a stale state file counts as no state', () => {
  const first = confirm(OFF, null, T0);
  assert.equal(confirm(OFF, first.state, later(STALE_MS + 1)).verdict.state, PENDING);
});

test('UNKNOWN between two not-live answers neither confirms nor resets', () => {
  const first = confirm(OFF, null, T0);
  const mid = confirm({ state: UNKNOWN, reason: 'quota' }, first.state, later(60 * 60_000));
  assert.equal(mid.verdict.state, UNKNOWN);
  assert.deepEqual(mid.state, first.state);
  assert.equal(confirm(OFF, mid.state, later(2 * 60 * 60_000)).verdict.state, OFF_AIR);
});

test('an unreadable state file counts as no state', () => {
  assert.equal(confirm(OFF, { offSince: 'x', checkedAt: 'nonsense' }, T0).verdict.state, PENDING);
});

// A stand-in for the GitHub REST API holding a list of issues.
function fakeGitHub(issues = []) {
  const writes = [];
  let next = 100;
  const gh = async (method, path, body) => {
    if (method === 'GET') return issues.filter((i) => i.state === 'open');
    writes.push({ method, path, body });
    if (method === 'POST' && path === '/issues') { const i = { number: next++, title: body.title, state: 'open' }; issues.push(i); return i; }
    if (method === 'PATCH') { const n = Number(path.split('/').pop()); issues.find((i) => i.number === n).state = body.state; }
    return {};
  };
  return { gh, writes, issues };
}

test('off air with no alert open opens one', async () => {
  const f = fakeGitHub();
  const r = await reconcile({ state: OFF_AIR, offSince: '2026-12-30T12:00:00.000Z' }, { gh: f.gh });
  assert.equal(r.action, 'opened');
  assert.equal(f.writes.length, 1);
  assert.match(f.writes[0].body.body, /since 2026-12-30T12:00:00\.000Z/);
  assert.equal(f.writes[0].body.title, ALERT_TITLE);
  // `systemctl status` prints the stream key (ops/README.md), so the alert warns off it.
  assert.match(f.writes[0].body.body, /never `systemctl status`/);
});

// One outage, one notification.
test('off air with an alert already open writes nothing', async () => {
  const f = fakeGitHub([{ number: 7, title: ALERT_TITLE, state: 'open' }]);
  const r = await reconcile({ state: OFF_AIR }, { gh: f.gh });
  assert.deepEqual(r, { action: 'none', issue: 7 });
  assert.equal(f.writes.length, 0);
});

test('back on air comments on and closes the open alert', async () => {
  const f = fakeGitHub([{ number: 7, title: ALERT_TITLE, state: 'open' }]);
  const r = await reconcile({ state: ON_AIR, videoIds: ['abc123'] }, { gh: f.gh });
  assert.equal(r.action, 'closed');
  assert.match(f.writes[0].body.body, /abc123/);
  assert.equal(f.issues[0].state, 'closed');
});

test('on air with nothing open, or an unknown or pending verdict, writes nothing', async () => {
  const f = fakeGitHub([{ number: 3, title: 'something else', state: 'open' }]);
  await reconcile({ state: ON_AIR, videoIds: ['a'] }, { gh: f.gh });
  await reconcile({ state: UNKNOWN, reason: 'quota' }, { gh: f.gh });
  await reconcile({ state: PENDING, reason: 'first' }, { gh: f.gh });
  assert.equal(f.writes.length, 0);
});

test('pull requests that happen to share the title are ignored', async () => {
  const f = fakeGitHub([{ number: 9, title: ALERT_TITLE, state: 'open', pull_request: {} }]);
  const r = await reconcile({ state: OFF_AIR }, { gh: f.gh });
  assert.equal(r.action, 'opened');
});
