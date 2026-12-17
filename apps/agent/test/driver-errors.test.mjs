import test from 'node:test';
import assert from 'node:assert/strict';

import { isDshDriverError } from '../dist/driver.js';
import { RpcExecutor } from '../dist/rpc-executor.js';

function foreignDriverError(code, message, retryable = false) {
  return Object.assign(new Error(message), {
    name: 'DshDriverError',
    code,
    retryable,
    toApiError() {
      return { code: this.code, message: this.message, retryable: this.retryable };
    },
  });
}

test('isDshDriverError recognises a driver error created by another module copy', () => {
  const error = foreignDriverError('DSH_UNSUPPORTED', '标题不受支持');
  assert.equal(isDshDriverError(error), true);
});

test('isDshDriverError rejects look-alike values', () => {
  assert.equal(isDshDriverError(null), false);
  assert.equal(isDshDriverError({ name: 'DshDriverError', code: 'DSH_UNSUPPORTED' }), false);
  assert.equal(
    isDshDriverError({ ...foreignDriverError('NOPE', 'x') }),
    false,
  );
  assert.equal(
    isDshDriverError({ name: 'Error', code: 'DSH_UNSUPPORTED', message: 'x', retryable: false, toApiError() {} }),
    false,
  );
});

test('RpcExecutor keeps the public error code of a foreign-bundle driver error', async () => {
  const executor = new RpcExecutor({
    driver: {
      async createSession() {
        throw foreignDriverError('DSH_UNSUPPORTED', '当前 dsh CLI 不支持可靠地设置会话标题');
      },
    },
    store: {
      async get() {
        return undefined;
      },
      async put() {},
    },
  });

  const result = await executor.execute({
    type: 'rpc',
    requestId: 'req-1',
    commandId: 'cmd-1',
    action: 'create_session',
    payload: { workspaceId: 'w-1', prompt: '正文', title: '标题' },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'DSH_UNSUPPORTED');
  assert.equal(result.error.retryable, false);
});
