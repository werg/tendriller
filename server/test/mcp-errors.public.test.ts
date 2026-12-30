// What a fault inside a call on a page tells the assistant that made it (server/src/mcp-errors.ts).
import { expect, it } from 'vitest';
import { toldOf } from '../src/mcp-errors';
import { HttpError } from '../src/http';
import { applicationError } from '../../contract/page-operations.ts';
import { namedError } from '../src/mcp-programs';

const worded = [(error: unknown) => namedError(error), (error: unknown) => namedError(applicationError(error, 'query', 'notes'))];

it('keeps a fault’s own words in the log and gives a reference', () => {
  const faults = [new TypeError('Cannot read properties of undefined (reading secret_row)'), new Error('D1_ERROR: no such table: secret_row: SQLITE_ERROR'),
    Object.assign(new Error('secret_row'), { code: 'HOST_FAULT' }), Object.assign(new Error('secret_row'), { code: 'ERR_INVALID_ARG_TYPE' }), new Error('Network connection lost: secret_row')];
  for (const word of worded) for (const fault of faults) {
    const told = word(fault) as HttpError;
    expect([told.status, told.code], fault.message).toEqual([500, 'internal']);
    expect(told.message).toMatch(/^Tendriller failed while doing that \(reference [0-9a-f]{8}\)\.$/u);
  }
});

it('passes on what was raised with a code', () => {
  expect(namedError(Object.assign(new Error('File not found: /nope'), { code: 'file_not_found' }))).toMatchObject({ status: 404, code: 'file_not_found', message: 'File not found: /nope' });
  expect(namedError(new Error('PAGE_LOG_MISSING'))).toMatchObject({ status: 409, code: 'PAGE_LOG_MISSING' });
  expect(applicationError(new Error('UNKNOWN_QUERY:notes'), 'query', 'notes')).toMatchObject({ code: 'query_not_found' });
  const crash = 'reducer:crash: SQLITE_PREPARE_ERROR(1): no such column: nope';
  expect(applicationError(new Error(crash), 'query', 'notes')).toMatchObject({ message: crash });
});

it('tells a page’s guest no more of a fault than a signed-in assistant', () => {
  const told = toldOf(new Error('D1_ERROR: no such table: secret_row: SQLITE_ERROR'));
  expect(told.code).toBe('internal');
  expect(told.message).toMatch(/^Tendriller failed while doing that \(reference [0-9a-f]{8}\)\.$/u);
  expect(toldOf(Object.assign(new Error('File not found: /nope'), { code: 'file_not_found' }))).toEqual({ code: 'file_not_found', message: 'File not found: /nope' });
});
