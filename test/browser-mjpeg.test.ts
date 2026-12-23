import { readMjpeg } from '../src/mjpeg';
import { startMjpegStream } from '../lib/mjpeg-stream';
import type { HttpResponseLike } from '../lib/types';
import { startHttpServer } from './helpers/http-server';

function frame(content: string, type = 'image/jpeg'): string {
  return `Content-Type: ${type}\r\nContent-Length: ${content.length}\r\n\r\n${content}\r\n--b\r\n`;
}

function createStream(data: string, chunkSize: number, onCancel = (): void => undefined): ReadableStream<Uint8Array> {
  const bytes = Buffer.from(data, 'latin1');
  let position = 0;
  return new ReadableStream({
    pull: (controller) => {
      if (position >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(bytes.subarray(position, position + chunkSize)));
      position += chunkSize;
    },
    cancel: onCancel
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Array<[string, string]>> {
  const images: Array<[string, string]> = [];
  for await (const { image } of readMjpeg(stream)) {
    images.push([image.type, await image.text()]);
  }
  return images;
}

describe('readMjpeg', () => {
  const data = '--b\r\n' + frame('first\r\n\r\nimage') + frame('', 'image/png') + frame('third');

  test.each([1, 7, 64, 100000])('reads images that arrive in pieces of %d bytes', async (chunkSize) => {
    await expect(readAll(createStream(data, chunkSize))).resolves.toEqual([
      ['image/jpeg', 'first\r\n\r\nimage'], ['image/png', ''], ['image/jpeg', 'third']
    ]);
  });

  test('drops an image that is cut short', async () => {
    await expect(readAll(createStream(data.slice(0, -10), 16))).resolves.toHaveLength(2);
  });

  test.each([
    ['no length', '--b\r\nContent-Type: image/jpeg\r\n\r\nx'],
    ['an absurd length', '--b\r\nContent-Length: 99999999999\r\n\r\nx'],
    ['no end of the headers', 'x'.repeat(10000)]
  ])('rejects a stream with %s', async (_name, invalid) => {
    await expect(readAll(createStream(invalid, 1000))).rejects.toThrow('The video stream is not valid');
  });

  test('closes the stream when the consumer has seen enough', async () => {
    const onCancel = jest.fn();
    for await (const { image } of readMjpeg(createStream(data, 8, onCancel))) {
      expect(image.type).toBe('image/jpeg');
      break;
    }
    expect(onCancel).toHaveBeenCalled();
  });

  test('understands what the plugin sends', async () => {
    let count = 0;
    const server = await startHttpServer((_request, response) => {
      startMjpegStream(response as unknown as HttpResponseLike, {
        interval: 5,
        getFrame: () => Promise.resolve({ headers: { 'content-type': 'image/jpeg' }, body: Buffer.from(`image ${++count}`), capturedAt: 1000 + count }),
        onEnd: () => undefined
      });
    });
    try {
      const response = await fetch(server.url);
      const images: Array<[string, number | null]> = [];
      for await (const { image, capturedAt } of readMjpeg(response.body as ReadableStream<Uint8Array>)) {
        images.push([await image.text(), capturedAt]);
        if (images.length === 3) {
          break;
        }
      }
      expect(images).toEqual([['image 1', 1001], ['image 2', 1002], ['image 3', 1003]]);
    } finally {
      await server.close();
    }
  });
});
