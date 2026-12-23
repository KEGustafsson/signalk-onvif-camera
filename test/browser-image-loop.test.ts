import { abortable, runImageLoop } from '../src/image-loop';

describe('runImageLoop', () => {
  let controller: AbortController;
  let refresh: jest.Mock<Promise<void>, [AbortSignal, () => void]>;
  let onError: jest.Mock;
  let whenNeeded: jest.Mock<Promise<void>, []>;

  function run(): Promise<void> {
    return runImageLoop({ interval: 100, refresh, onError, whenNeeded }, controller.signal);
  }

  beforeEach(() => {
    jest.useFakeTimers();
    controller = new AbortController();
    refresh = jest.fn((_signal: AbortSignal, _onImage: () => void) => Promise.resolve());
    onError = jest.fn();
    whenNeeded = jest.fn(() => Promise.resolve());
  });

  afterEach(() => {
    controller.abort();
    jest.useRealTimers();
  });

  test('loads one image per interval, including the time it takes', async () => {
    refresh.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 60)));
    void run();
    await jest.advanceTimersByTimeAsync(999);
    expect(refresh).toHaveBeenCalledTimes(10);
  });

  test('never loads two images at once', async () => {
    refresh.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 250)));
    void run();
    await jest.advanceTimersByTimeAsync(999);
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  test('slows down while loading fails, and recovers', async () => {
    refresh.mockRejectedValue(new Error('offline'));
    void run();
    await jest.advanceTimersByTimeAsync(6999);
    expect(refresh).toHaveBeenCalledTimes(3); // After 0, 1 and 3 seconds.
    expect(onError).toHaveBeenLastCalledWith(new Error('offline'));
    refresh.mockResolvedValue();
    await jest.advanceTimersByTimeAsync(1 + 250);
    expect(refresh).toHaveBeenCalledTimes(6);
  });

  test('gives up on an image that does not arrive', async () => {
    refresh.mockImplementation((signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    void run();
    await jest.advanceTimersByTimeAsync(20000);
    expect(onError).toHaveBeenCalledWith(new Error('No image was received from the camera for some time'));
  });

  test('lets a series of images continue for as long as images arrive', async () => {
    let onImage: () => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    refresh.mockImplementation((signal, callback) => new Promise((_resolve, reject) => {
      onImage = callback;
      fail = reject;
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    void run();
    for (let i = 0; i < 10; i++) {
      await jest.advanceTimersByTimeAsync(15000);
      onImage();
    }
    expect(refresh).toHaveBeenCalledTimes(1);
    fail(new Error('ended'));
    await jest.advanceTimersByTimeAsync(999);
    expect(refresh).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(20000);
    expect(onError).toHaveBeenLastCalledWith(new Error('No image was received from the camera for some time'));
  });

  test('waits while images are not needed', async () => {
    let need: () => void = () => undefined;
    whenNeeded.mockImplementation(() => new Promise((resolve) => { need = resolve; }));
    void run();
    await jest.advanceTimersByTimeAsync(5000);
    expect(refresh).not.toHaveBeenCalled();
    need();
    await jest.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  test('ends when stopped, without reporting an error', async () => {
    refresh.mockImplementation((signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const loop = run();
    await jest.advanceTimersByTimeAsync(10);
    controller.abort();
    await loop;
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('abortable', () => {
  test('passes on what arrives in time', async () => {
    const { signal } = new AbortController();
    await expect(abortable(Promise.resolve('image'), signal)).resolves.toBe('image');
    await expect(abortable(Promise.reject(new Error('refused')), signal)).rejects.toThrow('refused');
  });

  test('stops waiting when the time is up', async () => {
    const controller = new AbortController();
    const result = expect(abortable(new Promise(() => undefined), controller.signal)).rejects.toThrow('Aborted');
    controller.abort();
    await result;
  });
});
