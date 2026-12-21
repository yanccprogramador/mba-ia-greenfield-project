import { RangeNotSatisfiableException } from '../common/exceptions/domain.exception';

export interface ByteRange {
  start: number;
  end: number;
}

export function parseRangeHeader(
  header: string | undefined,
  sizeBytes: number,
): ByteRange | null {
  if (!header) return null;

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || sizeBytes <= 0) {
    throw new RangeNotSatisfiableException(sizeBytes);
  }

  const [, startRaw, endRaw] = match;
  if (startRaw === '' && endRaw === '') {
    throw new RangeNotSatisfiableException(sizeBytes);
  }

  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      throw new RangeNotSatisfiableException(sizeBytes);
    }
    const start = Math.max(0, sizeBytes - suffix);
    return { start, end: sizeBytes - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start >= sizeBytes) {
    throw new RangeNotSatisfiableException(sizeBytes);
  }

  let end: number;
  if (endRaw === '') {
    end = sizeBytes - 1;
  } else {
    end = Number(endRaw);
    if (!Number.isSafeInteger(end) || end < start) {
      throw new RangeNotSatisfiableException(sizeBytes);
    }
    end = Math.min(end, sizeBytes - 1);
  }

  return { start, end };
}
