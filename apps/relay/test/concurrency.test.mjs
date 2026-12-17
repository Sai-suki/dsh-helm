import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairing, enrollComputer, parseSetCookie, redeem, setupApp } from './helpers.mjs';

test('concurrent redeem of the same pairing code succeeds exactly once', async (t) => {
  const { app } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();

  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      redeem(app, pairing.code, { deviceName: `iPhone ${String(index)}` }),
    ),
  );

  const successes = responses.filter((res) => res.statusCode === 200);
  const failures = responses.filter((res) => res.statusCode !== 200);

  assert.equal(successes.length, 1);
  assert.equal(failures.length, 7);
  for (const failure of failures) {
    assert.equal(failure.statusCode, 400);
    assert.equal(failure.json().error.code, 'PAIRING_UNAVAILABLE');
    assert.equal(failure.headers['set-cookie'], undefined);
  }

  const success = successes[0];
  assert.ok(success);
  const cookie = parseSetCookie(success);
  const devices = await app.inject({
    method: 'GET',
    url: '/api/devices',
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  });
  assert.equal(devices.statusCode, 200);
  assert.equal(devices.json().devices.length, 1);
  assert.equal(devices.json().devices[0].id, success.json().device.id);
});
