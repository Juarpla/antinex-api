// Count bytes while reading, even for responses with no Content-Length.
export class TooLarge extends Error {}
export async function readBody(
  stream: ReadableStream<Uint8Array>,
  limit: number,
) {
  const bytes = new Uint8Array(limit);
  let offset = 0;
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > limit - offset) {
        void reader.cancel().catch(() => {});
        throw new TooLarge();
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, offset),
  );
}
