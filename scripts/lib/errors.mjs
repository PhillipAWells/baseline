export class BaselineError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'BaselineError';
    this.exitCode = exitCode;
  }
}
