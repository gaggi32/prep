/** The error every call to Rust throws: a message to show and an HTTP-like status. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Anything thrown by invoke() is a plain string; give it the same shape. */
export function asApiError(err: unknown, fallback = 'Something went wrong.'): ApiError {
  if (err instanceof ApiError) return err;
  if (typeof err === 'string') return new ApiError(err, 500);
  if (err instanceof Error) return new ApiError(err.message || fallback, 500);
  return new ApiError(fallback, 500);
}
