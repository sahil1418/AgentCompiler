/**
 * An error with a stable machine-readable code (CLAUDE.md: no string-matched messages).
 * `httpStatus` is how the API reports it when the error reaches a route.
 */
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus = 400,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
