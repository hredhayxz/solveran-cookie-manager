import { describe, expect, it } from 'vitest';
import { detectFormat } from '../../src/services/importExportService';

describe('detectFormat: JSON', () => {
  it('detects a JSON array', () => {
    expect(detectFormat('[{"name":"a","domain":"example.com"}]')).toBe('json');
  });

  it('detects a single JSON object', () => {
    expect(detectFormat('{"name":"a","domain":"example.com"}')).toBe('json');
  });

  it('detects JSON with surrounding whitespace and newlines', () => {
    expect(detectFormat('\n  [ {"name":"a"} ]\n')).toBe('json');
  });

  it('does NOT classify corrupted JSON as json', () => {
    expect(detectFormat('[garbage')).toBe('unknown');
    expect(detectFormat('[{')).toBe('unknown');
    expect(detectFormat('{"name":')).toBe('unknown');
  });

  it('classifies empty and whitespace-only input as unknown', () => {
    expect(detectFormat('')).toBe('unknown');
    expect(detectFormat('   \n\t  ')).toBe('unknown');
  });
});

describe('detectFormat: Netscape', () => {
  const ROW = 'example.com\tTRUE\t/\tFALSE\t1700000000\tname\tvalue';

  it('detects a tab-separated row', () => {
    expect(detectFormat(ROW)).toBe('netscape');
  });

  it('detects a multi-space-separated row', () => {
    expect(detectFormat('example.com  TRUE  /  FALSE  1700000000  name  value')).toBe('netscape');
  });

  it('detects netscape behind the standard header and comments', () => {
    const text = [
      '# Netscape HTTP Cookie File',
      '# This is a generated file! Do not edit.',
      '',
      ROW,
    ].join('\n');
    expect(detectFormat(text)).toBe('netscape');
  });

  it('detects a leading #HttpOnly_ row', () => {
    expect(detectFormat(`#HttpOnly_${ROW}`)).toBe('netscape');
  });

  it('skips plain comment lines before the first data row', () => {
    expect(detectFormat(`# just a comment\n\n${ROW}`)).toBe('netscape');
  });

  it('does not classify a header-only netscape file (no data rows)', () => {
    const text = '# Netscape HTTP Cookie File\n# This is a generated file! Do not edit.\n';
    expect(detectFormat(text)).toBe('unknown');
  });

  it('rejects netscape-looking rows with garbage booleans', () => {
    expect(detectFormat('example.com\tMAYBE\t/\tFALSE\t0\tn\tv')).toBe('unknown');
  });

  it('accepts dot-less hostnames (localhost, curl exports) when the columns validate', () => {
    // A leading dot or any dot is no longer required: 'nodomain' is a valid
    // (if unusual) host, and the flag/expiration columns validate the row.
    expect(detectFormat('nodomain\tTRUE\t/\tFALSE\t0\tn\tv')).toBe('netscape');
    expect(detectFormat('localhost\tTRUE\t/\tFALSE\t1700000000\tname\tvalue')).toBe('netscape');
  });
});

describe('detectFormat: header', () => {
  it('detects a bare pair', () => {
    expect(detectFormat('session=abc')).toBe('header');
  });

  it('detects a multi-pair string', () => {
    expect(detectFormat('a=1; b=2; c=3')).toBe('header');
  });

  it('detects the Cookie: prefix (any case)', () => {
    expect(detectFormat('Cookie: a=1; b=2')).toBe('header');
    expect(detectFormat('cookie: a=1')).toBe('header');
  });

  it('detects a pair with attributes', () => {
    expect(detectFormat('a=1; Secure; HttpOnly; SameSite=Lax')).toBe('header');
  });
});

describe('detectFormat: unknown', () => {
  it('classifies prose and numbers as unknown', () => {
    expect(detectFormat('this is just some text')).toBe('unknown');
    expect(detectFormat('42')).toBe('unknown');
    expect(detectFormat('"just a string"')).toBe('unknown');
  });

  it('classifies semicolon junk without pairs as unknown', () => {
    expect(detectFormat('one; two; three')).toBe('unknown');
  });
});
