export const isTransientRequestError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String((error as { message?: unknown })?.message || error);
  return /fetch|network|connection|abort|timeout/i.test(message);
};

export const retryTransientRequest = async <T>(request: () => Promise<T>, wait: () => Promise<void>): Promise<T> => {
  try {
    return await request();
  } catch (error) {
    if (!isTransientRequestError(error)) throw error;
    await wait();
    return request();
  }
};
