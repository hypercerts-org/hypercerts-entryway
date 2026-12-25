export class HttpError extends Error {
  constructor(status, error, message, options = {}) {
    super(message);
    this.status = status;
    this.error = error;
    if (
      Number.isInteger(options?.retryAfterSeconds) &&
      options.retryAfterSeconds > 0
    )
      this.retryAfterSeconds = options.retryAfterSeconds;
  }
}
