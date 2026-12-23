/**
 * Reads the images from an MJPEG stream.
 *
 * An <img> element can show such a stream by itself, but does not tell when it
 * ends or stalls: it keeps showing the last image as if it were live.
 */

const MAX_HEADER_LENGTH = 8192;
const MAX_IMAGE_LENGTH = 32 * 1024 * 1024;

function concatenate(first: Uint8Array, second: Uint8Array): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(first.length + second.length);
  result.set(first);
  result.set(second, first.length);
  return result;
}

export interface MjpegImage {
  image: Blob;
  /** When the image was taken, in server time, or null if the server does not tell. */
  capturedAt: number | null;
}

/** Reads a capture time sent by the server in a header. */
export function parseCaptureTime(text: string | null | undefined): number | null {
  return text && /^\d+$/.test(text) ? Number(text) : null;
}

/** Yields one image after another until the stream ends. */
export async function* readMjpeg(stream: ReadableStream<Uint8Array>): AsyncGenerator<MjpegImage, void> {
  const reader = stream.getReader();
  let buffer: Uint8Array = new Uint8Array(0);

  const readChunk = async (): Promise<Uint8Array | null> => {
    const { done, value } = await reader.read();
    return done ? null : value;
  };

  try {
    for (;;) {
      // Everything up to the empty line: the boundary and the image's headers.
      let headerLength = -1;
      let header = '';
      while (headerLength < 0) {
        header = String.fromCharCode(...buffer.subarray(0, MAX_HEADER_LENGTH));
        const end = header.indexOf('\r\n\r\n');
        if (end >= 0) {
          headerLength = end + 4;
          header = header.slice(0, end);
        } else {
          if (buffer.length >= MAX_HEADER_LENGTH) {
            throw new Error('The video stream is not valid');
          }
          const chunk = await readChunk();
          if (!chunk) {
            return;
          }
          buffer = concatenate(buffer, chunk);
        }
      }

      const length = Number(header.match(/^content-length:\s*(\d+)\s*$/im)?.[1] ?? NaN);
      if (!(length <= MAX_IMAGE_LENGTH)) {
        throw new Error('The video stream is not valid');
      }
      const image = new Uint8Array(length);
      let received = 0;
      let chunk: Uint8Array | null = buffer.subarray(headerLength);
      for (;;) {
        const part: Uint8Array = chunk.subarray(0, length - received);
        image.set(part, received);
        received += part.length;
        if (received === length) {
          buffer = chunk.subarray(part.length);
          break;
        }
        chunk = await readChunk();
        if (!chunk) {
          return;
        }
      }
      yield {
        image: new Blob([image], { type: header.match(/^content-type:\s*(\S+)/im)?.[1] }),
        capturedAt: parseCaptureTime(header.match(/^x-captured-at:\s*(\S+)/im)?.[1])
      };
    }
  } finally {
    // Closes the connection when the consumer stops early.
    reader.cancel().catch(() => undefined);
  }
}
