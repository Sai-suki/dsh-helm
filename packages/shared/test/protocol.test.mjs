import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMMAND_STATES,
  COMMAND_TERMINAL_STATES,
  RUN_STATUSES,
  RUN_TERMINAL_STATUSES,
  MAX_DEVICE_NAME_LENGTH,
  MAX_MESSAGE_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  canTransitionCommand,
  canTransitionRun,
  classifySessionEvent,
  isTerminalCommandState,
  isTerminalRunStatus,
  validateDeviceName,
  validateMessageText,
  validateQuestionAnswer,
  validateQuestionAnswers,
  validateTitle,
} from '../dist/index.js';

const singleQuestion = {
  id: 'q-single',
  header: '选择方案',
  prompt: '请选择一个方案',
  multiple: false,
  allowText: false,
  options: [
    { id: 'a', label: '方案 A' },
    { id: 'b', label: '方案 B' },
  ],
  version: 1,
};

const multiQuestion = {
  id: 'q-multi',
  header: '选择功能',
  prompt: '可多选',
  multiple: true,
  allowText: true,
  options: [
    { id: 'a', label: '功能 A' },
    { id: 'b', label: '功能 B' },
    { id: 'c', label: '功能 C', description: '含说明' },
  ],
  version: 2,
};

const textQuestion = {
  id: 'q-text',
  header: '补充说明',
  prompt: '请输入内容',
  multiple: false,
  allowText: true,
  version: 3,
};

test('protocol limits match the contract', () => {
  assert.equal(MAX_MESSAGE_TEXT_LENGTH, 12_000);
  assert.equal(MAX_TITLE_LENGTH, 120);
  assert.equal(MAX_DEVICE_NAME_LENGTH, 60);
});

test('message, title and device name limits are enforced by code point', () => {
  assert.equal(validateMessageText('你'.repeat(12_000)).ok, true);
  assert.equal(validateMessageText('你'.repeat(12_001)).ok, false);
  assert.equal(validateMessageText('😀'.repeat(12_000)).ok, true);
  assert.equal(validateMessageText('   ').ok, false);

  assert.equal(validateTitle('标'.repeat(120)).ok, true);
  assert.equal(validateTitle('标'.repeat(121)).ok, false);
  assert.equal(validateTitle('').ok, false);

  assert.equal(validateDeviceName('设'.repeat(60)).ok, true);
  assert.equal(validateDeviceName('设'.repeat(61)).ok, false);
  assert.equal(validateDeviceName(' ').ok, false);
});

test('all terminal run statuses reject every further transition', () => {
  for (const terminal of RUN_TERMINAL_STATUSES) {
    assert.equal(isTerminalRunStatus(terminal), true);
    for (const target of RUN_STATUSES) {
      assert.equal(
        canTransitionRun(terminal, target),
        false,
        `${terminal} -> ${target} must be rejected`,
      );
    }
  }
});

test('valid run transitions are accepted and illegal ones rejected', () => {
  assert.equal(canTransitionRun('starting', 'running'), true);
  assert.equal(canTransitionRun('running', 'waiting_input'), true);
  assert.equal(canTransitionRun('waiting_input', 'running'), true);
  assert.equal(canTransitionRun('running', 'cancelling'), true);
  assert.equal(canTransitionRun('cancelling', 'cancelled'), true);
  assert.equal(canTransitionRun('running', 'completed'), true);

  assert.equal(canTransitionRun('starting', 'completed'), false);
  assert.equal(canTransitionRun('waiting_input', 'cancelling'), true);
  assert.equal(canTransitionRun('cancelling', 'completed'), false);
  assert.equal(canTransitionRun('cancelling', 'running'), false);
  assert.equal(canTransitionRun('completed', 'running'), false);
  assert.equal(canTransitionRun('cancelled', 'failed'), false);
  assert.equal(canTransitionRun('failed', 'completed'), false);
});

test('all terminal command states reject every further transition', () => {
  for (const terminal of COMMAND_TERMINAL_STATES) {
    assert.equal(isTerminalCommandState(terminal), true);
    for (const target of COMMAND_STATES) {
      assert.equal(
        canTransitionCommand(terminal, target),
        false,
        `${terminal} -> ${target} must be rejected`,
      );
    }
  }
});

test('valid command transitions are accepted and illegal ones rejected', () => {
  assert.equal(canTransitionCommand('queued', 'delivered'), true);
  assert.equal(canTransitionCommand('delivered', 'applying'), true);
  assert.equal(canTransitionCommand('applying', 'applied'), true);
  assert.equal(canTransitionCommand('applying', 'rejected'), true);
  assert.equal(canTransitionCommand('applying', 'uncertain'), true);
  assert.equal(canTransitionCommand('uncertain', 'applied'), true);
  assert.equal(canTransitionCommand('uncertain', 'rejected'), true);

  assert.equal(canTransitionCommand('queued', 'applied'), false);
  assert.equal(canTransitionCommand('queued', 'rejected'), true);
  assert.equal(canTransitionCommand('delivered', 'applied'), false);
  assert.equal(canTransitionCommand('uncertain', 'applying'), false);
  assert.equal(canTransitionCommand('uncertain', 'queued'), false);
  assert.equal(canTransitionCommand('applied', 'rejected'), false);
  assert.equal(canTransitionCommand('rejected', 'applied'), false);
});

