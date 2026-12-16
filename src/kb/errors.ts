export class KbError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "KbError";
  }
}

export class KbValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KbValidationError";
  }
}