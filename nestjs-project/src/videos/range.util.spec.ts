import { RangeNotSatisfiableException } from '../common/exceptions/domain.exception';
import { parseRangeHeader } from './range.util';

describe('parseRangeHeader', () => {
  it('returns null when there is no Range header', () => {
    expect(parseRangeHeader(undefined, 100)).toBeNull();
  });

  it('parses a closed range', () => {
    expect(parseRangeHeader('bytes=0-3', 100)).toEqual({ start: 0, end: 3 });
  });

  it('parses an open-ended range', () => {
    expect(parseRangeHeader('bytes=5-', 100)).toEqual({ start: 5, end: 99 });
  });

  it('parses a suffix range', () => {
    expect(parseRangeHeader('bytes=-4', 100)).toEqual({ start: 96, end: 99 });
  });

  it('clamps the end to the last byte', () => {
    expect(parseRangeHeader('bytes=90-200', 100)).toEqual({
      start: 90,
      end: 99,
    });
  });

  it('clamps a suffix larger than the file to the whole file', () => {
    expect(parseRangeHeader('bytes=-500', 100)).toEqual({
      start: 0,
      end: 99,
    });
  });

  it.each([
    'bytes=abc',
    'bytes=5-2',
    'bytes=100-',
    'bytes=-0',
    'bytes=-',
    'bytes=0-1,2-3',
    'items=0-1',
    'bytes=999999999999999999999-',
  ])('throws RangeNotSatisfiableException for invalid range %s', (header) => {
    let caught: unknown;
    try {
      parseRangeHeader(header, 100);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RangeNotSatisfiableException);
    expect((caught as RangeNotSatisfiableException).httpStatus).toBe(416);
    expect((caught as RangeNotSatisfiableException).headers).toEqual({
      'Content-Range': 'bytes */100',
    });
  });

  it('throws for any range on an empty file', () => {
    expect(() => parseRangeHeader('bytes=0-0', 0)).toThrow(
      RangeNotSatisfiableException,
    );
  });
});