test('single-choice question accepts exactly one known option', () => {
  assert.equal(
    validateQuestionAnswer(singleQuestion, { questionId: 'q-single', optionIds: ['a'] }).ok,
    true,
  );
  const multiple = validateQuestionAnswer(singleQuestion, {
    questionId: 'q-single',
    optionIds: ['a', 'b'],
  });
  assert.equal(multiple.ok, false);
  assert.equal(multiple.code, 'SINGLE_OPTION_LIMIT');
  assert.equal(
    validateQuestionAnswer(singleQuestion, { questionId: 'q-single', optionIds: ['unknown'] }).ok,
    false,
  );
});

test('multiple-choice question accepts several options and optional text', () => {
  assert.equal(
    validateQuestionAnswer(multiQuestion, {
      questionId: 'q-multi',
      optionIds: ['a', 'c'],
      text: '补充说明',
    }).ok,
    true,
  );
  assert.equal(
    validateQuestionAnswer(multiQuestion, {
      questionId: 'q-multi',
      optionIds: ['a', 'a'],
    }).code,
    'DUPLICATE_OPTION',
  );
  assert.equal(
    validateQuestionAnswer(multiQuestion, { questionId: 'q-multi', optionIds: ['x'] }).code,
    'UNKNOWN_OPTION',
  );
});

test('text-only question requires non-blank text and rejects text when disallowed', () => {
  assert.equal(
    validateQuestionAnswer(textQuestion, { questionId: 'q-text', text: '需要补充' }).ok,
    true,
  );
  assert.equal(
    validateQuestionAnswer(textQuestion, { questionId: 'q-text', text: '   ' }).code,
    'EMPTY_ANSWER',
  );
  assert.equal(
    validateQuestionAnswer(singleQuestion, { questionId: 'q-single', text: '不允许' }).code,
    'TEXT_NOT_ALLOWED',
  );
});

test('explicit skip is accepted only when no option or text is supplied', () => {
  assert.equal(
    validateQuestionAnswer(singleQuestion, { questionId: 'q-single', skip: true }).ok,
    true,
  );
  assert.equal(
    validateQuestionAnswer(singleQuestion, {
      questionId: 'q-single',
      skip: true,
      optionIds: ['a'],
    }).code,
    'SKIP_CONFLICTS_WITH_ANSWER',
  );
  assert.equal(
    validateQuestionAnswer(singleQuestion, { questionId: 'q-single', skip: false }).code,
    'INVALID_SKIP',
  );
  assert.equal(
    validateQuestionAnswer(singleQuestion, { questionId: 'q-single' }).code,
    'EMPTY_ANSWER',
  );
});

test('full answer submission requires one response per pending question', () => {
  assert.equal(
    validateQuestionAnswers(
      [singleQuestion, textQuestion],
      [
        { questionId: 'q-single', optionIds: ['b'] },
        { questionId: 'q-text', skip: true },
      ],
    ).ok,
    true,
  );
  assert.equal(validateQuestionAnswers([singleQuestion], []).code, 'EMPTY_ANSWERS');
  assert.equal(
    validateQuestionAnswers([singleQuestion, textQuestion], [
      { questionId: 'q-single', optionIds: ['a'] },
    ]).code,
    'MISSING_ANSWER',
  );
  assert.equal(
    validateQuestionAnswers([singleQuestion], [
      { questionId: 'q-single', optionIds: ['a'] },
      { questionId: 'q-single', skip: true },
    ]).code,
    'DUPLICATE_QUESTION',
  );
});

test('session event sequencing classifies apply, duplicate and gap', () => {
  assert.equal(classifySessionEvent(4, 5), 'apply');
  assert.equal(classifySessionEvent(4, 4), 'duplicate');
  assert.equal(classifySessionEvent(4, 3), 'duplicate');
  assert.equal(classifySessionEvent(4, 6), 'gap');
  assert.equal(classifySessionEvent(0, 1), 'apply');
  assert.equal(classifySessionEvent(0, 0), 'duplicate');
  assert.equal(classifySessionEvent(0, 2), 'gap');
  assert.equal(classifySessionEvent(9, 10), 'apply');
  assert.throws(() => classifySessionEvent(-1, 0), RangeError);
  assert.throws(() => classifySessionEvent(0, 1.5), RangeError);
});
