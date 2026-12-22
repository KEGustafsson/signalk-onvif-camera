import { detectImageType } from '../lib/utils/image-type';

describe('detectImageType', () => {
  test.each([
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ['image/webp', Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')],
    ['image/gif', Buffer.from('GIF89a\0\0', 'latin1')],
    ['image/bmp', Buffer.concat([Buffer.from('BM'), Buffer.alloc(30)])],
    [null, Buffer.from('BMW')],
    [null, Buffer.from('<svg/>')],
    [null, Buffer.alloc(0)]
  ])('returns %p', (expected, data) => {
    expect(detectImageType(data)).toBe(expected);
  });
});
